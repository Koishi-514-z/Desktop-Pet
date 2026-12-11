import type { AudioHost, ImagesHost } from '@/agent/host'
import { clipWav, SAMPLE_RATE, transcribeSamples } from '@/audio/transcribe'
import { readFileBytes } from '@/files/api'
import { useToolsStore } from '@/stores/tools'
import { useTranscriptionStore } from '@/stores/transcription'
import { addAudio, loadAudio, MAX_AUDIO_BYTES, saveTranscript } from '@/utils/audios'
import { addImage, loadImage } from '@/utils/images'

// 对话中的图片与音频：数据在 IndexedDB 中；缩放图片、解码音频需要浏览器（画布与 AudioContext）

export const imagesHost: ImagesHost = {
  load: (id) => loadImage(id),
  add: (dataUrl) => addImage(dataUrl),
}

const MEDIA_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm', weba: 'audio/webm', amr: 'audio/amr',
}

/** 解码音频文件为 16 kHz 单声道（用这个采样率的 AudioContext 解码，浏览器会顺便重采样） */
export async function decodeAudio(data: Blob): Promise<Float32Array> {
  const context = new AudioContext({ sampleRate: SAMPLE_RATE })
  try {
    const buffer = await context.decodeAudioData(await data.arrayBuffer())
    const mono = new Float32Array(buffer.length)
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const samples = buffer.getChannelData(channel)
      for (let i = 0; i < samples.length; i++) mono[i]! += samples[i]! / buffer.numberOfChannels
    }
    return mono
  }
  catch (error) {
    throw new Error(`无法解码这个音频文件，可能是不支持的格式（${error instanceof Error ? error.message : String(error)}）`)
  }
  finally {
    void context.close()
  }
}

async function loadSamples(id: string): Promise<Float32Array> {
  const audio = await loadAudio(id)
  if (!audio) throw new Error(`找不到音频 ${id}，它可能已经被删除`)
  return decodeAudio(audio.data)
}

export const audioHost: AudioHost = {
  get: async (id) => {
    const audio = await loadAudio(id)
    if (!audio) return undefined
    const { data: _data, ...info } = audio
    return info
  },
  importFile: async (path) => {
    const bytes = await readFileBytes(useToolsStore().rootPaths, path, MAX_AUDIO_BYTES)
    const name = path.split(/[\\/]/).pop() || '音频'
    const extension = name.split('.').pop()?.toLowerCase() ?? ''
    return addAudio(new Blob([bytes as BlobPart], { type: MEDIA_TYPES[extension] ?? '' }), name)
  },
  transcribe: async (id, { signal, onProgress }) => {
    const samples = await loadSamples(id)
    const transcription = useTranscriptionStore()
    const transcript = await transcribeSamples(samples, {
      transcribe: (wav, clipSignal) => transcription.transcribeClip(wav, clipSignal),
      signal,
      onProgress,
    })
    await saveTranscript(id, transcript)
    return transcript
  },
  clip: async (id, maxSeconds) => {
    const samples = await loadSamples(id)
    const { wav, seconds, truncated } = clipWav(samples, maxSeconds)
    return { wav, seconds, totalSeconds: samples.length / SAMPLE_RATE, truncated }
  },
}
