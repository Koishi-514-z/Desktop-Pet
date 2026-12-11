//! Agent 进程（sidecar）：意图识别与工具执行在一个单独的 Node.js 进程中运行（见 sidecar/main.ts），
//! 界面通过 WebSocket 连接它。这里负责启动、退出后重启，并把连接信息（端口与 token）告诉界面。
//!
//! - 发布版本：运行应用可执行文件旁边的 agent(.exe)（打包时由 externalBin 带上，见 scripts/build-sidecar.mjs）
//! - 开发时：用 node 运行 sidecar/dist/agent.cjs（由 npm run sidecar:dev 持续构建），文件更新后自动重启
//!
//! Agent 进程就绪后在标准输出打印一行 `AGENT_READY {"port":…,"token":…}`，其他输出都是日志。
//! 应用一直持有它的标准输入：应用退出（包括崩溃）时标准输入关闭，Agent 进程断开 MCP 服务器（结束它启动的服务器进程）后退出。
//! 需要结束 Agent 进程时（应用退出、开发时重新构建）也是先关闭标准输入，等一会儿还没退出再强制结束，
//! 不直接结束：否则它启动的 MCP 服务器进程会留下来。

use std::{
  io::{BufRead, BufReader, Read},
  process::{Child, Command, Stdio},
  sync::{Arc, Mutex, MutexGuard},
  thread,
  time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

/// 连续多少次很快就退出后不再重启（开发时等文件更新后再试）
const MAX_FAILURES: u32 = 5;
/// 运行超过这么久再退出，不算作启动失败
const STABLE_AFTER: Duration = Duration::from_secs(60);
const READY_PREFIX: &str = "AGENT_READY ";
/// 关闭标准输入后等待 Agent 进程自己退出的时间（它会先断开 MCP 服务器，最多用 2.5 秒）
const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);

/// 界面查询到的状态
#[derive(Clone, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum SidecarStatus {
  Starting,
  Ready { port: u16, token: String },
  Stopped {
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
  },
}

#[derive(Deserialize)]
struct ReadyLine {
  port: u16,
  token: String,
}

struct Inner {
  status: SidecarStatus,
  child: Option<Child>,
  /// 应用正在退出：不再重启
  stopping: bool,
  /// 开发时 Agent 进程的文件更新了：马上重启，不算失败
  reload: bool,
}

#[derive(Clone)]
pub struct SidecarState(Arc<Mutex<Inner>>);

impl Default for SidecarState {
  fn default() -> Self {
    Self(Arc::new(Mutex::new(Inner {
      status: SidecarStatus::Starting,
      child: None,
      stopping: false,
      reload: false,
    })))
  }
}

impl SidecarState {
  fn lock(&self) -> MutexGuard<'_, Inner> {
    // 持有锁的线程崩溃后状态仍然可用
    self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  fn set_status(&self, status: SidecarStatus) {
    self.lock().status = status;
  }
}

/// Agent 进程的状态：界面据此连接，没有就绪时界面自己运行 Agent
#[tauri::command]
pub fn agent_sidecar_status(state: State<'_, SidecarState>) -> SidecarStatus {
  state.lock().status.clone()
}

/// 在后台启动 Agent 进程（应用启动时调用）
pub fn start(app: &AppHandle) {
  let state = app.state::<SidecarState>().inner().clone();
  let supervised = state.clone();
  thread::Builder::new()
    .name("agent-sidecar".into())
    .spawn(move || supervise(supervised))
    .ok();
  if cfg!(debug_assertions) {
    thread::Builder::new()
      .name("agent-sidecar-watch".into())
      .spawn(move || watch_bundle(state))
      .ok();
  }
}

/// 应用退出时结束 Agent 进程
pub fn stop(app: &AppHandle) {
  let Some(state) = app.try_state::<SidecarState>() else { return };
  let child = {
    let mut inner = state.lock();
    inner.stopping = true;
    inner.status = SidecarStatus::Stopped { error: None };
    inner.child.take()
  };
  if let Some(mut child) = child {
    // 先关闭标准输入让它自己退出（断开 MCP 服务器），等一会儿还没退出再结束它
    drop(child.stdin.take());
    let deadline = Instant::now() + SHUTDOWN_GRACE;
    while Instant::now() < deadline {
      if matches!(child.try_wait(), Ok(Some(_))) {
        return;
      }
      thread::sleep(Duration::from_millis(50));
    }
    log::warn!("[agent] Agent 进程没有按时退出，强制结束");
    let _ = child.kill();
    let _ = child.wait();
  }
}

