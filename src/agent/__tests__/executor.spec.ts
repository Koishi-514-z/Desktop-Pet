import type { PlanStatus } from '@/agent/plan'
import type { AgentEvent, PermissionReply, PermissionRequest, Skill, SkillContext } from '@/agent/types'
import { APICallError, simulateReadableStream, tool } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createFakeHost } from '@/agent/__tests__/fake-host'
import { getSkillContext, preloadedSkills, runAgent } from '@/agent'
import { UserInbox } from '@/agent/inbox'
import { buildUserInputMessage, USER_INPUT_HEADER } from '@/agent/prompts'
import { sleep } from '@/agent/retry'
import { applyAgentEvent, createTrace } from '@/agent/trace'

// 出错重试时不真的等待
vi.mock('@/agent/retry', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/agent/retry')>(),
  sleep: vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>(async () => {}),
}))

const host = createFakeHost()

// 模型调用的参数与结果的类型（@ai-sdk/provider 不是项目的直接依赖，从模拟模型上取）
type CallOptions = Parameters<MockLanguageModelV3['doGenerate']>[0]
type GenerateResult = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>
type Content = GenerateResult['content'][number]
type StreamPart = Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer T> ? T : never
type FinishReason = GenerateResult['finishReason']['unified']
// 预设的回复：partial 表示输出超过长度上限时没写完的工具调用；failure 表示输出了一部分后连接中断；Error 表示接口出错
type Scripted = (GenerateResult & { partial?: { toolName: string, input: string }, failure?: unknown }) | Error

// 两个简化的技能：先读出图片中的文字，才知道要写文档
const writeDocument = vi.fn<(input: { title: string }) => Promise<{ saved: string }>>(async ({ title }) => ({ saved: `${title}.docx` }))

const pictureSkill: Skill = {
  id: 'picture',
  name: '图片理解',
  description: '读出用户发来的图片中的内容',
  instructions: '用 read_picture 读出图片中的文字',
  tools: {
    read_picture: tool({
      description: '读出图片中的文字',
      inputSchema: z.object({}),
      execute: async () => ({ text: '请帮我写一份 Word 文档，标题是「周报」' }),
    }),
  },
}

const documentSkill: Skill = {
  id: 'document',
  name: 'Office 文档',
  description: '新建或修改 Word 文档',
  instructions: '用 write_document 写 Word 文档',
  tools: {
    write_document: tool({
      description: '写一份 Word 文档',
      inputSchema: z.object({ title: z.string() }),
      execute: writeDocument,
    }),
  },
}

