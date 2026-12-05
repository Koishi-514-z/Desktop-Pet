import type { ToolExecutionOptions } from 'ai'
import type { Skill, ToolDisplay } from '@/agent/types'
import type { StoredReport } from '@/research/store'
import { tool } from 'ai'
import { z } from 'zod'
import { getSkillContext } from '@/agent/context'
import { filesSkill } from '@/agent/skills/files'
import { officeSkill } from '@/agent/skills/office'
import { markdownToHtml } from '@/research/markdown'
import { PAGE_CHARS, runResearch } from '@/research/run'
import { createReportId, loadReport, storeReport } from '@/research/store'
import { useToolsStore } from '@/stores/tools'
import { fetchPage } from '@/web/page'
import { webSearch } from '@/web/search'

export const RESEARCH_SKILL_ID = 'research'

/** 每次搜索返回的结果数量 */
const SEARCH_RESULTS = 8

const SAVE_FORMATS = 'Markdown（.md）、网页（.html）或 PDF（.pdf）'

/**
 * 把报告保存为文件：复用「本地文件」的 write_file（.md、.html）与「Office 文档」的 create_pdf（.pdf），
 * 授权卡片、备份与撤销记录都与直接使用这些工具时一样
 */
async function saveReportFile(report: StoredReport, path: string, reason: string, overwrite: boolean | undefined, options: ToolExecutionOptions) {
  const extension = path.split('.').pop()?.toLowerCase()
  const run = async (target: Skill['tools'][string] | undefined, input: Record<string, unknown>) => (await target!.execute!(input as never, options)) as Record<string, unknown>
  switch (extension) {
    case 'md':
    case 'markdown':
    case 'txt':
      return run(filesSkill.tools.write_file, { path, content: report.markdown, reason, ...(overwrite ? { overwrite } : {}) })
    case 'html':
    case 'htm':
      return run(filesSkill.tools.write_file, { path, content: markdownToHtml(report.markdown, report.title), reason, ...(overwrite ? { overwrite } : {}) })
    case 'pdf':
      return run(officeSkill.tools.create_pdf, { path, html: markdownToHtml(report.markdown, report.title), reason })
    default:
      throw new Error(`报告可以保存为 ${SAVE_FORMATS}。要 Word 文档时，先保存为 .html，再用「Office 文档」技能让 Word 打开这个 HTML 另存为 .docx`)
  }
}

