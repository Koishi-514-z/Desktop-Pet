import type { CharacterTurn } from '@/character/types'
import { formatDate } from '@/agent/utils'
import { clamp, fade } from '@/character/modules/utils'

/**
 * 和用户的关系的数据，以及不需要模型的部分：熟悉度怎么算、相处的节奏怎么统计、各条目怎么随时间淡化
 */

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/** 人设中的关系（由人设得出）：关系的起点 */
export interface RelationshipOrigin {
  /** 设定中角色和用户是什么关系，以「你」称呼角色（如「你是用户从小一起长大的青梅竹马」）；人设没有提到时为空 */
  role: string
  /** 一开始有多熟悉，0~100 */
  familiarity: number
  /** 角色一开始对用户的好感，0~100 */
  affection: number
}

/** 相处的节奏：都由每轮对话统计得出，不需要模型 */
export interface Rhythm {
  /** 第一次聊天的时间，还没聊过时为 0 */
  metAt: number
  /** 用户上一次找角色说话的时间 */
  lastChatAt: number
  /** 用户找角色说话的轮数（普通聊天和请角色办事，不算主动交互和提醒） */
  chats: number
  /** 聊过天的日子有几天 */
  days: number
  /** 最近一次聊天的日期（本地时间，YYYY-MM-DD） */
  lastDate: string
  /** 连续每天都聊天的天数，以及最长的纪录 */
  streak: number
  bestStreak: number
  /** 用户在一天中各个小时（本地时间）来找角色的次数：同一个小时只算一次，越早的越淡 */
  hours: number[]
  /** 上次计入 hours 的小时（YYYY-MM-DD HH） */
  lastSlot: string
  /** 用户请角色帮忙时用到的技能（名称）及次数，越早的越淡 */
  helps: Record<string, number>
  /** 角色说话的次数与其中被用户打断的次数（指数平均，越早的越淡） */
  replies: number
  interrupted: number
}

/** 用户常聊的话题：每天聊到就加一（同一天只算一次），随时间淡化 */
export interface Topic {
  name: string
  weight: number
  /** 上次聊到的时间 */
  at: number
}

/** 和用户相处的心得（从用户的反应里摸索出来的），如「用户喜欢你吐槽 TA」 */
export interface RapportNote {
  id: string
  text: string
  /** 记下或上次确认的时间 */
  at: number
}

export type MomentTone = 'warm' | 'funny' | 'sad' | 'tense'

/** 共同的回忆：值得记住的时刻、你们之间的梗、闹过的别扭 */
export interface Moment {
  id: string
  tone: MomentTone
  /** 一句话，以「你」称呼角色 */
  text: string
  at: number
}

export interface RelationshipState {
  origin: RelationshipOrigin
  /** 好感度，0~100 */
  affection: number
  /** 用户向角色敞开心扉的累计（每轮 0~3，由模型判断），让你们更熟悉 */
  openness: number
  rhythm: Rhythm
  topics: Topic[]
  rapport: RapportNote[]
  moments: Moment[]
  /** 称呼：用户希望角色怎么称呼自己、用户怎么称呼角色；还没有时为空 */
  names: { user: string, me: string }
  /** 角色对用户的印象，一句话 */
  impression: string
  /** 下一条心得或回忆的编号 */
  nextId: number
}

/** 人设没有提到和用户的关系时（还没由人设判断出来时也用它）：素不相识，普通的友好 */
export const DEFAULT_ORIGIN: RelationshipOrigin = { role: '', familiarity: 0, affection: 50 }

export function createRelationship(origin: RelationshipOrigin = DEFAULT_ORIGIN): RelationshipState {
  return {
    origin: { ...origin },
    affection: origin.affection,
    openness: 0,
    rhythm: {
      metAt: 0,
      lastChatAt: 0,
      chats: 0,
      days: 0,
      lastDate: '',
      streak: 0,
      bestStreak: 0,
      hours: Array.from({ length: 24 }, () => 0),
      lastSlot: '',
      helps: {},
      replies: 0,
      interrupted: 0,
    },
    topics: [],
    rapport: [],
    moments: [],
    names: { user: '', me: '' },
    impression: '',
    nextId: 1,
  }
}