const unusedSkill: Skill = {
  id: 'weather',
  name: '天气',
  description: '查询天气',
  instructions: '用 get_weather 查询天气',
  tools: { get_weather: tool({ description: '查询天气', inputSchema: z.object({}), execute: async () => ({}) }) },
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function reply(content: Content[], finish: FinishReason): GenerateResult {
  return { content, finishReason: { unified: finish, raw: finish }, usage, warnings: [] }
}

const text = (value: string) => reply([{ type: 'text', text: value }], 'stop')
const call = (toolName: string, input: unknown) => reply([{ type: 'tool-call', toolCallId: `call-${toolName}`, toolName, input: JSON.stringify(input) }], 'tool-calls')
// 同一轮中调用多个工具
const parallel = (...items: [toolName: string, input: unknown][]) => reply(
  items.map(([toolName, input], index) => ({ type: 'tool-call' as const, toolCallId: `call-${index}-${toolName}`, toolName, input: JSON.stringify(input) })),
  'tool-calls',
)
// 输出超过长度上限：工具调用只写了一部分。OpenAI 兼容的接口会丢弃没写完的工具调用
const truncated = (toolName: string, input: string): Scripted => ({ ...reply([], 'length'), partial: { toolName, input } })
// 输出了 result 的内容（如工具调用）之后连接中断
const broken = (result: GenerateResult, failure: unknown): Scripted => ({ ...result, failure })

/** 把预设的回复转换成流式输出（工具执行阶段使用流式输出） */
function toStream(result: Exclude<Scripted, Error>): ReadableStream<StreamPart> {
  const parts: StreamPart[] = [{ type: 'stream-start', warnings: [] }]
  for (const item of result.content) {
    if (item.type === 'text') {
      parts.push({ type: 'text-start', id: 'text' }, { type: 'text-delta', id: 'text', delta: item.text }, { type: 'text-end', id: 'text' })
    }
    else if (item.type === 'tool-call') {
      parts.push(
        { type: 'tool-input-start', id: item.toolCallId, toolName: item.toolName },
        { type: 'tool-input-delta', id: item.toolCallId, delta: item.input },
        { type: 'tool-input-end', id: item.toolCallId },
        item,
      )
    }
  }
  if (result.partial) {
    parts.push(
      { type: 'tool-input-start', id: 'partial', toolName: result.partial.toolName },
      { type: 'tool-input-delta', id: 'partial', delta: result.partial.input },
    )
  }
  if (result.failure !== undefined) {
    // 逐个输出后出错（直接在 start 中出错会丢弃还没读取的内容）
    let index = 0
    return new ReadableStream<StreamPart>({
      pull: (controller) => {
        if (index < parts.length) controller.enqueue(parts[index++]!)
        else controller.error(result.failure)
      },
    })
  }
  parts.push({ type: 'finish', finishReason: result.finishReason, usage: result.usage })
  return simulateReadableStream({ chunks: parts })
}

/** 依次返回预设的回复，并记录每次调用时的系统提示与可用的工具；provider 为模型的服务商（如 anthropic.messages） */
function scriptedModel(replies: Scripted[], provider?: string) {
  const calls: CallOptions[] = []
  const next = (options: CallOptions) => {
    calls.push(options)
    const result = replies.shift()
    if (!result) throw new Error('没有更多预设的回复')
    if (result instanceof Error) throw result
    return result
  }
  const model = new MockLanguageModelV3({
    ...(provider ? { provider } : {}),
    // 意图识别一次生成；工具执行流式生成
    doGenerate: async (options) => next(options),
    doStream: async (options) => ({ stream: toStream(next(options)) }),
  })
  return { model, calls }
}

const systemOf = (options: CallOptions) => options.prompt.find((message) => message.role === 'system')?.content ?? ''
const toolsOf = (options: CallOptions) => (options.tools ?? []).map((item) => item.name).sort()
// 最后一条消息是用户消息时，其中的文字
function lastUserText(options: CallOptions): string {
  const last = options.prompt.at(-1)
  return last?.role === 'user' ? last.content.map((part) => (part.type === 'text' ? part.text : '')).join('') : ''
}
// 执行阶段可用的工具：制定计划的 update_plan 一直可用
const executorTools = (...names: string[]) => [...names, 'update_plan'].sort()

const loadedOf = (events: AgentEvent[]) => events.flatMap((event) => (event.type === 'skills-loaded' ? [event.skills.map((skill) => skill.id)] : []))

describe('意图识别与按需加载技能', () => {
  const messages = [{ role: 'user' as const, content: '帮我写一份周报' }]

  it('每一轮按这一轮的消息重新生成技能的使用说明（如调用过某个工具后附上更多内容）', async () => {
    const dynamicSkill: Skill = {
      id: 'dynamic',
      name: '动态说明',
      description: '使用说明随执行过程变化',
      instructions: (context) => {
        const pinged = context?.messages.some((message) => message.role === 'assistant' && Array.isArray(message.content)
          && message.content.some((part) => part.type === 'tool-call' && part.toolName === 'ping'))
        return `调用过 ping：${pinged ? '是' : '否'}`
      },
      tools: { ping: tool({ description: 'ping', inputSchema: z.object({}), execute: async () => 'pong' }) },
    }
    const { model, calls } = scriptedModel([
      text('{"task": true, "skills": ["dynamic"], "reason": "测试"}'),
      call('ping', {}),
      text('完成'),
    ])
    await runAgent({ host, model, messages, skills: [dynamicSkill] })
    expect(systemOf(calls[1]!)).toContain('调用过 ping：否')
    expect(systemOf(calls[2]!)).toContain('调用过 ping：是')
  })

  it('意图识别没有选出技能时，由执行模块根据技能目录用 load_skills 加载', async () => {
    writeDocument.mockClear()
    const { model, calls } = scriptedModel([
      text('{"task": true, "complex": false, "reason": "要写文档"}'),
      call('load_skills', { skillIds: ['document'], reason: '要写 Word 文档' }),
      call('write_document', { title: '周报' }),
      text('写好了周报.docx'),
    ])
    const events: AgentEvent[] = []
    const result = await runAgent({ host, model, messages, skills: [pictureSkill, documentSkill, unusedSkill], onEvent: (event) => events.push(event) })

    // 意图识别：要求拆出步骤、选出技能（这里的模型没有给出）
    const [router, first, second] = calls
    expect(systemOf(router!)).toContain('"steps": ["第一步要做的事", "第二步要做的事"], "skills": ["技能 id"]')
    expect(toolsOf(router!)).toEqual([])
    // 执行的第一步：还没有加载技能，只有 load_skills；技能目录在系统提示中，但没有使用说明
    expect(toolsOf(first!)).toEqual(executorTools('load_skills'))
    expect(systemOf(first!)).toContain('还没有加载任何技能')
    expect(systemOf(first!)).toContain('- document（Office 文档）：新建或修改 Word 文档')
    expect(systemOf(first!)).not.toContain('用 write_document 写 Word 文档')
    // 加载之后：可以使用文档技能的工具，它的使用说明加入了系统提示
    expect(toolsOf(second!)).toEqual(executorTools('load_skills', 'write_document'))
    expect(systemOf(second!)).toContain('## Office 文档（document）\n用 write_document 写 Word 文档')

    expect(writeDocument).toHaveBeenCalledWith({ title: '周报' }, expect.anything())
    expect(result?.skills.map((skill) => skill.id)).toEqual(['document'])
    // 加载技能只是中间步骤，不作为工具调用的结果交给角色扮演阶段
    expect(result?.toolCalls.map((item) => item.toolName)).toEqual(['write_document'])
    expect(result?.summary).toBe('写好了周报.docx')
    // 界面上的进度会更新为加载后的技能
    expect(loadedOf(events)).toEqual([['document']])
  })

  it('多步骤的请求：意图识别拆出步骤、选出所有需要的技能，执行开始时一次加载，第一轮就能使用', async () => {
    writeDocument.mockClear()
    const { model, calls } = scriptedModel([
      text('{"task": true, "steps": ["读出图片中的要求", "按要求写成 Word 文档"], "skills": ["picture", "document", "not-exist"], "reason": "先看图再写文档"}'),
      call('read_picture', {}),
      call('write_document', { title: '周报' }),
      text('读出了要求，写好了周报.docx'),
    ])
    const events: AgentEvent[] = []
    const result = await runAgent({ host, model, messages, skills: [pictureSkill, documentSkill, unusedSkill], onEvent: (event) => events.push(event) })

    const first = calls[1]!
    // 两个技能都已加载（不存在的 id 被忽略），不用先调用 load_skills
    expect(toolsOf(first)).toEqual(executorTools('load_skills', 'read_picture', 'write_document'))
    expect(systemOf(first)).toContain('## 图片理解（picture）')
    expect(systemOf(first)).toContain('## Office 文档（document）')
    // 拆出的步骤写进系统提示；还没加载的技能也提示先对照每一步补齐
    expect(systemOf(first)).toContain('# 请求的步骤（意图识别拆出的，供参考）\n1. 读出图片中的要求\n2. 按要求写成 Word 文档')
    expect(systemOf(first)).toContain('开始前先对照请求的每一步检查')
    expect(systemOf(first)).toContain('每一步都要完成，不要只做第一步')

    expect(writeDocument).toHaveBeenCalledWith({ title: '周报' }, expect.anything())
    expect(result?.skills.map((skill) => skill.id)).toEqual(['picture', 'document'])
    expect(result?.toolCalls.map((item) => item.toolName)).toEqual(['read_picture', 'write_document'])
    expect(loadedOf(events)).toEqual([['picture', 'document']])
    // 执行过程中显示拆出的步骤
    expect(events.find((event) => event.type === 'routed')).toMatchObject({ decision: { steps: ['读出图片中的要求', '按要求写成 Word 文档'] } })
  })

  it('预先加载：意图识别选出的技能，加上消息中的图片、音频、划词标记需要的技能', () => {
    const skill = (id: string): Skill => ({ id, name: id, description: id, instructions: '', tools: {} })
    const skills = ['image', 'audio', 'selection', 'office', 'weather', 'tasks'].map(skill)
    const ids = (text: string, decided?: string[]) => preloadedSkills({ messages: [{ role: 'user', content: text }], skills }, { skills: decided }).map((item) => item.id)

    expect(ids('翻译一下\n\n【附音频：aud_1｜a.mp3｜0:10】', ['selection'])).toEqual(['audio', 'selection'])
    expect(ids('看看\n\n【附图：img_1】')).toEqual(['image'])
    expect(ids('翻译成英文\n\n【附文件：doc_1｜合同.docx｜2.0 KB】', ['selection'])).toEqual(['selection', 'office'])
    expect(ids('查天气并记到待办', ['weather', 'tasks', 'unknown'])).toEqual(['weather', 'tasks'])
    expect(ids('你好')).toEqual([])
  })

  it('消息中带有划词内容时预先加载文字处理', async () => {
    const selectionSkill: Skill = {
      id: 'selection',
      name: '文字处理',
      description: '处理划词选中的文字',
      instructions: '用 translate 翻译',
      tools: { translate: tool({ description: '翻译', inputSchema: z.object({}), execute: async () => ({ text: '你好' }) }) },
    }
    const { model, calls } = scriptedModel([text('{"task": true, "reason": "翻译划词内容"}'), call('translate', {}), text('翻译好了')])
    const events: AgentEvent[] = []
    await runAgent({
      host,
      model,
      messages: [{ role: 'user', content: '翻译一下\n\n【划词内容】\nhello' }],
      skills: [selectionSkill, documentSkill],
      onEvent: (event) => events.push(event),
    })
    expect(toolsOf(calls[1]!)).toEqual(executorTools('load_skills', 'translate'))
    expect(loadedOf(events)).toEqual([['selection']])
  })

  it('意图识别使用单独的小模型，执行仍然使用对话模型', async () => {
    const router = scriptedModel([text('{"task": true, "reason": "要写文档"}')])
    const main = scriptedModel([call('load_skills', { skillIds: ['document'], reason: '写文档' }), call('write_document', { title: '周报' }), text('好了')])
    const result = await runAgent({ host, model: main.model, routerModel: router.model, messages, skills: [documentSkill] })

    expect(router.calls).toHaveLength(1)
    expect(main.calls).toHaveLength(3)
    expect(toolsOf(main.calls[0]!)).toEqual(executorTools('load_skills'))
    expect(result?.summary).toBe('好了')
  })

  it('闲聊时不执行；执行模块判断不需要技能时也按普通对话处理', async () => {
    const chat = scriptedModel([text('{"task": false, "reason": "闲聊"}')])
    expect(await runAgent({ host, model: chat.model, messages: [{ role: 'user', content: '你好呀' }], skills: [documentSkill] })).toBeNull()
    expect(chat.calls).toHaveLength(1)

    const unneeded = scriptedModel([text('{"task": true, "reason": "拿不准"}'), text('不需要技能')])
    expect(await runAgent({ host, model: unneeded.model, messages: [{ role: 'user', content: '一加一等于几' }], skills: [documentSkill] })).toBeNull()
    expect(unneeded.calls).toHaveLength(2)
  })

  it('意图识别失败时交给执行模块判断，以免所有任务都被当成闲聊', async () => {
    const router = scriptedModel([new Error('模型不存在')])
    const main = scriptedModel([call('load_skills', { skillIds: ['document'], reason: '写文档' }), call('write_document', { title: '周报' }), text('好了')])
    const events: AgentEvent[] = []
    const result = await runAgent({ host, model: main.model, routerModel: router.model, messages, skills: [documentSkill], onEvent: (event) => events.push(event) })

    expect(result?.summary).toBe('好了')
    expect(events).toContainEqual({ type: 'routed', decision: { task: true, reason: '意图识别失败，交给执行模块判断' } })
  })

  it('加载不存在的技能时把错误告诉模型，模型可以改正', async () => {
    const { model, calls } = scriptedModel([
      call('load_skills', { skillIds: ['word'], reason: '要写文档' }),
      call('load_skills', { skillIds: ['document'], reason: '要写文档' }),
      text('好了'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages: [{ role: 'user', content: '写周报' }], skills: [pictureSkill, documentSkill] }, [pictureSkill])

    // 第一次加载失败的原因（以及可以加载的技能）作为工具结果交给了模型
    const toolResult = JSON.stringify(calls[1]!.prompt)
    expect(toolResult).toContain('没有这些技能：word')
    expect(toolResult).toContain('可以加载的技能：document')
    expect(result.skills.map((skill) => skill.id)).toEqual(['picture', 'document'])
  })

  it('所有技能都已加载时不提供 load_skills', async () => {
    const { model, calls } = scriptedModel([text('好了')])
    const { executeSkills } = await import('@/agent/executor')
    await executeSkills({ host, model, messages: [{ role: 'user', content: '你好' }], skills: [pictureSkill] }, [pictureSkill])
    expect(toolsOf(calls[0]!)).toEqual(executorTools('read_picture'))
    expect(systemOf(calls[0]!)).not.toContain('可以加载的技能')
  })
})

describe('用户在输入框旁指定技能', () => {
  const messages = [{ role: 'user' as const, content: '照着这张图写周报' }]
  // 交给意图识别的对话（用户消息的文字）
  const userTextOf = (options: CallOptions) => options.prompt
    .filter((message) => message.role === 'user')
    .map((message) => (message.content as { type: string, text?: string }[]).map((part) => part.text ?? '').join(''))
    .join('\n')

  it('照常意图识别，提示中说明指定的技能必须执行；结果中一定包含它，意图识别选出的其他技能也一起加载', async () => {
    writeDocument.mockClear()
    const { model, calls } = scriptedModel([
      // 意图识别漏选了指定的文档技能，只选了图片理解
      text('{"task": true, "steps": ["读出图片中的要求", "写成 Word 文档"], "skills": ["picture"], "reason": "先看图"}'),
      call('read_picture', {}),
      call('write_document', { title: '周报' }),
      text('写好了周报.docx'),
    ])
    const events: AgentEvent[] = []
    const result = await runAgent({
      host,
      model,
      messages,
      skills: [pictureSkill, documentSkill, unusedSkill],
      requestedSkills: ['document'],
      background: '# 关于用户的已知信息\n- 用户是产品经理',
      onEvent: (event) => events.push(event),
    })

    const [router, first] = calls
    expect(systemOf(router!)).toContain('最新消息后面附有「用户指定的技能」时，这些技能必须执行')
    expect(userTextOf(router!)).toContain('# 用户指定的技能\n用户在输入框旁指定了「Office 文档」（document），这些技能必须执行')
    // 指定的技能与意图识别选出的技能都已加载，拆出的步骤照常写进提示
    expect(toolsOf(first!)).toEqual(executorTools('load_skills', 'read_picture', 'write_document'))
    expect(systemOf(first!)).toContain('# 用户指定的技能\n用户在输入框旁指定了「Office 文档」，这次一定要使用')
    expect(systemOf(first!)).toContain('其他技能也可以使用')
    expect(systemOf(first!)).toContain('# 请求的步骤（意图识别拆出的，供参考）\n1. 读出图片中的要求\n2. 写成 Word 文档')
    expect(systemOf(first!)).toContain('- 用户是产品经理')
    expect(result?.toolCalls.map((item) => item.toolName)).toEqual(['read_picture', 'write_document'])

    expect(events.find((event) => event.type === 'routed')).toMatchObject({ decision: { task: true, skills: ['document', 'picture'], requested: ['document'] } })
    const trace = createTrace()
    for (const event of events) applyAgentEvent(trace, event)
    expect(trace.nodes[0]).toMatchObject({ kind: 'route', task: true, requested: ['document'], preloaded: ['图片理解', 'Office 文档'] })
  })

  it('意图识别判断为闲聊时以用户的指定为准；执行阶段没有调用工具时也保留结果，角色回复时能说明原因', async () => {
    const { model, calls } = scriptedModel([
      text('{"task": false, "reason": "闲聊"}'),
      text('消息里没有可以写成文档的内容，需要用户说明周报写什么'),
    ])
    const result = await runAgent({ host, model, messages, skills: [documentSkill], requestedSkills: ['document'] })
    expect(toolsOf(calls[1]!)).toEqual(executorTools('write_document'))
    expect(result).toMatchObject({ toolCalls: [], summary: '消息里没有可以写成文档的内容，需要用户说明周报写什么' })
  })

  it('意图识别出错时也加载指定的技能', async () => {
    const { model, calls } = scriptedModel([new Error('小模型的配置有误'), call('write_document', { title: '周报' }), text('写好了')])
    const result = await runAgent({ host, model, messages, skills: [pictureSkill, documentSkill], requestedSkills: ['document'] })
    expect(toolsOf(calls[1]!)).toContain('write_document')
    expect(result?.toolCalls.map((item) => item.toolName)).toEqual(['write_document'])
  })

  it('指定的技能不可用（被禁用）时忽略，照常意图识别', async () => {
    const { model, calls } = scriptedModel([text('{"task": false, "reason": "闲聊"}')])
    const result = await runAgent({ host, model, messages, skills: [pictureSkill], requestedSkills: ['document'] })
    expect(result).toBeNull()
    expect(userTextOf(calls[0]!)).not.toContain('用户指定的技能')
  })
})

describe('先计划，做完再验证', () => {
  const messages = [{ role: 'user' as const, content: '帮我写一份周报，写完检查一下' }]
  const plan = (first: PlanStatus, second: PlanStatus) => ({
    steps: [{ title: '写周报', status: first }, { title: '检查写好的文档', status: second }],
  })

  it('复杂任务先制定计划，每完成一步更新；计划显示在执行过程中，不作为工具结果交给角色扮演阶段', async () => {
    writeDocument.mockClear()
    const { createTrace, applyAgentEvent } = await import('@/agent/trace')
    const { buildToolLog } = await import('@/agent/compact')
    const { model, calls } = scriptedModel([
      text('{"task": true, "complex": true, "reason": "要写文档并检查"}'),
      // 第一轮：加载技能，同时制定计划
      parallel(['load_skills', { skillIds: ['document'], reason: '要写文档' }], ['update_plan', plan('in_progress', 'pending')]),
      // 第二轮：写文档，同时更新计划
      parallel(['write_document', { title: '周报' }], ['update_plan', plan('done', 'in_progress')]),
      parallel(['update_plan', plan('done', 'done')]),
      text('写好了周报.docx，检查过内容'),
    ])
    const trace = createTrace()
    const result = await runAgent({ host, model, messages, skills: [documentSkill], onEvent: (event) => applyAgentEvent(trace, event) })

    // 复杂任务：系统提示中要求先制定计划
    expect(systemOf(calls[1]!)).toContain('一定要先调用 update_plan 制定计划')
    expect(toolsOf(calls[1]!)).toEqual(executorTools('load_skills'))
    expect(writeDocument).toHaveBeenCalledWith({ title: '周报' }, expect.anything())
    // 计划显示在执行过程中；更新计划的调用显示进度
    expect(trace.plan).toEqual([{ title: '写周报', status: 'done' }, { title: '检查写好的文档', status: 'done' }])
    const planCalls = trace.nodes.flatMap((node) => (node.kind === 'step' ? node.tools.filter((tool) => tool.name === 'update_plan').map((tool) => tool.summary) : []))
    expect(planCalls).toEqual(['完成 0/2 步', '完成 1/2 步', '完成 2/2 步'])
    // 更新计划不作为工具结果交给角色扮演阶段，计划的最终状态单独附在结果上，也写入追问时参考的记录
    expect(result?.toolCalls.map((item) => item.toolName)).toEqual(['write_document'])
    expect(result?.plan).toEqual(trace.plan)
    expect(buildToolLog(result!)).toContain('执行计划（完成 2/2 步）：1. [已完成] 写周报；2. [已完成] 检查写好的文档')
  })

  it('不复杂的任务也可以制定计划但不强求；系统提示中要求做完后验证', async () => {
    const { model, calls } = scriptedModel([
      text('{"task": true, "reason": "写文档"}'),
      call('load_skills', { skillIds: ['document'], reason: '要写文档' }),
      call('write_document', { title: '周报' }),
      text('好了'),
    ])
    const result = await runAgent({ host, model, messages, skills: [documentSkill] })

    const system = systemOf(calls[1]!)
    expect(system).not.toContain('一定要先调用 update_plan')
    expect(system).toContain('开始前先调用 update_plan 列出 3～5 步的计划')
    expect(system).toContain('用 read_file 读回来，检查内容是否符合要求')
    expect(system).toContain('检查退出码与输出')
    expect(result?.plan).toBeUndefined()
  })

  it('计划的参数有误时，错误交给模型改正，不作为工具结果', async () => {
    const { model, calls } = scriptedModel([
      call('update_plan', { steps: [{ title: '写周报', status: 'started' }] }),
      call('update_plan', { steps: [{ title: '写周报', status: 'done' }] }),
      text('好了'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill])

    expect(JSON.stringify(calls[1]!.prompt)).toContain('started')
    expect(result.toolCalls).toEqual([])
    expect(result.plan).toEqual([{ title: '写周报', status: 'done' }])
  })

  it('轮数用完时，总结参考计划的最新状态', async () => {
    const { model, calls } = scriptedModel([
      parallel(['update_plan', plan('in_progress', 'pending')], ['write_document', { title: '一月' }]),
      call('write_document', { title: '二月' }),
      text('写好了两份，还没检查'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill], 2)

    // 总结的说明附在消息末尾
    const summary = lastUserText(calls[2]!)
    expect(summary).toContain('执行计划（最新状态）：\n1. [进行中] 写周报\n2. [未开始] 检查写好的文档')
    expect(summary).toContain('按执行计划说明完成了哪些步骤')
    expect(result).toMatchObject({ stepLimitReached: true, plan: [{ status: 'in_progress' }, { status: 'pending' }] })
  })
})

describe('执行中途向用户提问', () => {
  const messages = [{ role: 'user' as const, content: '帮我写一份周报' }]
  const question = { question: '周报的标题用什么？', options: ['周报', '本周工作总结'] }

  it('参数不明确时提问，用户回答后在同一次执行里继续完成', async () => {
    writeDocument.mockClear()
    const { createTrace, applyAgentEvent } = await import('@/agent/trace')
    const askUser = vi.fn<() => Promise<string>>(async () => '本周工作总结')
    const statuses: string[] = []
    const { model, calls } = scriptedModel([
      text('{"task": true, "reason": "要写文档"}'),
      call('load_skills', { skillIds: ['document'], reason: '要写文档' }),
      call('ask_user', question),
      call('write_document', { title: '本周工作总结' }),
      text('按用户选的标题写好了'),
    ])
    const trace = createTrace()
    const result = await runAgent({
      host,
      model,
      messages,
      skills: [documentSkill],
      askUser,
      setStatus: (status) => statuses.push(status),
      onEvent: (event) => applyAgentEvent(trace, event),
    })

    // 界面支持提问时提供 ask_user，提示中说明什么时候问
    expect(toolsOf(calls[1]!)).toEqual(executorTools('ask_user', 'load_skills'))
    expect(systemOf(calls[1]!)).toContain('用 ask_user 问用户')
    // 提问卡片显示问题与选项，等待时显示进度
    expect(askUser).toHaveBeenCalledWith(question)
    expect(statuses).toContain('正在等待你的回答')
    // 回答作为工具结果交给模型，同一次执行中继续完成
    expect(JSON.stringify(calls[3]!.prompt)).toContain('"answer":"本周工作总结"')
    expect(writeDocument).toHaveBeenCalledWith({ title: '本周工作总结' }, expect.anything())
    // 问答也交给角色扮演阶段，执行过程中显示问题与回答
    expect(result?.toolCalls.map((item) => item.toolName)).toEqual(['ask_user', 'write_document'])
    const asked = trace.nodes.flatMap((node) => (node.kind === 'step' ? node.tools.filter((tool) => tool.name === 'ask_user') : []))
    expect(asked.map((tool) => tool.summary)).toEqual(['问：周报的标题用什么？ → 答：本周工作总结'])
  })

  it('用户没有回答时，告诉模型不要再问，按默认做法继续或说明还缺少什么', async () => {
    const { model, calls } = scriptedModel([call('ask_user', question), text('用户没有回答，按默认标题写')])
    const { executeSkills } = await import('@/agent/executor')
    await executeSkills({ host, model, messages, skills: [documentSkill], askUser: async () => null }, [documentSkill])

    const prompt = JSON.stringify(calls[1]!.prompt)
    expect(prompt).toContain('"answered":false')
    expect(prompt).toContain('不要再问同样的问题')
  })

  it('界面不支持提问时不提供 ask_user，提示中改为说明还缺少什么', async () => {
    const { model, calls } = scriptedModel([text('还缺少周报的标题')])
    const { executeSkills } = await import('@/agent/executor')
    await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill])

    expect(toolsOf(calls[0]!)).toEqual(executorTools('write_document'))
    expect(systemOf(calls[0]!)).toContain('直接说明还缺少什么信息')
    expect(systemOf(calls[0]!)).not.toContain('ask_user')
  })
})

// 与真实的图片理解技能同一个 id：只有用户发来的图片会触发「按图片中的要求继续完成」
const imageSkill: Skill = {
  id: 'image',
  name: '图片理解',
  description: '理解用户发送的图片',
  instructions: '用 look_image 查看图片',
  tools: {
    look_image: tool({
      description: '查看图片',
      inputSchema: z.object({}),
      execute: async () => ({ display: { title: '图片解读', content: '图片中是一段文字：请帮我写一份 Word 文档，标题是「周报」' } }),
    }),
  },
}

describe('按图片中的要求继续完成', () => {
  function run(replies: Scripted[], events: AgentEvent[] = []) {
    const { model, calls } = scriptedModel(replies)
    const result = runAgent({
      host,
      model,
      messages: [{ role: 'user', content: '（发送了 1 张图片）\n\n【附图：image-1】' }],
      skills: [imageSkill, documentSkill, unusedSkill],
      onEvent: (event) => events.push(event),
    })
    return { result, calls }
  }

  it('用户发了图片时预先加载图片理解；读出图片后没有自己加载技能时，带着图片内容再判断一次，继续完成', async () => {
    writeDocument.mockClear()
    const events: AgentEvent[] = []
    const { result, calls } = run([
      text('{"task": true, "reason": "用户发了一张图片"}'),
      // 图片理解已经预先加载，第一步就可以查看图片
      call('look_image', {}),
      // 真实的模型常常读完图片就结束，不会想到图中的文字是要它完成的任务
      text('图片中是一段要求写周报的文字'),
      text('{"task": true, "reason": "图片是用户写给你的要求"}'),
      call('load_skills', { skillIds: ['document'], reason: '按图片的要求写 Word 文档' }),
      call('write_document', { title: '周报' }),
      text('已经写好了周报.docx'),
    ], events)
    const agent = await result

    expect(toolsOf(calls[1]!)).toEqual(executorTools('load_skills', 'look_image'))
    // 第二次判断看得到图片的内容，技能目录中不包括图片理解
    const imageRouter = calls[3]!
    expect(systemOf(imageRouter)).toContain('图片中的内容已经读出来了')
    expect(systemOf(imageRouter)).not.toContain('- image（')
    expect(JSON.stringify(imageRouter.prompt)).toContain('请帮我写一份 Word 文档，标题是「周报」')
    // 继续执行时：图片内容在系统提示中，图片理解仍然加载着，其余的技能由执行模块加载
    expect(systemOf(calls[4]!)).toContain('# 用户写在图片中的要求')
    expect(toolsOf(calls[4]!)).toEqual(executorTools('load_skills', 'look_image'))
    expect(toolsOf(calls[5]!)).toEqual(executorTools('load_skills', 'look_image', 'write_document'))

    expect(writeDocument).toHaveBeenCalledWith({ title: '周报' }, expect.anything())
    expect(agent?.skills.map((skill) => skill.id)).toEqual(['image', 'document'])
    expect(agent?.toolCalls.map((item) => item.toolName)).toEqual(['look_image', 'write_document'])
    expect(agent?.displays.map((item) => item.title)).toEqual(['图片解读'])
    expect(agent?.summary).toBe('图片中是一段要求写周报的文字\n\n已经写好了周报.docx')
    expect(loadedOf(events)).toEqual([['image'], ['image'], ['image', 'document']])
  })

  it('只是想看懂图片时，到此为止', async () => {
    const { result, calls } = run([
      text('{"task": true, "reason": "用户发了一张图片"}'),
      call('look_image', {}),
      text('图片中是一段文字'),
      text('{"task": false, "reason": "用户只是想看懂图片"}'),
    ])
    const agent = await result
    expect(calls).toHaveLength(4)
    expect(agent?.skills.map((skill) => skill.id)).toEqual(['image'])
    expect(agent?.toolCalls.map((item) => item.toolName)).toEqual(['look_image'])
  })

  it('模型已经自己加载了需要的技能时，不再判断', async () => {
    writeDocument.mockClear()
    const { result, calls } = run([
      text('{"task": true, "reason": "用户发了一张图片"}'),
      call('look_image', {}),
      call('load_skills', { skillIds: ['document'], reason: '图片里要求写 Word 文档' }),
      call('write_document', { title: '周报' }),
      text('已经写好了周报.docx'),
    ])
    const agent = await result
    expect(calls).toHaveLength(5)
    expect(writeDocument).toHaveBeenCalledTimes(1)
    expect(agent?.skills.map((skill) => skill.id)).toEqual(['image', 'document'])
  })
})

describe('流式执行', () => {
  const messages = [{ role: 'user' as const, content: '写一份很长的周报' }]

  it('显示编写较长参数的进度', async () => {
    const statuses: string[] = []
    const { model } = scriptedModel([call('write_document', { title: '周'.repeat(300) }), text('好了')])
    const { executeSkills } = await import('@/agent/executor')
    await executeSkills({ host, model, messages, skills: [documentSkill], setStatus: (status) => statuses.push(status) }, [documentSkill])
    expect(statuses).toContainEqual(expect.stringMatching(/^正在使用技能：Office 文档（正在编写，已写 3\d\d 字）$/))
    // 工具执行完，开始下一步时恢复为技能名称
    expect(statuses.at(-1)).toBe('正在使用技能：Office 文档')
  })

  it('输出超过长度上限、工具调用没写完时，提醒精简后重试', async () => {
    writeDocument.mockClear()
    const { model, calls } = scriptedModel([
      call('load_skills', { skillIds: ['document'], reason: '要写文档' }),
      truncated('write_document', '{"title": "很长很长'),
      call('write_document', { title: '周报' }),
      text('好了'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [pictureSkill, documentSkill] }, [pictureSkill])

    expect(systemOf(calls[1]!)).not.toContain('输出被截断')
    // 重试时带着之前的步骤（已经加载的技能仍然可用），并提醒精简
    const retry = calls[2]!
    expect(systemOf(retry)).toContain('# 注意：上一次的输出被截断了')
    expect(toolsOf(retry)).toEqual(executorTools('read_picture', 'write_document'))
    expect(JSON.stringify(retry.prompt)).toContain('load_skills')
    expect(writeDocument).toHaveBeenCalledWith({ title: '周报' }, expect.anything())
    expect(result.error).toBeUndefined()
    expect(result.summary).toBe('好了')
  })

  it('重试后仍然超过长度上限时说明原因', async () => {
    const { model, calls } = scriptedModel([
      truncated('write_document', '{"title": "很长'),
      truncated('write_document', '{"title": "还是很长'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill])
    expect(calls).toHaveLength(2)
    expect(result.error).toContain('长度上限')
  })

  it('按顺序发出执行过程的事件，可以还原出每一轮的工具调用', async () => {
    const { createTrace, applyAgentEvent, traceStats } = await import('@/agent/trace')
    const { model } = scriptedModel([
      text('{"task": true, "reason": "要按图片做"}'),
      call('load_skills', { skillIds: ['picture'], reason: '要读图片' }),
      call('read_picture', {}),
      call('load_skills', { skillIds: ['document'], reason: '图片里要求写 Word 文档' }),
      call('write_document', { title: '周报' }),
      text('写好了'),
    ])
    const trace = createTrace()
    await runAgent({
      host,
      model,
      messages: [{ role: 'user', content: '照图片做' }],
      skills: [pictureSkill, documentSkill],
      onEvent: (event) => applyAgentEvent(trace, event),
    })

    expect(trace.nodes.map((node) => node.kind)).toEqual(['route', 'step', 'step', 'step', 'step', 'step'])
    const [route, ...steps] = trace.nodes
    expect(route).toMatchObject({ kind: 'route', status: 'done', task: true, reason: '要按图片做' })
    expect(steps.map((step) => step.kind === 'step' && step.tools.map((tool) => [tool.name, tool.status]))).toEqual([
      [['load_skills', 'done']],
      [['read_picture', 'done']],
      [['load_skills', 'done']],
      [['write_document', 'done']],
      [],
    ])
    expect(steps.map((step) => step.kind === 'step' && step.finishReason)).toEqual(['tool-calls', 'tool-calls', 'tool-calls', 'tool-calls', 'stop'])
    const write = steps[3]!.kind === 'step' ? steps[3]!.tools[0]! : undefined
    expect(write?.summary).toBe('title: 周报')
    expect(write?.output).toContain('周报.docx')
    expect(traceStats(trace)).toMatchObject({ rounds: 5, toolCalls: 4, failed: 0 })
  })

  it('轮数用完时再进行一轮总结：带着之前的消息与工具定义，但不让调用工具，说明附在消息末尾', async () => {
    writeDocument.mockClear()
    const { createTrace, applyAgentEvent } = await import('@/agent/trace')
    const { model, calls } = scriptedModel([
      call('write_document', { title: '一月' }),
      call('write_document', { title: '二月' }),
      text('写好了一月和二月的周报，三月的还没写'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const trace = createTrace()
    const result = await executeSkills(
      { host, model, messages, skills: [documentSkill], onEvent: (event) => applyAgentEvent(trace, event) },
      [documentSkill],
      2,
    )

    expect(writeDocument).toHaveBeenCalledTimes(2)
    // 系统提示中说明了这次的轮数
    expect(systemOf(calls[0]!)).toContain('这次最多可以进行 2 轮工具调用')
    // 工具定义与系统提示不变（提示词缓存仍然可以命中），用 toolChoice 禁止调用
    const summary = calls[2]!
    expect(toolsOf(summary)).toEqual(executorTools('write_document'))
    expect(summary.toolChoice).toEqual({ type: 'none' })
    expect(calls[1]!.toolChoice).toEqual({ type: 'auto' })
    expect(systemOf(summary)).toBe(systemOf(calls[1]!))
    // 带着之前的全部消息（工具调用与结果），末尾说明要总结
    const dialog = JSON.stringify(summary.prompt)
    expect(dialog).toContain('写一份很长的周报')
    expect(dialog).toContain('二月.docx')
    expect(lastUserText(summary)).toContain('工具调用轮数已经用完了')
    // 之前的轮次没有这条说明
    expect(JSON.stringify(calls[1]!.prompt)).not.toContain('工具调用轮数已经用完了')
    expect(result).toMatchObject({ summary: '写好了一月和二月的周报，三月的还没写', stepLimitReached: true })
    expect(result.toolCalls).toHaveLength(2)
    // 执行过程中显示为「总结」，不算作一轮工具调用
    expect(trace.nodes.map((node) => node.kind === 'step' && (node.summary ? 'summary' : node.finishReason))).toEqual(['tool-calls', 'tool-calls', 'summary'])
  })

  it('复杂的任务允许更多轮的工具调用', async () => {
    writeDocument.mockClear()
    const { COMPLEX_MAX_STEPS, DEFAULT_MAX_STEPS } = await import('@/agent/executor')
    // 比一般任务的上限多
    const rounds = DEFAULT_MAX_STEPS + 5
    const { model, calls } = scriptedModel([
      text('{"task": true, "complex": true, "reason": "要写很多份文档"}'),
      call('load_skills', { skillIds: ['document'], reason: '要写文档' }),
      ...Array.from({ length: rounds }, (_, i) => call('write_document', { title: `第 ${i + 1} 份` })),
      text(`写好了 ${rounds} 份`),
    ])
    const result = await runAgent({ host, model, messages, skills: [documentSkill] })

    expect(systemOf(calls[1]!)).toContain(`这次最多可以进行 ${COMPLEX_MAX_STEPS} 轮工具调用`)
    expect(writeDocument).toHaveBeenCalledTimes(rounds)
    expect(result).toMatchObject({ summary: `写好了 ${rounds} 份` })
    expect(result?.stepLimitReached).toBeUndefined()
  })

  it('上下文超过预算时精简较早的工具结果，最近两轮保持原样', async () => {
    const { CONTEXT_BUDGET } = await import('@/agent/compact')
    // 每个结果约为预算的 40%：两轮的结果不超过预算，三轮的超过
    const big = 'x'.repeat(Math.ceil(CONTEXT_BUDGET * 0.4))
    const bigSkill: Skill = {
      id: 'big',
      name: '大文件',
      description: '读取很大的文件',
      instructions: '用 read_big 读取',
      tools: { read_big: tool({ description: '读取', inputSchema: z.object({ part: z.number() }), execute: async () => ({ path: 'D:\\big.txt', content: big }) }) },
    }
    const { model, calls } = scriptedModel([call('read_big', { part: 1 }), call('read_big', { part: 2 }), call('read_big', { part: 3 }), text('读完了')])
    const { executeSkills } = await import('@/agent/executor')
    await executeSkills({ host, model, messages, skills: [bigSkill] }, [bigSkill])

    const count = (options: CallOptions, value: string) => JSON.stringify(options.prompt).split(value).length - 1
    // 只有两轮的结果时，都在保护范围内，保持原样
    expect(count(calls[2]!, big)).toBe(2)
    expect(count(calls[2]!, '上下文太长已省略')).toBe(0)
    // 第三轮之后：第一轮的结果被精简，保留了路径
    expect(count(calls[3]!, big)).toBe(2)
    expect(count(calls[3]!, '上下文太长已省略')).toBe(1)
    expect(count(calls[3]!, 'D:\\\\big.txt')).toBe(3)
  })

  it('Anthropic 的模型收到 toolChoice none 时会去掉工具定义：只在消息末尾说明，调用了也不会执行', async () => {
    writeDocument.mockClear()
    const { model, calls } = scriptedModel([
      call('write_document', { title: '一月' }),
      reply([
        { type: 'text', text: '写好了一月的周报' },
        { type: 'tool-call', toolCallId: 'call-again', toolName: 'write_document', input: '{"title":"二月"}' },
      ], 'tool-calls'),
    ], 'anthropic.messages')
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill], 1)

    expect(calls).toHaveLength(2)
    expect(calls[1]!.toolChoice).toEqual({ type: 'auto' })
    expect(toolsOf(calls[1]!)).toEqual(executorTools('write_document'))
    expect(lastUserText(calls[1]!)).toContain('工具调用轮数已经用完了')
    expect(writeDocument).toHaveBeenCalledTimes(1)
    // 被拒绝执行的调用不作为工具调用的结果
    expect(result).toMatchObject({ summary: '写好了一月的周报', stepLimitReached: true })
    expect(result.toolCalls).toHaveLength(1)
  })
})

describe('拒绝时说明要怎么做', () => {
  const messages = [{ role: 'user' as const, content: '把 a.txt 和 b.txt 改一下' }]
  const guardedWrite = vi.fn<(input: { path: string }, context: SkillContext) => Promise<unknown>>()
  const guardedSkill: Skill = {
    id: 'guarded',
    name: '写文件',
    description: '写文件前请求授权',
    instructions: '用 guarded_write 写文件',
    tools: {
      guarded_write: tool({
        description: '写文件',
        inputSchema: z.object({ path: z.string() }),
        execute: async (input, options) => guardedWrite(input, getSkillContext(options)),
      }),
    },
  }
  guardedWrite.mockImplementation(async ({ path }, context) => {
    const allowed = await context.requestPermission?.({ kind: 'files-write', title: `覆盖「${path}」`, reason: '测试' }) ?? false
    return allowed ? { written: true, path } : { written: false, message: '用户拒绝了这次文件操作，文件没有改动' }
  })

  it('说明附在被拒绝的那次调用的结果中交给模型；技能只看到是否允许', async () => {
    const { model, calls } = scriptedModel([
      parallel(['guarded_write', { path: 'a.txt' }], ['guarded_write', { path: 'b.txt' }]),
      text('b.txt 改好了；a.txt 按你说的没有覆盖'),
    ])
    const requestPermission = vi.fn<(request: PermissionRequest) => Promise<PermissionReply>>(async (request) => (request.title.includes('a.txt') ? { allowed: false, feedback: '别覆盖，另存一份' } : { allowed: true }))
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [guardedSkill], requestPermission }, [guardedSkill])

    expect(requestPermission).toHaveBeenCalledTimes(2)
    const [denied, allowed] = result.toolCalls
    expect(denied!.output).toMatchObject({ written: false, userFeedback: '别覆盖，另存一份' })
    expect(allowed!.output).toEqual({ written: true, path: 'b.txt' })
    const prompt = JSON.stringify(calls[1]!.prompt)
    expect(prompt).toContain('别覆盖，另存一份')
    expect(prompt).toContain('不要原样重试被拒绝的操作')
  })

  it('宿主只回答是否允许时照常使用', async () => {
    const { model } = scriptedModel([call('guarded_write', { path: 'a.txt' }), text('好了')])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [guardedSkill], requestPermission: async () => true }, [guardedSkill])
    expect(result.toolCalls[0]!.output).toEqual({ written: true, path: 'a.txt' })
  })
})

describe('原地打转', () => {
  const messages = [{ role: 'user' as const, content: '写一月的周报' }]

  it('用相同的参数连续第 3 次调用时不执行，提醒模型换一种做法', async () => {
    writeDocument.mockClear()
    const { model, calls } = scriptedModel([
      call('write_document', { title: '一月' }),
      call('write_document', { title: '一月' }),
      call('write_document', { title: '一月' }),
      text('一月的周报已经写好了'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill])

    expect(writeDocument).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(calls[3]!.prompt)).toContain('已经连续 2 次用完全相同的参数调用 write_document')
    // 没有执行的调用不作为工具调用的结果
    expect(result.toolCalls).toHaveLength(2)
    expect(result).toMatchObject({ summary: '一月的周报已经写好了' })
    expect(result.stoppedForLoop).toBeUndefined()
  })

  it('提醒后仍然重复时停止执行工具，进行一轮总结', async () => {
    writeDocument.mockClear()
    const { model, calls } = scriptedModel([
      ...Array.from({ length: 4 }, () => call('write_document', { title: '一月' })),
      text('一月的周报写好了，但一直在重复保存'),
    ])
    const trace = createTrace()
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill], onEvent: (event) => applyAgentEvent(trace, event) }, [documentSkill])

    expect(writeDocument).toHaveBeenCalledTimes(2)
    expect(calls).toHaveLength(5)
    const summary = calls[4]!
    expect(summary.toolChoice).toEqual({ type: 'none' })
    expect(lastUserText(summary)).toContain('反复调用同一个工具')
    expect(result).toMatchObject({ summary: '一月的周报写好了，但一直在重复保存', stoppedForLoop: true })
    expect(result.stepLimitReached).toBeUndefined()
    expect(trace.nodes.at(-1)).toMatchObject({ kind: 'step', summary: true, stopReason: 'loop' })
  })
})

