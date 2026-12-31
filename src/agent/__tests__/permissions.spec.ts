import type { PermissionRequest } from '@/agent/types'
import { describe, expect, it } from 'vitest'
import { attachPermissionFeedback, folderOf, folderScope, isWithinFolder, permissionReplyOf, scopeAllows } from '@/agent/permissions'

describe('授权的回应', () => {
  it('兼容只回答是否允许的宿主；说明去掉首尾空白，空的不要', () => {
    expect(permissionReplyOf(true)).toEqual({ allowed: true })
    expect(permissionReplyOf(false)).toEqual({ allowed: false })
    expect(permissionReplyOf(undefined)).toEqual({ allowed: false })
    expect(permissionReplyOf({ allowed: false, feedback: ' 另存一份 ' })).toEqual({ allowed: false, feedback: '另存一份' })
    expect(permissionReplyOf({ allowed: false, feedback: '  ' })).toEqual({ allowed: false })
  })

  it('说明附在工具的结果中', () => {
    expect(attachPermissionFeedback({ written: false }, ['别覆盖'])).toMatchObject({ written: false, userFeedback: '别覆盖' })
    expect(attachPermissionFeedback('没有写入', ['别覆盖', '另存一份'])).toMatchObject({ result: '没有写入', userFeedback: '别覆盖\n另存一份' })
  })
})

describe('「始终允许」的范围', () => {
  it('文件所在的文件夹与按钮上的说明', () => {
    expect(folderOf('D:\\项目\\src\\a.ts')).toBe('D:\\项目\\src')
    expect(folderOf('D:\\a.txt')).toBe('D:\\')
    expect(folderOf('/home/me/a.txt')).toBe('/home/me')
    expect(folderOf('/a.txt')).toBe('/')
    expect(folderScope('C:\\Users\\me\\Downloads\\a.txt')).toEqual({ key: 'C:\\Users\\me\\Downloads', label: '写入「Downloads」文件夹中的文件', match: 'folder' })
    expect(folderScope('D:\\a.txt').label).toBe('写入 D 盘中的文件')
  })

  it('文件夹中的子文件夹也算；Windows 的路径不区分大小写与分隔符；名字相近的文件夹不算', () => {
    expect(isWithinFolder('D:\\项目', 'D:\\项目')).toBe(true)
    expect(isWithinFolder('D:\\项目\\src', 'd:/项目/')).toBe(true)
    expect(isWithinFolder('D:\\项目2', 'D:\\项目')).toBe(false)
    expect(isWithinFolder('D:\\', 'D:\\')).toBe(true)
    expect(isWithinFolder('D:\\其他', 'D:\\')).toBe(true)
    expect(isWithinFolder('/home/Me/a', '/home/me')).toBe(false)
  })

  it('带有 .. 的路径不在范围内（可能跳出文件夹）', () => {
    expect(isWithinFolder('D:\\项目\\..\\Windows', 'D:\\项目')).toBe(false)
    expect(isWithinFolder('D:\\项目\\.\\src', 'D:\\项目')).toBe(false)
  })

  it('规则只对同类、同一种范围的请求生效', () => {
    const rule = { kind: 'files-write', key: 'D:\\项目', label: '写入「项目」文件夹中的文件', match: 'folder' as const }
    const request = (kind: string, scope?: PermissionRequest['scope']): PermissionRequest => ({ kind, title: '写入', reason: '测试', ...(scope ? { scope } : {}) })
    expect(scopeAllows(rule, request('files-write', folderScope('D:\\项目\\a.txt')))).toBe(true)
    expect(scopeAllows(rule, request('files-write', folderScope('D:\\其他\\a.txt')))).toBe(false)
    expect(scopeAllows(rule, request('script-run', folderScope('D:\\项目\\a.txt')))).toBe(false)
    // 没有范围的请求（如整理文件夹）不受影响
    expect(scopeAllows(rule, request('files-write'))).toBe(false)

    const app = { kind: 'apps-close-window', key: '记事本', label: '关闭「记事本」的窗口', match: 'exact' as const }
    expect(scopeAllows(app, request('apps-close-window', { key: '记事本', label: '', match: 'exact' }))).toBe(true)
    expect(scopeAllows(app, request('apps-close-window', { key: '记事本2', label: '', match: 'exact' }))).toBe(false)
  })
})
