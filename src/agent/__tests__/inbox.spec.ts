import { describe, expect, it } from 'vitest'
import { UserInbox } from '@/agent/inbox'

describe('执行中补充的消息', () => {
  it('放进来的消息按顺序一次取走', () => {
    const inbox = new UserInbox()
    inbox.push({ id: '1', text: '放到下载里' })
    inbox.push({ id: '2', text: '文件名用英文' })
    expect(inbox.size).toBe(2)
    expect(inbox.take().map((input) => input.text)).toEqual(['放到下载里', '文件名用英文'])
    expect(inbox.size).toBe(0)
    expect(inbox.take()).toEqual([])
  })

  it('转发时先转发已经在里面的，之后放进来的直接转发；停止转发后又放在自己这里', () => {
    const inbox = new UserInbox()
    const sent: string[] = []
    inbox.push({ id: '1', text: '第一条' })
    const stop = inbox.forwardTo((input) => sent.push(input.text))
    expect(sent).toEqual(['第一条'])
    inbox.push({ id: '2', text: '第二条' })
    expect(sent).toEqual(['第一条', '第二条'])
    expect(inbox.size).toBe(0)

    stop()
    inbox.push({ id: '3', text: '第三条' })
    expect(sent).toHaveLength(2)
    expect(inbox.take().map((input) => input.text)).toEqual(['第三条'])
  })

  it('停止旧的转发不影响之后设置的转发', () => {
    const inbox = new UserInbox()
    const first: string[] = []
    const second: string[] = []
    const stopFirst = inbox.forwardTo((input) => first.push(input.text))
    inbox.forwardTo((input) => second.push(input.text))
    stopFirst()
    inbox.push({ id: '1', text: '补充' })
    expect(first).toEqual([])
    expect(second).toEqual(['补充'])
  })
})