describe('执行中补充消息', () => {
  const messages = [{ role: 'user' as const, content: '写一月的周报' }]

  it('开始前就有的补充消息合并进最后一条用户消息；系统提示说明以补充的要求为准', async () => {
    const inbox = new UserInbox()
    inbox.push({ id: 's1', text: '标题用英文' })
    const { model, calls } = scriptedModel([call('write_document', { title: 'January' }), text('写好了')])
    const events: AgentEvent[] = []
    const { executeSkills } = await import('@/agent/executor')
    await executeSkills({ host, model, messages, skills: [documentSkill], userInput: inbox, onEvent: (event) => events.push(event) }, [documentSkill])

    const first = calls[0]!
    // 部分服务商要求用户与模型的消息交替出现：合并进去，而不是再加一条用户消息
    expect(first.prompt.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(lastUserText(first)).toContain(`写一月的周报\n\n${buildUserInputMessage(['标题用英文'])}`)
    expect(systemOf(first)).toContain(`以「${USER_INPUT_HEADER}」开头`)
    expect(events).toContainEqual({ type: 'user-input', inputs: [{ id: 's1', text: '标题用英文' }] })
    expect(inbox.size).toBe(0)
  })

  it('界面不支持补充消息时，系统提示中没有相应的说明', async () => {
    const { model, calls } = scriptedModel([text('好的')])
    const { executeSkills } = await import('@/agent/executor')
    await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill])
    expect(systemOf(calls[0]!)).not.toContain(USER_INPUT_HEADER)
  })

  it('执行工具时补充的消息，在这一轮结束后追加到消息末尾，带着之前的轮次接着做', async () => {
    const inbox = new UserInbox()
    writeDocument.mockClear()
    writeDocument.mockImplementationOnce(async ({ title }) => {
      inbox.push({ id: 's1', text: '再写一份二月的' })
      return { saved: `${title}.docx` }
    })
    const { model, calls } = scriptedModel([
      call('write_document', { title: '一月' }),
      call('write_document', { title: '二月' }),
      text('一月和二月的周报都写好了'),
    ])
    const events: AgentEvent[] = []
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill], userInput: inbox, onEvent: (event) => events.push(event) }, [documentSkill])

    expect(calls).toHaveLength(3)
    const second = calls[1]!
    expect(lastUserText(second)).toBe(buildUserInputMessage(['再写一份二月的']))
    // 之前的轮次（工具调用与结果）还在
    expect(JSON.stringify(second.prompt)).toContain('一月.docx')
    expect(writeDocument).toHaveBeenCalledTimes(2)
    expect(result.toolCalls.map((item) => item.input)).toEqual([{ title: '一月' }, { title: '二月' }])
    expect(result.summary).toBe('一月和二月的周报都写好了')
    expect(events.filter((event) => event.type === 'user-input')).toHaveLength(1)
  })

  it('模型已经写完总结时才补充的消息，也带着总结接着做', async () => {
    const inbox = new UserInbox()
    const { model, calls } = scriptedModel([
      call('write_document', { title: '一月' }),
      text('一月的周报写好了'),
      call('write_document', { title: 'January' }),
      text('改成英文标题另存了一份'),
    ])
    let started = 0
    const onEvent = (event: AgentEvent) => {
      // 第二轮（写总结的那一轮）开始时补充
      if (event.type === 'step-start' && ++started === 2) inbox.push({ id: 's1', text: '标题用英文' })
    }
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill], userInput: inbox, onEvent }, [documentSkill])

    expect(calls).toHaveLength(4)
    const third = calls[2]!
    expect(lastUserText(third)).toBe(buildUserInputMessage(['标题用英文']))
    expect(JSON.stringify(third.prompt)).toContain('一月的周报写好了')
    expect(result.summary).toBe('改成英文标题另存了一份')
  })

  it('轮数用完、正在总结时不再接收补充的消息，留给下一轮对话', async () => {
    const inbox = new UserInbox()
    const { model, calls } = scriptedModel([call('write_document', { title: '一月' }), text('写好了一月的，轮数用完了')])
    const onEvent = (event: AgentEvent) => {
      if (event.type === 'step-start' && event.summary) inbox.push({ id: 's1', text: '还有二月的' })
    }
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill], userInput: inbox, onEvent }, [documentSkill], 1)

    expect(calls).toHaveLength(2)
    expect(result).toMatchObject({ summary: '写好了一月的，轮数用完了', stepLimitReached: true })
    expect(inbox.take()).toEqual([{ id: 's1', text: '还有二月的' }])
  })
})