/// 开发时 Agent 进程打包后的文件
#[cfg(debug_assertions)]
fn dev_bundle() -> std::path::PathBuf {
  let bundle = std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../sidecar/dist/agent.cjs"));
  dunce::canonicalize(&bundle).unwrap_or(bundle)
}

/// 运行 Agent 进程的命令；找不到程序时返回原因
fn command() -> Result<Command, String> {
  #[cfg(debug_assertions)]
  {
    let bundle = dev_bundle();
    if !bundle.is_file() {
      return Err(format!(
        "找不到 {}，请运行 npm run sidecar:dev（或 npm run dev:tauri）构建 Agent 进程",
        bundle.display()
      ));
    }
    let mut command = Command::new("node");
    command.arg("--enable-source-maps").arg(&bundle);
    Ok(command)
  }
  #[cfg(not(debug_assertions))]
  {
    let exe = std::env::current_exe().map_err(|e| format!("无法确定应用所在的目录：{e}"))?;
    let name = if cfg!(windows) { "agent.exe" } else { "agent" };
    let program = exe.parent().map(|dir| dir.join(name)).ok_or("无法确定应用所在的目录")?;
    if !program.is_file() {
      return Err(format!("找不到 Agent 进程：{}", program.display()));
    }
    Ok(Command::new(program))
  }
}

fn spawn() -> Result<Child, String> {
  let mut command = command()?;
  command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
  #[cfg(windows)]
  {
    use std::os::windows::process::CommandExt;
    // 不弹出控制台窗口
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
  }
  command.spawn().map_err(|e| format!("无法启动 Agent 进程：{e}"))
}

/// 逐行读取输出（不是 UTF-8 的部分按替换字符处理）
fn for_each_line(stream: impl Read, mut handle: impl FnMut(&str)) {
  let mut reader = BufReader::new(stream);
  let mut buffer = Vec::new();
  loop {
    buffer.clear();
    match reader.read_until(b'\n', &mut buffer) {
      Ok(0) | Err(_) => return,
      Ok(_) => {
        let line = String::from_utf8_lossy(&buffer);
        let line = line.trim_end();
        if !line.is_empty() {
          handle(line);
        }
      }
    }
  }
}

/// 启动 Agent 进程，退出后重启
fn supervise(state: SidecarState) {
  let mut failures = 0u32;
  loop {
    // 应用退出、文件更新、或者放弃重启后等待
    {
      let mut inner = state.lock();
      if inner.stopping {
        return;
      }
      inner.reload = false;
      inner.status = SidecarStatus::Starting;
    }

    let mut child = match spawn() {
      Ok(child) => child,
      Err(error) => {
        log::warn!("[agent] {error}");
        state.set_status(SidecarStatus::Stopped { error: Some(error) });
        if !wait_for_reload(&state) {
          return;
        }
        continue;
      }
    };
    let started = Instant::now();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    {
      let mut inner = state.lock();
      if inner.stopping {
        drop(child.stdin.take());
        let _ = child.kill();
        let _ = child.wait();
        return;
      }
      inner.child = Some(child);
    }

    // Agent 进程的输出原样记入日志（日志的来源是 app_lib::sidecar），错误输出的最后一行作为退出原因
    let last_error = Arc::new(Mutex::new(String::new()));
    if let Some(stderr) = stderr {
      let last_error = last_error.clone();
      thread::spawn(move || {
        for_each_line(stderr, |line| {
          log::warn!("{line}");
          if let Ok(mut last) = last_error.lock() {
            *last = line.to_string();
          }
        });
      });
    }

    // 标准输出：就绪的那一行给出连接信息，其他是日志。读到结尾说明进程退出了
    if let Some(stdout) = stdout {
      for_each_line(stdout, |line| match line.strip_prefix(READY_PREFIX) {
        Some(json) => match serde_json::from_str::<ReadyLine>(json) {
          Ok(ready) => {
            log::info!("[agent] Agent 进程已就绪，端口 {}", ready.port);
            state.set_status(SidecarStatus::Ready { port: ready.port, token: ready.token });
          }
          Err(error) => log::warn!("[agent] 无法解析就绪信息：{error}"),
        },
        None => log::info!("{line}"),
      });
    }

    let (child, reload) = {
      let mut inner = state.lock();
      if inner.stopping {
        return;
      }
      inner.status = SidecarStatus::Starting;
      (inner.child.take(), inner.reload)
    };
    let exit = child.map(|mut child| {
      drop(child.stdin.take());
      // 标准输出关闭但进程还在时（不应该发生）结束它
      if !matches!(child.try_wait(), Ok(Some(_))) {
        thread::sleep(Duration::from_millis(500));
        if !matches!(child.try_wait(), Ok(Some(_))) {
          let _ = child.kill();
        }
      }
      child.wait().map(|status| status.to_string()).unwrap_or_default()
    });

    if reload {
      log::info!("[agent] Agent 进程已更新，重新启动");
      failures = 0;
      continue;
    }
    let reason = last_error.lock().map(|last| last.clone()).unwrap_or_default();
    log::warn!("[agent] Agent 进程退出了（{}）：{reason}", exit.unwrap_or_default());

    if started.elapsed() > STABLE_AFTER {
      failures = 0;
    }
    failures += 1;
    if failures >= MAX_FAILURES {
      let error = format!("Agent 进程反复退出：{reason}");
      log::warn!("[agent] {error}，不再重启");
      state.set_status(SidecarStatus::Stopped { error: Some(error) });
      if !wait_for_reload(&state) {
        return;
      }
      failures = 0;
      continue;
    }
    // 退避：1、2、4、8 秒后重启
    let delay = Duration::from_secs(1 << (failures - 1).min(4));
    if !sleep_unless_reload(&state, delay) {
      return;
    }
  }
}

