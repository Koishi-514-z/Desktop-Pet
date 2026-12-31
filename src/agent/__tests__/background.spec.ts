import type { BackgroundRecord } from '@/agent/background'
import type { BackgroundHost, BackgroundTaskInfo } from '@/agent/host'
import type { AgentResult } from '@/agent/types'
import { describe, expect, it, vi } from 'vitest'
import { createFakeHost } from '@/agent/__tests__/fake-host'
import { backgroundNote, backgroundReportEvent, buildBackgroundTasksPrompt, buildHandoffPrompt } from '@/agent/background'
import { executeDirectCall } from '@/agent/executor'
import { buildAgentContextPrompt } from '@/agent/prompts'
import { builtinSkills, internalSkills } from '@/agent/skills'
import { BACKGROUND_SKILL_ID, backgroundSkill } from '@/agent/skills/background'
import { MockLanguageModelV3 } from 'ai/test'

const task = (id: string, title: string, overrides: Partial<BackgroundTaskInfo> = {}): BackgroundTaskInfo =>
  ({ id, title, startedAt: Date.now() - 65_000, progress: '深度研究：阅读网页', steerable: true, ...overrides })

function hostWith(tasks: BackgroundTaskInfo[], overrides: Partial<BackgroundHost> = {}) {
  return createFakeHost({ background: { tasks: () => tasks, ...overrides } })
}

const call = (host: ReturnType<typeof hostWith>, toolName: string, input: unknown) =>
  executeDirectCall({ model: new MockLanguageModelV3(), host, messages: [{ role: 'user', content: '停掉刚才的调研' }], skills: [backgroundSkill] }, { skillId: BACKGROUND_SKILL_ID, toolName, input })

describe('后台任务技能', () => {
  it('不在内置技能中列出；技能目录与使用说明写明正在进行哪些任务', () => {
    expect(builtinSkills.some((skill) => skill.id === BACKGROUND_SKILL_ID)).toBe(false)
    expect(internalSkills).toContain(backgroundSkill)

    const host = hostWith([task('a1', '调研开源 TTS'), task('b2', '修一下测试', { progress: '' })])
    expect(backgroundSkill.describe!(host)).toContain('正在进行的：「调研开源 TTS」、「修一下测试」')
    const instructions = (backgroundSkill.instructions as (context: { host: typeof host, messages: [] }) => string)({ host, messages: [] })
    expect(instructions).toContain('a1：「调研开源 TTS」：已经做了 1分钟5秒，目前的进度：深度研究：阅读网页')
    expect(instructions).toContain('b2：「修一下测试」：已经做了 1分钟5秒\n')
  })

  it('停止与补充要求', async () => {
    const stop = vi.fn<BackgroundHost['stop']>(async () => {})
    const steer = vi.fn<BackgroundHost['steer']>(async () => {})
    const host = hostWith([task('a1', '调研开源 TTS')], { stop, steer })
    expect((await call(host, 'stop_background_task', { id: 'a1' })).toolCalls[0]!.output).toEqual({ stopped: '调研开源 TTS' })
    expect(stop).toHaveBeenCalledWith('a1')
    expect((await call(host, 'adjust_background_task', { id: 'a1', message: '只看中文的' })).toolCalls[0]!.output).toMatchObject({ adjusted: '调研开源 TTS' })
    expect(steer).toHaveBeenCalledWith('a1', '只看中文的')
  })

  it('id 不对时告诉模型有哪些；不能补充的任务说明原因', async () => {
    const stop = vi.fn<BackgroundHost['stop']>(async () => {})
    const host = hostWith([task('a1', '翻译文档', { steerable: false })], { stop })
    expect((await call(host, 'stop_background_task', { id: 'x' })).toolCalls[0]!.error).toMatch(/没有 id 为 x 的后台任务[\s\S]*a1：「翻译文档」/)
    expect(stop).not.toHaveBeenCalled()
    expect((await call(host, 'adjust_background_task', { id: 'a1', message: '快点' })).toolCalls[0]!.error).toContain('不能补充要求')
  })
})

describe('后台任务的说明', () => {
  const record = (status: BackgroundRecord['status']): BackgroundRecord => ({ id: 'a1', title: '调研开源 TTS', status, startedAt: 0 })

  it('刚转到后台时只要求答应下来，不编造结果', () => {
    const prompt = buildHandoffPrompt('调研开源 TTS', '')
    expect(prompt).toContain('用户的请求「调研开源 TTS」你已经开始做了，但')
    expect(prompt).toContain('不要编造结果')
    expect(buildHandoffPrompt('调研', '正在搜索')).toContain('（目前的进度：正在搜索）')
  })

  it('列出正在做的与没有做完就中断的；做完的、失败的已经汇报过，不再列出', () => {
    expect(buildBackgroundTasksPrompt([])).toBe('')
    expect(buildBackgroundTasksPrompt([], [record('done'), record('failed'), record('running')])).toBe('')
    const prompt = buildBackgroundTasksPrompt([{ title: '修测试', startedAt: 0, progress: '' }], [record('stopped')], 30_000)
    expect(prompt).toContain('- 「修测试」：已经做了 30秒')
    expect(prompt).toContain('- 「调研开源 TTS」被用户停止了，没有做完')
  })

  it('交给意图识别与工具执行的记录说明做到哪里了', () => {
    expect(backgroundNote(record('running'))).toContain('正在后台进行，还没有结果')
    expect(backgroundNote(record('lost'))).toContain('中断了，没有做完')
  })

  it('汇报时说明是用户之前的请求', () => {
    const result: AgentResult = { skills: [], toolCalls: [], displays: [], summary: '有三种路线' }
    expect(buildAgentContextPrompt(result)).toContain('为了回应用户的最新消息')
    const prompt = buildAgentContextPrompt(result, { earlierRequest: '调研开源 TTS' })
    expect(prompt).not.toContain('为了回应用户的最新消息')
    expect(prompt).toContain('用户之前请你做「调研开源 TTS」，你一直在做，现在有了结果。')
    expect(backgroundReportEvent('调研', true)).toContain('没有做成')
  })
})
