import type { PermissionReply, PermissionRequest, PermissionScope } from '@/agent/types'

/**
 * 授权相关的小工具：
 * - 用户拒绝时可以说明原因或要求（如「别覆盖，另存一份」），执行模块把它附在这次工具调用的结果中交给模型（见 executor.ts）；
 * - 「始终允许」可以只对一个范围（如某个文件夹），由界面保存规则、按这里的规则判断（见 stores/agent.ts）
 */

/** 宿主的回应：只回答是否允许的宿主（如测试、旧的界面）也兼容 */
export function permissionReplyOf(reply: boolean | PermissionReply | null | undefined): PermissionReply {
  if (reply && typeof reply === 'object') return { allowed: reply.allowed === true, ...(reply.feedback?.trim() ? { feedback: reply.feedback.trim() } : {}) }
  return { allowed: reply === true }
}

/** 交给模型的说明：用户拒绝了，并说了要怎么做 */
export const PERMISSION_FEEDBACK_NOTE = '用户拒绝了这次操作，并说明了原因或要求（userFeedback）：按用户说的调整做法后再继续（如换一种方式、换一个位置）；不要原样重试被拒绝的操作'

/** 把用户拒绝时的说明附在工具的结果中 */
export function attachPermissionFeedback(output: unknown, feedback: string[]): unknown {
  const fields = { userFeedback: feedback.join('\n'), userFeedbackNote: PERMISSION_FEEDBACK_NOTE }
  return output && typeof output === 'object' && !Array.isArray(output) ? { ...output, ...fields } : { result: output, ...fields }
}

// ===== 「始终允许」的范围 =====

/** 文件所在的文件夹（保留原来的分隔符） */
export function folderOf(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  if (index < 0) return path
  // 盘符根目录（D:\a.txt → D:\）与 Unix 的根目录保留分隔符
  if (index === 0 || /^[a-z]:$/i.test(path.slice(0, index))) return path.slice(0, index + 1)
  return path.slice(0, index)
}

function baseName(folder: string): string {
  const trimmed = folder.replace(/[\\/]+$/, '')
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || folder
}

/** 写入文件的授权范围：这个文件所在的文件夹（其中的子文件夹也算） */
export function folderScope(path: string): PermissionScope {
  const folder = folderOf(path)
  const drive = /^([a-z]):[\\/]?$/i.exec(folder)
  const label = drive ? `写入 ${drive[1]!.toUpperCase()} 盘中的文件` : `写入「${baseName(folder)}」文件夹中的文件`
  return { key: folder, label, match: 'folder' }
}

/** 保存的「始终允许」的范围 */
export interface AllowedScope extends PermissionScope {
  kind: string
}

/**
 * 统一路径的写法再比较：分隔符统一为 /，去掉末尾的分隔符；Windows 的路径不区分大小写。
 * 带有 . 或 .. 的路径不做比较（可能跳出文件夹），返回 null
 */
function normalizePath(path: string): string | null {
  const windows = /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\')
  const parts = path.split(/[\\/]+/)
  if (parts.some((part) => part === '.' || part === '..')) return null
  const joined = parts.join('/').replace(/\/+$/, '')
  return windows ? joined.toLowerCase() : joined
}

/** 路径是不是在文件夹中（或者就是这个文件夹） */
export function isWithinFolder(path: string, folder: string): boolean {
  const target = normalizePath(path)
  const base = normalizePath(folder)
  if (target === null || base === null || !base) return false
  return target === base || target.startsWith(`${base}/`)
}

/** 保存的规则是否允许这次请求 */
export function scopeAllows(rule: AllowedScope, request: PermissionRequest): boolean {
  const { scope } = request
  if (!scope || rule.kind !== request.kind || rule.match !== scope.match) return false
  return rule.match === 'folder' ? isWithinFolder(scope.key, rule.key) : rule.key === scope.key
}

/** 两条规则是不是同一个范围（保存时去重） */
export function sameScope(a: AllowedScope, b: AllowedScope): boolean {
  if (a.kind !== b.kind || a.match !== b.match) return false
  return a.match === 'folder' ? normalizePath(a.key) === normalizePath(b.key) : a.key === b.key
}
