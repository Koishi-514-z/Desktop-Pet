import type { EvalCase, EvalReport } from '../types'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { builtinSkills } from '@/agent/skills'
import { EVAL_CASES } from '../cases'
import { EVAL_FOLDERS, filterCases, runCase, setupEvalEnvironment, stubSkills } from '../harness'
import { buildReport, compareReports, findPreviousReport, formatReport, saveReport, summarize } from '../report'

// 模型调用的参数与结果的类型（@ai-sdk/provider 不是项目的直接依赖，从模拟模型上取）
type CallOptions = Parameters<MockLanguageModelV3['doGenerate']>[0]
type GenerateResult = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>
type StreamPart = Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer T> ? T : never

const usage = {
  inputTokens: { total: 1000, noCache: 400, cacheRead: 600, cacheWrite: 0 },
  outputTokens: { total: 50, text: 50, reasoning: 0 },
}

const textOf = (message: CallOptions['prompt'][number]) =>
  typeof message.content === 'string' ? message.content : message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')

/**
 * 模拟的模型：消息中提到天气时是任务——意图识别选出天气技能，执行时先调用 get_weather，拿到结果后总结；其余是闲聊
 */
function weatherModel() {
  const respond = (options: CallOptions): GenerateResult => {
    const system = options.prompt.find((message) => message.role === 'system')?.content ?? ''
    const latest = textOf(options.prompt.filter((message) => message.role === 'user').at(-1)!)
    const finish = (unified: 'stop' | 'tool-calls') => ({ finishReason: { unified, raw: unified }, usage, warnings: [] })
    if (system.includes('意图识别器')) {
      const asked = latest.split('# 用户的最新消息').pop() ?? ''
      const decision = asked.includes('天气') ? { task: true, skills: ['weather'], reason: '查天气' } : { task: false, reason: '闲聊' }
      return { content: [{ type: 'text', text: JSON.stringify(decision) }], ...finish('stop') }
    }
    if (!options.prompt.some((message) => message.role === 'tool')) {
      return { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'get_weather', input: JSON.stringify({ city: '杭州' }) }], ...finish('tool-calls') }
    }
    return { content: [{ type: 'text', text: '杭州明天小雨。' }], ...finish('stop') }
  }
  return new MockLanguageModelV3({
    doGenerate: async (options) => respond(options),
    doStream: async (options) => {
      const result = respond(options)
      const parts: StreamPart[] = [{ type: 'stream-start', warnings: [] }]
      for (const item of result.content) {
        if (item.type === 'text') parts.push({ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: item.text }, { type: 'text-end', id: 't' })
        if (item.type === 'tool-call') parts.push(item)
      }
      parts.push({ type: 'finish', finishReason: result.finishReason, usage: result.usage })
      return { stream: simulateReadableStream({ chunks: parts }) }
    },
  })
}

const weatherCase: EvalCase = { id: 'weather', tags: ['weather'], input: '明天杭州天气怎么样？', expect: { task: true, skills: ['weather'], tools: ['get_weather'] } }

