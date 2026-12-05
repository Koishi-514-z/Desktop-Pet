<script setup lang="ts">
import { computed, ref } from 'vue'
import { useProvidersStore } from '@/stores/providers'
import { GPT_SOVITS_LANGUAGES } from '@/utils/gpt-sovits'

// 导入音色：用服务端已有的权重与参考音频创建音色（GPT-SoVITS）
const props = defineProps<{ providerId: string }>()

const providersStore = useProvidersStore()

function emptyForm() {
  return {
    id: '',
    name: '',
    gpt: '',
    sovits: '',
    refAudio: '',
    refText: '',
    refLang: 'auto',
    textLang: 'auto',
  }
}

const form = ref(emptyForm())
const importing = ref(false)
const message = ref<{ type: 'success' | 'error'; text: string } | null>(null)

const REQUIRED = ['id', 'gpt', 'sovits', 'refAudio', 'refText'] as const

const canImport = computed(() => !importing.value && REQUIRED.every((key) => form.value[key].trim() !== ''))

async function importVoice() {
  if (!canImport.value) return

  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(form.value.id.trim())) {
    message.value = { type: 'error', text: '音色 ID 只能包含字母、数字和 _ . -，最多 64 个字符' }
    return
  }

  importing.value = true
  message.value = null
  try {
    const voice = await providersStore.importProviderVoice(props.providerId, { ...form.value })
    message.value = { type: 'success', text: `已导入音色「${voice.name}」，在上方点击它即可切换` }
    form.value = emptyForm()
  } catch (error) {
    console.error(error)
    message.value = {
      type: 'error',
      text: `导入失败：${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    importing.value = false
  }
}
</script>

<template>
  <section class="panel">
    <h4 class="panel-title">导入音色</h4>
    <p class="panel-note">
      音色由一对 GPT、SoVITS 权重和一段 3~10 秒的参考音频组成。文件要先放在 GPT-SoVITS
      项目的对应目录里，这里填相对于项目的路径。
    </p>

    <div class="field-grid">
      <div class="field">
        <label>音色 ID <span class="required">*</span></label>
        <input v-model="form.id" name="voice-id" type="text" placeholder="字母、数字和 _ . -" />
      </div>
      <div class="field">
        <label>名称</label>
        <input v-model="form.name" name="voice-name" type="text" placeholder="默认与 ID 相同" />
      </div>
    </div>

    <div class="field">
      <label>GPT 权重 <span class="required">*</span></label>
      <input v-model="form.gpt" name="voice-gpt" type="text" placeholder="GPT_weights_v2ProPlus/xxx.ckpt" />
    </div>
    <div class="field">
      <label>SoVITS 权重 <span class="required">*</span></label>
      <input v-model="form.sovits" name="voice-sovits" type="text" placeholder="SoVITS_weights_v2ProPlus/xxx.pth" />
    </div>
    <div class="field">
      <label>参考音频 <span class="required">*</span></label>
      <input v-model="form.refAudio" name="voice-ref-audio" type="text" placeholder="datasets/xxx/xxx.wav" />
    </div>
    <div class="field">
      <label>参考音频里说的话 <span class="required">*</span></label>
      <input v-model="form.refText" name="voice-ref-text" type="text" placeholder="要与音频的内容一致" />
    </div>

    <div class="field-grid">
      <div class="field">
        <label>参考音频的语言</label>
        <select v-model="form.refLang" name="voice-ref-lang">
          <option v-for="{ value, label } in GPT_SOVITS_LANGUAGES" :key="value" :value="value">{{ label }}</option>
        </select>
      </div>
      <div class="field">
        <label>合成的语言</label>
        <select v-model="form.textLang" name="voice-text-lang">
          <option v-for="{ value, label } in GPT_SOVITS_LANGUAGES" :key="value" :value="value">{{ label }}</option>
        </select>
      </div>
    </div>

    <div class="field-row">
      <span class="spacer" />
      <button class="action-button primary" type="button" :disabled="!canImport" @click="importVoice">
        {{ importing ? '导入中...' : '导入' }}
      </button>
    </div>

    <p v-if="message" class="message" :class="message.type">{{ message.text }}</p>
  </section>
</template>

<style scoped src="../../css/settings/ProviderSetting.css"></style>
