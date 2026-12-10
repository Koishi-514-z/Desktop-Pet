import type { CharacterProfile } from '@/character/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCharacterState, describeCharacterSections } from '@/character/engine'
import { circadianModule, describeCircadian } from '@/character/modules/circadian'
import { addDays, dayOf, holidayOf, lunarLabel, qingmingDate, restOf } from '@/character/modules/circadian/calendar'

// 模拟不支持农历的环境（见最后一组测试）
const lunar = vi.hoisted(() => ({ supported: true }))
vi.mock('@/proactive/triggers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/proactive/triggers')>()
  return { ...actual, lunarDate: (time: number) => (lunar.supported ? actual.lunarDate(time) : null) }
})

afterEach(() => {
  lunar.supported = true
})

/** 2026 年 12 月 7 日是星期一 */
function at(month: number, date: number, hours: number, minutes = 0, year = 2026): number {
  return new Date(year, month - 1, date, hours, minutes).getTime()
}

function day(month: number, date: number, year = 2026): Date {
  return new Date(year, month - 1, date, 12)
}

const profile: CharacterProfile = { id: 'atri', name: 'ATRI', personality: '活泼', background: '', speakingStyle: '' }

describe('日历', () => {
  it('凌晨 5 点之前还算前一天；跨月、跨年照常往前往后数', () => {
    expect(dayOf(at(12, 14, 1, 20))).toEqual(day(12, 13))
    expect(dayOf(at(12, 14, 4, 59))).toEqual(day(12, 13))
    expect(dayOf(at(12, 14, 5, 0))).toEqual(day(12, 14))
    expect(dayOf(at(1, 1, 0, 30, 2027))).toEqual(day(12, 31))
    expect(addDays(day(12, 31), 1)).toEqual(day(1, 1, 2027))
    expect(addDays(day(3, 1), -1)).toEqual(day(2, 28))
  })

  it('清明的日期', () => {
    expect([2024, 2025, 2026, 2027, 2028].map(qingmingDate)).toEqual([4, 4, 5, 5, 4])
  })

  it('法定假期按通常的放假安排推算', () => {
    expect(holidayOf(day(1, 1))).toBe('元旦')
    expect(holidayOf(day(4, 5))).toBe('清明节')
    expect(holidayOf(day(4, 4))).toBeNull()
    expect(holidayOf(day(5, 1))).toBe('劳动节假期')
    expect(holidayOf(day(5, 5))).toBe('劳动节假期')
    expect(holidayOf(day(5, 6))).toBeNull()
    expect(holidayOf(day(6, 19))).toBe('端午节')
    expect(holidayOf(day(9, 25))).toBe('中秋节')
    expect(holidayOf(day(10, 7))).toBe('国庆假期')
    expect(holidayOf(day(10, 8))).toBeNull()
    // 春节从除夕（2026 年腊月只有二十九天，除夕是 2 月 16 日）放到正月初六
    expect(holidayOf(day(2, 15))).toBeNull()
    expect(holidayOf(day(2, 16))).toBe('春节假期')
    expect(holidayOf(day(2, 22))).toBe('春节假期')
    expect(holidayOf(day(2, 23))).toBeNull()
  })

  it('休息日：法定假期优先说假期的名称，其次是周末', () => {
    expect(restOf(day(12, 12))).toBe('周末')
    expect(restOf(day(12, 13))).toBe('周末')
    expect(restOf(day(12, 14))).toBeNull()
    // 2026 年 10 月 3 日是星期六，2027 年清明是星期一
    expect(restOf(day(10, 3))).toBe('国庆假期')
    expect(restOf(day(4, 5, 2027))).toBe('清明节')
  })

  it('农历日期', () => {
    expect(lunarLabel(at(2, 17, 10))).toBe('正月初一')
    expect(lunarLabel(at(2, 16, 10))).toBe('腊月廿九')
    expect(lunarLabel(at(9, 25, 10))).toBe('八月十五')
    expect(lunarLabel(at(12, 8, 10))).toBe('十月三十')
    expect(lunarLabel(at(12, 18, 10))).toBe('冬月初十')
    expect(lunarLabel(at(12, 28, 10))).toBe('冬月二十')
    expect(lunarLabel(at(7, 25, 10, 0, 2025))).toBe('闰六月初一')
  })
})

