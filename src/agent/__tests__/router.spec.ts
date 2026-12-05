import type { Skill } from '@/agent/types'
import { describe, expect, it } from 'vitest'
import { COMPLEX_MAX_STEPS, DEFAULT_MAX_STEPS, stepBudget } from '@/agent/executor'
import { buildRouterPrompt } from '@/agent/prompts'
import { parseRouteDecision, withRequestedSkills } from '@/agent/router'

describe('用户指定的技能', () => {
  const web = { id: 'web', name: '网页搜索', description: '', instructions: '', tools: {} } as Skill
  const office = { id: 'office', name: 'Office 文档', description: '', instructions: '', tools: {} } as Skill

  it('一定是任务，选出的技能中一定包含它们；意图识别选出的其他技能、步骤与复杂程度保留', () => {
    const decision = parseRouteDecision('{"task": true, "complex": true, "steps": ["搜索", "写成 Word"], "skills": ["office", "web"], "reason": "搜完写文档"}', true)
    expect(withRequestedSkills(decision, [web])).toEqual({
      task: true, complex: true, steps: ['搜索', '写成 Word'], skills: ['web', 'office'], reason: '搜完写文档', requested: ['web'],
    })
    // 判断成闲聊时以用户的指定为准
    expect(withRequestedSkills({ task: false, reason: '闲聊' }, [web, office])).toEqual({ task: true, reason: '闲聊', skills: ['web', 'office'], requested: ['web', 'office'] })
    // 没有指定时原样返回
    expect(withRequestedSkills(decision, [])).toBe(decision)
  })

  it('意图识别的提示中，在用户的最新消息后面说明指定的技能必须执行', () => {
    const prompt = buildRouterPrompt([{ role: 'user', content: 'Vue 3.6' }], [web])
    expect(prompt.endsWith('# 用户指定的技能\n用户在输入框旁指定了「网页搜索」（web），这些技能必须执行：这条消息是任务，skills 中一定要包含 web，拆出的步骤要用到它们；完成请求还需要其他技能时也一并列出。')).toBe(true)
    expect(buildRouterPrompt([{ role: 'user', content: 'Vue 3.6' }])).not.toContain('用户指定的技能')
  })
})

describe('意图识别结果', () => {
  it('只区分闲聊与任务，并读出任务是否复杂', () => {
    const decision = parseRouteDecision('{"task": true, "complex": true, "reason": "要了解整个项目"}', true)
    expect(decision).toEqual({ task: true, reason: '要了解整个项目', complex: true })
    expect(stepBudget(decision)).toBe(COMPLEX_MAX_STEPS)

    expect(parseRouteDecision('{"task": false, "complex": true, "reason": "闲聊"}', true)).toEqual({ task: false, reason: '闲聊' })
    expect(stepBudget(parseRouteDecision('{"task": true, "reason": "找文件"}', true))).toBe(DEFAULT_MAX_STEPS)
  })

  it('任务拆成的步骤与需要的技能：去掉空白与重复；闲聊时不保留', () => {
    expect(parseRouteDecision('{"task": true, "steps": ["转录音频中的语音", " ", "把转录内容翻译成中文"], "skills": ["audio", "selection", "audio", 3], "reason": "两步"}', true)).toEqual({
      task: true,
      reason: '两步',
      steps: ['转录音频中的语音', '把转录内容翻译成中文'],
      skills: ['audio', 'selection'],
    })
    expect(parseRouteDecision('{"task": false, "steps": ["聊天"], "skills": ["weather"], "reason": "闲聊"}', true)).toEqual({ task: false, reason: '闲聊' })
    // 格式不对时忽略
    expect(parseRouteDecision('{"task": true, "steps": "转录", "skills": "audio", "reason": "x"}', true)).toEqual({ task: true, reason: 'x' })
  })

  it('兼容代码块包裹、布尔值写成字符串的输出', () => {
    expect(parseRouteDecision('```json\n{"task": "true", "complex": "false", "reason": "查天气"}\n```', false)).toEqual({ task: true, reason: '查天气' })
  })

  it('无法解析时以 fallback 为准：用户的消息宁可当成任务，图片中的要求宁可不执行', () => {
    expect(parseRouteDecision('我觉得这是一个任务', true)).toMatchObject({ task: true })
    expect(parseRouteDecision('{"skills": ["files"]}', true)).toMatchObject({ task: true })
    expect(parseRouteDecision('看不出来', false)).toMatchObject({ task: false })
  })
})
