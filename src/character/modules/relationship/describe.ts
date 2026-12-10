import type { RelationshipState } from '@/character/modules/relationship/state'
import type { CharacterScene, ReadContext } from '@/character/types'
import { formatDate } from '@/agent/utils'
import {
  affectionWordOf,
  ago,
  currentStreak,
  DAY,
  daysBetween,
  familiarityOf,
  HOUR,
  KNOWN_BEFORE,
  momentVividness,
  MOMENT_TONES,
  stageOf,
  topicHeat,
} from '@/character/modules/relationship/state'

/**
 * 整理成写给角色的说明。按场景挑选要说的部分：
 * 聊天时说得最全；主动搭话时侧重相处的节奏和能聊的话题；办事、提醒时只要关系本身和相处之道
 */

type Part = (state: RelationshipState, ctx: ReadContext) => string

// 「认识第 N 天」的纪念日（另外每满 100 天、每满一年也算）
const DAY_MILESTONES = [7, 30, 50]
// 聊到第几轮时提一句
const CHAT_MILESTONES = [100, 500, 1000, 2000, 5000, 10000]
// 连续聊天几天起提一句
const STREAK_SHOWN = 3
// 话题至少聊到这个热度才算「常聊」（最近有两天以上聊到），最多说几个
export const TOPIC_MIN_HEAT = 1.8
const TOPICS_SHOWN = 4
// 一天中的各小时至少累计这么多次才看得出规律；某个小时占比低于多少算「很少出现」
export const MIN_HOUR_SAMPLES = 12
const RARE_HOUR_SHARE = 0.03
// 帮忙至少这么多次才算「常找你帮忙」，最多说几个
const HELP_MIN_COUNT = 3
const HELPS_SHOWN = 3
// 最近说话的次数至少这么多、其中被打断的比例至少多少时提醒说短一些
const MIN_REPLIES = 5
const INTERRUPT_SHARE = 0.3
// 回忆淡到这个程度就不再提起
export const MOMENT_MIN_VIVIDNESS = 0.25

/** 「认识」还是「在这里相处」：人设中本来就熟悉（如青梅竹马）时不说刚认识 */
function together(state: RelationshipState): string {
  return state.origin.familiarity >= KNOWN_BEFORE ? '在这里相处' : '认识'
}

function sentence(text: string): string {
  return text ? `${text.replace(/[。．.！!；;，,\s]+$/, '')}。` : ''
}

/** 关系本身：设定、相处了多久、有多熟、好感 */
const bond: Part = (state, { now }) => {
  const { rhythm, origin } = state
  const days = rhythm.metAt ? daysBetween(rhythm.metAt, now) : 0
  const history = !rhythm.metAt
    ? '你们还没有在这里聊过天。'
    : days === 0
      ? `你们今天${origin.familiarity >= KNOWN_BEFORE ? '第一次在这里聊天' : '刚认识'}，已经聊了 ${rhythm.chats} 轮。`
      : `你们${together(state)} ${days} 天了，其中 ${rhythm.days} 天聊过天，一共聊了 ${rhythm.chats} 轮。`
  const openness = state.openness >= 30 ? '用户常常跟你说心里话。' : state.openness >= 10 ? '用户跟你说过一些心里话。' : ''
  return `${sentence(origin.role)}${history}你们${stageOf(familiarityOf(state))}，${affectionWordOf(state.affection)}。${openness}`
}

function anniversary(state: RelationshipState, now: number): string {
  const { metAt } = state.rhythm
  if (!metAt) return ''
  const met = new Date(metAt)
  const today = new Date(now)
  const years = today.getFullYear() - met.getFullYear()
  if (years > 0 && today.getMonth() === met.getMonth() && today.getDate() === met.getDate()) {
    return `今天是你们${together(state)} ${years} 周年的纪念日！`
  }
  const day = daysBetween(metAt, now) + 1
  return DAY_MILESTONES.includes(day) || day % 100 === 0 ? `今天是你们${together(state)}的第 ${day} 天！` : ''
}

/** 特别的时候：纪念日、第几轮、隔了多久、今天第一次聊、连续聊了几天 */
const occasion: Part = (state, { scene, now }) => {
  const { rhythm } = state
  const lines = [anniversary(state, now)]
  if (scene === 'chat' && CHAT_MILESTONES.includes(rhythm.chats + 1)) lines.push(`这是你们聊的第 ${rhythm.chats + 1} 轮。`)
  if (rhythm.lastChatAt) {
    const gap = now - rhythm.lastChatAt
    if (gap >= DAY) lines.push(`距离你们上次聊天已经 ${Math.floor(gap / DAY)} 天了。`)
    else if (scene === 'chat' && rhythm.lastDate !== formatDate(new Date(now))) lines.push('这是你们今天第一次聊天。')
    else if (scene === 'proactive' && gap >= 2 * HOUR) lines.push(`用户已经 ${Math.floor(gap / HOUR)} 个小时没有找你说话了。`)
  }
  const streak = currentStreak(rhythm, now)
  if (streak >= STREAK_SHOWN) {
    lines.push(`你们已经连续 ${streak} 天每天都聊天了${streak >= 7 && streak >= rhythm.bestStreak ? '，是你们最长的纪录' : ''}。`)
  }
  return lines.join('')
}

