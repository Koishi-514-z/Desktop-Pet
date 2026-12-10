<script setup lang="ts">
import type { ModelRole } from '@/stores/models'
import { computed } from 'vue'
import { MODEL_ROLES, useModelsStore } from '@/stores/models'
import { useProvidersStore } from '@/stores/providers'
import ModelPicker from './ModelPicker.vue'

const props = defineProps<{
  role: ModelRole
  desc: string
  /** 这一部分现在用不到时的说明（如对应的功能已关闭） */
  idleNote?: string
}>()

const modelsStore = useModelsStore()
const providersStore = useProvidersStore()

const definition = computed(() => MODEL_ROLES.find((role) => role.id === props.role)!)
const llmProviders = computed(() => providersStore.getLLMProviders())

// 没有单独指定时跟随的对象
const followLabel = computed(() => {
  const follows = modelsStore.followsOf(props.role)
  return follows ? `${MODEL_ROLES.find((role) => role.id === follows)!.label}的模型` : '对话模型'
})

const choice = computed(() => modelsStore.choiceOf(props.role))
const missing = computed(() => modelsStore.isChoiceMissing(props.role))
const selected = computed(() => !!choice.value && !missing.value)

// 选择 provider 时先填上它选中的模型；选「跟随」时清掉单独的设置
const providerId = computed({
  get: () => (missing.value ? '' : choice.value?.providerId ?? ''),
  set: (id: string) => {
    const provider = id ? providersStore.getProviderById(id) : undefined
    modelsStore.setChoice(props.role, provider ? { providerId: provider.id, modelId: provider.selectedModelId } : null)
  },
})
const modelId = computed({
  get: () => choice.value?.modelId ?? '',
  set: (id: string) => {
    if (choice.value) modelsStore.setChoice(props.role, { ...choice.value, modelId: id })
  },
})
// 所选 provider 的模型列表，点开下拉框时列出
const roleProvider = computed(() => providersStore.getProviderById(providerId.value))
const models = computed(() => roleProvider.value?.models ?? [])

// 现在实际使用的模型
const targetText = computed(() => {
  const target = modelsStore.resolveTarget(props.role)
  if (!target) return '还没有配置对话模型'
  return `${target.provider.name} · ${target.modelId || '还没有选择模型'}`
})
</script>

<template>
  <div class="setting model-role" :class="{ idle: !!idleNote }">
    <div class="setting-label">
      <span>{{ definition.label }}</span>
      <span class="setting-desc">{{ desc }}</span>
    </div>
    <div class="model-row">
      <select v-model="providerId" class="field" :aria-label="`${definition.label}使用的 Provider`">
        <option value="">跟随{{ followLabel }}</option>
        <option v-for="provider in llmProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
      </select>
      <!-- 换了 provider 时重新创建，退出手动输入 -->
      <ModelPicker
        v-if="selected"
        :key="providerId"
        v-model="modelId"
        :models="models"
        :ratings="roleProvider?.ratings"
        :label="`${definition.label}使用的模型`"
      />
    </div>
    <span v-if="missing" class="setting-desc warn">之前选择的 Provider 已被删除，现在跟随{{ followLabel }}：{{ targetText }}</span>
    <span v-else class="setting-desc target">现在使用：{{ targetText }}</span>
    <span v-if="idleNote" class="setting-desc">{{ idleNote }}</span>
  </div>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped src="../../css/settings/ModelSetting.css"></style>
