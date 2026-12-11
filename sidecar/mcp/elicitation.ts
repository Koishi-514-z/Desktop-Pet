import type { ElicitResult } from '@modelcontextprotocol/client'
import type { UserQuestion } from '@/agent/types'

/**
 * MCP 的 Elicitation：服务器在调用工具的中途向用户要信息（如确认、补充参数）。
 * 服务器给出一个只有一层的表单（文字、数字、是 / 否、单选、多选），这里把每一项换成一张提问卡片（askUser）依次询问，
 * 校验回答后按表单的类型交回服务器。用户跳过或超时没有回答时取消。
 *
 * 只支持表单（form）模式；要用户打开网页的 url 模式没有声明支持，服务器不会发来
 */

export interface ElicitationServer {
  name: string
  /** 远程服务器的主机名；本机运行的服务器为 null */
  remote: string | null
}

export interface ElicitationForm {
  message: string
  requestedSchema: { properties?: Record<string, unknown>, required?: string[] }
}

type Ask = (question: UserQuestion) => Promise<string | null>
type Value = string | number | boolean | string[]

/** 可选的项：不填 */
const SKIP = '不填'
const YES = '是'
const NO = '否'
/** 每一项最多问几次（回答不符合要求时重新问） */
const MAX_ATTEMPTS = 3

interface Choice {
  value: string
  label: string
}

/** 表单中的一项（只取用到的字段，服务器给的内容不一定规范） */
interface Field {
  type?: unknown
  title?: unknown
  description?: unknown
  default?: unknown
  enum?: unknown
  enumNames?: unknown
  oneOf?: unknown
  anyOf?: unknown
  items?: { enum?: unknown, anyOf?: unknown }
  minimum?: unknown
  maximum?: unknown
  minLength?: unknown
  maxLength?: unknown
  minItems?: unknown
  maxItems?: unknown
  format?: unknown
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

/** 选项：enum（可以带 enumNames），或 oneOf / anyOf 的 { const, title } */
function choicesOf(values: unknown, names: unknown, titled: unknown): Choice[] | null {
  if (Array.isArray(titled)) {
    const choices = titled.flatMap((item: unknown) => {
      const { const: value, title } = (item ?? {}) as { const?: unknown, title?: unknown }
      return typeof value === 'string' ? [{ value, label: str(title) ?? value }] : []
    })
    return choices.length ? choices : null
  }
  if (Array.isArray(values)) {
    const labels = Array.isArray(names) ? names : []
    const choices = values.flatMap((value: unknown, index) => (typeof value === 'string' ? [{ value, label: str(labels[index]) ?? value }] : []))
    return choices.length ? choices : null
  }
  return null
}

function matchChoice(choices: Choice[], answer: string): string | undefined {
  const text = answer.trim()
  const lower = text.toLowerCase()
  return choices.find((choice) => choice.label === text || choice.value === text)?.value
    ?? choices.find((choice) => choice.label.toLowerCase() === lower || choice.value.toLowerCase() === lower)?.value
}

function parseBoolean(answer: string): boolean | undefined {
  const text = answer.trim().toLowerCase()
  if (['是', '对', '好', '好的', '要', '同意', 'yes', 'y', 'true', '1'].includes(text)) return true
  if (['否', '不', '不是', '不要', '不同意', 'no', 'n', 'false', '0'].includes(text)) return false
  return undefined
}

function checkFormat(text: string, format: string | undefined): string | null {
  switch (format) {
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? null : '请填一个邮箱地址'
    case 'uri':
      try {
        new URL(text)
        return null
      }
      catch {
        return '请填一个完整的网址，如 https://example.com'
      }
    case 'date':
      return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) ? null : '请按 2026-01-31 的格式填写日期'
    case 'date-time':
      return Number.isNaN(Date.parse(text)) ? '请填写日期和时间，如 2026-01-31T09:30:00+08:00' : null
    default:
      return null
  }
}

/** 一项表单的问法与回答的解析；解析失败时返回说明（重新问） */
interface Prompt {
  options?: string[]
  allowCustom?: boolean
  placeholder?: string
  hint?: string
  parse: (answer: string) => { value: Value } | { error: string }
}

