import type { Moment, MomentTone, RapportNote, RelationshipState, Topic } from '@/character/modules/relationship/state'
import type { CharacterTurn, UpdateContext } from '@/character/types'
import {
  ago,
  daysBetween,
  familiarityOf,
  isUserTurn,
  MOMENT_TONES,
  momentVividness,
  shiftAffection,
  stageOf,
  topicHeat,
} from '@/character/modules/relationship/state'
import { clamp, cleanText, toNumber } from '@/character/modules/utils'

/**
 * 每轮用户找角色说话后，由模型判断这一轮给关系带来的变化：好感、交心的程度、聊的话题、
 * 相处的心得、值得记住的时刻、称呼、对用户的印象。主动交互、提醒时用户没有说话，不判断
 */

const MAX_AFFECTION_DELTA = 10
const MAX_OPENNESS = 3
// 话题：每轮最多几个、每个最长几个字、最多记几个、交给模型参考几个
const TOPICS_PER_TURN = 2
const TOPIC_LENGTH = 10
const MAX_TOPICS = 16
const TOPICS_LISTED = 12
// 相处的心得：每轮最多新增几条、每条最长几个字、最多记几条
const NOTES_PER_TURN = 2
const NOTE_LENGTH = 60
const MAX_RAPPORT = 8
const MOMENT_LENGTH = 80
const MAX_MOMENTS = 10
const NAME_LENGTH = 16
const IMPRESSION_LENGTH = 80

const TONE_KEYS = Object.keys(MOMENT_TONES) as MomentTone[]
const TONE_LIST = TONE_KEYS.map((tone) => `${tone}（${MOMENT_TONES[tone].label}）`).join('、')

/** 判断关系变化的要求（固定不变，写在系统提示中） */
export const RELATIONSHIP_GUIDE = `判断这一轮对角色和用户的关系有什么影响，输出 {"affection": 变化量, "openness": 程度, "topics": [], "rapport": [], "moment": null, "forget": [], "call_user": "", "call_me": "", "impression": ""}：
- affection：角色对用户的好感的变化，-${MAX_AFFECTION_DELTA}~${MAX_AFFECTION_DELTA} 的整数。用户友善、体贴、记得角色说过的话、和角色聊得开心时升高（通常 1~3）；敷衍、粗鲁、贬低角色时降低；普通的对话、单纯请角色办事为 0。按角色的性格判断。
- openness：用户这一轮向角色敞开心扉的程度：0 寒暄、闲聊或者请角色办事；1 说起了自己的事（近况、喜好、心情）；2 认真地说了心里话（烦恼、秘密、对角色的感情）；3 非常深入、动情的交流。
- topics：这一轮聊的具体话题，0~${TOPICS_PER_TURN} 个，每个是 2~6 个字的词，如「编程」「猫」「考研」；和已有的话题是同一件事时沿用原来的说法。寒暄、没有具体话题时为空数组。
- rapport：从用户的反应里摸索出的、和用户相处的心得：用户喜欢或者不喜欢角色怎么说话、怎么做，如「用户喜欢你吐槽 TA」「用户心情不好时想要你安静地陪着」。只在这一轮有明确的依据时写，每条一句话，以「你」称呼角色。新的心得写成 {"text": "心得"}；修正或补充已有的心得时写成 {"id": "编号", "text": "新的内容"}；没有就为空数组。
- moment：这一轮如果是值得记住的时刻（第一次……、特别开心、感动或者好笑的事、角色和用户之间的梗、闹别扭或者和好），写成 {"tone": "语气", "text": "一句话，以「你」称呼角色"}，tone 为 ${TONE_LIST}；一般的对话为 null。
- forget：已有的心得或回忆中，这一轮发现不对了、或者已经翻篇了（如闹别扭以后和好了）的编号；没有就为空数组。
- call_user：用户明确说了希望角色怎么称呼自己时，填那个称呼；call_me：用户给角色起了昵称、或者换了个称呼叫角色时，填那个称呼；没有就为空字符串。
- impression：对用户有了新的认识时，用一句话写出在角色眼里用户是个什么样的人（会替换原来的印象）；没有就为空字符串。
- 用户的个人信息、喜好、计划和经历由记忆模块另外记下，这里只关心角色和用户之间的关系。`

