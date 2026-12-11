import type {
  FileContent, FileEntry, FileMove, FileSearchRequest, FileSearchResult, MoveReport, NamedFolder, OfficeSupport, OrganizeBy,
  PdfOutput, PdfOutputPlan, PdfOutputResult, PdfPrintRequest, PdfPrintResult, QualityIssue, RunCodeRequest, RunScriptRequest,
  ScriptInfo, ScriptResult, ScriptRuntime, TargetChange, TargetInfo, TargetSnapshot, WritePreview, WriteRequest, WriteResult,
} from '@/files/types'
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from '@/composables/desktop'

// 类型在 files/types.ts 中（Agent 也要用到，那里不引用 Tauri）
export type * from '@/files/types'

// 对 Rust 端文件命令的封装。所有操作都只能在授权的文件夹内进行（每次都会在 Rust 端重新校验）

function call<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!isTauri) return Promise.reject(new Error('本地文件操作需要在桌面应用中使用'))
  return invoke<T>(command, args)
}

export const filesAvailable = isTauri

export function getDefaultRoots(): Promise<NamedFolder[]> {
  return call('files_default_roots')
}

/** 检查一个文件夹能否被授权，返回规范化后的路径 */
export function validateRoot(path: string): Promise<string> {
  return call('files_validate_root', { path })
}

export function searchFiles(roots: string[], request: FileSearchRequest): Promise<FileSearchResult> {
  return call('files_search', { roots, request })
}

export function listFolder(roots: string[], folder: string, limit?: number): Promise<{ entries: FileEntry[], total: number }> {
  return call('files_list', { roots, folder, limit: limit ?? null })
}

export function readFile(roots: string[], path: string, maxChars?: number): Promise<FileContent> {
  return call('files_read', { roots, path, maxChars: maxChars ?? null })
}

/** 读取授权文件夹中的文件的原始字节（如音频），超过 maxBytes 时报错 */
export async function readFileBytes(roots: string[], path: string, maxBytes: number): Promise<Uint8Array> {
  return new Uint8Array(await call<ArrayBuffer>('files_read_bytes', { roots, path, maxBytes }))
}

/**
 * 读取拖进对话框的文件的文字（不知道它在电脑上的位置，只能把内容发给 Rust 端）。
 * 内容以原始字节发送，不经过 JSON；name 用来判断文件类型。返回结果中的 path 为空
 */
export function extractFileText(name: string, data: ArrayBuffer, maxChars?: number): Promise<FileContent> {
  if (!isTauri) return Promise.reject(new Error('提取文档内容需要在桌面应用中使用'))
  return invoke<FileContent>('files_extract_bytes', new Uint8Array(data), {
    headers: { 'x-file-name': encodeURIComponent(name), ...(maxChars ? { 'x-max-chars': String(maxChars) } : {}) },
  })
}

/** 生成整理计划（不会移动文件） */
export function planOrganize(roots: string[], folder: string, by: OrganizeBy): Promise<FileMove[]> {
  return call('files_plan_organize', { roots, folder, by, utcOffsetMinutes: -new Date().getTimezoneOffset() })
}

/** 执行移动，目标重名时自动加上编号 */
export function moveFiles(roots: string[], moves: FileMove[]): Promise<MoveReport> {
  return call('files_move', { roots, moves })
}

export function createFolder(roots: string[], path: string): Promise<string> {
  return call('files_create_folder', { roots, path })
}

/** 生成写入预览（不会改动文件） */
export function previewWrite(roots: string[], request: WriteRequest): Promise<WritePreview> {
  return call('files_preview_write', { roots, request })
}

/** 写入文件；expectedHash 为预览时原文件的哈希，文件在这期间被改动过时不写入 */
export function writeFile(roots: string[], request: WriteRequest, expectedHash: string | null): Promise<WriteResult> {
  return call('files_write', { roots, request, expectedHash })
}

/**
 * 撤销一次写入：恢复原内容，新建的文件则删除，被脚本删除的文件（afterHash 为 null）从备份恢复；
 * 文件之后又被改动过时不撤销
 */