describe('出错重试', () => {
  const messages = [{ role: 'user' as const, content: '写一月和二月的周报' }]
  const apiError = (statusCode: number, message: string, headers?: Record<string, string>) =>
    new APICallError({ message, url: 'https://api.example.com/v1/chat/completions', requestBodyValues: {}, statusCode, responseHeaders: headers })

  it('服务商限流时按要求等待后重试，接着之前完成的轮次做', async () => {
    writeDocument.mockClear()
    vi.mocked(sleep).mockClear()
    const { model, calls } = scriptedModel([
      call('write_document', { title: '一月' }),
      apiError(429, 'Too Many Requests', { 'retry-after': '3' }),
      call('write_document', { title: '二月' }),
      text('写好了两份'),
    ])
    const events: AgentEvent[] = []
    const statuses: string[] = []
    const trace = createTrace()
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({
      host,
      model,
      messages,
      skills: [documentSkill],
      setStatus: (status) => statuses.push(status),
      onEvent: (event) => {
        events.push(event)
        applyAgentEvent(trace, event)
      },
    }, [documentSkill])

    // 完成了的轮次不重做：重试时带着第一轮的调用与结果
    expect(writeDocument.mock.calls.map(([input]) => input.title)).toEqual(['一月', '二月'])
    expect(calls).toHaveLength(4)
    expect(JSON.stringify(calls[2]!.prompt)).toContain('一月.docx')
    expect(sleep).toHaveBeenCalledWith(3000, undefined)
    expect(events).toContainEqual({ type: 'retry', attempt: 1, delayMs: 3000, reason: '服务商限流', error: 'Too Many Requests' })
    expect(statuses).toContain('正在使用技能：Office 文档（服务商限流，3 秒后重试）')
    expect(result.error).toBeUndefined()
    expect(result.summary).toBe('写好了两份')
    expect(result.toolCalls).toHaveLength(2)
    // 执行过程中，重试的一轮显示为一轮，注明重试了几次
    const steps = trace.nodes.filter((node) => node.kind === 'step')
    expect(steps.map((step) => [step.finishReason, step.retries])).toEqual([['tool-calls', undefined], ['tool-calls', 1], ['stop', undefined]])
    expect(steps[1]).toMatchObject({ retryReason: '服务商限流' })
    expect(steps[1]!.retryAt).toBeUndefined()
  })

  it('一轮中途连接中断时，已经执行的工具不再重复执行', async () => {
    writeDocument.mockClear()
    const { model, calls } = scriptedModel([
      broken(call('write_document', { title: '一月' }), new TypeError('terminated')),
      call('write_document', { title: '二月' }),
      text('写好了两份'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill])

    expect(writeDocument.mock.calls.map(([input]) => input.title)).toEqual(['一月', '二月'])
    // 中断的那一轮中执行完的调用与结果补进了历史
    const retry = calls[1]!.prompt
    expect(retry.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(JSON.stringify(retry)).toContain('一月.docx')
    expect(result.error).toBeUndefined()
    expect(result.summary).toBe('写好了两份')
    expect(result.toolCalls.map((item) => item.output)).toEqual([{ saved: '一月.docx' }, { saved: '二月.docx' }])
  })

  it('上下文超过模型的上限时，精简较早的工具结果后重试，只保留最近一轮的结果', async () => {
    vi.mocked(sleep).mockClear()
    const big = 'x'.repeat(30_000)
    const bigSkill: Skill = {
      id: 'big',
      name: '大文件',
      description: '读取很大的文件',
      instructions: '用 read_big 读取',
      tools: { read_big: tool({ description: '读取', inputSchema: z.object({ part: z.number() }), execute: async () => ({ path: 'D:\\big.txt', content: big }) }) },
    }
    const { model, calls } = scriptedModel([
      call('read_big', { part: 1 }),
      call('read_big', { part: 2 }),
      call('read_big', { part: 3 }),
      apiError(400, 'prompt is too long: 210000 tokens > 200000 maximum'),
      text('读完了'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [bigSkill] }, [bigSkill])

    const count = (options: CallOptions, value: string) => JSON.stringify(options.prompt).split(value).length - 1
    expect(count(calls[3]!, big)).toBe(3)
    expect(count(calls[4]!, big)).toBe(1)
    expect(count(calls[4]!, '上下文太长已省略')).toBe(2)
    expect(sleep).not.toHaveBeenCalled()
    expect(result).toMatchObject({ summary: '读完了' })
    expect(result.error).toBeUndefined()
  })

  it('重试几次仍然失败时说明原因', async () => {
    const { model, calls } = scriptedModel(Array.from({ length: 5 }, () => apiError(503, 'Service Unavailable')))
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill])
    expect(calls).toHaveLength(5)
    expect(result.error).toBe('Service Unavailable（重试了 4 次仍然失败）')
  })

  it('认证失败等重试也没用的错误直接报告', async () => {
    vi.mocked(sleep).mockClear()
    const { model, calls } = scriptedModel([new Error('401 Unauthorized')])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [documentSkill] }, [documentSkill])
    expect(calls).toHaveLength(1)
    expect(sleep).not.toHaveBeenCalled()
    expect(result.error).toBe('401 Unauthorized')
  })

  it('等待重试时被中断，就停止执行', async () => {
    const controller = new AbortController()
    vi.mocked(sleep).mockImplementationOnce(async () => {
      controller.abort(new Error('用户中断'))
      throw new Error('用户中断')
    })
    const { model, calls } = scriptedModel([apiError(429, 'Too Many Requests'), text('不应该到这里')])
    const { executeSkills } = await import('@/agent/executor')
    await expect(executeSkills({ host, model, messages, skills: [documentSkill], abortSignal: controller.signal }, [documentSkill])).rejects.toThrow('用户中断')
    expect(calls).toHaveLength(1)
  })
})

