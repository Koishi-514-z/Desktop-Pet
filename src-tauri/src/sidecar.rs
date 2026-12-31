//! Agent 进程（sidecar）：意图识别与工具执行在一个单独的 Node.js 进程中运行（见 sidecar/main.ts），
//! 界面通过 WebSocket 连接它。这里负责启动、退出后重启，并把连接信息（端口与 token）告诉界面。
//!
//! - 发布版本：运行应用可执行文件旁边的 agent(.exe)（打包时由 externalBin 带上，见 scripts/build-sidecar.mjs）
//! - 开发时：用 node 运行 sidecar/dist/agent.cjs（由 npm run sidecar:dev 持续构建），文件更新后自动重启
//!
//! Agent 进程就绪后在标准输出打印一行 `AGENT_READY {"port":…,"token":…}`，之后每隔几秒打印一行 `AGENT_ALIVE`（心跳），
//! 其他输出都是日志。
//! 应用一直持有它的标准输入：应用退出（包括崩溃）时标准输入关闭，Agent 进程断开 MCP 服务器（结束它启动的服务器进程）后退出。
//! 需要结束 Agent 进程时（应用退出、开发时重新构建）也是先关闭标准输入，等一会儿还没退出再强制结束，
//! 不直接结束：让它启动的 MCP 服务器也有机会正常退出。
//!
//! 两种不正常的情况：
//! - 卡死（进程还在，但事件循环被一直占着）：心跳停了，过一会儿强制结束它，和崩溃一样重启。
//!   否则界面会一直等它的答复，打断也不起作用
//! - 崩溃或被强制结束：来不及结束它启动的 MCP 服务器、编程工具，由这里结束（见 job.rs，只在 Windows 上）

use std::{
  io::{BufRead, BufReader, Read},
  process::{Child, ChildStderr, ChildStdout, Command, ExitStatus, Stdio},
  sync::{
    mpsc::{self, Receiver, RecvTimeoutError},
    Arc, Mutex, MutexGuard,
  },
  thread,
  time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::job::Job;

/// 连续多少次很快就退出后不再重启（开发时等文件更新后再试）
const MAX_FAILURES: u32 = 5;
/// 运行超过这么久再退出，不算作启动失败
const STABLE_AFTER: Duration = Duration::from_secs(60);
const READY_PREFIX: &str = "AGENT_READY ";
const HEARTBEAT: &str = "AGENT_ALIVE";
/// 关闭标准输入后等待 Agent 进程自己退出的时间（它会先断开 MCP 服务器，最多用 2.5 秒）
const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);
/// Agent 进程异常退出后，等它的子进程自己退出的时间（它们的标准输入随之关闭，多数会自己退出）
const ORPHAN_GRACE: Duration = Duration::from_secs(2);

/// 判断 Agent 进程是否卡死的时间
#[derive(Clone, Copy)]
struct Timing {
  /// 启动后这么久还没有就绪（第一次运行时，杀毒软件可能要扫描一会儿）
  startup: Duration,
  /// 就绪后这么久没有心跳（每 5 秒一次，见 sidecar/main.ts）。误判会丢掉正在进行的任务，宁可多等一会儿
  hang: Duration,
  /// 多久检查一次
  check: Duration,
}

const TIMING: Timing =
  Timing { startup: Duration::from_secs(60), hang: Duration::from_secs(60), check: Duration::from_secs(1) };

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
  /// 之后会打印心跳；开发时还没重新构建的 Agent 进程没有，不检查它是否卡死
  #[serde(default)]
  heartbeat: bool,
}

struct Inner {
  status: SidecarStatus,
  process: Option<AgentProcess>,
  /// 应用正在退出：不再重启
  stopping: bool,
  /// 开发时 Agent 进程的文件更新了：马上重启，不算失败
  reload: bool,
  /// 当前的进程卡死了，已经强制结束它
  hung: bool,
}

#[derive(Clone)]
pub struct SidecarState(Arc<Mutex<Inner>>);

