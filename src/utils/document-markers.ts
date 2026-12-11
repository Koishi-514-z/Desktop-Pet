import type { ModelMessage } from 'ai'
import type { DocumentRef } from '@/utils/attachments'
import { messageText } from '@/agent/utils'
import { formatSize } from '@/files/format'

/**
 * 消息中的文档标记「【附文件：id｜文件名｜大小】」的生成与解析。
 * 只有纯函数，Agent 可以直接使用；文档数据的读写见 documents.ts
 */

/**
 * 「Office 文档」技能的 id。定义在这里而不是技能文件中：Agent 的入口按消息中的文件标记预先加载这个技能，
 * 从技能文件引用会形成循环依赖（技能 → stores → 技能列表）
 */
export const OFFICE_SKILL_ID = 'office'

const DOCUMENT_MARKER_REGEX = /【附文件：([\w-]+)/g

/** 附加在用户消息末尾的文档标记 */
export function documentMarkers(documents: DocumentRef[]): string {
  return documents.map((document) => `【附文件：${document.id}｜${document.name}｜${formatSize(document.size)}】`).join('\n')
}

export function parseDocumentIds(text: string): string[] {
  return [...text.matchAll(DOCUMENT_MARKER_REGEX)].map((match) => match[1]!)
}

/** 对话中最近一条带文档的用户消息中的文档 */
export function findLatestDocumentIds(messages: ModelMessage[]): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role !== 'user') continue
    const ids = parseDocumentIds(messageText(message))
    if (ids.length) return ids
  }
  return []
}