describe('工具结果的长度上限', () => {
  const messages = [{ role: 'user' as const, content: '看看这个日志' }]
  const log = Array.from({ length: 100_000 }, (_, i) => String(i % 10)).join('')
  const logSkill: Skill = {
    id: 'log',
    name: '日志',
    description: '读取日志',
    instructions: '用 read_log 读取',
    tools: { read_log: tool({ description: '读取', inputSchema: z.object({}), execute: async () => ({ path: 'D:\\app.log', content: log }) }) },
  }

  it('太长时先只给模型看开头，模型可以用 read_tool_output 分段读取后面的内容；执行记录中仍是完整的结果', async () => {
    const { model, calls } = scriptedModel([
      call('read_log', {}),
      call('read_tool_output', { id: 'out-1', field: 'content', offset: 90_000, maxChars: 10_000 }),
      text('日志末尾没有报错'),
    ])
    const { executeSkills } = await import('@/agent/executor')
    const result = await executeSkills({ host, model, messages, skills: [logSkill] }, [logSkill])

    // 还没有被截短的结果时不提供 read_tool_output
    expect(toolsOf(calls[0]!)).toEqual(executorTools('read_log'))
    expect(toolsOf(calls[1]!)).toEqual(executorTools('read_log', 'read_tool_output'))
    const first = JSON.stringify(calls[1]!.prompt)
    expect(first.length).toBeLessThan(60_000)
    expect(first).toContain('D:\\\\app.log')
    expect(first).toContain('这段共 100000 字')
    expect(first).toContain('id「out-1」，field「content」')
    // 读出的内容交给了模型
    expect(JSON.stringify(calls[2]!.prompt)).toContain(log.slice(90_000))
    // 交给角色回复的执行记录不含读取的步骤，结果是完整的
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls[0]!.output).toEqual({ path: 'D:\\app.log', content: log })
    expect(result.summary).toBe('日志末尾没有报错')
  })
})
