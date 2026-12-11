// @vitest-environment node
import type { ManagedProcess, ProcessExit } from '../process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { baseEnvironment, closeAllProcesses, decodeLine, findExecutable, isNotFound, readLines, runCommand, startProcess } from '../process'

// Agent 进程启动子进程的公共部分：启动（Windows 上包括 .cmd 包装）、按行读取输出、结束进程树。
// 子进程是 fixtures/child.mjs，由当前的 node 运行

const FIXTURE = fileURLToPath(new URL('./fixtures/child.mjs', import.meta.url))
const isWindows = process.platform === 'win32'

const started: ManagedProcess[] = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(started.splice(0).map((child) => child.close(100)))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function start(args: string[], extra: { onStderr?: (line: string) => void, command?: string, env?: Record<string, string> } = {}) {
  const child = await startProcess({
    command: extra.command ?? process.execPath,
    args: extra.command ? args : [FIXTURE, ...args],
    env: extra.env ?? baseEnvironment(),
    ...(extra.onStderr ? { onStderr: extra.onStderr } : {}),
  })
  started.push(child)
  return child
}

/** 标准输出的下一行 */
function nextLine(child: ManagedProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = ''
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString('utf8')
      const index = buffered.indexOf('\n')
      if (index === -1) return
      child.stdout.off('data', onData)
      resolve(buffered.slice(0, index).replace(/\r$/, ''))
    }
    child.stdout.on('data', onData)
    void child.exited.then(() => reject(new Error(`进程退出了，输出：${buffered}`)))
  })
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-pet-process-'))
  tempDirs.push(dir)
  return dir
}