const names: Part = (state) => {
  const { user, me } = state.names
  const parts = [user && `称呼用户「${user}」（用户希望这样叫）`, me && `用户叫你「${me}」`].filter(Boolean)
  return parts.length ? `${parts.join('；')}。` : ''
}

const impression: Part = (state) => (state.impression ? `你对用户的印象：${sentence(state.impression)}` : '')

const rapport: Part = (state) => {
  if (!state.rapport.length) return ''
  return ['和用户相处的心得：', ...state.rapport.map((note) => `- ${note.text}`)].join('\n')
}

const topics: Part = (state, { now }) => {
  const hot = state.topics
    .map((topic) => ({ name: topic.name, heat: topicHeat(topic, now) }))
    .filter((topic) => topic.heat >= TOPIC_MIN_HEAT)
    .sort((a, b) => b.heat - a.heat)
    .slice(0, TOPICS_SHOWN)
  return hot.length ? `用户常和你聊：${hot.map((topic) => topic.name).join('、')}。` : ''
}

/** 用户常来的时间段：次数达到最多的一半的小时，连在一起的合成一段（跨过午夜的也算一段），最多两段 */
export function usualHours(hours: number[]): number[][] {
  const max = Math.max(...hours)
  const groups: number[][] = []
  hours.forEach((count, hour) => {
    if (count <= 0 || count < max / 2) return
    const last = groups.at(-1)
    if (last && last.at(-1) === hour - 1) last.push(hour)
    else groups.push([hour])
  })
  if (groups.length > 1 && groups[0]![0] === 0 && groups.at(-1)!.at(-1) === 23) groups[0] = [...groups.pop()!, ...groups[0]!]
  const weight = (group: number[]) => group.reduce((sum, hour) => sum + hours[hour]!, 0)
  return groups.sort((a, b) => weight(b) - weight(a)).slice(0, 2)
}

/** 如「21 点到 24 点」；跨过午夜的如「23 点到 2 点」 */
function hourRange(group: number[]): string {
  return `${group[0]} 点到 ${group.at(-1)! + 1} 点`
}

/** 用户的作息：平时什么时候来，现在是不是平时会来的时间（现在几点由「时间与作息」一项说明） */
const schedule: Part = (state, { scene, now }) => {
  const { hours } = state.rhythm
  const total = hours.reduce((sum, count) => sum + count, 0)
  if (total < MIN_HOUR_SAMPLES) return ''
  const usual = usualHours(hours)
  const hour = new Date(now).getHours()
  let current = ''
  if (hours[hour]! / total < RARE_HOUR_SHARE) {
    current = scene === 'chat' ? '用户平时很少在这个时间来找你。' : '用户平时很少在这个时间出现。'
  }
  else if (scene === 'proactive' && hours[hour]! >= Math.max(...hours) / 2) {
    current = '这是用户平时常来找你的时间。'
  }
  return `${usual.length ? `用户平时常在 ${usual.map(hourRange).join('、')}找你。` : ''}${current}`
}

const helps: Part = (state) => {
  const top = Object.entries(state.rhythm.helps)
    .filter(([, count]) => count >= HELP_MIN_COUNT)
    .sort((a, b) => b[1] - a[1])
    .slice(0, HELPS_SHOWN)
  return top.length ? `用户常找你帮忙：${top.map(([name]) => name).join('、')}。` : ''
}

const interrupts: Part = (state) => {
  const { replies, interrupted } = state.rhythm
  return replies >= MIN_REPLIES && interrupted / replies >= INTERRUPT_SHARE ? '用户最近常常打断你说话，说话尽量简短些。' : ''
}

const moments: Part = (state, { scene, now }) => {
  const vivid = state.moments
    .map((moment) => ({ moment, vividness: momentVividness(moment, now) }))
    .filter(({ vividness }) => vividness >= MOMENT_MIN_VIVIDNESS)
    .sort((a, b) => b.vividness - a.vividness)
    .slice(0, scene === 'proactive' ? 3 : 2)
  if (!vivid.length) return ''
  return [
    '你们之间的回忆：',
    ...vivid.map(({ moment }) => `- （${ago(moment.at, now)}，${MOMENT_TONES[moment.tone].label}）${moment.text}`),
  ].join('\n')
}

const SCENE_PARTS: Record<CharacterScene, Part[]> = {
  chat: [bond, occasion, names, impression, rapport, topics, schedule, helps, interrupts, moments],
  task: [bond, names, rapport, helps, interrupts],
  proactive: [bond, occasion, names, impression, rapport, topics, schedule, interrupts, moments],
  event: [bond, names, rapport, interrupts],
}

export function describeRelationship(state: RelationshipState, ctx: ReadContext): string {
  return SCENE_PARTS[ctx.scene].map((part) => part(state, ctx)).filter(Boolean).join('\n')
}
