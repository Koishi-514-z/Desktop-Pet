import type { RequestOwner } from '@/composables/user-requests'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shallowRef } from 'vue'
import { createRequestQueue } from '@/composables/user-requests'

const FOREGROUND = 1000
const BACKGROUND = 10_000

function createOwner(title?: string) {
  const controller = new AbortController()
  const background = shallowRef<{ id: string, title: string } | null>(title ? { id: title, title } : null)
  return { signal: controller.signal, background, abort: () => controller.abort() } satisfies RequestOwner & { abort: () => void }
}

function createQueue(answered?: (request: string) => string | undefined) {
  const onAsk = vi.fn<() => void>()
  const queue = createRequestQueue<string, string>({
    timeout: (background) => (background ? BACKGROUND : FOREGROUND),
    fallback: () => '没有回应',
    ...(answered ? { answered } : {}),
    onAsk,
  })
  return { queue, onAsk, shown: () => queue.current.value?.request }
}

describe('等待用户回应的请求', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('一次显示一个，按先后顺序；显示出来才开始计时', async () => {
    const { queue, onAsk, shown } = createQueue()
    const owner = createOwner()
    const first = queue.ask('第一个', owner)
    const second = queue.ask('第二个', owner)
    expect(onAsk).toHaveBeenCalledTimes(2)
    expect(shown()).toBe('第一个')
    expect(queue.queuedCount.value).toBe(1)

    vi.advanceTimersByTime(FOREGROUND - 1)
    queue.respond('好')
    await expect(first).resolves.toBe('好')
    expect(shown()).toBe('第二个')
    expect(queue.queuedCount.value).toBe(0)

    // 排队的时间不算在内
    vi.advanceTimersByTime(FOREGROUND - 1)
    expect(shown()).toBe('第二个')
    vi.advanceTimersByTime(1)
    await expect(second).resolves.toBe('没有回应')
    expect(queue.current.value).toBeNull()
  })

  it('前台任务的请求优先：正在显示后台任务的卡片时让出来，处理完再接着显示', async () => {
    const { queue, shown } = createQueue()
    const background = createOwner('调研')
    const foreground = createOwner()
    const waiting = queue.ask('后台的', background)
    expect(shown()).toBe('后台的')

    const urgent = queue.ask('前台的', foreground)
    expect(shown()).toBe('前台的')
    queue.respond('同意')
    await expect(urgent).resolves.toBe('同意')

    expect(shown()).toBe('后台的')
    expect(queue.current.value!.owner.background.value).toEqual({ id: '调研', title: '调研' })
    queue.respond('也同意')
    await expect(waiting).resolves.toBe('也同意')
  })

  it('后台任务等得更久；显示期间转到后台时重新按后台的时长计时', async () => {
    const { queue, shown } = createQueue()
    const owner = createOwner()
    const reply = queue.ask('写文件', owner)
    vi.advanceTimersByTime(FOREGROUND - 1)
    owner.background.value = { id: 'a', title: '调研' }

    vi.advanceTimersByTime(BACKGROUND - 1)
    expect(shown()).toBe('写文件')
    vi.advanceTimersByTime(1)
    await expect(reply).resolves.toBe('没有回应')
  })

  it('任务被打断或结束时，它的请求都按没有回应处理，其他任务的不受影响', async () => {
    const { queue, shown } = createQueue()
    const aborted = createOwner()
    const ended = createOwner('编程')
    const other = createOwner('调研')
    const replies = [queue.ask('a1', aborted), queue.ask('a2', aborted), queue.ask('b', ended)]
    void queue.ask('c', other)

    aborted.abort()
    await expect(replies[0]).resolves.toBe('没有回应')
    await expect(replies[1]).resolves.toBe('没有回应')
    expect(shown()).toBe('b')
    queue.cancel(ended)
    await expect(replies[2]).resolves.toBe('没有回应')
    expect(shown()).toBe('c')
    expect(queue.has(other)).toBe(true)
    expect(queue.has(ended)).toBe(false)

    // 打断之后才到的请求不再显示
    await expect(queue.ask('a3', aborted)).resolves.toBe('没有回应')
    expect(shown()).toBe('c')
  })

  it('不用再问的请求直接有结果：请求时，以及回应之后排队的', async () => {
    const allowed = new Set<string>(['已允许'])
    const { queue, onAsk, shown } = createQueue((request) => (allowed.has(request) ? '通过' : undefined))
    const owner = createOwner()
    await expect(queue.ask('已允许', owner)).resolves.toBe('通过')
    expect(onAsk).not.toHaveBeenCalled()

    const first = queue.ask('写文件', owner)
    const same = queue.ask('写文件', owner)
    const last = queue.ask('删文件', owner)
    allowed.add('写文件')
    queue.respond('始终允许')
    await expect(first).resolves.toBe('始终允许')
    await expect(same).resolves.toBe('通过')
    expect(shown()).toBe('删文件')
    queue.respond('拒绝')
    await expect(last).resolves.toBe('拒绝')
  })
})
