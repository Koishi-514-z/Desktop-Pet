import type { DocumentsHost, FilesHost, OfficeHost, ScriptsHost } from '@/agent/host'
import * as api from '@/files/api'
import { useToolsStore } from '@/stores/tools'
import { loadDocument, saveExtracted } from '@/utils/documents'

// 授权文件夹中的文件、脚本、Office 文档与 PDF：调用 Rust 端的命令，授权的文件夹取自设置（tools store）

const tools = () => useToolsStore()
const roots = () => tools().rootPaths

export const filesHost: FilesHost = {
  roots: () => tools().fileRoots,
  resolvePath: (path) => tools().resolvePath(path),
  search: (request) => api.searchFiles(roots(), request),
  list: (folder, limit) => api.listFolder(roots(), folder, limit),
  read: (path, maxChars) => api.readFile(roots(), path, maxChars),
  readBytes: (path, maxBytes) => api.readFileBytes(roots(), path, maxBytes),
  planOrganize: (folder, by) => api.planOrganize(roots(), folder, by),
  move: (moves) => api.moveFiles(roots(), moves),
  previewWrite: (request) => api.previewWrite(roots(), request),
  write: (request, expectedHash) => api.writeFile(roots(), request, expectedHash),
  createFolder: (path) => api.createFolder(roots(), path),
  reveal: (path) => api.revealFile(roots(), path),
  checkTargets: (paths) => api.checkTargets(roots(), paths),
  snapshotTargets: (paths) => api.snapshotTargets(roots(), paths),
  settleTargets: (snapshots) => api.settleTargets(roots(), snapshots),
  recordMoves: (description, moves) => void tools().recordMoves(description, moves),
  recordWrite: (description, result) => void tools().recordWrite(description, result),
  recordChange: (description, change) => void tools().recordScriptChange(description, change),
}

export const scriptsHost: ScriptsHost = {
  runtimes: () => tools().scriptRuntimes,
  inspectScript: (request) => api.inspectScript(roots(), request),
  runScript: (request) => api.runScript(roots(), request),
  inspectCode: (request) => api.inspectCode(roots(), request),
  runCode: (request) => api.runCode(roots(), request),
  cancel: (runId) => api.cancelScript(runId),
  record: (info, args, result) => void tools().recordScriptRun(info, args, result),
}

export const officeHost: OfficeHost = {
  support: () => tools().officeSupport,
  check: (path) => api.checkOfficeFile(roots(), path),
  printHtmlToPdf: (request) => api.printHtmlToPdf(roots(), request),
  planPdfCompose: (outputs) => api.planPdfCompose(roots(), outputs),
  composePdf: (outputs) => api.composePdf(roots(), outputs),
}

/** 对话中发送的文档：数据在 IndexedDB 中，交给 Rust 端提取内容 */
export const documentsHost: DocumentsHost = {
  get: async (id) => {
    const document = await loadDocument(id)
    return document && { name: document.name, ...(document.extracted ? { extracted: document.extracted } : {}) }
  },
  extract: async (id, maxChars) => {
    const document = await loadDocument(id)
    if (!document) throw new Error(`找不到文件 ${id}，它可能已经被删除`)
    const file = await api.extractFileText(document.name, await document.data.arrayBuffer(), maxChars)
    const extracted = { content: file.content, format: file.format, totalChars: file.totalChars }
    await saveExtracted(id, extracted)
    return extracted
  },
}