export function undoWrite(roots: string[], path: string, backupId: string | null, afterHash: string | null): Promise<void> {
  return call('files_undo_write', { roots, path, backupId, afterHash })
}

/** 在系统的文件管理器中显示文件 */
export function revealFile(roots: string[], path: string): Promise<void> {
  return call('files_reveal', { roots, path })
}

// ===== 运行脚本 =====

// ===== 由脚本修改的文件 =====

/** 运行前检查脚本会新建或修改的文件：在授权的文件夹内、没有被其他程序打开（不会改动文件） */
export function checkTargets(roots: string[], paths: string[]): Promise<TargetInfo[]> {
  return call('files_check_targets', { roots, paths })
}

/** 运行前备份脚本会修改的文件 */
export function snapshotTargets(roots: string[], paths: string[]): Promise<TargetSnapshot[]> {
  return call('files_snapshot_targets', { roots, paths })
}

/** 运行后对比文件，返回改动 */
export function settleTargets(roots: string[], snapshots: TargetSnapshot[]): Promise<TargetChange[]> {
  return call('files_settle_targets', { roots, snapshots })
}

/** 自动检查生成的 Office 文件（目前检查演示文稿）；不支持检查的类型返回空列表 */
export function checkOfficeFile(roots: string[], path: string): Promise<QualityIssue[]> {
  return call('office_check', { roots, path })
}

export function getOfficeSupport(): Promise<OfficeSupport> {
  return call('office_support')
}

/** 把 HTML 打印成 PDF。调用前必须已经征得用户同意，并备份要覆盖的文件 */
export function printHtmlToPdf(roots: string[], request: PdfPrintRequest): Promise<PdfPrintResult> {
  return call('pdf_print_html', { roots, request })
}

/** 检查按页重新组合 PDF 的计划（不会改动文件） */
export function planPdfCompose(roots: string[], outputs: PdfOutput[]): Promise<PdfOutputPlan[]> {
  return call('pdf_plan_compose', { roots, outputs })
}

/** 按页重新组合 PDF：合并、拆分、提取、删除、调整顺序、旋转页面。调用前必须已经征得用户同意，并备份要覆盖的文件 */
export function composePdf(roots: string[], outputs: PdfOutput[]): Promise<PdfOutputResult[]> {
  return call('pdf_compose', { roots, outputs })
}

/** 本机可用的脚本解释器 */
export function getScriptRuntimes(): Promise<ScriptRuntime[]> {
  return call('script_runtimes')
}

/** 检查脚本能否运行，返回命令与脚本内容（不会运行脚本） */
export function inspectScript(roots: string[], request: RunScriptRequest): Promise<ScriptInfo> {
  return call('script_inspect', { roots, request })
}

/** 运行脚本，等待结束后返回输出。调用前必须已经征得用户同意 */
export function runScript(roots: string[], request: RunScriptRequest): Promise<ScriptResult> {
  return call('script_run', { roots, request })
}

/** 检查一段代码能否运行，返回命令与完整代码（不会运行） */
export function inspectCode(roots: string[], request: RunCodeRequest): Promise<ScriptInfo> {
  return call('script_inspect_code', { roots, request })
}

/** 直接运行一段代码，不写入用户的文件夹。调用前必须已经征得用户同意 */
export function runCode(roots: string[], request: RunCodeRequest): Promise<ScriptResult> {
  return call('script_run_code', { roots, request })
}

/** 取消正在运行的脚本 */
export function cancelScript(runId: string): Promise<boolean> {
  return call('script_cancel', { runId })
}

/** 用系统浏览器打开网址；在浏览器中运行时打开新标签页 */
export async function openUrl(url: string): Promise<void> {
  if (isTauri) {
    await invoke('open_url', { url })
    return
  }
  window.open(url, '_blank', 'noopener')
}

// 纯函数单独放在 format.ts 中，Agent 可以使用而不依赖 Tauri
export { formatSize } from '@/files/format'