describe('一天中的不同时间', () => {
  it('聊天时：现在的时间、这时候自己的样子、今天的日子，最后是怎么用这些的提醒', () => {
    expect(describeCircadian(at(12, 8, 7, 40), 'chat')).toBe([
      '现在是 2026 年 12 月 8 日（农历十月三十）星期二 早上 7:40。',
      '按平常的作息，这时候你刚起床不久，正一点点精神起来。说话清爽简短，可以问问用户早饭吃了没、今天有什么打算。',
      '工作日的早上，用户多半在准备出门上班上学。',
      '以上是一般的作息带来的倾向，会和你此刻的心情叠在一起（比如兴致正高的深夜，是困了却还想再聊一会儿）。人设里写了你自己的作息时以人设为准；知道用户的作息不一样（如上夜班、正在放假）时以你知道的为准。不必句句提起时间，在合适的时候自然地带一句。',
    ].join('\n'))
  })

  it('每个小时都有对应的样子：早上慢慢精神，上午最清醒，午后犯困，晚上最想聊天，深夜困了', () => {
    for (let hour = 0; hour < 24; hour++) {
      expect(describeCircadian(at(12, 9, hour, 15), 'chat')).toMatch(/\n按平常的作息，这时候.+。.+。\n/)
    }
    const bodyAt = (hour: number) => describeCircadian(at(12, 9, hour, 30), 'chat').split('\n')[1]
    expect(bodyAt(5)).toContain('天刚蒙蒙亮')
    expect(bodyAt(10)).toContain('精神最好')
    expect(bodyAt(12)).toContain('惦记着午饭')
    expect(bodyAt(13)).toContain('想打个盹')
    expect(bodyAt(16)).toContain('下午茶')
    expect(bodyAt(18)).toContain('晚饭吃什么')
    expect(bodyAt(20)).toContain('最有聊天的兴致')
    expect(bodyAt(22)).toContain('早点洗漱休息')
    expect(bodyAt(23)).toContain('打个哈欠')
    expect(bodyAt(0)).toContain('已经过了零点')
    expect(bodyAt(3)).toContain('困得迷迷糊糊')
  })

  it('时间用 12 小时制加上时段；凌晨说明还算前一天的夜里', () => {
    expect(describeCircadian(at(12, 9, 12, 10), 'chat')).toContain('星期三 中午 12:10。')
    expect(describeCircadian(at(12, 9, 21, 5), 'chat')).toContain('星期三 晚上 9:05。')
    expect(describeCircadian(at(12, 9, 23, 40), 'chat')).toContain('星期三 深夜 11:40。')
    expect(describeCircadian(at(12, 14, 0, 30), 'chat')).toContain('星期一 凌晨 0:30，还算星期日的夜里。')
  })
})

describe('一周中的不同日子', () => {
  const lineAt = (time: number, scene: 'chat' | 'proactive' = 'chat') => describeCircadian(time, scene).split('\n')[2]

  it('早上：工作日赶着出门，周一刚过完周末，周末想睡懒觉', () => {
    expect(lineAt(at(12, 8, 8))).toBe('工作日的早上，用户多半在准备出门上班上学。')
    expect(lineAt(at(12, 7, 8))).toBe('周末刚过完，又要上班上学了，用户可能还没缓过神来。')
    expect(lineAt(at(12, 12, 8))).toBe('周末的早上，用户多半想睡个懒觉；这么早就在，也许有什么安排。')
    expect(describeCircadian(at(12, 12, 8), 'chat')).toContain('这时候不用早起，你还想赖一会儿床。')
    expect(describeCircadian(at(12, 8, 8), 'chat')).not.toContain('赖一会儿床')
  })

  it('白天：工作日用户在忙（主动搭话时更要简短），休息日可以多聊', () => {
    expect(lineAt(at(12, 9, 14))).toContain('工作日的白天，用户多半在上班上学，来找你大概是抽空或者有事要办')
    expect(lineAt(at(12, 9, 14), 'proactive')).toBe('工作日的白天，用户多半在上班上学，主动说话要简短，别打扰 TA 做事。')
    expect(lineAt(at(12, 13, 14))).toBe('周末不用上班上学，可以多陪用户聊一会儿，问问 TA 打算怎么过。')
  })

  it('傍晚和晚上：周五盼着周末，周日舍不得周末结束', () => {
    expect(lineAt(at(12, 9, 17, 30))).toBe('下班放学的时候，用户可能在回家的路上，或者准备吃晚饭。')
    expect(lineAt(at(12, 9, 20))).toBe('工作日的晚上，用户忙了一天，可能有点累了。')
    expect(lineAt(at(12, 11, 18))).toBe('明天就是周末了，忙碌的工作日终于结束，可以一起高兴一下。')
    expect(lineAt(at(12, 11, 21))).toBe('明天就是周末了，忙碌的工作日终于结束，可以一起高兴一下。')
    expect(lineAt(at(12, 12, 18))).toBe('周末的傍晚，悠闲自在。')
    expect(lineAt(at(12, 12, 21))).toBe('周末的晚上，明天也不用早起，可以尽情放松。')
    expect(lineAt(at(12, 13, 21))).toBe('周末快结束了，明天又要上班上学，用户可能有点舍不得，也在慢慢收心。')
  })

  it('深夜：看明天要不要早起；凌晨 1 点还算前一天的夜里', () => {
    // 星期一凌晨是星期日的夜里，天亮要上班；星期六凌晨是星期五的夜里，天亮不用早起
    expect(lineAt(at(12, 14, 1, 20))).toBe('明天还要上班上学，再晚就睡不够了。')
    expect(lineAt(at(12, 12, 1, 20))).toBe('明天不用早起，晚点睡也没关系，但别熬得太晚。')
    expect(lineAt(at(12, 10, 23, 30))).toBe('明天还要上班上学，再晚就睡不够了。')
    expect(lineAt(at(12, 10, 23, 30), 'proactive')).toBe('明天还要上班上学，这么晚了，主动说话要轻、要短，别让用户越聊越精神。')
  })

  it('法定假期和周末一样算休息日，说出假期的名称', () => {
    expect(lineAt(at(9, 30, 20))).toBe('明天就是国庆假期了，忙碌的工作日终于结束，可以一起高兴一下。')
    expect(lineAt(at(10, 3, 15))).toBe('国庆假期不用上班上学，可以多陪用户聊一会儿，问问 TA 打算怎么过。')
    expect(lineAt(at(10, 7, 21))).toBe('国庆假期快结束了，明天又要上班上学，用户可能有点舍不得，也在慢慢收心。')
    expect(lineAt(at(10, 8, 8))).toBe('国庆假期刚过完，又要上班上学了，用户可能还没缓过神来。')
  })
})

