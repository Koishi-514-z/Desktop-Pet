import type { DetachedRun, RunRequest, SkillHostEventName, WireAgentEvent, WireAgentResult } from '@/agent/remote/protocol'
import type { UserInput } from '@/agent/types'
import { UserInbox } from '@/agent/inbox'
import type { ModelUsageSource } from '@/utils/language-models'

/**
 * Agent 进程中的运行：属于 Agent 进程，而不属于某个连接。
 *
 * 界面断开（刷新、WebView 崩溃、连接出错）后运行继续，等界面重新连接接回（attach）：
 * - 进度事件与 attachImages 等回调按序号记下，接回时补发界面没有收到的；
 * - 宿主的记录（如文件操作）与用量先存着，接回时补发；
 * - 断开期间要用宿主、要问用户时，等界面接回再继续；正在进行的宿主调用以出错结束（不重试：操作可能已经做了），
 *   正在等待的提问与授权、背景信息在接回后重新请求一次（再问一次没有副作用）；
 * - 一直没有接回时（orphanTimeout）打断运行；结束了而结果没有人取，过同样长的时间后丢掉。
 */

/** 界面断开后，运行等界面接回的时间 */
export const ORPHAN_TIMEOUT = 10 * 60_000
/** 记下的事件的上限（进度只保留最新的一条，一般远远到不了） */
const MAX_LOG = 5_000

/** 一个连接：运行通过它回调界面（见 server.ts） */
export interface RunPeer {
  readonly closed: boolean
  callHost: (namespace: string, method: string, args: unknown[]) => Promise<unknown>
  hostEvent: (namespace: string, method: string, args: unknown[]) => void
  skillHost: (runId: string, name: 'requestPermission' | 'askUser', args: unknown[]) => Promise<unknown>
  skillHostEvent: (runId: string, seq: number, name: SkillHostEventName, args: unknown[]) => void
  background: (runId: string) => Promise<string>
  event: (runId: string, seq: number, event: WireAgentEvent) => void
  usage: (source: ModelUsageSource, usage: unknown) => void
}

/** 运行中回调界面：不关心当前是哪个连接，界面断开时由这里等待或暂存 */
export interface RunHandle {
  readonly id: string
  readonly signal: AbortSignal
  /** 用户在执行中补充的消息（界面用 steer 发来） */
  readonly inbox: UserInbox
  callHost: (namespace: string, method: string, args: unknown[]) => Promise<unknown>
  hostEvent: (namespace: string, method: string, args: unknown[]) => void
  skillHost: (name: 'requestPermission' | 'askUser', args: unknown[]) => Promise<unknown>
  skillHostEvent: (name: SkillHostEventName, args: unknown[]) => void
  background: () => Promise<string>
  event: (event: WireAgentEvent) => void
  usage: (source: ModelUsageSource, usage: unknown) => void
}

export interface AgentRunsOptions {
  /** 界面断开后等多久；0 表示立即打断（不支持接回） */
  orphanTimeout?: number
}

type Outcome = { ok: true, result: WireAgentResult | null } | { ok: false, error: unknown }

type LogEntry =
  | { seq: number, kind: 'event', event: WireAgentEvent }
  | { seq: number, kind: 'skill', name: SkillHostEventName, args: unknown[] }

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

interface RunState {
  id: string
  clientId: string
  mode: RunRequest['mode']
  tag?: string
  controller: AbortController
  /** 用户在执行中补充的消息 */
  inbox: UserInbox
  /** 当前接着这次运行的连接；界面断开时为 null */
  peer: RunPeer | null
  /** 这个连接在等的结果（runAgent 或 attachRun 的返回值） */
  receiver: Deferred<WireAgentResult | null> | null
  log: LogEntry[]
  seq: number
  /** 断开期间暂存的、不需要结果的调用 */
  outbox: ((peer: RunPeer) => void)[]
  /** 等界面接回的调用 */
  waiters: Set<Deferred<RunPeer>>
  outcome?: Outcome
  timer?: ReturnType<typeof setTimeout>
}

