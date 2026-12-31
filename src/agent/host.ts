import type { NormalizedBox, Rect } from '@/guide/geometry'
import type { Mark } from '@/guide/marks'
import type { ScreenGuide } from '@/guide/types'
import type {
  FileContent,
  FileEntry,
  FileMove,
  FileSearchRequest,
  FileSearchResult,
  MoveReport,
  NamedFolder,
  OfficeSupport,
  OrganizeBy,
  PdfOutput,
  PdfOutputPlan,
  PdfOutputResult,
  PdfPrintRequest,
  PdfPrintResult,
  QualityIssue,
  RunCodeRequest,
  RunScriptRequest,
  ScriptInfo,
  ScriptResult,
  ScriptRuntime,
  TargetChange,
  TargetInfo,
  TargetSnapshot,
  WritePreview,
  WriteRequest,
  WriteResult,
} from '@/files/types'
import type { AddOutcome, KnowledgeDocument, SearchHit } from '@/knowledge/types'
import type { ListedMemory, Memory, MemoryCategory, SearchResult as MemorySearchResult } from '@/memory/types'
import type { StoredReport } from '@/research/types'
import type { Schedule, ScheduleInput, SchedulePatch } from '@/schedules/model'
import type { Task, TaskInput } from '@/tasks/model'
import type { AppWindow, InstalledApp, Monitor, WindowAction, WindowRect } from '@/utils/apps'
import type { AudioRef, ExtractedText, ImageRef, StoredAudio, StoredImage, Transcript } from '@/utils/attachments'
import type { SystemSnapshot } from '@/utils/diagnostics'
import type { WindowInfo, WindowInspection } from '@/utils/screen'
import type { WebPage, WebSearchResponse } from '@/web/types'

/**
 * 宿主（AgentHost）：Agent 之外的、技能需要用到的能力——本机文件、脚本、截屏、窗口、待办、记忆、知识库、
 * 网页、对话中的附件等。技能只通过 getSkillContext(options).host 使用它们，不直接引用 store、Tauri 或浏览器 API，
 * 这样 Agent 可以在不同的环境中运行：现在由界面（src/host/）实现，以后 Agent 移到独立进程时改为远程调用。
 *
 * 约定：
 * - 异步方法是具体的操作，以后会变成跨进程调用；参数与返回值尽量是可以序列化的普通数据；
 * - 同步方法只读取宿主当前的状态（如授权的文件夹、本机的解释器），在独立进程中由宿主同步一份副本；
 * - 授权的文件夹由宿主掌握：文件相关的操作不需要（也不能）由技能指定可以访问哪些文件夹。
 */
export interface AgentHost {
  files: FilesHost
  scripts: ScriptsHost
  office: OfficeHost
  documents: DocumentsHost
  images: ImagesHost
  audio: AudioHost
  screen: ScreenHost
  guide: GuideHost
  apps: AppsHost
  diagnostics: DiagnosticsHost
  web: WebHost
  research: ResearchHost
  tasks: TasksHost
  schedules: SchedulesHost
  memory: MemoryHost
  knowledge: KnowledgeHost
  background: BackgroundHost
}

/** 授权文件夹中的文件（Rust 端会再次校验路径是否在授权的文件夹中） */
export interface FilesHost {
  /** 用户授权访问的文件夹 */
  roots: () => NamedFolder[]
  /** 把用户或模型给出的路径解析为完整路径：支持以授权文件夹的名称开头（如「下载/发票」） */
  resolvePath: (path: string) => string
  search: (request: FileSearchRequest) => Promise<FileSearchResult>
  list: (folder: string, limit?: number) => Promise<{ entries: FileEntry[], total: number }>
  read: (path: string, maxChars?: number) => Promise<FileContent>
  readBytes: (path: string, maxBytes: number) => Promise<Uint8Array>
  /** 整理文件夹的移动计划（不会移动文件） */
  planOrganize: (folder: string, by: OrganizeBy) => Promise<FileMove[]>
  move: (moves: FileMove[]) => Promise<MoveReport>
  /** 生成写入的改动预览（不会改动文件） */
  previewWrite: (request: WriteRequest) => Promise<WritePreview>
  /** 写入文件；文件在预览之后被改动过（内容哈希不再是 expectedHash）时失败 */
  write: (request: WriteRequest, expectedHash: string | null) => Promise<WriteResult>
  createFolder: (path: string) => Promise<string>
  /** 在系统的文件管理器中显示 */
  reveal: (path: string) => Promise<void>
  /** 检查脚本要新建或修改的文件：在授权的文件夹中、没有被其他程序打开 */
  checkTargets: (paths: string[]) => Promise<TargetInfo[]>
  /** 运行脚本前备份这些文件 */
  snapshotTargets: (paths: string[]) => Promise<TargetSnapshot[]>
  /** 运行脚本后对比文件，得出改动 */
  settleTargets: (snapshots: TargetSnapshot[]) => Promise<TargetChange[]>
  /** 记录文件操作，以便在设置中撤销 */
  recordMoves: (description: string, moves: FileMove[]) => void
  recordWrite: (description: string, result: WriteResult) => void
  recordChange: (description: string, change: TargetChange) => void
}

