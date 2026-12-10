<script setup lang="ts">
import type { ProviderModel, ProviderRatings } from '@/stores/providers'
import { computed, nextTick, ref, useTemplateRef } from 'vue'
import { getRating } from '@/stores/providers'

/**
 * 选择模型：点开下拉框列出可选的全部模型，也可以手动输入列表里没有的模型 ID。
 * 换了服务商时请用 :key 重新创建（退出手动输入）
 */
const props = defineProps<{
  /** 可选的模型（所选服务商的模型列表） */
  models: ProviderModel[]
  /** 服务商页给模型打的分，显示在名称后面 */
  ratings?: ProviderRatings
  /** 无障碍标签，如「意图识别使用的模型」 */
  label: string
}>()

const modelId = defineModel<string>({ required: true })

/** 下拉框里「手动输入」一项的值（不会是真实的模型 ID） */
const MANUAL_ENTRY = '__manual-entry__'

function modelLabel(model: ProviderModel): string {
  const rating = getRating({ ratings: props.ratings }, 'models', model.id)
  return `${model.name || model.id}${rating ? ` ★${rating}` : ''}`
}

// 现在的模型 ID 不在列表里（手动输入的，或模型列表更新后没有了）：也放进下拉框，才能显示出来
const unlistedModelId = computed(() => (modelId.value && !props.models.some((model) => model.id === modelId.value) ? modelId.value : ''))

// 手动输入；没有读取到模型列表时只能手动输入
const manualEntry = ref(false)
const typing = computed(() => manualEntry.value || props.models.length === 0)
const manualInput = useTemplateRef<HTMLInputElement>('manualInput')

const pickedModelId = computed({
  get: () => modelId.value,
  set: (id: string) => {
    if (id !== MANUAL_ENTRY) {
      modelId.value = id
      return
    }
    manualEntry.value = true
    // 选中原来的 ID，直接输入就能替换
    void nextTick(() => {
      manualInput.value?.focus()
      manualInput.value?.select()
    })
  },
})

// 输入完（回车或离开输入框）回到下拉框，显示刚输入的模型；按 Esc 不保存，直接回去
function finishManualEntry() {
  manualEntry.value = false
}
</script>

<template>
  <div class="model-picker">
    <template v-if="typing">
      <input
        ref="manualInput"
        v-model.lazy="modelId"
        class="field"
        placeholder="模型 ID"
        :aria-label="label"
        @change="finishManualEntry"
        @blur="finishManualEntry"
        @keydown.esc="finishManualEntry"
      />
      <button v-if="models.length" type="button" class="reset-button back-to-list" title="从模型列表中选择" @click="finishManualEntry">
        列表
      </button>
    </template>
    <select v-else v-model="pickedModelId" class="field" :aria-label="label">
      <option v-if="!modelId" value="" disabled>选择模型</option>
      <option v-for="model in models" :key="model.id" :value="model.id" :title="model.id">{{ modelLabel(model) }}</option>
      <option v-if="unlistedModelId" :value="unlistedModelId">{{ unlistedModelId }}（不在列表中）</option>
      <option :value="MANUAL_ENTRY">手动输入模型 ID…</option>
    </select>
  </div>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped src="../../css/settings/ModelSetting.css"></style>