/** 人设中一开始就熟悉到这个程度时，说「在这里相处」而不是「认识」 */
export const KNOWN_BEFORE = 30

export function isUserTurn(turn: CharacterTurn): boolean {
  return turn.scene === 'chat' || turn.scene === 'task'
}

// ===== 熟悉度 =====

// 熟悉度由相处的经历算出：一起聊天的日子最重要，聊的轮数（开方，越多增长越慢）和交心的程度其次。
// 经历越多越接近 100：每天聊十几轮，一周左右「渐渐熟悉」，一个月左右「很亲近」
const XP_SCALE = 100
const XP_PER_DAY = 3
const XP_PER_SQRT_CHAT = 2
const XP_PER_OPENNESS = 2

export function familiarityOf(state: RelationshipState): number {
  // 人设中的熟悉度折算成已有的经历
  const start = -XP_SCALE * Math.log(1 - clamp(state.origin.familiarity, 0, 99) / 100)
  const { days, chats } = state.rhythm
  const xp = start + days * XP_PER_DAY + Math.sqrt(chats) * XP_PER_SQRT_CHAT + state.openness * XP_PER_OPENNESS
  return 100 * (1 - Math.exp(-xp / XP_SCALE))
}

function lookup(value: number, table: [number, string][]): string {
  return table.find(([limit]) => value < limit)?.[1] ?? table.at(-1)![1]
}

const STAGES: [number, string][] = [
  [10, '还很陌生'],
  [25, '刚认识不久'],
  [45, '渐渐熟悉起来了'],
  [65, '已经很熟了'],
  [85, '很亲近'],
  [Infinity, '无话不谈'],
]

/** 熟悉的程度，如「渐渐熟悉起来了」（接在「你们」后面） */
export function stageOf(familiarity: number): string {
  return lookup(familiarity, STAGES)
}

const AFFECTIONS: [number, string][] = [
  [20, '你对用户很不满'],
  [35, '你对用户有些冷淡'],
  [50, '你对用户的感觉一般'],
  [65, '你对用户挺有好感'],
  [80, '你很喜欢和用户待在一起'],
  [Infinity, '你非常喜欢用户，很在乎 TA'],
]

export function affectionWordOf(affection: number): string {
  return lookup(affection, AFFECTIONS)
}

// ===== 好感度 =====

// 好感度低于起点时（闹过别扭），按这个半衰期慢慢消气；高于起点时不会随时间降低
const AFFECTION_RECOVERY = 7 * DAY

/** 好感度的变化：越接近两端越难再变（从 50 开始 +2 就是 +2，到 90 时只有 +0.4） */
export function shiftAffection(affection: number, delta: number): number {
  return clamp(affection + delta * (delta > 0 ? 100 - affection : affection) / 50, 0, 100)
}

/** 随时间消气：低于起点的部分慢慢恢复 */
export function relaxAffection(state: RelationshipState, elapsed: number): RelationshipState {
  const base = state.origin.affection
  if (elapsed <= 0 || state.affection >= base) return state
  const next = base - fade(base - state.affection, elapsed, AFFECTION_RECOVERY)
  return { ...state, affection: base - next < 0.5 ? base : next }
}

/** 换了起点（人设改了）：好感度跟着平移，保留相处中积累的部分 */
export function rebaseRelationship(state: RelationshipState, origin: RelationshipOrigin): RelationshipState {
  return {
    ...state,
    origin: { ...origin },
    affection: clamp(state.affection + origin.affection - state.origin.affection, 0, 100),
  }
}

// ===== 日期 =====

