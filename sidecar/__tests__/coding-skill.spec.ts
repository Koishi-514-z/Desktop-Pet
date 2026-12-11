// @vitest-environment node
import type { LanguageModel, Tool } from 'ai'
import type { CodingPermissionRequest, CodingTurnHandlers } from '../coding/acp'
import type { CodingTaskResult } from '../coding/service'
import type { CodingRunner } from '../coding/skill'
import type { AgentHost } from '@/agent/host'
import type { PermissionRequest, SkillContext } from '@/agent/types'
import type { ModelSpec } from '@/utils/language-models'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeHost, rootsHost } from '@/agent/__tests__/fake-host'
import { CODING_SKILL_ID, codingSkill, CONTINUE_CODING_TASK_TOOL, RUN_CODING_TASK_TOOL } from '@/agent/skills/coding'
import { buildPrompt, codingSettingsFor, createCodingSkill, resolveProjectFolder, toPermissionRequest, toToolResult } from '../coding/skill'

// 编程技能在 Agent 进程中的实现：编程工具用假的 CodingRunner 代替（CodingService 见 coding.spec.ts）

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 一个授权的文件夹「项目」，其中有 demo 项目 */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'desktop-pet-coding-skill-'))
  dirs.push(root)
  const project = join(root, 'demo')
  mkdirSync(project)
  return { root, project, roots: [{ name: '项目', path: root }] }
}

function permission(overrides: Partial<CodingPermissionRequest>): CodingPermissionRequest {
  return { kind: 'execute', title: '', input: {}, locations: [], allowAlways: true, ...overrides }
}

const CWD = process.platform === 'win32' ? 'D:\\Projects\\demo' : '/projects/demo'

describe('resolveProjectFolder', () => {
  it('项目文件夹必须在授权的文件夹中', () => {
    const { root, project, roots } = workspace()
    const host = createFakeHost({ files: rootsHost(roots) })
    expect(resolveProjectFolder('项目/demo', host)).toBe(project)
    expect(resolveProjectFolder(project, host)).toBe(project)
    expect(resolveProjectFolder('项目', host)).toBe(root)
    // 用 .. 跳出授权的文件夹
    expect(() => resolveProjectFolder('项目/../..', host)).toThrow('不在授权的文件夹中')
    expect(() => resolveProjectFolder(tmpdir(), host)).toThrow(`可以使用的文件夹：项目（${root}）`)
    expect(() => resolveProjectFolder('demo', host)).toThrow('不在授权的文件夹中')
    expect(() => resolveProjectFolder(project, createFakeHost({ files: rootsHost([]) }))).toThrow('还没有授权任何文件夹')
  })
})