export const researchSkill: Skill = {
  id: RESEARCH_SKILL_ID,
  name: '深度研究',
  description: '针对一个主题做系统的调研，整理成每句都注明出处的研究报告：多轮搜索、阅读原文、记录原文引文、在不同网站之间交叉验证，适合调研技术路线、对比多种产品或方案、了解一个领域的现状与进展。需要几分钟。只查一个简单的事实（如汇率、天气、一条新闻）时用网页搜索。',
  examples: ['调研一下目前主流的开源 TTS 技术路线', '帮我做个调研：几款主流笔记软件各有什么优缺点', '系统地研究一下固态电池这两年的进展，写成报告', '对比国内外的大模型推理框架，要有资料出处'],
  instructions: `- 用户要调研、研究、系统地对比，或者了解一个领域的现状，并且需要有出处的结论时，用 deep_research；只查一个简单的事实或一条新闻时用网页搜索，不要用深度研究。
- topic 写清楚研究对象、范围（时间、地区、领域）与用户的目的，把对话中提到的要求都写进去；用户特别关心的方面写进 focus。主题太宽泛、又无法从对话推断用户想了解什么时，先用 ask_user 问一个问题（给出几个方向作为选项），否则直接开始。
- depth 默认 standard；用户要求「深入」「全面」「详细」时用 deep（更慢，费用也更高）。
- 深度研究需要几分钟，界面上会显示进度。研究需要网页搜索服务，没有配置时如实告诉用户在 设置 → Tools 中配置。
- 用户要求保存报告时填写 saveTo（${SAVE_FORMATS}）；研究完成后才要求保存时用 save_research_report（reportId 见之前的工具调用记录，省略时为最近的一份）。要 Word 文档时，先保存为 .html，再用「Office 文档」技能让 Word 打开这个 HTML 另存为 .docx。
- 报告会以卡片完整展示给用户。总结时说明主要结论、可靠性（多少发现有两个以上的独立网站支持、哪些只有单一来源或存在分歧）、哪些问题没有找到可靠资料；不要复述全文，也不要补充报告中没有的内容。`,
  tools: {
    deep_research: tool({
      description: '对一个主题做深度研究：多轮搜索、阅读原文、记录引文、交叉验证与核验，生成每句都注明出处的研究报告，需要几分钟。报告以卡片完整展示，也可以同时保存为文件',
      inputSchema: z.object({
        topic: z.string().min(4).describe('研究主题：研究什么、范围（时间、地区、领域）、用户的目的，结合对话写清楚'),
        focus: z.array(z.string().min(1)).max(8).optional().describe('用户特别关心的方面，如「音质」「推理速度」「中文支持」「许可证」'),
        depth: z.enum(['standard', 'deep']).optional().describe('standard：标准（默认，最多搜索 10 次、阅读 16 个网页）；deep：更深入（最多搜索 18 次、阅读 30 个网页，更慢、费用更高）'),
        language: z.string().optional().describe('报告使用的语言，默认简体中文'),
        saveTo: z.string().optional().describe(`用户要求保存报告时，保存的完整路径：${SAVE_FORMATS}`),
      }),
      execute: async ({ topic, focus, depth, language, saveTo }, options) => {
        const context = getSkillContext(options)
        const settings = useToolsStore().search
        if (settings.provider === 'none') throw new Error('深度研究需要网页搜索服务，还没有配置：请在 设置 → Tools 中选择搜索服务')

        const result = await runResearch({
          model: context.model,
          topic,
          ...(focus?.length ? { focus } : {}),
          ...(depth ? { depth } : {}),
          ...(language ? { language } : {}),
          search: (query, signal) => webSearch(query, settings, { limit: SEARCH_RESULTS, signal }),
          fetchPage: (url, signal) => fetchPage(url, { maxChars: PAGE_CHARS, signal }),
          abortSignal: context.abortSignal,
          onStatus: (status) => context.setStatus?.(status),
        })

        const report: StoredReport = { id: createReportId(), title: result.title, topic, markdown: result.markdown, createdAt: Date.now() }
        await storeReport(report)
        let saved: Record<string, unknown> | undefined
        if (saveTo) {
          try {
            saved = await saveReportFile(report, saveTo, `保存研究报告「${result.title}」`, undefined, options)
          }
          catch (error) {
            saved = { saved: false, error: error instanceof Error ? error.message : String(error) }
          }
          context.setStatus?.('深度研究：完成')
        }

        const { stats } = result
        const display: ToolDisplay = { title: `研究报告：${result.title}`, content: result.markdown }
        return {
          reportId: report.id,
          title: result.title,
          summary: result.summary,
          reliability: {
            findings: stats.findings,
            searches: stats.searches,
            pagesRead: stats.pagesRead,
            sites: stats.sites,
            citedSources: result.sources.length,
            verifiedQuotes: stats.verification.verified,
            ...(stats.citations.removed ? { removedCitations: stats.citations.removed } : {}),
            ...(stats.citations.uncited ? { uncitedStatements: stats.citations.uncited } : {}),
          },
          ...(result.unanswered.length ? { unanswered: result.unanswered } : {}),
          ...(result.error ? { interruptedBy: result.error } : {}),
          ...(saved ? { saved: { ...saved, display: undefined } } : {}),
          display,
        }
      },
    }),

    save_research_report: tool({
      description: `把深度研究生成的报告保存为文件（${SAVE_FORMATS}），需要用户确认`,
      inputSchema: z.object({
        reportId: z.string().optional().describe('deep_research 返回的 reportId；省略时为最近的一份报告'),
        path: z.string().min(1).describe(`保存的完整路径，扩展名决定格式：${SAVE_FORMATS}`),
        overwrite: z.boolean().optional().describe('文件已存在时覆盖（.md、.html）。只在用户明确要求覆盖时使用'),
        reason: z.string().min(1).describe('向用户说明为什么保存这个文件，一句话'),
      }),
      execute: async ({ reportId, path, overwrite, reason }, options) => {
        const report = await loadReport(reportId)
        if (!report) throw new Error(reportId ? `找不到报告 ${reportId}（只保留最近的 20 份）` : '还没有深度研究的报告')
        return saveReportFile(report, path, reason, overwrite, options)
      },
    }),
  },
}
