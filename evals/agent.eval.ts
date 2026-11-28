import type { EvalConfig, RunOptions } from './harness'
import type { CaseResult, EvalMode } from './types'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { EVAL_CASES } from './cases'
import { createModel, DEFAULT_CONFIG_PATH, filterCases, loadEvalConfig, runCase, setupEvalEnvironment } from './harness'
import { buildReport, findPreviousReport, formatReport, saveReport } from './report'

/**
 * Agent 评测的入口：npm run eval（用法见 README 的「Agent 评测」）。
 * 每条用例是一个测试，没有通过的原因显示在测试结果中；全部跑完后输出准确率、用量，与上次的结果对比，
 * 并把结果保存到 evals/results。
 *
 * 环境变量：
 * - EVAL_MODE=route：只测意图识别（每条只调用一次模型，快而便宜），默认为意图识别 + 工具执行
 * - EVAL_FILTER=weather,office：只跑名字或标签中带有这些词的用例
 * - EVAL_CONCURRENCY=4：同时跑几条用例
 * - EVAL_CONFIG：配置文件的路径，默认为 evals/eval.config.json
 */

const mode: EvalMode = process.env.EVAL_MODE === 'route' ? 'route' : 'full'
const config: EvalConfig | null = loadEvalConfig()
const cases = filterCases(EVAL_CASES, process.env.EVAL_FILTER)
const results: CaseResult[] = []

if (!config) {
  process.stdout.write(`\n没有找到评测配置 ${process.env.EVAL_CONFIG || DEFAULT_CONFIG_PATH}：把 evals/eval.config.example.json 复制为 evals/eval.config.json，填上要评测的模型与 API Key 后再运行。\n\n`)
}

describe.skipIf(!config)(`Agent 评测（${mode === 'route' ? '只测意图识别' : '意图识别 + 工具执行'}）`, () => {
  const startedAt = new Date()
  let models: Pick<RunOptions, 'model' | 'routerModel'>

  beforeAll(() => {
    setupEvalEnvironment()
    models = {
      model: createModel(config!.model, 'eval-model'),
      ...(config!.routerModel ? { routerModel: createModel(config!.routerModel, 'eval-router') } : {}),
    }
  })

  for (const testCase of cases) {
    it.concurrent(`${testCase.id}`, async ({ expect }) => {
      const result = await runCase(testCase, { ...models, mode })
      results.push(result)
      expect(result.failures.map((failure) => failure.message)).toEqual([])
    })
  }

  afterAll(() => {
    if (results.length === 0) return
    const report = buildReport({ startedAt, mode, config: config!, cases, results })
    const previous = findPreviousReport(report)
    const path = saveReport(report)
    // 默认的输出方式下 console.log 会被省略，直接写到标准输出
    process.stdout.write(formatReport(report, previous, path))
  })
})