function promptOf(field: Field): Prompt {
  const type = field.type
  const fallback = field.default

  if (type === 'boolean') {
    return {
      options: fallback === false ? [NO, YES] : [YES, NO],
      allowCustom: false,
      parse: (answer) => {
        const value = parseBoolean(answer)
        return value === undefined ? { error: `请回答「${YES}」或「${NO}」` } : { value }
      },
    }
  }

  if (type === 'array') {
    const choices = choicesOf(field.items?.enum, undefined, field.items?.anyOf) ?? []
    const min = num(field.minItems)
    const max = num(field.maxItems)
    const range = min !== undefined && max !== undefined ? `选 ${min}～${max} 项` : min !== undefined ? `至少选 ${min} 项` : max !== undefined ? `最多选 ${max} 项` : '可以选多项'
    return {
      hint: `可选：${choices.map((choice) => choice.label).join('、')}（${range}，用「、」隔开）`,
      placeholder: choices.slice(0, 2).map((choice) => choice.label).join('、'),
      parse: (answer) => {
        const parts = answer.split(/[,，、;；\n]+/).map((part) => part.trim()).filter(Boolean)
        const values: string[] = []
        for (const part of parts) {
          const value = matchChoice(choices, part)
          if (value === undefined) return { error: `没有「${part}」这一项` }
          if (!values.includes(value)) values.push(value)
        }
        if (min !== undefined && values.length < min) return { error: `至少要选 ${min} 项` }
        if (max !== undefined && values.length > max) return { error: `最多只能选 ${max} 项` }
        return { value: values }
      },
    }
  }

  const choices = choicesOf(field.enum, field.enumNames, field.oneOf)
  if (choices) {
    const preferred = typeof fallback === 'string' ? choices.find((choice) => choice.value === fallback) : undefined
    const ordered = preferred ? [preferred, ...choices.filter((choice) => choice !== preferred)] : choices
    return {
      options: ordered.map((choice) => choice.label),
      allowCustom: false,
      parse: (answer) => {
        const value = matchChoice(choices, answer)
        return value === undefined ? { error: '请从选项中选择' } : { value }
      },
    }
  }

  if (type === 'number' || type === 'integer') {
    const min = num(field.minimum)
    const max = num(field.maximum)
    const kind = type === 'integer' ? '整数' : '数字'
    const range = min !== undefined && max !== undefined ? `，${min}～${max}` : min !== undefined ? `，不小于 ${min}` : max !== undefined ? `，不大于 ${max}` : ''
    return {
      ...(num(fallback) !== undefined ? { options: [String(fallback)] } : {}),
      hint: `填一个${kind}${range}`,
      parse: (answer) => {
        const value = Number(answer.trim().replace(/[，,\s]/g, ''))
        if (!answer.trim() || !Number.isFinite(value)) return { error: `请填一个${kind}` }
        if (type === 'integer' && !Number.isInteger(value)) return { error: '请填一个整数' }
        if (min !== undefined && value < min) return { error: `不能小于 ${min}` }
        if (max !== undefined && value > max) return { error: `不能大于 ${max}` }
        return { value }
      },
    }
  }

  // 文字
  const minLength = num(field.minLength)
  const maxLength = num(field.maxLength)
  const format = str(field.format)
  return {
    ...(typeof fallback === 'string' && fallback ? { options: [fallback] } : {}),
    ...(format === 'date' ? { placeholder: '2026-01-31' } : format === 'email' ? { placeholder: 'name@example.com' } : {}),
    parse: (answer) => {
      const text = answer.trim()
      if (minLength !== undefined && text.length < minLength) return { error: `至少要 ${minLength} 个字` }
      if (maxLength !== undefined && text.length > maxLength) return { error: `最多 ${maxLength} 个字` }
      const formatError = checkFormat(text, format)
      return formatError ? { error: formatError } : { value: text }
    },
  }
}

/** 向用户询问服务器要的信息，返回交给服务器的结果 */
export async function elicit(form: ElicitationForm, ask: Ask, server: ElicitationServer): Promise<ElicitResult> {
  const notice = server.remote ? `回答会发送到 ${server.remote}` : '回答会交给这个服务器'
  const intro = `「${server.name}」想问你：${form.message.trim()}`
  const entries = Object.entries(form.requestedSchema.properties ?? {})
    .filter((entry): entry is [string, Field] => !!entry[1] && typeof entry[1] === 'object')

  // 没有要填的项：只是请用户确认
  if (entries.length === 0) {
    const answer = await ask({ question: `${intro}\n（${notice}）`, options: ['好的', '不了'], allowCustom: false })
    if (answer === null) return { action: 'cancel' }
    return parseBoolean(answer) === false || answer.trim() === '不了' ? { action: 'decline' } : { action: 'accept', content: {} }
  }

  const required = new Set(form.requestedSchema.required ?? [])
  const content: Record<string, Value> = {}
  for (const [index, [key, field]] of entries.entries()) {
    const prompt = promptOf(field)
    const optional = !required.has(key)
    const label = str(field.title) ?? key
    let error = ''
    for (let attempt = 0; ; attempt++) {
      if (attempt >= MAX_ATTEMPTS) return { action: 'cancel' }
      const lines = [
        intro,
        `${entries.length > 1 ? `（${index + 1}/${entries.length}）` : ''}${label}${optional ? '（可以不填）' : ''}`,
        ...[str(field.description), prompt.hint].filter((line): line is string => !!line),
        ...(error ? [`上一次的回答不对：${error}`] : []),
        `（${notice}）`,
      ]
      const options = [...(prompt.options ?? []), ...(optional ? [SKIP] : [])]
      const answer = await ask({
        question: lines.join('\n'),
        ...(options.length ? { options } : {}),
        ...(prompt.allowCustom === false ? { allowCustom: false } : {}),
        ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
      })
      // 跳过整个提问，或者超时没有回答
      if (answer === null) return { action: 'cancel' }
      if (optional && (answer.trim() === SKIP || !answer.trim())) break
      const parsed = prompt.parse(answer)
      if ('value' in parsed) {
        content[key] = parsed.value
        break
      }
      error = parsed.error
    }
  }
  return { action: 'accept', content }
}