impl Default for SidecarState {
  fn default() -> Self {
    Self(Arc::new(Mutex::new(Inner {
      status: SidecarStatus::Starting,
      process: None,
      stopping: false,
      reload: false,
      hung: false,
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
  let process = {
    let mut inner = state.lock();
    inner.stopping = true;
    inner.status = SidecarStatus::Stopped { error: None };
    inner.process.take()
  };
  if let Some(mut process) = process {
    // 先关闭标准输入让它自己退出（断开 MCP 服务器），等一会儿还没退出再结束它
    process.request_exit();
    if !process.exits_within(SHUTDOWN_GRACE) {
      log::warn!("[agent] Agent 进程没有按时退出，强制结束");
      process.kill();
    }
    // 已经等过了：留下的子进程直接结束，不再拖慢应用退出
    process.finish(Duration::ZERO);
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

/// 运行中的 Agent 进程，以及它启动的子进程（MCP 服务器、编程工具等）
struct AgentProcess {
  child: Child,
  job: Option<Job>,
}

impl AgentProcess {
  fn spawn(mut command: Command) -> Result<Self, String> {
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
      use std::os::windows::process::CommandExt;
      // 不弹出控制台窗口
      const CREATE_NO_WINDOW: u32 = 0x0800_0000;
      command.creation_flags(CREATE_NO_WINDOW);
    }
    let child = command.spawn().map_err(|e| format!("无法启动 Agent 进程：{e}"))?;
    let job = Job::containing(&child)
      .inspect_err(|error| log::warn!("[agent] 无法跟踪 Agent 进程的子进程，它异常退出时可能留下子进程：{error}"))
      .ok();
    Ok(Self { child, job })
  }

  /// 关闭标准输入，让它自己退出
  fn request_exit(&mut self) {
    drop(self.child.stdin.take());
  }

  fn exits_within(&mut self, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
      if matches!(self.child.try_wait(), Ok(Some(_))) {
        return true;
      }
      if Instant::now() >= deadline {
        return false;
      }
      thread::sleep(Duration::from_millis(50));
    }
  }

  fn kill(&mut self) {
    let _ = self.child.kill();
  }

  /// 等它退出。正常退出（退出码为 0）时它已经结束了自己的子进程；否则等 grace 之后结束留下的
  fn finish(mut self, grace: Duration) -> Option<ExitStatus> {
    let status = self.child.wait().ok();
    if !status.is_some_and(|status| status.success())
      && let Some(job) = &self.job
    {
      let killed = job.finish(grace);
      if killed > 0 {
        log::warn!("[agent] 结束了 Agent 进程留下的 {killed} 个子进程");
      }
    }
    status
  }
}

/// 多久没有动静：两次检查之间隔得太久，说明电脑睡眠过（或者这里自己也没有机会运行），不能算作没有响应
fn silence_after(silent: Duration, elapsed: Duration, check: Duration) -> Duration {
  if elapsed > check * 10 { Duration::ZERO } else { silent + elapsed }
}

/// 检查 Agent 进程有没有卡死：signals 中每一条是就绪或一次心跳，太久没有时调用 on_hang。
/// 发送的一端关闭（进程退出，或者不需要检查）时结束
fn watch(signals: &Receiver<()>, timing: Timing, on_hang: impl FnOnce(Duration)) {
  let mut limit = timing.startup;
  let mut silent = Duration::ZERO;
  loop {
    let waiting = Instant::now();
    match signals.recv_timeout(timing.check) {
      Ok(()) => {
        limit = timing.hang;
        silent = Duration::ZERO;
      }
      Err(RecvTimeoutError::Timeout) => silent = silence_after(silent, waiting.elapsed(), timing.check),
      Err(RecvTimeoutError::Disconnected) => return,
    }
    if silent >= limit {
      return on_hang(silent);
    }
  }
}

/// 用调试器停在断点时也没有心跳：设置了 NODE_OPTIONS=--inspect 时不检查
fn debugging() -> bool {
  std::env::var("NODE_OPTIONS").is_ok_and(|options| options.contains("--inspect"))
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

/// 一次运行是怎么结束的
enum Outcome {
  /// 应用正在退出
  Stopping,
  /// 开发时文件更新了
  Reload,
  /// Agent 进程自己退出了（或者卡死后被结束）
  Exited {
    status: String,
    reason: String,
    /// 退出前就绪过
    ready: bool,
  },
}

/// 当前的进程卡死了：强制结束它，run 读到输出结尾后和崩溃一样处理
fn kill_hung(state: &SidecarState, pid: u32, silent: Duration) {
  let mut inner = state.lock();
  if inner.stopping {
    return;
  }
  let Some(process) = inner.process.as_mut().filter(|process| process.child.id() == pid) else { return };
  log::warn!("[agent] Agent 进程 {} 秒没有响应，强制结束", silent.as_secs());
  process.kill();
  inner.hung = true;
}

/// 运行 Agent 进程直到它退出：记录输出，更新状态，检查有没有卡死
fn run(state: &SidecarState, mut process: AgentProcess, timing: Option<Timing>) -> Outcome {
  let pid = process.child.id();
  let stdout: Option<ChildStdout> = process.child.stdout.take();
  let stderr: Option<ChildStderr> = process.child.stderr.take();
  {
    let mut inner = state.lock();
    if inner.stopping {
      drop(inner);
      process.request_exit();
      process.kill();
      process.finish(Duration::ZERO);
      return Outcome::Stopping;
    }
    inner.hung = false;
    inner.process = Some(process);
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

  // 有没有卡死在另一个线程中检查：这里一直在等输出
  let mut signals = timing.map(|timing| {
    let (sender, receiver) = mpsc::channel();
    let state = state.clone();
    thread::spawn(move || watch(&receiver, timing, |silent| kill_hung(&state, pid, silent)));
    sender
  });

  // 标准输出：就绪的那一行给出连接信息，之后有心跳，其他是日志。读到结尾说明进程退出了
  let mut ready = false;
  if let Some(stdout) = stdout {
    for_each_line(stdout, |line| {
      if line == HEARTBEAT {
        if let Some(signals) = &signals {
          let _ = signals.send(());
        }
        return;
      }
      let Some(json) = line.strip_prefix(READY_PREFIX) else {
        log::info!("{line}");
        return;
      };
      match serde_json::from_str::<ReadyLine>(json) {
        Ok(line) => {
          log::info!("[agent] Agent 进程已就绪，端口 {}", line.port);
          ready = true;
          state.set_status(SidecarStatus::Ready { port: line.port, token: line.token });
          if !line.heartbeat {
            signals = None;
          } else if let Some(signals) = &signals {
            let _ = signals.send(());
          }
        }
        Err(error) => log::warn!("[agent] 无法解析就绪信息：{error}"),
      }
    });
  }
  drop(signals);

  let (process, reload, hung) = {
    let mut inner = state.lock();
    if inner.stopping {
      return Outcome::Stopping;
    }
    inner.status = SidecarStatus::Starting;
    (inner.process.take(), inner.reload, inner.hung)
  };
  let exit = process.and_then(|mut process| {
    process.request_exit();
    // 标准输出关闭但进程还在时（不应该发生）结束它
    if !process.exits_within(Duration::from_millis(500)) {
      process.kill();
    }
    process.finish(ORPHAN_GRACE)
  });
  if reload {
    return Outcome::Reload;
  }
  Outcome::Exited {
    status: exit.map(|status| status.to_string()).unwrap_or_default(),
    reason: if hung {
      "没有响应，已强制结束".into()
    } else {
      last_error.lock().map(|last| last.clone()).unwrap_or_default()
    },
    ready,
  }
}

/// 启动 Agent 进程，退出后重启
fn supervise(state: SidecarState) {
  let timing = (!debugging()).then_some(TIMING);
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

    let process = match command().and_then(AgentProcess::spawn) {
      Ok(process) => process,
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
    let (status, reason, ready) = match run(&state, process, timing) {
      Outcome::Stopping => return,
      Outcome::Reload => {
        log::info!("[agent] Agent 进程已更新，重新启动");
        failures = 0;
        continue;
      }
      Outcome::Exited { status, reason, ready } => (status, reason, ready),
    };
    log::warn!("[agent] Agent 进程退出了（{status}）：{reason}");

    // 一直没有就绪的（启动时就卡住）不管过了多久都算启动失败
    if ready && started.elapsed() > STABLE_AFTER {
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
        if let Some(process) = inner.process.as_mut() {
          log::warn!("[agent] Agent 进程没有按时退出，强制结束");
          process.kill();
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
    if let Some(process) = inner.process.as_mut() {
      process.request_exit();
      kill_at = Some(Instant::now() + SHUTDOWN_GRACE);
    }
  }
}

#[cfg(not(debug_assertions))]
fn watch_bundle(_state: SidecarState) {}

#[cfg(test)]
mod tests {
  use super::*;

  const FAST: Timing =
    Timing { startup: Duration::from_secs(20), hang: Duration::from_millis(1_500), check: Duration::from_millis(100) };

  /// 用 node 运行一段脚本代替 Agent 进程；没有安装 node 时返回 None（跳过测试）
  fn node(script: &str) -> Option<AgentProcess> {
    let mut command = Command::new("node");
    // 和通过 npx 等 .cmd 包装启动的 MCP 服务器一样：中间隔着一层 cmd.exe，真正的服务器不理会标准输入关闭。
    // （直接启动的子进程不能说明问题：Windows 上 Node.js 退出时会带走它们，但带不走再下一层的）
    // 服务器的进程号通过就绪信息中的 token 告诉测试
    let prelude = r#"
      const { spawn } = require('node:child_process')
      const server = 'node -e "console.log(process.pid);setTimeout(function(){},60000)"'
      const options = { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      const wrapper = process.platform === 'win32'
        ? spawn('cmd.exe', ['/d', '/s', '/c', `"${server}"`], { ...options, windowsVerbatimArguments: true })
        : spawn('sh', ['-c', `${server}; true`], options)
      const started = new Promise((resolve) => wrapper.stdout.once('data', (data) => resolve(String(data).trim())))
      const ready = async (extra) => console.log('AGENT_READY ' + JSON.stringify({ port: 1, token: await started, ...extra }))
      const beat = () => setInterval(() => console.log('AGENT_ALIVE'), 200)
    "#;
    command.arg("-e").arg(format!("{prelude}\n;(async () => {{ {script} }})()"));
    AgentProcess::spawn(command).ok()
  }

  /// 进程还在时对它做些什么
  fn with_process<T>(pid: u32, action: impl FnOnce(&sysinfo::Process) -> T) -> Option<T> {
    let pid = sysinfo::Pid::from_u32(pid);
    let mut system = sysinfo::System::new().unwrap();
    system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
    system.process(pid).map(action)
  }

  /// 测试启动的服务器：测试结束（包括失败）时清掉，不留在系统中
  struct Server(u32);

  impl Server {
    fn alive(&self) -> bool {
      with_process(self.0, |_| ()).is_some()
    }
  }

  impl Drop for Server {
    fn drop(&mut self) {
      with_process(self.0, |process| process.kill());
    }
  }

  /// 运行到退出，返回结果与它启动的服务器
  fn run_to_exit(process: AgentProcess, timing: Timing) -> (Outcome, Server) {
    let state = SidecarState::default();
    let running = state.clone();
    let handle = thread::spawn(move || run(&running, process, Some(timing)));
    let mut server = None;
    while !handle.is_finished() {
      if let SidecarStatus::Ready { token, .. } = state.lock().status.clone() {
        server.get_or_insert_with(|| Server(token.parse().unwrap()));
      }
      thread::sleep(Duration::from_millis(20));
    }
    (handle.join().unwrap(), server.expect("没有就绪"))
  }

  #[test]
  fn kills_a_hung_agent_and_the_processes_it_left() {
    // 正常心跳一会儿（比 hang 长，说明心跳有效），然后占住事件循环
    let Some(process) = node("await ready({ heartbeat: true }); beat(); setTimeout(() => { for (;;) {} }, 2500)") else { return };
    let started = Instant::now();
    let (outcome, server) = run_to_exit(process, FAST);
    let Outcome::Exited { reason, ready, .. } = outcome else { panic!("应当退出") };
    assert!(ready);
    assert_eq!(reason, "没有响应，已强制结束");
    assert!(started.elapsed() > Duration::from_millis(2_500 + 1_000), "心跳还在时不应该结束");
    assert!(!cfg!(windows) || !server.alive(), "它启动的服务器应当一起结束");
  }

  #[test]
  fn kills_the_processes_a_crashed_agent_left() {
    let Some(process) = node("await ready({ heartbeat: true }); beat(); setTimeout(() => { throw new Error('崩溃了') }, 500)") else { return };
    let (outcome, server) = run_to_exit(process, FAST);
    let Outcome::Exited { reason, .. } = outcome else { panic!("应当退出") };
    assert_ne!(reason, "没有响应，已强制结束");
    assert!(!cfg!(windows) || !server.alive(), "它启动的服务器应当一起结束");
  }

  #[test]
  fn leaves_other_processes_alone_after_a_clean_exit() {
    let Some(process) = node("await ready({ heartbeat: true }); beat(); setTimeout(() => process.exit(0), 500)") else { return };
    let (outcome, server) = run_to_exit(process, FAST);
    assert!(matches!(outcome, Outcome::Exited { .. }));
    assert!(server.alive(), "正常退出时由 Agent 进程自己负责，不强制结束");
  }

  #[test]
  fn does_not_expect_heartbeats_from_an_agent_without_them() {
    // 还没重新构建的 Agent 进程：没有心跳，运行得比 hang 久也不结束
    let Some(process) = node("await ready({}); setTimeout(() => process.exit(0), 3000)") else { return };
    let (outcome, server) = run_to_exit(process, FAST);
    let Outcome::Exited { status, reason, .. } = outcome else { panic!("应当退出") };
    assert_eq!(reason, "", "{status}");
    drop(server);
  }

  #[test]
  fn kills_an_agent_that_never_becomes_ready() {
    let Some(process) = node("for (;;) {}") else { return };
    let state = SidecarState::default();
    let outcome = run(&state, process, Some(Timing { startup: Duration::from_secs(1), ..FAST }));
    let Outcome::Exited { reason, ready, .. } = outcome else { panic!("应当退出") };
    assert!(!ready);
    assert_eq!(reason, "没有响应，已强制结束");
  }

  #[test]
  fn time_spent_asleep_does_not_count_as_silence() {
    let check = Duration::from_secs(1);
    let silent = silence_after(Duration::from_secs(5), Duration::from_secs(1), check);
    assert_eq!(silent, Duration::from_secs(6));
    assert_eq!(silence_after(silent, Duration::from_secs(3600), check), Duration::ZERO);
  }
}
