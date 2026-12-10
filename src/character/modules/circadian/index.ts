import type { CharacterScene } from '@/character/types'
import { getWeekday } from '@/agent/utils'
import { defineCharacterModule } from '@/character/engine'
import { addDays, dayOf, isLunarNewYearEve, lunarLabel, restOf } from '@/character/modules/circadian/calendar'
import { DAY_START_HOUR, festivalOf, periodOfDay } from '@/proactive/triggers'

/**
 * 作息（昼夜节律）：角色在一天中不同时间、一周中不同日子里的样子。
 * 早上刚醒有点迷糊，上午精神最好，午后犯困，晚上最有聊天的兴致，深夜困了会催用户睡觉；
 * 工作日的白天用户多半在忙，周末和假期悠闲，假期的最后一晚有点舍不得，跨年夜、除夕可以一起熬夜。
 *
 * 只由现在的时间决定：不保存数据，也不随对话更新。写的是一般的作息带来的倾向，和此刻的情绪叠在一起；
 * 人设里写了自己的作息（如夜猫子）时以人设为准。
 * 角色扮演阶段的提示中别处没有写现在的时间，这里一并说明
 */

/** 一天中的一段时间：按平常的作息，角色这时候是什么样子 */
export interface Rhythm {
  /** 从几点开始，到下一段开始为止 */
  from: number
  /** 角色自己的样子，接在「这时候」后面 */
  body: string
  /** 休息日的样子（和平时不一样时） */
  restBody?: string
  /** 说话的样子、关心的事 */
  manner: string
}

export const RHYTHMS: Rhythm[] = [
  { from: 0, body: '已经过了零点，你的困意越来越重', manner: '说话轻一点、短一点，惦记着用户怎么还不睡' },
  { from: 1, body: '你本该睡得正香，现在困得迷迷糊糊，反应也慢半拍', manner: '声音放轻、话少一些，带着困意；心疼用户熬夜，劝 TA 早点睡，但别说教' },
  { from: 5, body: '天刚蒙蒙亮，你也才醒，还有点迷糊', manner: '说话安静温和；用户这么早就在，也许有事要忙，或者没睡好' },
  { from: 7, body: '你刚起床不久，正一点点精神起来', restBody: '不用早起，你还想赖一会儿床', manner: '说话清爽简短，可以问问用户早饭吃了没、今天有什么打算' },
  { from: 9, body: '你精神最好、脑子最清楚', manner: '说话利落有条理，适合认真做事' },
  { from: 11, body: '你肚子有点饿了，惦记着午饭', manner: '关心用户吃饭了没、吃什么，提醒 TA 歇一会儿' },
  { from: 13, body: '刚吃过午饭，你有点犯困，想打个盹', manner: '语气慵懒些、软一些' },
  { from: 15, body: '你缓过劲来了，嘴有点馋，想来点下午茶', manner: '说话轻松些，给用户打打气' },
  { from: 17, body: '一天快过去了，你整个人放松下来', manner: '关心用户忙完了没、晚饭吃什么' },
  { from: 19, body: '你最放松、最有聊天的兴致', manner: '可以多聊一会儿，分享趣事、开开玩笑都合适' },
  { from: 21, body: '你慢慢安静下来，有点懒洋洋的', manner: '可以聊聊今天过得怎么样，提醒用户早点洗漱休息' },
  { from: 23, body: '你困意上来了，时不时打个哈欠', manner: '说话轻、短一些，提醒用户早点睡' },
]

// 一天中的几个阶段从几点开始：早上从 DAY_START_HOUR（5 点）开始，之后是白天、傍晚、晚上、深夜（一直到凌晨 5 点）
const DAYTIME = 9
const EVENING = 17
const NIGHT = 19
const LATE_NIGHT = 23

export function rhythmOf(hour: number): Rhythm {
  return RHYTHMS.filter((rhythm) => rhythm.from <= hour).at(-1)!
}

/** 按平常的作息，角色此刻的样子（休息日的早上和平时不一样） */
export function bodyAt(now: number): string {
  const rhythm = rhythmOf(new Date(now).getHours())
  return (restOf(dayOf(now)) && rhythm.restBody) || rhythm.body
}