/** 判断关系变化的依据（每轮都不同）：现在的关系，已有的心得、回忆带着编号。只有用户找角色说话的轮次才判断 */
export function buildRelationshipContext(state: RelationshipState, turn: CharacterTurn, ctx: UpdateContext): string {
  if (!isUserTurn(turn)) return ''
  const { now } = ctx
  const familiarity = familiarityOf(state)
  const { user, me } = state.names
  const names = [user && `用户希望被叫做「${user}」`, me && `用户叫角色「${me}」`].filter(Boolean).join('，')
  const topics = [...state.topics].sort((a, b) => topicHeat(b, now) - topicHeat(a, now)).slice(0, TOPICS_LISTED)
  const current = [
    '角色和用户现在的关系：',
    `- 设定：${state.origin.role || '人设中没有特别的设定'}`,
    `- 熟悉度 ${Math.round(familiarity)}（${stageOf(familiarity)}），好感度 ${Math.round(state.affection)}，都是 0~100`,
    `- 角色对用户的印象：${state.impression || '还没有'}`,
    `- 称呼：${names || '还没有特别的称呼'}`,
    topics.length ? `- 聊过的话题：${topics.map((topic) => topic.name).join('、')}` : '',
    state.rapport.length ? `- 相处的心得：\n${state.rapport.map((note) => `  [${note.id}] ${note.text}`).join('\n')}` : '',
    state.moments.length
      ? `- 共同的回忆：\n${state.moments.map((moment) => `  [${moment.id}]（${ago(moment.at, now)}，${MOMENT_TONES[moment.tone].label}）${moment.text}`).join('\n')}`
      : '',
  ]
  return current.filter(Boolean).join('\n')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** 称呼：去掉模型加上的引号 */
function cleanName(value: unknown): string {
  return cleanText(value, NAME_LENGTH * 2).replace(/^["'「『“‘]+|["'」』”’]+$/g, '').trim().slice(0, NAME_LENGTH)
}

/**
 * 聊到了这些话题：已有的热度加一，新的加进来；太多时去掉最冷门的。
 * 同一天里聊到同一个话题只算一次：「常聊」是好几天都聊到，而不是一次聊了很久
 */
function mentionTopics(topics: Topic[], names: string[], now: number): Topic[] {
  const next = topics.map((topic) => {
    if (!names.includes(topic.name) || daysBetween(topic.at, now) === 0) return topic
    return { name: topic.name, weight: topicHeat(topic, now) + 1, at: now }
  })
  for (const name of names) {
    if (!topics.some((topic) => topic.name === name)) next.push({ name, weight: 1, at: now })
  }
  if (next.length <= MAX_TOPICS) return next
  const kept = new Set([...next].sort((a, b) => topicHeat(b, now) - topicHeat(a, now)).slice(0, MAX_TOPICS))
  return next.filter((topic) => kept.has(topic))
}

/** 太多时去掉最久没有确认过的心得（保持原来的顺序） */
function newestNotes(notes: RapportNote[]): RapportNote[] {
  if (notes.length <= MAX_RAPPORT) return notes
  const kept = new Set([...notes].sort((a, b) => b.at - a.at).slice(0, MAX_RAPPORT))
  return notes.filter((note) => kept.has(note))
}

/** 太多时去掉最淡的回忆（保持原来的顺序） */
function vividMoments(moments: Moment[], now: number): Moment[] {
  if (moments.length <= MAX_MOMENTS) return moments
  const kept = new Set([...moments].sort((a, b) => momentVividness(b, now) - momentVividness(a, now)).slice(0, MAX_MOMENTS))
  return moments.filter((moment) => kept.has(moment))
}

/** 按模型的判断更新；不合法的部分忽略，没有任何变化时保持原样 */
export function applyRelationshipAppraisal(state: RelationshipState, output: unknown, _turn: CharacterTurn, ctx: UpdateContext): RelationshipState {
  if (!isRecord(output)) return state
  const { now } = ctx
  const next = { ...state }
  let changed = false

  const delta = toNumber(output.affection)
  const step = delta === null ? 0 : Math.round(clamp(delta, -MAX_AFFECTION_DELTA, MAX_AFFECTION_DELTA))
  if (step) {
    next.affection = shiftAffection(state.affection, step)
    changed = true
  }

  const openness = toNumber(output.openness)
  const depth = openness === null ? 0 : Math.round(clamp(openness, 0, MAX_OPENNESS))
  if (depth) {
    next.openness = state.openness + depth
    changed = true
  }

  const topics = [...new Set(list(output.topics).map((topic) => cleanText(topic, TOPIC_LENGTH)).filter(Boolean))].slice(0, TOPICS_PER_TURN)
  if (topics.length) {
    next.topics = mentionTopics(state.topics, topics, now)
    changed = true
  }

  // 先忘掉不对的、翻篇的（编号指的是已有的条目），再记新的
  const forget = new Set(list(output.forget).filter((id): id is string => typeof id === 'string'))
  const rapport = state.rapport.filter((note) => !forget.has(note.id))
  const moments = state.moments.filter((moment) => !forget.has(moment.id))
  if (rapport.length !== state.rapport.length || moments.length !== state.moments.length) {
    next.rapport = rapport
    next.moments = moments
    changed = true
  }

  let added = 0
  for (const entry of list(output.rapport)) {
    const item = typeof entry === 'string' ? { text: entry } : isRecord(entry) ? entry : null
    if (!item) continue
    const text = cleanText(item.text, NOTE_LENGTH)
    const id = typeof item.id === 'string' ? item.id : ''
    const existing = next.rapport.find((note) => (id && note.id === id) || (text && note.text === text))
    if (existing) {
      // 再次确认（或者修正）已有的心得
      next.rapport = next.rapport.map((note) => (note === existing ? { ...note, text: text || note.text, at: now } : note))
      changed = true
    }
    else if (text && added < NOTES_PER_TURN) {
      next.rapport = [...next.rapport, { id: `r${next.nextId}`, text, at: now }]
      next.nextId += 1
      added += 1
      changed = true
    }
  }
  next.rapport = newestNotes(next.rapport)

  const moment = isRecord(output.moment) ? output.moment : null
  const momentText = cleanText(moment?.text, MOMENT_LENGTH)
  if (momentText && !next.moments.some((existing) => existing.text === momentText)) {
    const tone = TONE_KEYS.find((key) => key === moment?.tone) ?? 'warm'
    next.moments = vividMoments([...next.moments, { id: `m${next.nextId}`, tone, text: momentText, at: now }], now)
    next.nextId += 1
    changed = true
  }

  const user = cleanName(output.call_user)
  const me = cleanName(output.call_me)
  if ((user && user !== state.names.user) || (me && me !== state.names.me)) {
    next.names = { user: user || state.names.user, me: me || state.names.me }
    changed = true
  }

  const impression = cleanText(output.impression, IMPRESSION_LENGTH)
  if (impression && impression !== state.impression) {
    next.impression = impression
    changed = true
  }

  return changed ? next : state
}
