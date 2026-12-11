// @vitest-environment node
import type { UserQuestion } from '@/agent/types'
import type { ElicitationForm } from '../mcp/elicitation'
import { describe, expect, it, vi } from 'vitest'
import { elicit } from '../mcp/elicitation'

// 服务器中途提问：每一项换成一张提问卡片，按顺序回答

const server = { name: 'GitHub', remote: null }

/** 依次给出预设的回答，记录每个问题 */
function answers(...replies: (string | null)[]) {
  return vi.fn<(question: UserQuestion) => Promise<string | null>>(async () => {
    if (replies.length === 0) throw new Error('没有更多预设的回答')
    return replies.shift()!
  })
}

function form(properties: Record<string, unknown>, required: string[] = Object.keys(properties)): ElicitationForm {
  return { message: '创建 issue 需要更多信息', requestedSchema: { properties, required } }
}

describe('服务器中途提问', () => {
  it('每一项问一次，按类型换成服务器要的值；问题中说明是哪个服务器、回答会交给谁', async () => {
    const ask = answers('修复登录', '高', '是', '3', 'bug、ui')
    const result = await elicit(form({
      title: { type: 'string', title: '标题', description: 'issue 的标题' },
      priority: { type: 'string', title: '优先级', enum: ['high', 'low'], enumNames: ['高', '低'] },
      notify: { type: 'boolean', title: '通知负责人' },
      estimate: { type: 'integer', title: '预计天数', minimum: 1, maximum: 10 },
      labels: { type: 'array', title: '标签', items: { anyOf: [{ const: 'bug', title: 'bug' }, { const: 'ui', title: 'ui' }, { const: 'docs', title: '文档' }] } },
    }), ask, server)

    expect(result).toEqual({ action: 'accept', content: { title: '修复登录', priority: 'high', notify: true, estimate: 3, labels: ['bug', 'ui'] } })
    const [first, second, third] = ask.mock.calls.map(([question]) => question)
    expect(first!.question).toContain('「GitHub」想问你：创建 issue 需要更多信息')
    expect(first!.question).toContain('（1/5）标题')
    expect(first!.question).toContain('issue 的标题')
    expect(first!.question).toContain('回答会交给这个服务器')
    expect(second).toMatchObject({ options: ['高', '低'], allowCustom: false })
    expect(third).toMatchObject({ options: ['是', '否'], allowCustom: false })
    expect(ask.mock.calls[4]![0].question).toContain('可选：bug、ui、文档')
  })

  it('回答不符合要求时说明原因再问；问了三次还不对就取消', async () => {
    const ask = answers('十', '20', '5')
    expect(await elicit(form({ days: { type: 'integer', minimum: 1, maximum: 10 } }), ask, server)).toEqual({ action: 'accept', content: { days: 5 } })
    expect(ask.mock.calls[1]![0].question).toContain('上一次的回答不对：请填一个整数')
    expect(ask.mock.calls[2]![0].question).toContain('上一次的回答不对：不能大于 10')

    const wrong = answers('a', 'b', 'c')
    expect(await elicit(form({ email: { type: 'string', format: 'email' } }), wrong, server)).toEqual({ action: 'cancel' })
  })

  it('可以不填的项：有「不填」选项，选了就不交给服务器', async () => {
    const ask = answers('不填', 'oneOf 的标题')
    const result = await elicit(form({
      note: { type: 'string' },
      kind: { type: 'string', oneOf: [{ const: 'a', title: 'oneOf 的标题' }] },
    }, ['kind']), ask, server)
    expect(result).toEqual({ action: 'accept', content: { kind: 'a' } })
    expect(ask.mock.calls[0]![0]).toMatchObject({ options: ['不填'] })
    expect(ask.mock.calls[0]![0].question).toContain('（可以不填）')
  })

  it('跳过提问或超时没有回答时取消；远程服务器说明回答会发送到哪里', async () => {
    const ask = answers(null)
    expect(await elicit(form({ title: { type: 'string' } }), ask, { name: 'Linear', remote: 'mcp.linear.app' })).toEqual({ action: 'cancel' })
    expect(ask.mock.calls[0]![0].question).toContain('回答会发送到 mcp.linear.app')
  })

  it('没有要填的项：只请用户确认', async () => {
    expect(await elicit(form({}), answers('好的'), server)).toEqual({ action: 'accept', content: {} })
    expect(await elicit(form({}), answers('不了'), server)).toEqual({ action: 'decline' })
  })

  it('有默认值时作为选项给出', async () => {
    const ask = answers('main', '否')
    const result = await elicit(form({ branch: { type: 'string', default: 'main' }, force: { type: 'boolean', default: false } }), ask, server)
    expect(result).toEqual({ action: 'accept', content: { branch: 'main', force: false } })
    expect(ask.mock.calls[0]![0].options).toEqual(['main'])
    expect(ask.mock.calls[1]![0].options).toEqual(['否', '是'])
  })
})
