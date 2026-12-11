// @vitest-environment node
import type { LanguageModel } from 'ai'
import type { CodingEvent, CodingPermissionRequest, CodingTurnHandlers } from '../coding/acp'
import type { PermissionRequest } from '@/agent/types'
import type { ModelSpec } from '@/utils/language-models'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createFakeHost, rootsHost } from '@/agent/__tests__/fake-host'
import { RUN_CODING_TASK_TOOL } from '@/agent/skills/coding'
import { findOpenCode } from '../coding/opencode'
import { CodingService, openCodeLauncher } from '../coding/service'
import { createCodingSkill } from '../coding/skill'

// 用真正的 OpenCode 完成编程任务（需要安装 OpenCode、能访问模型）。默认跳过，手动运行：
//   OPENCODE_E2E=1 pnpm exec vitest run sidecar/__tests__/opencode.e2e.spec.ts
// 默认用 OpenCode 自己配置的模型（没有配置时是它的免费模型）；用其他模型时设置 OPENCODE_E2E_MODEL 为 ModelSpec 的 JSON。
// 需要代理时设置 HTTPS_PROXY（OpenCode 继承 Agent 进程的环境变量）

const enabled = process.env.OPENCODE_E2E === '1' && findOpenCode() !== null
const model = process.env.OPENCODE_E2E_MODEL ? JSON.parse(process.env.OPENCODE_E2E_MODEL) as ModelSpec : null

describe.runIf(enabled)('openCode（真实进程）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-pet-opencode-e2e-'))
  const service = new CodingService({ clientInfo: { name: 'desktop-pet', version: '0.0.0-e2e' }, launch: openCodeLauncher() })

  afterAll(async () => {
    await service.close()
    rmSync(dir, { recursive: true, force: true })
  })

  writeFileSync(join(dir, 'math.js'), 'function add(a, b) {\n  return a - b\n}\n\nmodule.exports = { add }\n')
  writeFileSync(join(dir, 'test.js'), 'const assert = require(\'node:assert\')\nconst { add } = require(\'./math\')\nassert.strictEqual(add(2, 3), 5)\nconsole.log(\'all tests passed\')\n')

  function handlers() {
    const permissions: CodingPermissionRequest[] = []
    const events: CodingEvent[] = []
    const written: string[] = []
    const turn: CodingTurnHandlers = {
      requestPermission: async (request) => {
        permissions.push(request)
        return 'allow_once'
      },
      writeTextFile: async (path, content) => {
        written.push(path)
        writeFileSync(path, content)
      },
      readTextFile: async (path) => readFileSync(path, 'utf8'),
      onEvent: (event) => events.push(event),
    }
    return { turn, permissions, events, written }
  }

  it('修复 bug：改文件与运行命令都先请求许可，改动通过客户端写入；可以在同一个会话中继续', { timeout: 300_000 }, async () => {
    const { turn, permissions, written } = handlers()
    const result = await service.run({
      cwd: dir,
      model,
      task: '运行 node test.js 会失败。请找出原因并修复 math.js（不要修改 test.js），修复后再运行一次 node test.js 确认通过。最后用一句话说明改了什么。',
    }, turn)

    expect(result.stopReason).toBe('end_turn')
    expect(result.agent).toMatch(/opencode/i)
    expect(permissions.map((request) => request.kind)).toEqual(expect.arrayContaining(['edit', 'execute']))
    expect(written.map((path) => path.toLowerCase())).toContain(join(dir, 'math.js').toLowerCase())
    expect(execFileSync(process.execPath, ['test.js'], { cwd: dir, encoding: 'utf8' })).toContain('all tests passed')
    console.info('[e2e] 回复：', result.reply)
    console.info('[e2e] 工具调用：', result.toolCalls.map((call) => `${call.kind}:${call.title}:${call.status}`))

    const followUp = await service.run({ cwd: dir, model, sessionId: result.sessionId, task: '刚才你改了哪个文件的哪个函数？只回答文件名和函数名，不要做任何改动。' }, handlers().turn)
    expect(followUp.reply).toMatch(/add/)
  })

  it('技能：许可请求变成许可卡片，改动经过宿主写入并记录', { timeout: 300_000 }, async () => {
    const project = mkdtempSync(join(dir, 'skill-'))
    writeFileSync(join(project, 'greet.js'), 'function greet(name) {\n  return \'Hello, \' + name\n}\n\nmodule.exports = { greet }\n')
    const cards: PermissionRequest[] = []
    const records: string[] = []
    const host = createFakeHost({
      files: {
        ...rootsHost([{ name: '项目', path: dir }]),
        previewWrite: async (request) => ({ path: request.path, created: false, beforeHash: null, afterHash: '', summary: '', preview: '', encoding: 'utf-8' }),
        write: async (request) => {
          writeFileSync(request.path, request.content ?? '')
          return { path: request.path, created: false, backupId: null, afterHash: '', summary: '', preview: '' }
        },
        recordWrite: (description) => records.push(description),
      },
    })
    const model = {} as LanguageModel
    const skill = createCodingSkill(service, { model: null })
    const output = await skill.tools[RUN_CODING_TASK_TOOL]!.execute!({ folder: project, task: '把 greet.js 中的 greet 改成返回中文问候「你好，<name>」，然后运行 node -e "console.log(require(\'./greet\').greet(\'小明\'))" 确认输出。' }, {
      toolCallId: 'e2e',
      messages: [],
      experimental_context: { model, visionModel: model, audioModel: model, host, requestPermission: async (request: PermissionRequest) => {
        cards.push(request)
        return true
      } },
    }) as { status: string, changed_files: string[], reply: string }

    console.info('[e2e] 许可卡片：', cards.map((card) => `${card.kind} ${card.title}`))
    console.info('[e2e] 结果：', output)
    expect(output.status).toBe('已完成')
    expect(output.changed_files).toContain('greet.js')
    expect(cards.some((card) => card.kind === 'coding:edit' && card.title === '修改「greet.js」')).toBe(true)
    expect(cards.some((card) => card.kind.startsWith('coding:execute'))).toBe(true)
    expect(records).toContain('编程任务：修改「greet.js」')
    expect(readFileSync(join(project, 'greet.js'), 'utf8')).toContain('你好')
  })

  it('取消：第一次工具调用后取消，以 cancelled 结束', { timeout: 300_000 }, async () => {
    const { turn } = handlers()
    const controller = new AbortController()
    turn.onEvent = (event) => {
      if (event.type === 'tool') controller.abort()
    }
    turn.requestPermission = async () => 'reject'
    const result = await service.run({ cwd: dir, model, task: '逐个阅读这个目录中的每个文件，为每个函数写详细的中文注释，再写一份很长的 README.md。' }, turn, controller.signal)
    expect(result.stopReason).toBe('cancelled')
  })
})