describe('toPermissionRequest', () => {
  it('改文件：显示去掉文件头的 diff，可以始终允许', () => {
    const diff = `Index: ${CWD}/math.js\n===================================================================\n--- ${CWD}/math.js\n+++ ${CWD}/math.js\n@@ -1,3 +1,3 @@\n function add(a, b) {\n-  return a - b\n+  return a + b\n }`
    const request = toPermissionRequest(permission({ kind: 'edit', title: 'edit', input: { filepath: join(CWD, 'src', 'math.js'), diff } }), CWD)
    expect(request).toEqual({
      kind: 'coding:edit',
      title: `修改「${join('src', 'math.js')}」`,
      reason: 'OpenCode 要改动这个文件来完成编程任务',
      target: '@@ -1,3 +1,3 @@\n function add(a, b) {\n-  return a - b\n+  return a + b\n }',
      targetLabel: '改动',
      targetFormat: 'code',
      notice: '改动会记录在设置的文件操作中，可以撤销',
    })
  })

  it('运行命令：单条简单命令按程序名始终允许，复杂的命令每次都要确认', () => {
    const simple = toPermissionRequest(permission({ title: 'bash', input: { command: 'npm test -- --run', description: 'Runs the tests' } }), CWD)
    expect(simple).toMatchObject({ kind: 'coding:execute:npm', title: '运行命令（npm）', reason: 'Runs the tests', target: 'npm test -- --run', allowAlways: true, targetFormat: 'code' })
    expect(simple.notice).toContain(CWD)

    const quoted = toPermissionRequest(permission({ input: { command: '"C:\\Program Files\\nodejs\\node.exe" test.js' } }), CWD)
    expect(quoted.kind).toBe('coding:execute:node')

    for (const command of ['npm test && rm -rf build', 'cat a | grep b', 'echo $(whoami)', 'ls > out.txt', 'git status; git push']) {
      expect(toPermissionRequest(permission({ input: { command } }), CWD)).toMatchObject({ kind: 'coding:execute', title: '运行命令', allowAlways: false })
    }
  })

  it('访问网页、项目之外的文件夹、其他操作', () => {
    expect(toPermissionRequest(permission({ kind: 'fetch', title: 'webfetch', input: { url: 'https://example.com' } }), CWD))
      .toMatchObject({ kind: 'coding:fetch', title: '访问网页', target: 'https://example.com' })
    const outside = process.platform === 'win32' ? 'D:\\Secrets' : '/secrets'
    expect(toPermissionRequest(permission({ kind: 'other', title: outside, input: { filepath: join(outside, 'a.txt'), parentDir: outside } }), CWD))
      .toEqual({ kind: 'coding:external', title: '访问项目之外的文件夹', reason: 'OpenCode 要读取或改动项目文件夹之外的文件', target: outside, targetLabel: '文件夹', allowAlways: false })
    expect(toPermissionRequest(permission({ kind: 'other', title: 'doom_loop', input: { tool: 'read' } }), CWD))
      .toMatchObject({ kind: 'coding:other', title: 'OpenCode：doom_loop', allowAlways: false, targetFormat: 'code' })
  })
})

describe('buildPrompt', () => {
  it('新任务附上项目的 AGENTS.md，继续时不附；都附上通用的要求', () => {
    const { project } = workspace()
    writeFileSync(join(project, 'AGENTS.md'), '# 约定\n用 pnpm，不要用 npm。')
    const fresh = buildPrompt('修复测试', project, true)
    expect(fresh).toContain('项目中 AGENTS.md 的内容')
    expect(fresh).toContain('用 pnpm，不要用 npm。')
    expect(fresh.indexOf('修复测试')).toBeGreaterThan(fresh.indexOf('用 pnpm'))
    expect(fresh).toContain('不要提交（git commit）或推送代码')

    const continued = buildPrompt('再改一下', project, false)
    expect(continued).not.toContain('AGENTS.md')
    expect(continued.startsWith('再改一下')).toBe(true)
  })
})

describe('toToolResult', () => {
  it('汇总改动的文件、运行的命令与被拒绝的操作', () => {
    const result: CodingTaskResult = {
      sessionId: 'task-1',
      cwd: CWD,
      agent: 'OpenCode 1.19.6',
      stopReason: 'end_turn',
      reply: '把 add 的减号改成了加号，测试通过。',
      written: [join(CWD, 'math.js')],
      rejected: ['运行命令（git）'],
      toolCalls: [
        { id: '1', title: 'node test.js', kind: 'execute', status: 'completed', locations: [], diffs: [] },
        { id: '2', title: 'math.js', kind: 'edit', status: 'completed', locations: [], diffs: [join(CWD, 'math.js'), join(CWD, 'lib', 'util.js')] },
        { id: '3', title: 'git push', kind: 'execute', status: 'failed', locations: [], diffs: [] },
        { id: '4', title: 'other.js', kind: 'edit', status: 'failed', locations: [], diffs: [join(CWD, 'other.js')] },
      ],
    }
    const output = toToolResult(result)
    expect(output).toMatchObject({
      task_id: 'task-1',
      folder: CWD,
      status: '已完成',
      reply: '把 add 的减号改成了加号，测试通过。',
      // 没有完成的改动不算
      changed_files: ['math.js', join('lib', 'util.js')],
      commands: [{ command: 'node test.js', status: '完成' }, { command: 'git push', status: '失败' }],
      rejected: ['运行命令（git）'],
    })
    expect(output.display.title).toBe('编程任务：demo')
    expect(output.display.content).toContain('已完成（OpenCode 1.19.6）')
    expect(output.display.content).toContain('- math.js')

    expect(toToolResult({ ...result, stopReason: 'cancelled', reply: '', written: [], rejected: [], toolCalls: [] })).toMatchObject({ status: '已取消', reply: '（编程工具没有回复）', changed_files: [] })
  })
})