function midnight(at: number): number {
  const date = new Date(at)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** 两个时间之间隔了几个自然日（本地时间） */
export function daysBetween(from: number, to: number): number {
  return Math.round((midnight(to) - midnight(from)) / DAY)
}

function dayBefore(date: string): string {
  const [year, month, day] = date.split('-').map(Number)
  return formatDate(new Date(year!, month! - 1, day! - 1))
}

/** 现在还在继续的连续聊天天数（昨天或今天聊过才算） */
export function currentStreak(rhythm: Rhythm, now: number): number {
  const today = formatDate(new Date(now))
  return rhythm.lastDate === today || rhythm.lastDate === dayBefore(today) ? rhythm.streak : 0
}

/** 多久以前，如「今天」「3 天前」「2 个月前」 */
export function ago(at: number, now: number): string {
  const days = daysBetween(at, now)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days < 30) return `${days} 天前`
  if (days < 365) return `${Math.floor(days / 30)} 个月前`
  return `${Math.floor(days / 365)} 年前`
}

// ===== 相处的节奏 =====

// 每次计入新的小时时，之前的各小时乘上这个数（大约记得最近三十多次）
const HOUR_FADE = 0.97
// 每次请角色帮忙时，之前的次数乘上这个数
const HELP_FADE = 0.95
const MAX_HELPS = 10
// 每次说话时，之前的说话、被打断的次数乘上这个数（大约看最近十次）
const REPLY_FADE = 0.9

function countHelps(helps: Record<string, number>, skills: string[]): Record<string, number> {
  if (!skills.length) return helps
  const counts = new Map(Object.entries(helps).map(([name, count]) => [name, count * HELP_FADE]))
  for (const skill of new Set(skills)) counts.set(skill, (counts.get(skill) ?? 0) + 1)
  return Object.fromEntries([...counts].filter(([, count]) => count >= 0.2).sort((a, b) => b[1] - a[1]).slice(0, MAX_HELPS))
}

/** 用一轮回复更新相处的节奏 */
export function observeRhythm(rhythm: Rhythm, turn: CharacterTurn): Rhythm {
  const replies = rhythm.replies * REPLY_FADE + 1
  const interrupted = rhythm.interrupted * REPLY_FADE + (turn.interrupted ? 1 : 0)
  // 主动交互、提醒：只是角色在说话
  if (!isUserTurn(turn)) return { ...rhythm, replies, interrupted }

  const date = formatDate(new Date(turn.at))
  const hour = new Date(turn.at).getHours()
  const slot = `${date} ${hour}`
  const newDay = date !== rhythm.lastDate
  const streak = !newDay ? rhythm.streak : rhythm.lastDate && rhythm.lastDate === dayBefore(date) ? rhythm.streak + 1 : 1
  return {
    metAt: rhythm.metAt || turn.at,
    lastChatAt: turn.at,
    chats: rhythm.chats + 1,
    days: rhythm.days + (newDay ? 1 : 0),
    lastDate: date,
    streak,
    bestStreak: Math.max(rhythm.bestStreak, streak),
    hours: slot === rhythm.lastSlot ? rhythm.hours : rhythm.hours.map((count, index) => count * HOUR_FADE + (index === hour ? 1 : 0)),
    lastSlot: slot,
    helps: countHelps(rhythm.helps, turn.skills),
    replies,
    interrupted,
  }
}

// ===== 随时间淡化的条目 =====

// 话题多久不聊，热度减半
const TOPIC_HALF_LIFE = 30 * DAY

/** 话题现在的热度：聊到的次数，越久没聊越淡 */
export function topicHeat(topic: Topic, now: number): number {
  return fade(topic.weight, now - topic.at, TOPIC_HALF_LIFE)
}

export const MOMENT_TONES: Record<MomentTone, { label: string, halfLife: number }> = {
  warm: { label: '温馨', halfLife: 180 * DAY },
  funny: { label: '好笑', halfLife: 120 * DAY },
  sad: { label: '难过', halfLife: 60 * DAY },
  // 闹别扭的事忘得最快
  tense: { label: '闹别扭', halfLife: 10 * DAY },
}

/** 回忆现在有多深刻：开心的事记得久，闹别扭的事很快就淡了 */
export function momentVividness(moment: Moment, now: number): number {
  return fade(1, now - moment.at, MOMENT_TONES[moment.tone].halfLife)
}