beforeEach(() => {
  localStorage.clear()
  setupEvalEnvironment()
  // 用到的 store 在组件外创建时 Vue 会给出提示，这里不关心
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('评测环境', () => {
  it('授权了几个常用文件夹，知识库中有文档：技能的说明与描述据此生成', () => {
    const skills = stubSkills(builtinSkills)
    const files = skills.find((skill) => skill.id === 'files')!
    const instructions = typeof files.instructions === 'function' ? files.instructions({ messages: [] }) : files.instructions
    expect(instructions).toContain(EVAL_FOLDERS[0]!.path)
    expect(skills.find((skill) => skill.id === 'knowledge')!.description).toContain('《员工手册.pdf》')
  })

  it('工具换成模拟的：说明与参数不变，执行时返回模拟结果；用例可以覆盖；纯计算的工具照常执行', async () => {
    const original = builtinSkills.find((skill) => skill.id === 'weather')!.tools.get_weather!
    const [weather] = stubSkills(builtinSkills.filter((skill) => skill.id === 'weather'))
    const stub = weather!.tools.get_weather!
    expect(stub.description).toBe(original.description)
    expect(stub.inputSchema).toBe(original.inputSchema)
    const options = { toolCallId: 'call', messages: [] }
    await expect(stub.execute!({ city: '杭州' }, options)).resolves.toMatchObject({ city: '杭州' })

    const [overridden] = stubSkills(builtinSkills.filter((skill) => skill.id === 'weather'), { get_weather: { city: '拉萨', note: '覆盖的结果' } })
    await expect(overridden!.tools.get_weather!.execute!({ city: '杭州' }, options)).resolves.toEqual({ city: '拉萨', note: '覆盖的结果' })

    const datetime = builtinSkills.find((skill) => skill.id === 'datetime')!
    expect(stubSkills([datetime])[0]!.tools.shift_date).toBe(datetime.tools.shift_date)
  })

  it('多个技能共用的工具（read_file）仍然是同一个对象', () => {
    const skills = stubSkills(builtinSkills)
    const files = skills.find((skill) => skill.id === 'files')!
    const office = skills.find((skill) => skill.id === 'office')!
    expect(office.tools.read_file).toBe(files.tools.read_file)
  })

  it('用例名唯一，可以按名字或标签筛选', () => {
    const ids = EVAL_CASES.map((testCase) => testCase.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(filterCases(EVAL_CASES, 'weather').every((testCase) => testCase.id.includes('weather') || testCase.tags.includes('weather'))).toBe(true)
    expect(filterCases(EVAL_CASES, 'chat-joke,apps').map((testCase) => testCase.id)).toEqual(['chat-joke', 'apps-open', 'apps-split', 'apps-minimize'])
  })

  it('用例期望中的技能与工具都存在', () => {
    const skillIds = new Set(builtinSkills.map((skill) => skill.id))
    const toolNames = new Set([...builtinSkills.flatMap((skill) => Object.keys(skill.tools)), 'ask_user', 'update_plan', 'load_skills'])
    const unknown = EVAL_CASES.flatMap((testCase) => [
      ...(testCase.expect.skills ?? []).flatMap((group) => group.split('|')).filter((name) => !skillIds.has(name)).map((name) => `${testCase.id}：没有技能 ${name}`),
      ...[...testCase.expect.tools ?? [], ...testCase.expect.notTools ?? [], ...Object.keys(testCase.stubs ?? {})]
        .flatMap((group) => group.split('|'))
        .filter((name) => !toolNames.has(name))
        .map((name) => `${testCase.id}：没有工具 ${name}`),
    ])
    expect(unknown).toEqual([])
  })
})

describe('跑一条用例', () => {
  it('完整模式：判断为任务，预先加载技能，调用工具；记下轮数与用量', async () => {
    const result = await runCase(weatherCase, { mode: 'full', model: weatherModel() })
    expect(result).toMatchObject({ pass: true, failures: [], task: true, skills: ['weather'], preloaded: ['weather'], tools: ['get_weather'], rounds: 2 })
    // 意图识别一次，工具执行两轮
    expect(result.usage).toEqual({ calls: 3, inputTokens: 3000, cachedInputTokens: 1800, outputTokens: 150 })
  })

  it('意图识别可以用单独的模型', async () => {
    const router = weatherModel()
    const model = weatherModel()
    await runCase(weatherCase, { mode: 'full', model, routerModel: router })
    expect(router.doGenerateCalls).toHaveLength(1)
    expect(model.doGenerateCalls).toHaveLength(0)
    expect(model.doStreamCalls).toHaveLength(2)
  })

  it('没有达到期望时给出原因：没有调用的工具、不该调用的工具、自定义检查', async () => {
    const result = await runCase({
      ...weatherCase,
      expect: { task: true, skills: ['weather|tasks'], tools: ['get_weather', 'create_task'], notTools: ['get_weather'], maxRounds: 1 },
      check: (observation) => (observation.calls[0]?.input.city === '北京' ? undefined : '查的不是北京'),
    }, { mode: 'full', model: weatherModel() })
    expect(result.pass).toBe(false)
    expect(result.failures.map((failure) => failure.message)).toEqual([
      '没有调用：create_task（调用了：get_weather）',
      '不应该调用：get_weather',
      '用了 2 轮，超过了 1 轮',
      '查的不是北京',
    ])
  })

  it('闲聊与任务判断错误时不通过', async () => {
    const chat = await runCase({ id: 'chat', tags: ['chat'], input: '你好呀', expect: { task: false } }, { mode: 'full', model: weatherModel() })
    expect(chat).toMatchObject({ pass: true, task: false, tools: [] })

    const misjudged = await runCase({ id: 'chat-weather', tags: ['chat'], input: '我喜欢天气晴朗的日子', expect: { task: false } }, { mode: 'full', model: weatherModel() })
    expect(misjudged.failures).toEqual([{ kind: 'intent', message: '应该是闲聊，判断成了任务' }])
  })

  it('只测意图识别：每条只调用一次模型，不执行工具', async () => {
    const result = await runCase(weatherCase, { mode: 'route', model: weatherModel() })
    expect(result).toMatchObject({ pass: true, task: true, preloaded: ['weather'], tools: [], rounds: 0 })
    expect(result.usage.calls).toBe(1)
  })

  it('指定了技能时与应用中一样：照常意图识别，结果中一定包含指定的技能', async () => {
    // 消息中没有提到天气，模拟的意图识别会判断为闲聊；指定了天气技能时以指定为准
    const requested: EvalCase = { id: 'requested', tags: ['requested'], requestedSkills: ['weather'], input: '杭州', expect: { task: true, skills: ['weather'], tools: ['get_weather'] } }
    const full = await runCase(requested, { mode: 'full', model: weatherModel() })
    expect(full).toMatchObject({ pass: true, task: true, skills: ['weather'], preloaded: ['weather'], tools: ['get_weather'] })
    // 意图识别一次，工具执行两轮
    expect(full.usage.calls).toBe(3)

    const route = await runCase(requested, { mode: 'route', model: weatherModel() })
    expect(route).toMatchObject({ pass: true, task: true, preloaded: ['weather'] })
    expect(route.usage.calls).toBe(1)
  })

  it('意图识别的输出无法解析时不通过', async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({ content: [{ type: 'text', text: '这是任务' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
    })
    const result = await runCase(weatherCase, { mode: 'route', model })
    expect(result.failures).toContainEqual({ kind: 'intent', message: '意图识别的输出无法解析' })
  })

  it('接口出错（如 API Key 不对）时记为运行出错，不算判断错误', async () => {
    const model = new MockLanguageModelV3({ doGenerate: async () => { throw new Error('401 Unauthorized') } })
    const result = await runCase(weatherCase, { mode: 'route', model })
    expect(result.failures).toEqual([{ kind: 'error', message: '运行出错：401 Unauthorized' }])
  })
})

describe('评测报告', () => {
  const config = { model: { protocol: 'openai' as const, baseUrl: '', apiKey: '', model: 'test-model' }, routerModel: null }
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'eval-results-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  async function report(startedAt: Date, cases: EvalCase[], model = weatherModel()): Promise<EvalReport> {
    const results = await Promise.all(cases.map((testCase) => runCase(testCase, { mode: 'full', model })))
    return buildReport({ startedAt, mode: 'full', config, cases, results })
  }

  it('统计意图、技能与执行的准确率与平均用量；运行出错的用例不计入准确率', async () => {
    const cases: EvalCase[] = [
      weatherCase,
      { id: 'chat', tags: ['chat'], input: '你好呀', expect: { task: false } },
      { ...weatherCase, id: 'weather-wrong-tool', expect: { task: true, skills: ['weather'], tools: ['create_task'] } },
    ]
    const results = await Promise.all(cases.map((testCase) => runCase(testCase, { mode: 'full', model: weatherModel() })))
    results.push({ ...results[0]!, id: 'broken', pass: false, failures: [{ kind: 'error', message: '运行出错：超时' }] })
    const summary = summarize(results, [...cases, { ...weatherCase, id: 'broken' }], 'full')
    expect(summary).toMatchObject({
      total: 4,
      passed: 2,
      errors: 1,
      intent: { correct: 3, total: 3 },
      routing: { correct: 2, total: 2 },
      execution: { correct: 1, total: 2 },
    })
    // 闲聊只调用一次模型，天气调用三次
    expect(summary.average.calls).toBeCloseTo(7 / 3)
  })

  it('保存结果，下次与模式、模型相同的上一次结果比较', async () => {
    const cases: EvalCase[] = [weatherCase, { ...weatherCase, id: 'weather-2' }]
    const first = await report(new Date('2026-11-30T10:00:00'), cases)
    // 第二次：weather-2 的期望变了，没有通过
    const secondCases = [weatherCase, { ...weatherCase, id: 'weather-2', expect: { task: true, tools: ['create_task'] } }]
    const second = await report(new Date('2026-11-30T11:00:00'), secondCases)

    expect(findPreviousReport(first, dir)).toBeUndefined()
    saveReport(first, dir)
    saveReport({ ...first, key: '别的模型', startedAt: '2026-11-30T10:30:00.000Z' }, dir)
    const previous = findPreviousReport(second, dir)
    expect(previous?.startedAt).toBe(first.startedAt)
    expect(compareReports(second, previous!)).toEqual({ newlyFailed: ['weather-2'], newlyPassed: [] })

    const text = formatReport(second, previous, 'evals/results/x.json')
    expect(text).toContain('2 条用例，通过 1 条（50.0%）')
    expect(text).toContain('weather-2  没有调用：create_task')
    expect(text).toContain('通过 100.0% → 50.0%')
    expect(text).toContain('新失败：weather-2')
    expect(text).toContain('缓存命中 60%')
  })
})