describe('createCodingSkill', () => {
  const MODEL: ModelSpec = { providerId: 'p', providerName: 'P', protocol: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', modelId: 'm1' }

  function fakeRunner(script: (handlers: CodingTurnHandlers) => Promise<void> = async () => {}) {
    const calls: Parameters<CodingRunner['run']>[] = []
    const cwds = new Map<string, string>()
    const runner: CodingRunner = {
      cwdOf: (id) => cwds.get(id) ?? null,
      run: async (request, handlers, signal) => {
        calls.push([request, handlers, signal])
        await script(handlers)
        const sessionId = request.sessionId ?? `task-${calls.length}`
        cwds.set(sessionId, request.cwd)
        return { sessionId, cwd: request.cwd, agent: 'OpenCode 1.19.6', stopReason: 'end_turn', reply: '完成了', written: [], rejected: [], toolCalls: [] }
      },
    }
    return { runner, calls, cwds }
  }

  function contextFor(host: AgentHost, overrides: Partial<SkillContext> = {}): SkillContext {
    const model = {} as LanguageModel
    return { model, visionModel: model, audioModel: model, host, ...overrides }
  }

  async function call(tool: Tool | undefined, input: unknown, context: SkillContext) {
    return tool!.execute!(input as never, { toolCallId: 'call-1', messages: [], experimental_context: context }) as Promise<ReturnType<typeof toToolResult>>
  }

  it('与界面中的技能同名、同样的工具，加上执行', () => {
    const skill = createCodingSkill(fakeRunner().runner, { model: MODEL })
    expect(skill.id).toBe(CODING_SKILL_ID)
    expect(skill.sidecarOnly).toBe(true)
    expect(Object.keys(skill.tools)).toEqual(Object.keys(codingSkill.tools))
    expect(skill.tools[RUN_CODING_TASK_TOOL]!.execute).toBeTypeOf('function')
    expect(codingSkill.tools[RUN_CODING_TASK_TOOL]!.execute).toBeUndefined()
  })

  it('运行任务：许可接到许可卡片，写文件经过宿主并记录下来，进展显示为状态', async () => {
    const { project, roots } = workspace()
    const target = join(project, 'math.js')
    const decisions: string[] = []
    const { runner, calls } = fakeRunner(async (handlers) => {
      const signal = new AbortController().signal
      decisions.push(await handlers.requestPermission(permission({ input: { command: 'npm test' } }), signal))
      decisions.push(await handlers.requestPermission(permission({ input: { command: 'git push' } }), signal))
      await handlers.writeTextFile(target, 'new content')
      handlers.onEvent?.({ type: 'tool', call: { id: '1', title: 'npm test', kind: 'execute', status: 'in_progress', locations: [], diffs: [] } })
      handlers.onEvent?.({ type: 'tool', call: { id: '1', title: 'npm test', kind: 'execute', status: 'completed', locations: [], diffs: [] } })
    })
    const previewWrite = vi.fn<AgentHost['files']['previewWrite']>(async (request) => ({ path: request.path, created: false, beforeHash: 'h0', afterHash: 'h1', summary: '修改了 1 处', preview: '', encoding: 'utf-8' }))
    const write = vi.fn<AgentHost['files']['write']>(async (request) => ({ path: request.path, created: false, backupId: 'b1', afterHash: 'h1', summary: '修改了 1 处', preview: '' }))
    const recordWrite = vi.fn<AgentHost['files']['recordWrite']>()
    const host = createFakeHost({ files: { ...rootsHost(roots), previewWrite, write, recordWrite } })
    const requests: PermissionRequest[] = []
    const statuses: string[] = []
    const controller = new AbortController()
    const context = contextFor(host, {
      requestPermission: async (request) => {
        requests.push(request)
        return request.kind === 'coding:execute:npm'
      },
      setStatus: (status) => statuses.push(status),
      abortSignal: controller.signal,
    })

    const skill = createCodingSkill(runner, { model: MODEL })
    const output = await call(skill.tools[RUN_CODING_TASK_TOOL], { folder: '项目/demo', task: '修复测试' }, context)

    const [request, , signal] = calls[0]!
    expect(request).toMatchObject({ cwd: project, model: MODEL })
    expect(request.task).toContain('修复测试')
    expect(request.sessionId).toBeUndefined()
    expect(signal).toBe(controller.signal)
    expect(requests.map((item) => item.kind)).toEqual(['coding:execute:npm', 'coding:execute:git'])
    expect(decisions).toEqual(['allow_once', 'reject'])
    expect(previewWrite).toHaveBeenCalledWith({ path: target, content: 'new content', overwrite: true })
    expect(write).toHaveBeenCalledWith({ path: target, content: 'new content', overwrite: true }, 'h0')
    expect(recordWrite).toHaveBeenCalledWith('编程任务：修改「math.js」', expect.objectContaining({ backupId: 'b1' }))
    expect(statuses).toEqual(['正在启动编程工具…', '编程工具：npm test'])
    expect(output).toMatchObject({ task_id: 'task-1', folder: project, status: '已完成', reply: '完成了' })
  })

  it('编程设置：默认用工具执行的模型，可以改用编程工具自己的模型或另一个模型；路径交给 CodingService', async () => {
    const other = { ...MODEL, modelId: 'coder' }
    expect(codingSettingsFor({ models: { executor: MODEL } })).toEqual({ model: MODEL })
    expect(codingSettingsFor({ models: { executor: MODEL }, coding: { model: null, command: '  D:\\Tools\\opencode.exe ' } })).toEqual({ model: null, command: 'D:\\Tools\\opencode.exe' })
    expect(codingSettingsFor({ models: { executor: MODEL }, coding: { model: other, command: ' ' } })).toEqual({ model: other })

    const { roots } = workspace()
    const { runner, calls } = fakeRunner()
    await call(createCodingSkill(runner, { model: null, command: 'D:\\Tools\\opencode.exe' }).tools[RUN_CODING_TASK_TOOL], { folder: '项目/demo', task: '任务' }, contextFor(createFakeHost({ files: rootsHost(roots) })))
    expect(calls[0]![0]).toMatchObject({ model: null, command: 'D:\\Tools\\opencode.exe' })
  })

  it('不能请求许可时（如主动交互）一律拒绝', async () => {
    const { roots } = workspace()
    const decisions: string[] = []
    const { runner } = fakeRunner(async (handlers) => {
      decisions.push(await handlers.requestPermission(permission({ input: { command: 'npm test' } }), new AbortController().signal))
    })
    await call(createCodingSkill(runner, { model: null }).tools[RUN_CODING_TASK_TOOL], { folder: '项目/demo', task: '任务' }, contextFor(createFakeHost({ files: rootsHost(roots) })))
    expect(decisions).toEqual(['reject'])
  })

  it('继续任务：用之前的工作目录（必须仍在授权的文件夹中），不再附上项目说明', async () => {
    const { project, roots } = workspace()
    writeFileSync(join(project, 'AGENTS.md'), '项目约定')
    const { runner, calls, cwds } = fakeRunner()
    const skill = createCodingSkill(runner, { model: MODEL })
    const host = createFakeHost({ files: rootsHost(roots) })
    const first = await call(skill.tools[RUN_CODING_TASK_TOOL], { folder: '项目/demo', task: '任务' }, contextFor(host))
    expect(calls[0]![0].task).toContain('项目约定')

    await call(skill.tools[CONTINUE_CODING_TASK_TOOL], { task_id: first.task_id, task: '再改一下' }, contextFor(host))
    expect(calls[1]![0]).toMatchObject({ cwd: project, sessionId: first.task_id })
    expect(calls[1]![0].task).not.toContain('项目约定')

    await expect(call(skill.tools[CONTINUE_CODING_TASK_TOOL], { task_id: 'nope', task: '继续' }, contextFor(host))).rejects.toThrow('找不到这个编程任务')
    // 取消了授权
    cwds.set('old', tmpdir())
    await expect(call(skill.tools[CONTINUE_CODING_TASK_TOOL], { task_id: 'old', task: '继续' }, contextFor(host))).rejects.toThrow('不在授权的文件夹中')
  })
})
