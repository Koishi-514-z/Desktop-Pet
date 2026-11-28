import type { EvalConfig } from './harness'
import type { CaseResult, EvalCase, EvalMode, EvalReport, Ratio, ReportSummary } from './types'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 评测结果保存在这里（不提交到仓库），模式与模型相同的结果会互相比较 */
export const RESULTS_DIR = 'evals/results'

const ratio = (correct: number, total: number): Ratio => ({ correct, total })
const percent = ({ correct, total }: Ratio) => (total ? `${((correct / total) * 100).toFixed(1)}%` : '—')
const number = (value: number) => Math.round(value).toLocaleString('en-US')

export function summarize(results: CaseResult[], cases: EvalCase[], mode: EvalMode): ReportSummary {
  const expectOf = new Map(cases.map((testCase) => [testCase.id, testCase.expect]))
  const counted = results.filter((result) => !result.failures.some((failure) => failure.kind === 'error'))
  const without = (result: CaseResult, ...kinds: string[]) => !result.failures.some((failure) => kinds.includes(failure.kind))

  const tasks = counted.filter((result) => expectOf.get(result.id)?.task)
  const routed = tasks.filter((result) => {
    const want = expectOf.get(result.id)!
    return (want.skills?.length ?? 0) > 0 || want.complex !== undefined
  })
  const sum = (pick: (result: CaseResult) => number) => counted.reduce((total, result) => total + pick(result), 0)
  const average = (pick: (result: CaseResult) => number) => (counted.length ? sum(pick) / counted.length : 0)

  return {
    total: results.length,
    passed: results.filter((result) => result.pass).length,
    errors: results.length - counted.length,
    intent: ratio(counted.filter((result) => without(result, 'intent')).length, counted.length),
    routing: ratio(routed.filter((result) => without(result, 'intent', 'routing')).length, routed.length),
    execution: mode === 'full' ? ratio(tasks.filter((result) => without(result, 'execution')).length, tasks.length) : ratio(0, 0),
    average: {
      calls: average((result) => result.usage.calls),
      inputTokens: average((result) => result.usage.inputTokens),
      cachedInputTokens: average((result) => result.usage.cachedInputTokens),
      outputTokens: average((result) => result.usage.outputTokens),
      rounds: average((result) => result.rounds),
      ms: average((result) => result.ms),
    },
  }
}

export function buildReport(options: { startedAt: Date, mode: EvalMode, config: EvalConfig, cases: EvalCase[], results: CaseResult[] }): EvalReport {
  const { startedAt, mode, config, cases } = options
  // 按用例的顺序排列（用例是并发运行的）
  const order = new Map(cases.map((testCase, index) => [testCase.id, index]))
  const results = [...options.results].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
  const model = config.model.model
  const routerModel = config.routerModel?.model ?? null
  return {
    version: 1,
    startedAt: startedAt.toISOString(),
    key: [mode, model, routerModel ?? model].join(' · '),
    mode,
    model,
    routerModel,
    summary: summarize(results, cases, mode),
    cases: results,
  }
}

function timestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 保存评测结果，返回文件路径 */
export function saveReport(report: EvalReport, dir = RESULTS_DIR): string {
  mkdirSync(dir, { recursive: true })
  const name = `${timestamp(new Date(report.startedAt))}-${report.mode}-${report.model.replace(/[^\w.-]+/g, '_')}.json`
  const path = join(dir, name)
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`)
  return path
}

/** 找到之前最近一次模式与模型都相同的评测结果 */
export function findPreviousReport(report: EvalReport, dir = RESULTS_DIR): EvalReport | undefined {
  if (!existsSync(dir)) return undefined
  const reports = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .flatMap((name): EvalReport[] => {
      try {
        return [JSON.parse(readFileSync(join(dir, name), 'utf8')) as EvalReport]
      }
      catch {
        return []
      }
    })
    .filter((previous) => previous.version === 1 && previous.key === report.key && previous.startedAt < report.startedAt)
  return reports.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]
}

export interface Comparison {
  /** 这次没有通过、上次通过了的用例 */
  newlyFailed: string[]
  /** 这次通过、上次没有通过的用例 */
  newlyPassed: string[]
}

/** 对比两次评测：只比较两次都跑过、且都没有运行出错的用例 */
export function compareReports(current: EvalReport, previous: EvalReport): Comparison {
  const errored = (result: CaseResult) => result.failures.some((failure) => failure.kind === 'error')
  const before = new Map(previous.cases.filter((result) => !errored(result)).map((result) => [result.id, result.pass]))
  const comparable = current.cases.filter((result) => !errored(result) && before.has(result.id))
  return {
    newlyFailed: comparable.filter((result) => !result.pass && before.get(result.id)).map((result) => result.id),
    newlyPassed: comparable.filter((result) => result.pass && !before.get(result.id)).map((result) => result.id),
  }
}

function formatDate(iso: string): string {
  const date = new Date(iso)
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 评测结果的文字报告：准确率、平均用量、没有通过的用例，以及和上次的对比 */
export function formatReport(report: EvalReport, previous?: EvalReport, savedTo?: string): string {
  const { summary } = report
  const modeLabel = report.mode === 'route' ? '只测意图识别' : '意图识别 + 工具执行'
  const lines = [
    '',
    `Agent 评测（${modeLabel}）· 模型 ${report.model}${report.routerModel ? ` · 意图识别 ${report.routerModel}` : ''}`,
    `${summary.total} 条用例，通过 ${summary.passed} 条（${percent(ratio(summary.passed, summary.total))}）`,
    `  意图（闲聊 / 任务）  ${summary.intent.correct}/${summary.intent.total}（${percent(summary.intent)}）`,
    `  预先加载的技能      ${summary.routing.correct}/${summary.routing.total}（${percent(summary.routing)}）`,
  ]
  if (report.mode === 'full') lines.push(`  工具执行            ${summary.execution.correct}/${summary.execution.total}（${percent(summary.execution)}）`)
  if (summary.errors) lines.push(`  运行出错            ${summary.errors} 条（网络、配额、超时等，不计入上面的准确率）`)

  const { average } = summary
  const cacheRate = average.inputTokens ? ` · 缓存命中 ${((average.cachedInputTokens / average.inputTokens) * 100).toFixed(0)}%` : ''
  lines.push(`平均每条：调用模型 ${average.calls.toFixed(1)} 次${report.mode === 'full' ? ` · 工具调用 ${average.rounds.toFixed(1)} 轮` : ''} · 输入 ${number(average.inputTokens)} tokens${cacheRate} · 输出 ${number(average.outputTokens)} tokens · 用时 ${(average.ms / 1000).toFixed(1)} 秒`)

  const failed = report.cases.filter((result) => !result.pass)
  if (failed.length) {
    lines.push('', '没有通过的用例：')
    const width = Math.max(...failed.map((result) => result.id.length))
    for (const result of failed) lines.push(`  ${result.id.padEnd(width)}  ${result.failures.map((failure) => failure.message).join('；')}`)
  }

  if (previous) {
    const { newlyFailed, newlyPassed } = compareReports(report, previous)
    const before = previous.summary
    lines.push('', `和上次比（${formatDate(previous.startedAt)}）：通过 ${percent(ratio(before.passed, before.total))} → ${percent(ratio(summary.passed, summary.total))}`)
    lines.push(`  平均输入 ${number(before.average.inputTokens)} → ${number(average.inputTokens)} tokens（缓存命中 ${number(before.average.cachedInputTokens)} → ${number(average.cachedInputTokens)}）· 平均用时 ${(before.average.ms / 1000).toFixed(1)} → ${(average.ms / 1000).toFixed(1)} 秒`)
    if (newlyPassed.length) lines.push(`  新通过：${newlyPassed.join('、')}`)
    if (newlyFailed.length) lines.push(`  新失败：${newlyFailed.join('、')}`)
    if (!newlyPassed.length && !newlyFailed.length) lines.push('  各条用例的结果没有变化')
  }
  if (savedTo) lines.push('', `结果保存在 ${savedTo}`)
  return `${lines.join('\n')}\n`
}