/** 连接断开导致宿主调用没有完成 */
const DETACHED_MESSAGE = '与界面的连接断开了，这一步没有完成'

export class AgentRuns {
  private readonly runs = new Map<string, RunState>()
  private readonly orphanTimeout: number

  constructor(options: AgentRunsOptions = {}) {
    this.orphanTimeout = options.orphanTimeout ?? ORPHAN_TIMEOUT
  }

  /**
   * 开始一次运行，由 peer 接着。execute 用 handle 运行，返回结果；
   * 返回值是 peer 等的结果（peer 断开后由接回的连接得到结果）
   */
  start(
    request: Pick<RunRequest, 'runId' | 'mode' | 'tag'>,
    clientId: string,
    peer: RunPeer,
    execute: (handle: RunHandle) => Promise<WireAgentResult | null>,
  ): Promise<WireAgentResult | null> {
    if (this.runs.has(request.runId)) return Promise.reject(new Error(`运行 ${request.runId} 已经在进行中`))
    const state: RunState = {
      id: request.runId,
      clientId,
      mode: request.mode,
      ...(request.tag !== undefined ? { tag: request.tag } : {}),
      controller: new AbortController(),
      inbox: new UserInbox(),
      peer,
      receiver: deferred(),
      log: [],
      seq: 0,
      outbox: [],
      waiters: new Set(),
    }
    this.runs.set(state.id, state)
    const receiver = state.receiver!.promise
    // 运行被打断时，等界面接回的调用不再等
    state.controller.signal.addEventListener('abort', () => {
      for (const waiter of state.waiters) waiter.reject(state.controller.signal.reason)
      state.waiters.clear()
    }, { once: true })

    void (async () => {
      let outcome: Outcome
      try {
        outcome = { ok: true, result: await execute(this.handle(state)) }
      }
      catch (error) {
        outcome = { ok: false, error }
      }
      this.settle(state, outcome)
    })()
    return receiver
  }

  /** 接回运行：补发 afterSeq 之后的事件与暂存的调用，返回运行的结果 */
  attach(runId: string, afterSeq: number, peer: RunPeer): Promise<WireAgentResult | null> {
    const state = this.runs.get(runId)
    if (!state) return Promise.reject(new Error('这次运行已经不在了（结束太久没有取结果，或者 Agent 进程重启过）'))
    clearTimeout(state.timer)
    if (state.peer && state.peer !== peer) state.receiver?.reject(new Error('这次运行已经由另一个连接接回'))

    for (const entry of state.log) {
      if (entry.seq <= afterSeq) continue
      if (entry.kind === 'event') peer.event(state.id, entry.seq, entry.event)
      else peer.skillHostEvent(state.id, entry.seq, entry.name, entry.args)
    }
    for (const send of state.outbox.splice(0)) send(peer)

    if (state.outcome) {
      this.runs.delete(runId)
      return state.outcome.ok ? Promise.resolve(state.outcome.result) : Promise.reject(state.outcome.error)
    }
    state.peer = peer
    state.receiver = deferred()
    for (const waiter of state.waiters) waiter.resolve(peer)
    state.waiters.clear()
    return state.receiver.promise
  }

  /** 连接断开：这个连接上的运行继续，等界面接回 */
  detach(peer: RunPeer) {
    for (const state of this.runs.values()) {
      if (state.peer !== peer) continue
      state.peer = null
      state.receiver = null
      if (this.orphanTimeout <= 0) {
        state.controller.abort(new Error('与界面的连接断开了'))
        continue
      }
      state.timer = setTimeout(() => {
        state.controller.abort(new Error('界面一直没有重新连接，运行已经停止'))
      }, this.orphanTimeout)
    }
  }

  /** 这个界面断开后还没有接回的运行 */
  list(clientId: string): DetachedRun[] {
    return [...this.runs.values()]
      .filter((state) => state.clientId === clientId && !state.peer)
      .map((state) => ({ runId: state.id, mode: state.mode, ...(state.tag !== undefined ? { tag: state.tag } : {}), finished: !!state.outcome }))
  }

