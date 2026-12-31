import type { Ref } from 'vue'
import { computed, shallowRef, watch } from 'vue'

/** 发起请求的 Agent 任务 */
export interface RequestOwner {
  /** 任务被打断后，它还在等待的与之后才到的请求都按没有回应处理 */
  readonly signal: AbortSignal
  /** 任务转到后台后的信息（显示在卡片上）；还在前台时为 null */
  readonly background: Readonly<Ref<{ id: string, title: string } | null>>
}

interface QueuedRequest<Request, Reply> {
  id: string
  request: Request
  owner: RequestOwner
  resolve: (reply: Reply) => void
  onAbort: () => void
  timer?: ReturnType<typeof setTimeout>
  /** 计时时任务是否在后台（转到后台后按后台的时长重新计时） */
  timedInBackground?: boolean
}

export interface RequestQueueOptions<Request, Reply> {
  /** 显示出来后多久无人回应就按没有回应处理 */
  timeout: (background: boolean) => number
  /** 没有回应（超时、任务结束或被打断）时的结果 */
  fallback: () => Reply
  /** 不用再问就有结果的请求（如用户选了「始终允许」） */
  answered?: (request: Request) => Reply | undefined
  /** 有新的请求需要用户处理（用于打开对话面板） */
  onAsk?: () => void
}

/**
 * 等待用户回应的请求（授权、提问）：一次显示一个，其余的排队。
 *
 * 前台的任务与几个后台任务可能同时在等用户：前台的优先显示（用户正等着它），
 * 正在显示后台任务的卡片时也会让出来，前台的处理完再接着显示；其余按先后顺序。
 * 排队的请求显示出来才开始计时，不会还没轮到就超时
 */
export function createRequestQueue<Request, Reply>(options: RequestQueueOptions<Request, Reply>) {
  type Item = QueuedRequest<Request, Reply>
  const items = shallowRef<Item[]>([])
  const current = computed<Item | null>(() => items.value.find((item) => !item.owner.background.value) ?? items.value[0] ?? null)

  function finish(item: Item, reply: Reply) {
    if (!items.value.includes(item)) return
    clearTimeout(item.timer)
    item.owner.signal.removeEventListener('abort', item.onAbort)
    items.value = items.value.filter((other) => other !== item)
    item.resolve(reply)
  }

  // 显示出来时开始计时；显示期间任务转到了后台时，按后台的时长重新计时
  watch(() => [current.value, !!current.value?.owner.background.value] as const, ([item, background]) => {
    if (!item || item.timedInBackground === background) return
    clearTimeout(item.timer)
    item.timedInBackground = background
    item.timer = setTimeout(() => finish(item, options.fallback()), options.timeout(background))
  }, { flush: 'sync' })

  /** 请求用户回应 */
  function ask(request: Request, owner: RequestOwner): Promise<Reply> {
    const known = options.answered?.(request)
    if (known !== undefined) return Promise.resolve(known)
    if (owner.signal.aborted) return Promise.resolve(options.fallback())
    return new Promise((resolve) => {
      const item: Item = { id: crypto.randomUUID(), request, owner, resolve, onAbort: () => finish(item, options.fallback()) }
      owner.signal.addEventListener('abort', item.onAbort, { once: true })
      items.value = [...items.value, item]
      options.onAsk?.()
    })
  }

  /** 用户回应正在显示的请求；排队的请求中因此不用再问的（如选了「始终允许」）一起有了结果 */
  function respond(reply: Reply) {
    const item = current.value
    if (!item) return
    // 先处理排队的：finish 之后马上会显示下一个，不用再问的不应该闪现出来
    for (const other of items.value) {
      const known = other === item ? undefined : options.answered?.(other.request)
      if (known !== undefined) finish(other, known)
    }
    finish(item, reply)
  }

  /** 任务结束：它还在等待的请求按没有回应处理 */
  function cancel(owner: RequestOwner) {
    for (const item of items.value) {
      if (item.owner === owner) finish(item, options.fallback())
    }
  }

  return {
    current,
    /** 排在正在显示的请求之后的请求数 */
    queuedCount: computed(() => Math.max(items.value.length - 1, 0)),
    has: (owner: RequestOwner) => items.value.some((item) => item.owner === owner),
    ask,
    respond,
    cancel,
  }
}
