import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useToolsStore } from '@/stores/tools'

// 模拟 Rust 端的文件命令
const fs = vi.hoisted(() => ({ calls: [] as { command: string, args: unknown[] }[] }))

vi.mock('@/files/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/files/api')>()),
  undoWrite: async (...args: unknown[]) => {
    fs.calls.push({ command: 'undo', args })
  },
  moveFiles: async (roots: string[], moves: { from: string, to: string }[]) => {
    fs.calls.push({ command: 'move', args: [roots, moves] })
    return { moved: moves, failed: [] }
  },
}))

const DOWNLOADS = 'C:\\Users\\me\\Downloads'
const DESKTOP = 'C:\\Users\\me\\Desktop'
const CONFIG = `${DESKTOP}\\config.json`

beforeEach(() => {
  fs.calls = []
  localStorage.clear()
  setActivePinia(createPinia())
  useToolsStore().fileRoots = [{ name: '下载', path: DOWNLOADS }, { name: '桌面', path: DESKTOP }]
})

describe('文件操作记录', () => {
  it('解析以授权文件夹名称开头的路径', () => {
    expect(useToolsStore().resolvePath('下载/发票')).toBe(`${DOWNLOADS}\\发票`)
  })

  it('撤销修改文件：用备份恢复原来的内容（文件之后又被改动过时由 Rust 端拒绝）', async () => {
    const store = useToolsStore()
    store.recordWrite('修改文件「config.json」', { path: CONFIG, created: false, backupId: 'backup-1', afterHash: 'hash-after', summary: '修改了 1 处', preview: '' })
    expect(store.fileHistory[0]).toMatchObject({ description: '修改文件「config.json」', moves: [], write: { path: CONFIG, created: false, backupId: 'backup-1', afterHash: 'hash-after' }, undone: false })

    expect(await store.undoOperation(store.fileHistory[0]!.id)).toBe('已恢复文件原来的内容')
    expect(fs.calls).toEqual([{ command: 'undo', args: [[DOWNLOADS, DESKTOP], CONFIG, 'backup-1', 'hash-after'] }])
    expect(store.fileHistory[0]!.undone).toBe(true)
    await expect(store.undoOperation(store.fileHistory[0]!.id)).rejects.toThrow('已经撤销过了')
  })

  it('撤销整理：倒序把文件移回原处；没有移动文件时不记录', async () => {
    const store = useToolsStore()
    expect(store.recordMoves('整理「Downloads」（按文件类型）', [])).toBeNull()
    const moves = [
      { from: `${DOWNLOADS}\\a.jpg`, to: `${DOWNLOADS}\\图片\\a.jpg` },
      { from: `${DOWNLOADS}\\合同.pdf`, to: `${DOWNLOADS}\\文档\\合同.pdf` },
    ]
    const operation = store.recordMoves('整理「Downloads」（按文件类型）', moves)!
    expect(store.fileHistory).toHaveLength(1)

    expect(await store.undoOperation(operation.id)).toBe('已把 2 个文件移回原处')
    expect(fs.calls[0]!.args[1]).toEqual([
      { from: `${DOWNLOADS}\\文档\\合同.pdf`, to: `${DOWNLOADS}\\合同.pdf` },
      { from: `${DOWNLOADS}\\图片\\a.jpg`, to: `${DOWNLOADS}\\a.jpg` },
    ])
  })
})
