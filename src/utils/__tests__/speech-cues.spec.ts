import { describe, expect, it } from 'vitest'
import { extractSpeechCues } from '@/utils/speech-cues'

describe('句中的标签位置', () => {
  it('情绪标签与动作标签按出现的顺序取出，位置按念到的字数占这句话的比例', () => {
    const { text, cues } = extractSpeechCues('[happy]{nod, smile}好呀，[Short  Pause]{big_smile}就这么定了！[laughs]{dance}')
    // 动作标签不念出来；情绪标签留给语音合成
    expect(text).toBe('[happy]好呀，[Short  Pause]就这么定了！[laughs]')
    expect(cues).toEqual([
      { at: 0, kind: 'emotion', emotion: 'happy' },
      { at: 0, kind: 'motion', motions: ['nod', 'smile'] },
      { at: 3 / 9, kind: 'emotion', emotion: 'short pause' },
      { at: 3 / 9, kind: 'motion', motions: ['big_smile'] },
      { at: 1, kind: 'emotion', emotion: 'laughs' },
    ])
  })

  it('句中的标签落在句中：不在句首触发', () => {
    const { cues } = extractSpeechCues('今天天气真好。[sad]不过明天要下雨了。')
    expect(cues).toEqual([{ at: 7 / 16, kind: 'emotion', emotion: 'sad' }])
  })

  it('没有要念的字时都在开头触发；没有标签时原样返回', () => {
    expect(extractSpeechCues('[sighs]{head_drop}')).toEqual({
      text: '[sighs]',
      cues: [{ at: 0, kind: 'emotion', emotion: 'sighs' }, { at: 0, kind: 'motion', motions: ['head_drop'] }],
    })
    expect(extractSpeechCues('没有标签。')).toEqual({ text: '没有标签。', cues: [] })
  })
})
