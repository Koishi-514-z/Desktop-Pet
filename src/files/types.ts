// 本地文件、脚本、Office 文档与 PDF 的类型（与 Rust 端的命令对应），不引用 Tauri，Agent 进程中也可以使用

export interface NamedFolder {
  name: string
  path: string
}

export interface FileEntry {
  path: string
  name: string
  isDir: boolean
  size: number
  /** 修改时间，毫秒时间戳 */
  modifiedAt: number | null
  /** 小写的扩展名，不含点 */
  extension: string
}

export interface FileSearchRequest {
  /** 在这些文件夹中查找，为空时查找所有授权文件夹 */
  folders?: string[]
  /** 文件名需要包含的所有关键词 */
  keywords?: string[]
  /** 文件类型（扩展名，不含点） */
  extensions?: string[]
  /** 文件内容需要包含的文字（只检查文本文件） */
  contains?: string
  modifiedAfter?: number
  modifiedBefore?: number
  minSize?: number
  maxSize?: number
  includeDirs?: boolean
  limit?: number
}

export interface FileSearchResult {
  entries: FileEntry[]
  scanned: number
  truncated: boolean
}

export interface FileContent {
  path: string
  name: string
  size: number
  content: string
  truncated: boolean
  totalChars: number
  format: 'text' | 'docx' | 'pptx' | 'pdf' | 'spreadsheet'
  encoding: string | null
}

export type OrganizeBy = 'type' | 'month' | 'extension'

export interface FileMove {
  from: string
  to: string
}

export interface TextEdit {
  /** 要替换的原文，必须在文件中只出现一次 */
  oldText: string
  newText: string
}

export interface WriteRequest {
  path: string
  /** 文件的完整内容：新建文件，或覆盖整个文件 */
  content?: string
  /** 文件已存在时是否允许覆盖 */
  overwrite?: boolean
  /** 依次执行的查找替换 */
  edits?: TextEdit[]
  /** 追加到文件末尾的内容 */
  append?: string
}

export interface WritePreview {
  path: string
  created: boolean
  /** 原文件内容的哈希；新建文件时为 null */
  beforeHash: string | null
  afterHash: string
  /** 一句话说明，如「修改了 2 处」 */
  summary: string
  /** 改动预览：- 开头为删除的行，+ 开头为新增的行 */
  preview: string
  /** 写入使用的编码 */
  encoding: string
}

export interface WriteResult {
  path: string
  created: boolean
  /** 原文件的备份，用于撤销；新建文件时为 null */
  backupId: string | null
  afterHash: string
  summary: string
  preview: string
}

export interface MoveReport {
  moved: FileMove[]
  failed: { from: string, error: string }[]
}

export interface ScriptRuntime {
  /** 脚本类型，如「Python 脚本」 */
  kind: string
  /** 解释器路径；没有找到时为 null */
  path: string | null
}

export interface RunScriptRequest {
  /** 运行 id，用于取消 */
  runId: string
  path: string
  args?: string[]
  /** 工作目录，省略时为脚本所在的文件夹 */
  workingDir?: string
  timeoutSeconds?: number
}

/** 运行前展示给用户确认的信息 */
export interface ScriptInfo {
  path: string
  name: string
  kind: string
  /** 完整的命令 */
  command: string
  workingDir: string
  timeoutSeconds: number
  /** 脚本内容的开头 */
  preview: string
  lines: number
  previewTruncated: boolean
}

export interface ScriptResult {
  command: string
  /** 退出码；被结束时为 null */
  exitCode: number | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  timedOut: boolean
  cancelled: boolean
  durationMs: number
  /** 补充说明，如结束了残留的 Office 后台进程 */
  note: string | null
}

/** 运行前对一个文件的检查结果 */
export interface TargetInfo {
  path: string
  /** 文件是否已经存在（不存在表示将由脚本新建） */
  exists: boolean
  size: number
}

/** 运行前的快照 */
export interface TargetSnapshot {
  path: string
  backupId: string | null
  beforeHash: string | null
}

/** 运行后一个文件的改动 */
export interface TargetChange {
  path: string
  /** 内容有变化（包括新建与删除） */
  changed: boolean
  created: boolean
  deleted: boolean
  /** 运行前的备份，用于撤销 */
  backupId: string | null
  /** 运行后的内容哈希；文件被删除时为 null */
  afterHash: string | null
  /** 无法确认改动时的原因（如文件仍被占用） */
  error: string | null
}

/** 自动检查生成的 Office 文件时发现的问题 */
export interface QualityIssue {
  /** 问题的类别，如 no-animation、white-background */
  code: string
  message: string
}

/** 本机可以用来新建与修改 Office 文件的方式 */
export interface OfficeSupport {
  /** 已安装的 Microsoft Office 程序 */
  word: boolean
  excel: boolean
  powerpoint: boolean
  /** 已安装的 Python 库：python-docx、openpyxl、python-pptx */
  pythonLibraries: string[]
  /** 用来把 HTML 打印成 PDF 的浏览器（Edge、Chrome）；没有时为 null */
  pdfBrowser: string | null
}

export interface PdfPrintRequest {
  /** 运行 id，用于取消（与脚本共用 cancelScript） */
  runId: string
  /** 要生成的 PDF 的完整路径 */
  path: string
  html: string
  timeoutSeconds?: number
}

export interface PdfPrintResult {
  path: string
  pages: number
  size: number
  /** 用来打印的浏览器 */
  browser: string
  durationMs: number
  cancelled: boolean
  timedOut: boolean
}

/** 新 PDF 中的一部分：某个 PDF 的若干页 */
export interface PdfPart {
  path: string
  /** 页码，如「1-3,5,8-」「10-1」（倒序）；省略时为全部页面 */
  pages?: string
  /** 顺时针旋转的角度（90 的倍数） */
  rotate?: number
}

/** 要生成的一个 PDF：依次由几部分组成 */
export interface PdfOutput {
  path: string
  parts: PdfPart[]
}

export interface PdfPartPlan {
  path: string
  /** 源文件的总页数 */
  totalPages: number
  /** 选中的页码，按新文件中的顺序 */
  pages: number[]
  rotate: number
}

export interface PdfOutputPlan {
  path: string
  /** 文件已经存在（将被覆盖） */
  exists: boolean
  pages: number
  parts: PdfPartPlan[]
}

export interface PdfOutputResult {
  path: string
  pages: number
  size: number
}

/** 直接运行的代码的语言 */
export type CodeLanguage = 'python' | 'javascript' | 'powershell' | 'batch' | 'shell'

export interface RunCodeRequest {
  /** 运行 id，用于取消 */
  runId: string
  language: CodeLanguage
  code: string
  args?: string[]
  /** 工作目录，省略时为第一个授权文件夹 */
  workingDir?: string
  timeoutSeconds?: number
  /** 运行结束后，结束脚本启动的、没有正常退出的 Office 后台进程（通过 COM 调用 Office 时使用） */
  cleanupOffice?: boolean
}