  cancel(runId: string, reason?: unknown) {
    const state = this.runs.get(runId)
    if (!state) return
    if (state.outcome) {
      // 已经结束、在等界面取结果：不要了
      if (!state.peer) this.discard(state)
      return
    }
    state.controller.abort(reason)
  }

  /** 用户在执行中补充的消息：放进这次运行的收件箱，执行模块在下一次调用模型前取走。运行已经结束时忽略（由界面另外处理） */
  steer(runId: string, input: UserInput) {
    const state = this.runs.get(runId)
    if (state && !state.outcome) state.inbox.push(input)
  }

  /** 进行中与等界面取结果的运行数 */
  get size(): number {
    return this.runs.size
  }

  private settle(state: RunState, outcome: Outcome) {
    clearTimeout(state.timer)
    state.outcome = outcome
    const { receiver } = state
    if (state.peer && receiver) {
      this.runs.delete(state.id)
      if (outcome.ok) receiver.resolve(outcome.result)
      else receiver.reject(outcome.error)
      return
    }
    // 界面断开着：结果先存着，等界面接回
    if (this.orphanTimeout <= 0) {
      this.runs.delete(state.id)
      return
    }
    state.timer = setTimeout(() => this.discard(state), this.orphanTimeout)
  }

  private discard(state: RunState) {
    clearTimeout(state.timer)
    if (this.runs.get(state.id) === state) this.runs.delete(state.id)
  }

  /** 当前的连接；界面断开时等它接回 */
  private peerOf(state: RunState): Promise<RunPeer> {
    if (state.peer && !state.peer.closed) return Promise.resolve(state.peer)
    const { signal } = state.controller
    if (signal.aborted) return Promise.reject(signal.reason)
    const waiter = deferred<RunPeer>()
    state.waiters.add(waiter)
    return waiter.promise
  }

  /** 不需要结果的调用：界面断开时暂存，接回时补发 */
  private send(state: RunState, call: (peer: RunPeer) => void) {
    if (state.peer && !state.peer.closed) call(state.peer)
    else state.outbox.push(call)
  }

  /** 记下一条事件并发给界面 */
  private record(state: RunState, entry: LogEntry) {
    // 进度描述只有最新的一条有用
    if (entry.kind === 'skill' && entry.name === 'setStatus') {
      state.log = state.log.filter((item) => !(item.kind === 'skill' && item.name === 'setStatus'))
    }
    state.log.push(entry)
    if (state.log.length > MAX_LOG) state.log.splice(0, state.log.length - MAX_LOG)
    const { peer } = state
    if (!peer || peer.closed) return
    if (entry.kind === 'event') peer.event(state.id, entry.seq, entry.event)
    else peer.skillHostEvent(state.id, entry.seq, entry.name, entry.args)
  }

  /** 可以重新请求的调用：连接在等待中断开时，等界面接回后再请求一次 */
  private async retrying<T>(state: RunState, call: (peer: RunPeer) => Promise<T>): Promise<T> {
    for (;;) {
      const peer = await this.peerOf(state)
      try {
        return await call(peer)
      }
      catch (error) {
        if (!peer.closed) throw error
      }
    }
  }

  private handle(state: RunState): RunHandle {
    return {
      id: state.id,
      signal: state.controller.signal,
      inbox: state.inbox,
      callHost: async (namespace, method, args) => {
        const peer = await this.peerOf(state)
        try {
          return await peer.callHost(namespace, method, args)
        }
        catch (error) {
          if (peer.closed) throw new Error(DETACHED_MESSAGE)
          throw error
        }
      },
      hostEvent: (namespace, method, args) => this.send(state, (peer) => peer.hostEvent(namespace, method, args)),
      skillHost: (name, args) => this.retrying(state, (peer) => peer.skillHost(state.id, name, args)),
      skillHostEvent: (name, args) => this.record(state, { seq: ++state.seq, kind: 'skill', name, args }),
      background: () => this.retrying(state, (peer) => peer.background(state.id)),
      event: (event) => this.record(state, { seq: ++state.seq, kind: 'event', event }),
      usage: (source, usage) => this.send(state, (peer) => peer.usage(source, usage)),
    }
  }
}