/** 运行脚本与代码 */
export interface ScriptsHost {
  /** 本机的解释器 */
  runtimes: () => ScriptRuntime[]
  /** 检查脚本（路径、类型、解释器），返回展示给用户确认的信息 */
  inspectScript: (request: RunScriptRequest) => Promise<ScriptInfo>
  runScript: (request: RunScriptRequest) => Promise<ScriptResult>
  inspectCode: (request: RunCodeRequest) => Promise<ScriptInfo>
  runCode: (request: RunCodeRequest) => Promise<ScriptResult>
  /** 结束按 runId 运行的脚本（或打印 PDF 等操作） */
  cancel: (runId: string) => Promise<boolean>
  /** 记录运行过的脚本，显示在设置中 */
  record: (info: ScriptInfo, args: string[], result: ScriptResult) => void
}

/** Office 文档与 PDF */
export interface OfficeHost {
  /** 本机可以用哪些方式处理 Office 文件；还没有检测时为 null */
  support: () => OfficeSupport | null
  /** 自动检查 Office 文件中常见的问题 */
  check: (path: string) => Promise<QualityIssue[]>
  /** 把 HTML 打印成 PDF（用本机的浏览器） */
  printHtmlToPdf: (request: PdfPrintRequest) => Promise<PdfPrintResult>
  /** 按页重新组合 PDF 的计划（检查页码，不会生成文件） */
  planPdfCompose: (outputs: PdfOutput[]) => Promise<PdfOutputPlan[]>
  composePdf: (outputs: PdfOutput[]) => Promise<PdfOutputResult[]>
}

/** 用户在对话中发送的文档（消息中的【附文件：…】） */
export interface DocumentsHost {
  /** 文档的名称与提取过的内容；找不到时为 undefined */
  get: (id: string) => Promise<{ name: string, extracted?: ExtractedText } | undefined>
  /** 提取文档的内容并保存，之后追问时不用重新提取 */
  extract: (id: string, maxChars: number) => Promise<ExtractedText>
}

/** 对话中的图片（消息中的【附图：…】） */
export interface ImagesHost {
  load: (id: string) => Promise<StoredImage | undefined>
  /** 保存一张图片（data URL，如截图），返回可以附加到消息上的引用 */
  add: (dataUrl: string) => Promise<ImageRef>
}

/** 对话中的音频：音频本身（不含数据） */
export type AudioInfo = Omit<StoredAudio, 'data'>

/** 对话中的音频（消息中的【附音频：…】）。解码需要浏览器，由宿主完成 */
export interface AudioHost {
  get: (id: string) => Promise<AudioInfo | undefined>
  /** 读取授权文件夹中的音频文件，保存为对话中的音频 */
  importFile: (path: string) => Promise<AudioRef>
  /** 转录说话的内容（解码、分段、交给语音识别服务）并保存结果；onProgress 报告完成了几段 */
  transcribe: (id: string, options: { signal?: AbortSignal, onProgress?: (done: number, total: number) => void }) => Promise<Transcript>
  /** 解码后截取开头最多 maxSeconds 秒，编码为 WAV（交给能听音频的模型） */
  clip: (id: string, maxSeconds: number) => Promise<{ wav: Uint8Array, seconds: number, totalSeconds: number, truncated: boolean }>
}

/** 查看屏幕上的窗口 */
export interface ScreenHost {
  /** 截图的目标窗口：用户最近使用的、不属于桌宠的窗口；找不到时为 null */
  targetWindow: () => Promise<WindowInfo | null>
  /** 截取窗口，返回 PNG 图片的 data URL */
  capture: (windowId: number) => Promise<string>
  /** 截取窗口，并找出其中可以操作的界面元素与每一段文字 */
  inspect: (windowId: number) => Promise<WindowInspection>
}

/** 屏幕指引：在截图上标注，在桌宠的窗口中画出箭头与高亮框 */
export interface GuideHost {
  /** 在截图上标出界面元素与文字的编号，返回标好的截图 */
  drawMarks: (image: string, marks: Mark[], window: Rect) => Promise<string>
  /** 裁出截图的一部分（相对坐标）并放大 */
  crop: (image: string, box: NormalizedBox) => Promise<string>
  /** 可以画标注的区域：桌宠窗口在屏幕上的位置（不在桌面应用中时为 null）与窗口的大小 */
  overlay: () => Promise<{ geometry: { x: number, y: number, scale: number } | null, viewport: Rect }>
  show: (guide: ScreenGuide) => void
  dismiss: () => void
}