describe('startProcess', () => {
  it('通过标准输入输出通信，关闭时子进程自己退出', async () => {
    const stderr: string[] = []
    const child = await start(['echo'], { onStderr: (line) => stderr.push(line) })
    expect(child.pid).toBeTypeOf('number')
    expect(child.running).toBe(true)

    const reply = nextLine(child)
    child.stdin.write('你好\n')
    expect(await reply).toBe('echo: 你好')

    const begin = Date.now()
    const exit = await child.close(5_000)
    expect(exit).toEqual({ code: 0, signal: null })
    // 关闭标准输入后自己退出，不用等到期限
    expect(Date.now() - begin).toBeLessThan(4_000)
    expect(child.running).toBe(false)
    // 错误输出按行读取：UTF-8 与 GBK 都能正确解码
    expect(stderr).toEqual(['启动了', '错误'])
    // 重复关闭返回同样的结果
    expect(await child.close()).toEqual(exit)
  })

  it('不肯退出的进程到期后连同它启动的进程一起结束', async () => {
    const child = await start(['stubborn'])
    const { pid, grandchild } = JSON.parse(await nextLine(child)) as { pid: number, grandchild: number }
    expect(alive(grandchild)).toBe(true)

    const exit = await child.close(300)
    expect(exit.code === 0).toBe(false)
    expect(alive(pid)).toBe(false)
    // 孙进程也被结束（taskkill /T 或结束进程组）
    await expect.poll(() => alive(grandchild), { timeout: 5_000 }).toBe(false)
  })

  it('找不到命令时报告 ENOENT', async () => {
    const command = 'desktop-pet-no-such-command'
    const result = await startProcess({ command, env: baseEnvironment() }).then(
      async (child): Promise<ProcessExit> => {
        started.push(child)
        // Windows 上要经过 cmd.exe，它退出后才知道找不到命令
        return child.exited
      },
      (error: unknown): ProcessExit => ({ code: null, signal: null, error }),
    )
    expect(isNotFound(result.error)).toBe(true)
  })

  it.runIf(isWindows)('能运行 npm 风格的 .cmd 包装，参数原样传给真正的程序', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'pet-tool.cmd'), `@"${process.execPath}" "${FIXTURE}" %*\r\n`)
    const env = { ...baseEnvironment(), PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` }
    const args = ['args', 'a b', 'quote"d', '100%', '中文', '--cwd=D:\\My Docs\\项目']

    const child = await start(args, { command: 'pet-tool', env })
    expect(JSON.parse(await nextLine(child))).toEqual(args.slice(1))
    expect((await child.exited).code).toBe(0)

    // cmd.exe 的元字符没法安全地传给批处理文件，直接拒绝（否则可能运行别的命令）
    await expect(startProcess({ command: 'pet-tool', args: ['args', 'a & calc'], env })).rejects.toThrow(/批处理文件/)
    await expect(startProcess({ command: 'pet-tool', args: ['x\ny'], env })).rejects.toThrow(/批处理文件/)
  })

  it('closeAllProcesses 结束所有还在运行的进程', async () => {
    const first = await start(['echo'])
    const second = await start(['stubborn'])
    await nextLine(second)
    await closeAllProcesses(300)
    expect(first.running).toBe(false)
    expect(second.running).toBe(false)
    expect((await first.exited).code).toBe(0)
  })
})

describe('runCommand', () => {
  it('运行到结束，返回输出与退出码', async () => {
    const result = await runCommand(process.execPath, { args: [FIXTURE, 'args', 'a b', '中文'] })
    expect(result).toEqual({ code: 0, stdout: '["a b","中文"]\n', stderr: '', timedOut: false })
  })

  it('超时后结束进程树', async () => {
    const result = await runCommand(process.execPath, { args: [FIXTURE, 'stubborn'], timeout: 300 })
    expect(result.timedOut).toBe(true)
    expect(result.code === 0).toBe(false)
  })

  it('找不到命令时抛出 ENOENT', async () => {
    const error = await runCommand('desktop-pet-no-such-command').catch((reason: unknown) => reason)
    expect(isNotFound(error)).toBe(true)
  })
})

describe('findExecutable', () => {
  it('按 PATH 查找命令（Windows 上补上扩展名）', () => {
    const dir = dirname(process.execPath)
    const name = basename(process.execPath).replace(/\.exe$/i, '')
    const found = findExecutable(name, { env: { PATH: dir, PATHEXT: '.COM;.EXE' } })
    expect(found?.toLowerCase()).toBe(process.execPath.toLowerCase())
    expect(findExecutable('desktop-pet-no-such-command', { env: { PATH: dir } })).toBeNull()
    // 没有 PATH 时找不到
    expect(findExecutable(name, { env: {} })).toBeNull()
  })

  it.runIf(isWindows)('按 PATHEXT 找到 .cmd 包装，PATH 中的目录可以带引号', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'pet-tool.cmd'), '@echo off\r\n')
    const found = findExecutable('pet-tool', { env: { Path: `"${dir}"`, PathExt: '.EXE;.CMD' } })
    expect(found?.toLowerCase()).toBe(join(dir, 'pet-tool.cmd').toLowerCase())
  })

  it('带路径的命令只检查它本身', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'script.mjs'), '')
    expect(findExecutable('./script.mjs', { cwd: dir })).toBe(join(dir, 'script.mjs'))
    expect(findExecutable(join(dir, 'script.mjs'))).toBe(join(dir, 'script.mjs'))
    expect(findExecutable('./missing.mjs', { cwd: dir })).toBeNull()
  })
})

describe('输出与环境变量', () => {
  it('按字节分行：被分在两块数据中的字符也能正确解码', async () => {
    const stream = new PassThrough()
    const lines: string[] = []
    readLines(stream, (line) => lines.push(line))
    const bytes = Buffer.from('第一行\r\n\n第二行\n没有换行', 'utf8')
    // 在「一」的 UTF-8 编码中间切开
    stream.write(bytes.subarray(0, 4))
    stream.write(bytes.subarray(4))
    stream.end()
    await once(stream, 'end')
    expect(lines).toEqual(['第一行', '第二行', '没有换行'])
  })

  it('不是 UTF-8 时按 GBK 解码', () => {
    expect(decodeLine(Buffer.from('正常', 'utf8'))).toBe('正常')
    // 「找不到」的 GBK 编码
    expect(decodeLine(Buffer.from([0xD5, 0xD2, 0xB2, 0xBB, 0xB5, 0xBD]))).toBe('找不到')
  })

  it('只继承安全的环境变量', () => {
    process.env.DESKTOP_PET_TEST_SECRET = 'sk-test'
    try {
      const env = baseEnvironment()
      expect(env.DESKTOP_PET_TEST_SECRET).toBeUndefined()
      expect(Object.keys(env).some((key) => key.toUpperCase() === 'PATH')).toBe(true)
    }
    finally {
      delete process.env.DESKTOP_PET_TEST_SECRET
    }
  })
})
