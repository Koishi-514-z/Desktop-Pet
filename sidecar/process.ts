import type { ChildProcess } from 'node:child_process'
import type { Readable, Stream, Writable } from 'node:stream'
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import { TextDecoder } from 'node:util'
import spawn from 'cross-spawn'

/**
 * Agent 进程启动的子进程：本机运行的 MCP 服务器（由 MCP SDK 启动，用到这里的结束与读取输出）、
 * 编程工具（如 OpenCode，由这里启动）。
 *
 * - Windows 上通过 cross-spawn 启动：npm 安装的命令是 .cmd 包装，Node.js 不能直接运行，要经过 cmd.exe 并正确转义参数
 * - 结束时先关闭标准输入，等它自己退出；没有退出再结束整个进程树（.cmd 包装会多一层 cmd.exe，只结束第一层会留下真正的进程）
 * - 错误输出按行读取，兼容 Windows 上按系统代码页（中文系统上是 GBK）的输出
 */

/** 交给子进程的环境变量：只继承这些（不把 API Key 之类的环境变量交给子进程），与 MCP SDK 的默认值相同 */
const INHERITED_ENV = process.platform === 'win32'
  ? ['APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERNAME', 'USERPROFILE', 'WINDIR']
  : ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER']

/** 子进程可以安全继承的环境变量（Windows 上环境变量名不区分大小写，按 process.env 取值） */
export function baseEnvironment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of INHERITED_ENV) {
    const value = process.env[key]
    // 跳过 bash 导出的函数（值以 "()" 开头），与 MCP SDK 相同
    if (value === undefined || value.startsWith('()')) continue
    env[key] = value
  }
  return env
}

/**
 * 结束进程以及它启动的所有子进程。Windows 上用 taskkill 结束进程树；
 * 其他系统上 startProcess 让子进程自成一个进程组，结束整个组（不是组长时只结束它自己）
 */
export function killTree(pid: number): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL')
    }
    catch {
      try {
        process.kill(pid, 'SIGKILL')
      }
      catch {}
    }
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, () => resolve())
  })
}

/** 等待 promise 完成（成功或失败都算）最多 ms 毫秒：按时完成返回 true */
export function waitFor(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(() => true, () => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref()),
  ])
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
let fallbackDecoder: TextDecoder | undefined

/**
 * 输出的一行：通常是 UTF-8；Windows 上 cmd.exe（如找不到命令时的提示）与部分程序（如没有开启 UTF-8 模式的 Python）
 * 按系统的代码页输出，中文系统上是 GBK
 */
export function decodeLine(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes)
  }
  catch {
    try {
      fallbackDecoder ??= new TextDecoder('gbk')
    }
    catch {
      fallbackDecoder = new TextDecoder('utf-8')
    }
    return fallbackDecoder.decode(bytes)
  }
}

/** 很长又没有换行的输出不一直攒着 */
const MAX_LINE = 64 * 1024

/** 按行读取输出（按字节分行：一个字符可能被分在两块数据中），跳过空行 */
export function readLines(stream: Stream, onLine: (line: string) => void): void {
  let pending = Buffer.alloc(0)
  const emit = (bytes: Uint8Array) => {
    const line = decodeLine(bytes).replace(/\r$/, '')
    if (line.trim()) onLine(line)
  }
  stream.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    for (let index = pending.indexOf(0x0A); index !== -1; index = pending.indexOf(0x0A)) {
      emit(pending.subarray(0, index))
      pending = pending.subarray(index + 1)
    }
    if (pending.length > MAX_LINE) {
      emit(pending)
      pending = Buffer.alloc(0)
    }
  })
  stream.on('end', () => emit(pending))
}

/** 是否是找不到命令（或工作目录）的错误 */
export function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === 'ENOENT'
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  }
  catch {
    return false
  }
}

/**
 * 按 PATH 查找命令（Windows 上再按 PATHEXT 补上扩展名），返回完整路径；找不到返回 null。
 * 带路径的命令（绝对路径或含有目录）按 cwd 解析后只检查它本身。
 */
