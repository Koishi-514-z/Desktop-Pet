import type { ToolExecutionOptions } from 'ai'
import type { AudioHost } from '@/agent/host'
import type { StoredAudio } from '@/utils/audios'
import { MockLanguageModelV3 } from 'ai/test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeHost } from '@/agent/__tests__/fake-host'
import { audioSkill } from '@/agent/skills/audio'

// 宿主换成模拟的：对话中的音频、转录（解码与语音识别由宿主完成）与截取
const audios = new Map<string, StoredAudio>()
const transcribe = vi.fn<AudioHost['transcribe']>()
const clip = vi.fn<AudioHost['clip']>()

const host = createFakeHost({
  audio: {
    get: async (id) => audios.get(id),
    transcribe: async (id, options) => {
      const transcript = await transcribe(id, options)
      audios.set(id, { ...audios.get(id)!, transcript })
      return transcript
    },
    clip,
  },
})

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function textModel(text: string, fail = false) {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      if (fail) throw new Error('model does not support audio input')
      return { content: [{ type: 'text', text }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }
    },
  })
}

function run(name: keyof typeof audioSkill.tools, input: unknown, messages: unknown[] = [], model = textModel('总结结果'), audioModel = model) {
  const options = {
    toolCallId: 'call',
    messages,
    experimental_context: { model, visionModel: model, audioModel, host, setStatus: () => {} },
  } as unknown as ToolExecutionOptions
  return audioSkill.tools[name]!.execute!(input as never, options) as Promise<Record<string, unknown>>
}

const withAudio = [{ role: 'user', content: '帮我看看\n\n【附音频：aud_1｜会议.m4a｜0:10】' }]

const transcript = { provider: 'Fish Audio', segments: [{ start: 0, end: 10, text: '今天讨论上线时间，定在下周五。' }] }

beforeEach(() => {
  audios.clear()
  audios.set('aud_1', { id: 'aud_1', name: '会议.m4a', mediaType: 'audio/mp4', size: 1, duration: 10, data: new Blob(), createdAt: 0 })
  transcribe.mockReset()
  transcribe.mockResolvedValue(transcript)
  clip.mockReset()
  // 10 秒的「录音」
  clip.mockResolvedValue({ wav: new Uint8Array(44), seconds: 10, totalSeconds: 10, truncated: false })
})

describe('音频理解', () => {
  it('转录对话中最近发来的音频，结果以卡片展示并保存，再次使用时不重新转录', async () => {
    const result = await run('transcribe_audio', {}, withAudio)
    expect(result).toMatchObject({ audioId: 'aud_1', name: '会议.m4a', duration: '0:10', transcribed: true })
    expect((result.display as { content: string }).content).toBe('[00:00:00] 今天讨论上线时间，定在下周五。')
    expect(transcribe).toHaveBeenCalledWith('aud_1', expect.objectContaining({ onProgress: expect.any(Function) }))

    await run('analyze_speech', { task: 'minutes' }, withAudio)
    expect(transcribe).toHaveBeenCalledTimes(1)
  })

  it('总结、会议纪要、回答问题：根据转录稿由模型完成', async () => {
    const model = textModel('会议决定下周五上线')
    const result = await run('analyze_speech', { task: 'minutes', question: '列出待办' }, withAudio, model)
    expect(result.display).toEqual({ title: '会议纪要：会议.m4a', content: '会议决定下周五上线', format: 'text' })
    const prompt = JSON.stringify(model.doGenerateCalls[0]!.prompt)
    expect(prompt).toContain('今天讨论上线时间')
    expect(prompt).toContain('列出待办')
  })

  it('没有识别出说话的内容时，提示改为听声音', async () => {
    transcribe.mockResolvedValue({ provider: 'Fish Audio', segments: [] })
    expect(await run('analyze_speech', { task: 'summary' }, withAudio)).toMatchObject({ done: false, message: expect.stringContaining('listen_to_audio') })
  })

  it('听声音：用音频理解的模型，只截取开头；模型不能接收音频时提示去设置中选择', async () => {
    expect(await run('listen_to_audio', { question: '背景里有什么声音' }, withAudio, textModel('对话模型'), textModel('背景里有雨声'))).toMatchObject({
      listenedSeconds: 10,
      truncated: false,
      display: { title: '声音分析：会议.m4a', content: '背景里有雨声' },
    })

    expect(clip).toHaveBeenCalledWith('aud_1', expect.any(Number))

    await expect(run('listen_to_audio', { question: '这是什么' }, withAudio, textModel(''), textModel('', true))).rejects.toThrow('设置 → 模型')
  })

  it('对话中没有音频时说明需要先发送；可以指定更早的音频 id', async () => {
    await expect(run('transcribe_audio', {}, [{ role: 'user', content: '你好' }])).rejects.toThrow('对话中还没有音频')
    await expect(run('transcribe_audio', { audioId: 'aud_missing' })).rejects.toThrow('找不到音频')
  })

  it('音频太长时不解码，说明最长支持多久', async () => {
    audios.set('aud_1', { ...audios.get('aud_1')!, duration: 3 * 3600 })
    await expect(run('transcribe_audio', {}, withAudio)).rejects.toThrow('音频太长')
    await expect(run('listen_to_audio', { question: '这是什么' }, withAudio)).rejects.toThrow('音频太长')
    expect(transcribe).not.toHaveBeenCalled()
    expect(clip).not.toHaveBeenCalled()
  })
})