/** 应用程序与窗口 */
export interface AppsHost {
  listWindows: () => Promise<{ windows: AppWindow[], monitors: Monitor[] }>
  listInstalled: () => Promise<InstalledApp[]>
  launch: (appId: string) => Promise<void>
  windowAction: (windowId: number, action: WindowAction) => Promise<void>
  setWindowRects: (rects: WindowRect[]) => Promise<void>
}

export interface DiagnosticsHost {
  /** 采样约 1 秒，读取系统状态 */
  snapshot: () => Promise<SystemSnapshot>
}

/** 网页搜索与读取网页 */
export interface WebHost {
  /** 是否配置了搜索服务 */
  canSearch: () => boolean
  search: (query: string, options?: { limit?: number, signal?: AbortSignal }) => Promise<WebSearchResponse>
  fetchPage: (url: string, options?: { maxChars?: number, signal?: AbortSignal }) => Promise<WebPage>
}

/** 深度研究的报告 */
export interface ResearchHost {
  /** 保存报告，返回带有 id 的报告 */
  saveReport: (report: Omit<StoredReport, 'id' | 'createdAt'>) => Promise<StoredReport>
  /** 读取报告；省略 id 时为最近的一份 */
  loadReport: (id?: string) => Promise<StoredReport | undefined>
}

/** 待办任务 */
export interface TasksHost {
  list: () => Promise<Task[]>
  create: (input: TaskInput) => Promise<Task>
  update: (id: string, patch: Partial<TaskInput>) => Promise<Task>
  /** 完成任务；重复的任务会生成下一次 */
  complete: (id: string) => Promise<{ task: Task, next?: Task }>
  /** 删除任务，返回删除了的任务 */
  delete: (ids: string[]) => Promise<Task[]>
}

/** 定时任务：到时间由界面在后台运行 */
export interface SchedulesHost {
  list: () => Promise<Schedule[]>
  create: (input: ScheduleInput) => Promise<Schedule>
  update: (id: string, patch: SchedulePatch) => Promise<Schedule>
  /** 删除定时任务，返回删除了的 */
  delete: (ids: string[]) => Promise<Schedule[]>
  /** 现在就运行一次（不等它做完） */
  run: (id: string) => Promise<void>
}

/** 长期记忆 */
export interface MemoryHost {
  list: (options: { category?: MemoryCategory, limit?: number }) => Promise<ListedMemory[]>
  /** 查找与话题相关的记忆（只是查看，不记录访问） */
  search: (query: string) => Promise<MemorySearchResult['memories']>
  get: (ids: number[]) => Promise<Memory[]>
  /** 忘掉记忆（归档，可以在设置中撤销），返回忘掉了几条 */
  forget: (ids: number[]) => Promise<number>
}

/** 本地知识库 */
export interface KnowledgeHost {
  /** 已经读取到的文档（不会重新读取），用于技能目录 */
  documents: () => KnowledgeDocument[]
  /** 列出文档：refresh 为 true 时重新读取，否则只在还没有读取过时读取 */
  list: (options?: { refresh?: boolean }) => Promise<KnowledgeDocument[]>
  search: (query: string, options: { limit?: number, documentIds?: number[] }) => Promise<{ hits: SearchHit[], keywordOnly?: string }>
  addPaths: (paths: string[]) => Promise<AddOutcome[]>
  /** 把用户在对话中发送的文件加入知识库；找不到的文件在结果中注明 */
  addDocuments: (ids: string[]) => Promise<AddOutcome[]>
  /** 是否配置了 Embedding 模型（没有时只能按关键词检索） */
  canEmbed: () => boolean
  /** 等待新加入的文档生成向量，超时返回 false（在后台继续） */
  waitForIndexing: (timeout: number) => Promise<boolean>
  remove: (ids: number[]) => Promise<number>
}

/** 一个正在后台进行的任务（如深度研究） */
export interface BackgroundTaskInfo {
  id: string
  /** 用户当时的请求，如「调研一下开源 TTS」 */
  title: string
  startedAt: number
  /** 最近的进度，如「深度研究：阅读网页」；还没有时为空 */
  progress: string
  /** 是否可以补充要求 */
  steerable: boolean
}

/** 后台任务：用户转到后台，或者因为要运行很久自动转到后台的任务，由界面管理 */
export interface BackgroundHost {
  /** 正在进行的后台任务 */
  tasks: () => BackgroundTaskInfo[]
  /** 给任务补充要求：任务当前这一步做完后会看到 */
  steer: (id: string, text: string) => Promise<void>
  /** 停止任务，已经做的部分不再汇报 */
  stop: (id: string) => Promise<void>
}