export function findExecutable(command: string, options: { env?: Record<string, string | undefined>, cwd?: string } = {}): string | null {
  const env = options.env ?? process.env
  const isWindows = process.platform === 'win32'
  const read = (key: string) => isWindows
    ? Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1]
    : env[key]
  const extensions = isWindows && !extname(command)
    ? ['', ...(read('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)]
    : ['']
  const candidates = (base: string) => extensions.map((extension) => base + extension)

  if (isAbsolute(command) || /[\\/]/.test(command)) {
    const base = resolve(options.cwd ?? process.cwd(), command)
    return candidates(base).find(isFile) ?? null
  }
  for (const directory of (read('PATH') ?? '').split(delimiter)) {
    // Windows 上 PATH 中的目录可能带引号
    const dir = directory.replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    const found = candidates(join(dir, command)).find(isFile)
    if (found) return found
  }
  return null
}

export interface StartProcessOptions {
  command: string
  args?: string[]
  cwd?: string
  /** 完整的环境变量（不会再合并 process.env，通常以 baseEnvironment() 为基础） */
  env: Record<string, string>
  /** 错误输出（逐行）：用于日志，以及启动失败时说明原因 */
  onStderr?: (line: string) => void
}

export interface ProcessExit {
  code: number | null
  signal: NodeJS.Signals | null
  /** 进程没能运行或运行中出错（如 Windows 上找不到命令时 cross-spawn 报告的 ENOENT） */
  error?: unknown
}

export interface ManagedProcess {
  readonly pid: number | undefined
  readonly stdin: Writable
  readonly stdout: Readable
  /** 进程退出 */
  readonly exited: Promise<ProcessExit>
  /** 是否还在运行 */
  readonly running: boolean
  /**
   * 结束进程：先关闭标准输入，等它自己退出；grace 毫秒后还没退出就结束整个进程树。
   * 可以重复调用，返回同一个 promise
   */
  close: (grace?: number) => Promise<ProcessExit>
}

/** 关闭标准输入后等待进程自己退出的时间 */
export const DEFAULT_GRACE = 1_500
/** 结束进程树后等待退出事件的时间 */
const KILL_WAIT = 2_000

/** cmd.exe 的元字符：批处理文件中的 %* 会把它们再解析一遍，没法安全转义 */
const BATCH_UNSAFE = /[&|<>^\r\n]/

/**
 * Windows 上 .cmd、.bat 要经过 cmd.exe 运行：参数中的空格、引号、% 与中文都能原样传过去，
 * 但 & | < > ^ 与换行会被当成命令语法（参数会被截断，甚至运行别的命令），这样的参数直接拒绝
 */
export function checkBatchArgs(options: Pick<StartProcessOptions, 'command' | 'args' | 'cwd' | 'env'>): void {
  if (process.platform !== 'win32') return
  const resolved = findExecutable(options.command, { env: options.env, ...(options.cwd ? { cwd: options.cwd } : {}) })
  if (!resolved || !/\.(?:cmd|bat)$/i.test(resolved)) return
  const unsafe = (options.args ?? []).find((arg) => BATCH_UNSAFE.test(arg))
  if (unsafe !== undefined) throw new Error(`「${options.command}」是批处理文件，参数中不能有 & | < > ^ 或换行：${JSON.stringify(unsafe)}`)
}

/** 正在运行的、由这里启动的进程：Agent 进程退出前全部结束 */
const live = new Set<ManagedProcess>()

/**
 * 启动子进程：标准输入、输出用于通信，错误输出逐行交给 onStderr。
 * 进程开始运行后返回；没能运行（如找不到命令）时抛出错误（Windows 上找不到命令要等 cmd.exe 退出后才知道，见 exited）
 */
export function startProcess(options: StartProcessOptions): Promise<ManagedProcess> {
  let child: ChildProcess
  try {
    checkBatchArgs(options)
    child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // 其他系统上自成一个进程组，结束时连同它启动的进程一起结束（Windows 上 detached 会打开新的控制台窗口）
      detached: process.platform !== 'win32',
    })
  }
  catch (error) {
    return Promise.reject(error)
  }

  let firstError: unknown
  let exitInfo: ProcessExit | undefined
  const exited = new Promise<ProcessExit>((resolve) => {
    const finish = (info: ProcessExit) => {
      if (exitInfo) return
      exitInfo = info
      resolve(info)
    }
    child.on('error', (error) => {
      firstError ??= error
      // 没能运行时不一定有 close 事件
      if (child.pid === undefined) finish({ code: null, signal: null, error })
    })
    child.on('close', (code, signal) => {
      finish({ code, signal, ...(firstError === undefined ? {} : { error: firstError }) })
    })
  })
  if (options.onStderr) readLines(child.stderr!, options.onStderr)
  else child.stderr!.resume()
  // 进程退出后再写标准输入会报 EPIPE，不让它成为未处理的错误
  child.stdin!.on('error', () => {})

  let closing: Promise<ProcessExit> | undefined
  const managed: ManagedProcess = {
    get pid() {
      return child.pid
    },
    stdin: child.stdin!,
    stdout: child.stdout!,
    exited,
    get running() {
      return exitInfo === undefined
    },
    close: (grace = DEFAULT_GRACE) => {
      closing ??= (async () => {
        if (exitInfo) return exitInfo
        child.stdin!.end()
        if (!(await waitFor(exited, grace)) && child.pid !== undefined) {
          await killTree(child.pid)
          await waitFor(exited, KILL_WAIT)
        }
        return exitInfo ?? { code: null, signal: null }
      })()
      return closing
    },
  }
  live.add(managed)
  void exited.then(() => live.delete(managed))

  return new Promise((resolve, reject) => {
    child.once('spawn', () => resolve(managed))
    void exited.then((info) => {
      if (child.pid === undefined) reject(info.error)
    })
  })
}

/** 结束所有由 startProcess 启动、还在运行的进程（Agent 进程退出前） */
export async function closeAllProcesses(grace = DEFAULT_GRACE): Promise<void> {
  await Promise.all([...live].map((managed) => managed.close(grace)))
}

export interface RunCommandOptions {
  args?: string[]
  cwd?: string
  /** 完整的环境变量，默认 baseEnvironment() */
  env?: Record<string, string>
  /** 超时后结束进程树 */
  timeout?: number
}

export interface CommandResult {
  code: number | null
  stdout: string
  stderr: string
  /** 超时被结束 */
  timedOut: boolean
}

/** 运行一条命令直到结束（如查看版本），返回输出；没能运行（如找不到命令）时抛出错误 */
export async function runCommand(command: string, options: RunCommandOptions = {}): Promise<CommandResult> {
  const stderr: string[] = []
  const child = await startProcess({
    command,
    args: options.args ?? [],
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: options.env ?? baseEnvironment(),
    onStderr: (line) => stderr.push(line),
  })
  child.stdin.end()
  const stdout: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
  const timedOut = !(await waitFor(child.exited, options.timeout ?? 15_000))
  if (timedOut) await child.close(0)
  const exit = await child.exited
  if (isNotFound(exit.error)) throw exit.error
  return { code: exit.code, stdout: decodeLine(Buffer.concat(stdout)), stderr: stderr.join('\n'), timedOut }
}