/// 等待一段时间；文件更新时提前结束。应用退出时返回 false
fn sleep_unless_reload(state: &SidecarState, duration: Duration) -> bool {
  let deadline = Instant::now() + duration;
  while Instant::now() < deadline {
    {
      let inner = state.lock();
      if inner.stopping {
        return false;
      }
      if inner.reload {
        return true;
      }
    }
    thread::sleep(Duration::from_millis(200));
  }
  true
}

/// 无法启动后等待：开发时等文件更新再试，发布版本不再重试。应用退出时返回 false
fn wait_for_reload(state: &SidecarState) -> bool {
  if !cfg!(debug_assertions) {
    return false;
  }
  loop {
    {
      let inner = state.lock();
      if inner.stopping {
        return false;
      }
      if inner.reload {
        return true;
      }
    }
    thread::sleep(Duration::from_millis(500));
  }
}

/// 开发时：Agent 进程打包后的文件更新了（npm run sidecar:dev 重新构建），重启它
#[cfg(debug_assertions)]
fn watch_bundle(state: SidecarState) {
  let bundle = dev_bundle();
  let modified = || std::fs::metadata(&bundle).and_then(|meta| meta.modified()).ok();
  let mut last = modified();
  // 已经请当前的进程退出：到这个时间还没退出就结束它
  let mut kill_at: Option<Instant> = None;
  loop {
    thread::sleep(Duration::from_millis(500));
    if let Some(deadline) = kill_at {
      let mut inner = state.lock();
      if inner.stopping {
        return;
      }
      if !inner.reload {
        // 已经重启了
        kill_at = None;
      } else if Instant::now() >= deadline {
        kill_at = None;
        if let Some(child) = inner.child.as_mut() {
          log::warn!("[agent] Agent 进程没有按时退出，强制结束");
          let _ = child.kill();
        }
      }
    }

    let current = modified();
    if current.is_none() || current == last {
      continue;
    }
    // 等文件写完：半秒内没有再变化
    thread::sleep(Duration::from_millis(500));
    if modified() != current {
      continue;
    }
    last = current;
    let mut inner = state.lock();
    if inner.stopping {
      return;
    }
    inner.reload = true;
    // 关闭标准输入，让当前的进程断开 MCP 服务器后退出；supervise 读到输出结尾后马上重启
    if let Some(child) = inner.child.as_mut() {
      drop(child.stdin.take());
      kill_at = Some(Instant::now() + SHUTDOWN_GRACE);
    }
  }
}

#[cfg(not(debug_assertions))]
fn watch_bundle(_state: SidecarState) {}