describe('节日', () => {
  it('今天是节日时写在时间后面', () => {
    expect(describeCircadian(at(9, 25, 20), 'chat')).toContain('现在是 2026 年 9 月 25 日（农历八月十五）星期五 晚上 8:00。今天是中秋节。\n')
    expect(describeCircadian(at(12, 9, 20), 'chat')).not.toContain('今天是')
  })

  it('跨年夜、除夕的晚上可以一起熬夜，不催用户睡觉', () => {
    const newYearsEve = describeCircadian(at(12, 31, 23, 10), 'chat')
    expect(newYearsEve).toContain('\n今晚是跨年夜，你兴致很高，想陪用户一起等新年到来；今晚不用催用户早睡。\n')
    expect(newYearsEve).not.toContain('早点睡')
    expect(newYearsEve).not.toContain('打个哈欠')
    expect(describeCircadian(at(1, 1, 0, 30, 2027), 'chat')).toContain('新年刚到，你还沉浸在跨年的兴奋里')

    expect(describeCircadian(at(2, 16, 21), 'chat')).toContain('今晚是除夕，你兴致很高，想陪用户一起守岁')
    const afterMidnight = describeCircadian(at(2, 17, 0, 30), 'chat')
    expect(afterMidnight).toContain('还算星期一的夜里。今天是春节。')
    expect(afterMidnight).toContain('守岁守到了新年')
    // 白天照常
    expect(describeCircadian(at(12, 31, 10), 'chat')).toContain('这时候你精神最好')
  })
})

describe('场景', () => {
  it('办事、提醒时只说时间和自己的样子', () => {
    const expected = [
      '现在是 2026 年 12 月 9 日（农历冬月初一）星期三 深夜 11:40。',
      '按平常的作息，这时候你困意上来了，时不时打个哈欠。（这是一般的作息，人设里写了你自己的作息时以人设为准；不必特意提起时间。）',
    ].join('\n')
    expect(describeCircadian(at(12, 9, 23, 40), 'task')).toBe(expected)
    expect(describeCircadian(at(12, 9, 23, 40), 'event')).toBe(expected)
    expect(describeCircadian(at(12, 31, 23, 10), 'event')).toBe('现在是 2026 年 12 月 31 日（农历冬月廿三）星期四 深夜 11:10。\n今晚是跨年夜，你兴致很高，想陪用户一起等新年到来；今晚不用催用户早睡。')
  })

  it('主动搭话时和聊天一样说全，最后提醒不必句句提起时间', () => {
    const text = describeCircadian(at(12, 12, 10), 'proactive')
    expect(text.split('\n')).toHaveLength(4)
    expect(text.endsWith('不必句句提起时间，在合适的时候自然地带一句。')).toBe(true)
  })
})

describe('模块', () => {
  it('只由时间决定：没有数据，不随对话或时间更新，也不由人设推导', () => {
    expect(circadianModule.initial(profile, at(12, 9, 10))).toEqual({})
    expect(circadianModule.advance).toBeUndefined()
    expect(circadianModule.observe).toBeUndefined()
    expect(circadianModule.appraisal).toBeUndefined()
    expect(circadianModule.derive).toBeUndefined()
  })

  it('整理说明时用读取时的时间与场景', () => {
    const state = createCharacterState([circadianModule], profile, at(12, 9, 10))
    const now = at(12, 9, 13, 30)
    expect(describeCharacterSections(state, [circadianModule], { scene: 'task', now, profile }))
      .toBe(`## 时间与作息\n${describeCircadian(now, 'task')}`)
  })
})

describe('不支持农历时', () => {
  it('不写农历日期，也认不出春节、端午、中秋；公历的假期照常', () => {
    lunar.supported = false
    expect(lunarLabel(at(2, 17, 10))).toBe('')
    expect(holidayOf(day(2, 17))).toBeNull()
    expect(holidayOf(day(9, 25))).toBeNull()
    expect(holidayOf(day(10, 2))).toBe('国庆假期')
    expect(describeCircadian(at(12, 8, 7, 40), 'chat')).toContain('现在是 2026 年 12 月 8 日 星期二 早上 7:40。')
    expect(describeCircadian(at(2, 16, 21), 'chat')).not.toContain('今晚是除夕')
  })
})
