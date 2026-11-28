import type { ModelMessage } from 'ai'
import type { Skill } from '@/agent/types'
import { describe, expect, it } from 'vitest'
import { buildExecutorSystemPrompt, TURN_CONTEXT_HEADER, withTurnContext } from '@/agent/prompts'

const skill = (id: string, instructions: string): Skill => ({ id, name: id, description: `${id} 技能`, instructions, tools: {} })

describe('工具执行阶段的系统提示', () => {
  it('从不变到常变排列：固定的说明、技能的使用说明在前，这一次请求的时间、步骤与背景信息在最后', () => {
    const prompt = buildExecutorSystemPrompt([skill('weather', '用 get_weather 查天气')], {
      now: new Date(2026, 10, 30, 9, 0, 0),
      steps: ['查明天的天气', '下雨就记到待办'],
      background: '# 关于用户的已知信息\n- 用户住在杭州',
      maxSteps: 10,
      complex: true,
      others: [skill('tasks', '用 create_task 记待办')],
    })
    const headings = ['# 执行要求', '# 先计划，做完再验证', '# 已加载的技能', '# 可以加载的技能', '# 这一次的请求', '# 请求的步骤', '# 关于用户的已知信息']
    const positions = headings.map((heading) => prompt.indexOf(heading))
    expect(positions.every((position) => position > 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
    expect(prompt).toContain('- 当前时间：2026-11-30 09:00:00 星期一')
    expect(prompt).toContain('这次最多可以进行 10 轮工具调用')
    expect(prompt).toContain('开始前一定要先调用 update_plan 制定计划')
  })

  it('时间、步骤、背景信息不同的请求中，「这一次的请求」之前的部分完全相同（提示词缓存可以命中）', () => {
    const skills = [skill('weather', '用 get_weather 查天气')]
    const morning = buildExecutorSystemPrompt(skills, { now: new Date(2026, 10, 30, 9, 0, 0), steps: ['查天气'], background: '记忆 A', maxSteps: 10, canAskUser: true })
    const evening = buildExecutorSystemPrompt(skills, { now: new Date(2026, 10, 30, 18, 30, 15), steps: ['查天气', '记待办'], background: '记忆 B', maxSteps: 20, complex: true, canAskUser: true })
    const before = (prompt: string) => prompt.slice(0, prompt.indexOf('# 这一次的请求'))
    expect(before(morning)).toBe(before(evening))
    expect(before(morning)).toContain('# 已加载的技能\n## weather（weather）\n用 get_weather 查天气')
    expect(before(morning)).not.toContain('2026')
  })
})

describe('角色回复的参考信息', () => {
  it('附在最新一条用户消息后面，不改动原来的消息；没有参考信息时原样返回', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: '早上好' },
      { role: 'assistant', content: '早呀' },
      { role: 'user', content: '今天天气怎么样' },
    ]
    expect(withTurnContext(messages, '  ')).toBe(messages)

    const result = withTurnContext(messages, '# 关于用户的记忆\n- 用户住在杭州')
    expect(result.slice(0, 2)).toEqual(messages.slice(0, 2))
    expect(result[2]).toEqual({ role: 'user', content: `今天天气怎么样\n\n${TURN_CONTEXT_HEADER}\n# 关于用户的记忆\n- 用户住在杭州` })
    expect(messages[2]!.content).toBe('今天天气怎么样')
  })

  it('消息有多个部分时追加一段文字', () => {
    const messages: ModelMessage[] = [{ role: 'user', content: [{ type: 'text', text: '看看这个' }] }]
    expect(withTurnContext(messages, '参考')[0]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: '看看这个' }, { type: 'text', text: `\n\n${TURN_CONTEXT_HEADER}\n参考` }],
    })
  })
})
