import { describe, expect, it } from 'vitest'
import { createLoopGuard, stableStringify } from '@/agent/loop'

describe('检测原地打转', () => {
  it('连续第 3 次相同的调用不执行，提醒换一种做法；之后再重复就停止', () => {
    const check = createLoopGuard()
    expect(check('read_file', { path: 'a.txt' })).toEqual({ action: 'run' })
    expect(check('read_file', { path: 'a.txt' })).toEqual({ action: 'run' })
    const third = check('read_file', { path: 'a.txt' })
    expect(third).toMatchObject({ action: 'refuse' })
    expect(third.action === 'refuse' && third.message).toContain('已经连续 2 次用完全相同的参数调用 read_file')
    expect(check('read_file', { path: 'a.txt' })).toMatchObject({ action: 'stop' })
  })

  it('参数不同或者中间有别的调用时不算；键的顺序不同的相同参数算作相同', () => {
    const check = createLoopGuard()
    for (const path of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) expect(check('read_file', { path })).toEqual({ action: 'run' })
    expect(check('run_script', { name: 'x', args: [] })).toEqual({ action: 'run' })
    expect(check('edit_file', { path: 'x' })).toEqual({ action: 'run' })
    expect(check('run_script', { name: 'x', args: [] })).toEqual({ action: 'run' })
    expect(check('run_script', { args: [], name: 'x' })).toEqual({ action: 'run' })
    expect(check('run_script', { args: [], name: 'x' })).toMatchObject({ action: 'refuse' })
  })

  it('提醒过一次后，又在别的调用上打转时停止', () => {
    const check = createLoopGuard()
    for (let i = 0; i < 2; i++) check('search_files', { query: 'x' })
    expect(check('search_files', { query: 'x' })).toMatchObject({ action: 'refuse' })
    expect(check('list_folder', { path: 'D:\\' })).toEqual({ action: 'run' })
    expect(check('list_folder', { path: 'D:\\' })).toEqual({ action: 'run' })
    expect(check('list_folder', { path: 'D:\\' })).toMatchObject({ action: 'stop' })
  })

  it('序列化参数时对象的键排好序', () => {
    expect(stableStringify({ b: 1, a: { d: [2, { f: 1, e: 0 }], c: 3 } })).toBe('{"a":{"c":3,"d":[2,{"e":0,"f":1}]},"b":1}')
    expect(stableStringify(undefined)).toBe('')
  })
})
