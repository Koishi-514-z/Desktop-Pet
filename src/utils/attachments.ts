// 对话中的附件（图片、音频、文档）的类型：数据保存在 IndexedDB 中（见 images.ts、audios.ts、documents.ts），
// 消息里只记录引用。这里只有类型，不引用 IndexedDB 或 Vue，Agent 进程中也可以使用

/**
 * 对话中的图片：数据保存在 IndexedDB 中（localStorage 容量太小，放不下截图），
 * 消息里只记录图片 id 与尺寸。
 */
export interface StoredImage {
  id: string
  /** 图片的 data URL */
  dataUrl: string
  mediaType: string
  width: number
  height: number
  createdAt: number
}

/** 消息中引用的图片 */
export interface ImageRef {
  id: string
  width: number
  height: number
}

/** 转录出的一段话，时间以秒计 */
export interface TranscriptSegment {
  start: number
  end: number
  text: string
}

export interface Transcript {
  /** 用哪个语音识别服务转录的 */
  provider: string
  segments: TranscriptSegment[]
}

export interface StoredAudio {
  id: string
  name: string
  mediaType: string
  size: number
  /** 时长（秒），无法获取时为 0 */
  duration: number
  data: Blob
  createdAt: number
  transcript?: Transcript
}

/** 消息中引用的音频 */
export interface AudioRef {
  id: string
  name: string
  duration: number
  size: number
}

/** 提取出的文字 */
export interface ExtractedText {
  content: string
  /** docx、pptx、pdf、spreadsheet */
  format: string
  /** 内容的总字数（content 可能被截断） */
  totalChars: number
}

export interface StoredDocument {
  id: string
  name: string
  mediaType: string
  size: number
  data: Blob
  createdAt: number
  extracted?: ExtractedText
}

/** 消息中引用的文档 */
export interface DocumentRef {
  id: string
  name: string
  size: number
}