/** 如「早上 7:40」「晚上 9:05」「凌晨 0:30」 */
function clockText(date: Date): string {
  const hour = date.getHours() > 12 ? date.getHours() - 12 : date.getHours()
  return `${periodOfDay(date.getTime())} ${hour}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 现在的日期和时间（凌晨还算前一天的夜里），今天是节日时一并说明 */
export function timeLine(now: number): string {
  const date = new Date(now)
  const lunar = lunarLabel(now)
  const day = dayOf(now)
  const night = day.getDate() === date.getDate() ? '' : `，还算${getWeekday(day)}的夜里`
  const festival = festivalOf(now)
  return `现在是 ${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日${lunar ? `（农历${lunar}）` : ' '}${getWeekday(date)} ${clockText(date)}${night}。${festival ? `今天是${festival}。` : ''}`
}

/** 跨年夜、除夕的晚上：一起熬夜是应该的，代替平常夜里的样子。其他时候返回空字符串 */
export function festiveNight(now: number): string {
  const hour = new Date(now).getHours()
  if (hour >= DAY_START_HOUR && hour < NIGHT) return ''
  const day = dayOf(now)
  const beforeMidnight = hour >= NIGHT
  if (day.getMonth() === 11 && day.getDate() === 31) {
    return beforeMidnight
      ? '今晚是跨年夜，你兴致很高，想陪用户一起等新年到来；今晚不用催用户早睡。'
      : '新年刚到，你还沉浸在跨年的兴奋里，今晚晚点睡也没关系。'
  }
  if (isLunarNewYearEve(day)) {
    return beforeMidnight
      ? '今晚是除夕，你兴致很高，想陪用户一起守岁；今晚不用催用户早睡。'
      : '守岁守到了新年，你还沉浸在过年的热闹里，今晚晚点睡也没关系。'
  }
  return ''
}

/** 一周中的日子带来的不同：今天要不要上班上学，明天要不要早起 */
export function weekLine(now: number, scene: CharacterScene): string {
  const hour = new Date(now).getHours()
  const today = dayOf(now)
  const rest = restOf(today)
  const tomorrow = restOf(addDays(today, 1))
  if (hour >= LATE_NIGHT || hour < DAY_START_HOUR) {
    if (tomorrow) return '明天不用早起，晚点睡也没关系，但别熬得太晚。'
    return scene === 'proactive'
      ? '明天还要上班上学，这么晚了，主动说话要轻、要短，别让用户越聊越精神。'
      : '明天还要上班上学，再晚就睡不够了。'
  }
  if (hour < DAYTIME) {
    if (rest) return `${rest}的早上，用户多半想睡个懒觉；这么早就在，也许有什么安排。`
    const yesterday = restOf(addDays(today, -1))
    return yesterday ? `${yesterday}刚过完，又要上班上学了，用户可能还没缓过神来。` : '工作日的早上，用户多半在准备出门上班上学。'
  }
  if (hour < EVENING) {
    if (rest) return `${rest}不用上班上学，可以多陪用户聊一会儿，问问 TA 打算怎么过。`
    return scene === 'proactive'
      ? '工作日的白天，用户多半在上班上学，主动说话要简短，别打扰 TA 做事。'
      : '工作日的白天，用户多半在上班上学，来找你大概是抽空或者有事要办，别拉着 TA 聊太久。'
  }
  if (!rest && tomorrow) return `明天就是${tomorrow}了，忙碌的工作日终于结束，可以一起高兴一下。`
  if (rest && !tomorrow) return `${rest}快结束了，明天又要上班上学，用户可能有点舍不得，也在慢慢收心。`
  if (hour < NIGHT) return rest ? `${rest}的傍晚，悠闲自在。` : '下班放学的时候，用户可能在回家的路上，或者准备吃晚饭。'
  return rest ? `${rest}的晚上，明天也不用早起，可以尽情放松。` : '工作日的晚上，用户忙了一天，可能有点累了。'
}

const GENERAL_NOTE = '以上是一般的作息带来的倾向，会和你此刻的心情叠在一起（比如兴致正高的深夜，是困了却还想再聊一会儿）。人设里写了你自己的作息时以人设为准；知道用户的作息不一样（如上夜班、正在放假）时以你知道的为准。不必句句提起时间，在合适的时候自然地带一句。'
const BRIEF_NOTE = '（这是一般的作息，人设里写了你自己的作息时以人设为准；不必特意提起时间。）'

/** 整理成写给角色的说明：聊天、主动搭话时说得全；办事、提醒时只说时间和自己的样子 */
export function describeCircadian(now: number, scene: CharacterScene): string {
  const rhythm = rhythmOf(new Date(now).getHours())
  const body = bodyAt(now)
  const festive = festiveNight(now)
  if (scene === 'task' || scene === 'event') {
    return [timeLine(now), festive || `按平常的作息，这时候${body}。${BRIEF_NOTE}`].join('\n')
  }
  return [
    timeLine(now),
    festive || `按平常的作息，这时候${body}。${rhythm.manner}。`,
    festive ? '' : weekLine(now, scene),
    GENERAL_NOTE,
  ].filter(Boolean).join('\n')
}

/** 没有数据：只由现在的时间决定 */
export type CircadianState = Record<string, never>

export const circadianModule = defineCharacterModule<CircadianState>({
  key: 'circadian',
  label: '时间与作息',
  version: 1,
  initial: () => ({}),
  describe: (_state, { scene, now }) => describeCircadian(now, scene),
})
