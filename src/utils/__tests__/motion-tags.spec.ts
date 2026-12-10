import { describe, expect, it } from 'vitest'
import { ATOMIC_MOTIONS, type AtomicMotionName } from '@/live2d/atomic-motions'
import { SYSTEM_PROMPT } from '@/stores/persona'
import {
  formatMotionTagList,
  MOTION_TAG_HINTS,
  parseMotionTag,
  spokenLength,
  stripMotionTags,
  stripReplyTags,
} from '@/utils/motion-tags'

describe('动作标签', () => {
  it('一个标签可以有几个动作：逗号、顿号、加号、空格都可以隔开，大小写、连字符不限', () => {
    expect(parseMotionTag('nod')).toEqual(['nod'])
    expect(parseMotionTag('head_tilt, smile')).toEqual(['head_tilt', 'smile'])
    expect(parseMotionTag('Nod，Smile、wink+look_away')).toEqual(['nod', 'smile', 'wink', 'look_away'])
    expect(parseMotionTag('head-tilt  smile smile')).toEqual(['head_tilt', 'smile'])
  })

  it('只保留可以使用的动作：不认识的、不让模型用的（如会盖过口型的张嘴）都忽略', () => {
    expect(parseMotionTag('dance, nod')).toEqual(['nod'])
    expect(parseMotionTag('mouth_open, look_at, blink')).toEqual([])
    expect(parseMotionTag('constructor, toString')).toEqual([])
  })

  it('显示时去掉标签，连同多余的空格；花括号里不是动作名的内容原样保留', () => {
    expect(stripMotionTags('{nod}好呀！')).toBe('好呀！')
    expect(stripMotionTags('好呀，{head_tilt, smile}那就这么定了。{nod}')).toBe('好呀，那就这么定了。')
    expect(stripMotionTags('Sure {nod} let us go {smile}.')).toBe('Sure let us go.')
    expect(stripMotionTags('{ Nod , Smile }嗯。')).toBe('嗯。')
    // 不认识的动作名同样不显示
    expect(stripMotionTags('{dance}嘿嘿')).toBe('嘿嘿')
    expect(stripMotionTags('集合 {1, 2} 和 {中文}')).toBe('集合 {1, 2} 和 {中文}')
  })

  it('流式输出时去掉末尾没接收完整的半截标签', () => {
    expect(stripMotionTags('好呀{', true)).toBe('好呀')
    expect(stripMotionTags('好呀{head_ti', true)).toBe('好呀')
    expect(stripMotionTags('好呀{nod, sm', true)).toBe('好呀')
    expect(stripMotionTags('好呀{nod, sm')).toBe('好呀{nod, sm')
  })

  it('同时去掉情绪标签与动作标签（含末尾的半截标签）', () => {
    expect(stripReplyTags('[happy]{nod, smile} 好呀，就这么定了！')).toBe('好呀，就这么定了！')
    expect(stripReplyTags('嗯[sighs]{head_drop}，好吧。')).toBe('嗯，好吧。')
    expect(stripReplyTags('好呀{nod}[hap', true)).toBe('好呀')
    expect(stripReplyTags('好呀[happy]{no', true)).toBe('好呀')
  })

  it('念出来的字数不算标签与空白', () => {
    expect(spokenLength('[happy]{nod} 好呀， 走吧！')).toBe(6)
    expect(spokenLength('{nod}')).toBe(0)
  })

  it('提示词中按类别列出全部可以使用的动作，系统提示词中带着这份列表', () => {
    const list = formatMotionTagList()
    const names = Object.keys(MOTION_TAG_HINTS) as AtomicMotionName[]
    for (const name of names) {
      expect(ATOMIC_MOTIONS[name]).toBeDefined()
      expect(list).toContain(`- ${name}：${MOTION_TAG_HINTS[name]}`)
    }
    expect(list).toContain('头部：')
    expect(list).not.toContain('mouth_open')
    expect(SYSTEM_PROMPT).toContain(list)
    expect(SYSTEM_PROMPT).toContain('# 动作标签')
  })

  it('综合类的动作（思考与各个组合动作）都可以在回复中使用', () => {
    const compounds = (Object.keys(ATOMIC_MOTIONS) as AtomicMotionName[]).filter((name) => ATOMIC_MOTIONS[name].category === 'compound')
    expect(compounds.length).toBeGreaterThan(10)
    for (const name of compounds) expect(MOTION_TAG_HINTS[name]).toBeDefined()
    expect(parseMotionTag('happy_nod')).toEqual(['happy_nod'])
    expect(formatMotionTagList()).toContain('综合：\n- think：')
  })
})
