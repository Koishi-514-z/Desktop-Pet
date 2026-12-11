<script setup lang="ts">
import type { ModelRole } from '@/stores/models'
import { computed } from 'vue'
import { CODING_SKILL_ID } from '@/agent/skills/coding'
import { AUDIO_SKILL_ID } from '@/utils/audios'
import { useAgentStore } from '@/stores/agent'
import { useCodingStore } from '@/stores/coding'
import { useLanguageStore } from '@/stores/language'
import { useMemoryStore } from '@/stores/memory'
import { useProactiveStore } from '@/stores/proactive'
import { useProvidersStore } from '@/stores/providers'
import ModelRoleField from './ModelRoleField.vue'

const providersStore = useProvidersStore()
const agentStore = useAgentStore()
const codingStore = useCodingStore()
const memoryStore = useMemoryStore()
const proactiveStore = useProactiveStore()
const languageStore = useLanguageStore()

// ===== 对话模型：角色回复使用，也是各部分默认跟随的模型（与「服务商」页选用的是同一个） =====

const llmProviders = computed(() => providersStore.getLLMProviders())
const chatProvider = computed(() => providersStore.getCurrentLLMProvider())

const chatProviderId = computed({
  get: () => chatProvider.value?.id ?? '',
  set: (id: string) => {
    const provider = providersStore.getProviderById(id)
    if (provider) providersStore.setCurrentProvider(provider)
  },
})
const chatModelId = computed({
  get: () => chatProvider.value?.selectedModelId ?? '',
  set: (id: string) => {
    if (chatProvider.value) providersStore.updateProvider(chatProvider.value.id, { selectedModelId: id })
  },
})

// ===== 各部分 =====

interface RoleItem {
  role: ModelRole
  desc: string
  /** 现在用不到时的说明 */
  idle?: () => string
}

interface RoleGroup {
  title: string
  icon: string
  items: RoleItem[]
}

const agentIdle = () => (agentStore.enabled ? '' : '技能已关闭，现在用不到')

const GROUPS: RoleGroup[] = [
  {
    title: 'Agent',
    icon: 'M13 2 4 14h7l-1 8 9-12h-7z',
    items: [
      {
        role: 'router',
        desc: '每条消息都会先用它判断是闲聊还是任务，只输出一个很短的结果，适合便宜快速的小模型（如各家的 mini、flash、turbo 版本）',
        idle: agentIdle,
      },
      {
        role: 'executor',
        desc: '是任务时用它调用工具完成请求，技能内部的模型调用（如深度研究、划词处理）也用它。需要擅长调用工具的模型',
        idle: agentIdle,
      },
      {
        role: 'coding',
        desc: '「编程」技能交给 OpenCode 写代码时使用，需要擅长写代码、调用工具的模型。只支持 OpenAI、Anthropic、Google 协议的服务商；也可以在「Agent」页改为使用 OpenCode 自己配置的模型',
        idle: () => {
          if (!agentStore.enabled || !agentStore.isSkillEnabled(CODING_SKILL_ID)) return '「编程」技能没有启用，现在用不到'
          return codingStore.useOpenCodeModel ? '已设为使用 OpenCode 自己配置的模型，现在用不到' : ''
        },
      },
    ],
  },
  {
    title: '图片与声音',
    icon: 'M3 4h18v16H3zM9 10a2 2 0 1 0 0-.01M21 16l-5-5-9 9',
    items: [
      {
        role: 'vision',
        desc: '图片理解、看屏幕、屏幕指引，以及给 Live2D 表情自动打标签时使用，需要支持图片输入的模型（如 GPT-4o、Claude、Gemini）。对话模型不支持图片时（如 DeepSeek），在这里单独指定一个',
      },
      {
        role: 'audio',
        desc: '分析声音本身（音乐、环境声、语气情绪）时使用，需要能接收音频的模型（如 Gemini、gpt-4o-audio、Qwen-Omni）。转录说话内容用的是「服务商」页中的语音识别',
        idle: () => (agentStore.enabled && agentStore.isSkillEnabled(AUDIO_SKILL_ID) ? '' : '「音频理解」技能没有启用，现在用不到'),
      },
    ],
  },
  {
    title: '记忆',
    icon: 'M12 3a6 6 0 0 0-6 6c0 2.2 1.2 3.6 2 4.5V17h8v-3.5c.8-.9 2-2.3 2-4.5a6 6 0 0 0-6-6zM10 21h4',
    items: [
      {
        role: 'memoryExtract',
        desc: '每轮对话后在后台找出值得记住的事，并与已有的记忆去重、合并。每轮都会用到，可以用便宜一些的模型',
        idle: () => (memoryStore.available && memoryStore.enabled && memoryStore.autoMemorize ? '' : '没有开启自动记忆，现在用不到'),
      },
      {
        role: 'memoryConsolidate',
        desc: '定期（每天最多一次）或手动整理记忆：合并重复与矛盾的、归纳习惯、归档失效的。一次要读很多条记忆，建议用理解能力强的模型',
      },
    ],
  },
  {
    title: '角色状态',
    icon: 'M12 21s-7-4.5-9.5-9A5.5 5.5 0 0 1 12 6a5.5 5.5 0 0 1 9.5 6c-2.5 4.5-9.5 9-9.5 9z',
    items: [
      {
        role: 'characterAppraisal',
        desc: '每轮对话后在后台判断角色的情绪、和你的关系、喜好怎么变化。每轮都会用到，可以用便宜一些的模型',
      },
      {
        role: 'characterDerive',
        desc: '人设有变化时，由人设总结核心人格、平时的情绪、和你最初的关系与喜好。很少用到，建议用理解能力强的模型',
      },
    ],
  },
  {
    title: '主动交互与语音',
    icon: 'M4 5h16v11H8l-4 4z',
    items: [
      {
        role: 'proactiveJudge',
        desc: '主动交互时判断现在要不要找你说话，只输出一个很短的结果。要说的话由对话模型生成',
        idle: () => (proactiveStore.settings.enabled ? '' : '主动交互已关闭，现在用不到'),
      },
      {
        role: 'speechTranslation',
        desc: '念的语言和显示的语言不同时，把每句台词翻译成要念的语言。说话前要等它翻译完，越快越好',
        idle: () => (languageStore.translatesSpeech ? '' : '念的语言和显示的语言相同，现在用不到'),
      },
    ],
  },
]
</script>

<template>
  <div class="scene-setting">
    <section class="tile">
      <header class="tile-head">
        <span class="tile-icon">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 5h16v11H8l-4 4z" />
            <path d="M8 10h8M8 13h5" />
          </svg>
        </span>
        <span class="tile-title">对话模型</span>
      </header>

      <div class="setting">
        <div class="setting-label">
          <span>角色回复</span>
          <span class="setting-desc">以角色的口吻生成回复。下面没有单独指定模型的部分也都用它；和「服务商」页中选用的 LLM 是同一个</span>
        </div>
        <div class="model-row">
          <select v-model="chatProviderId" class="field" aria-label="对话模型使用的 Provider">
            <option v-if="!chatProvider" value="" disabled>还没有选用</option>
            <option v-for="provider in llmProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
          </select>
          <select v-if="chatProvider && chatProvider.models.length" v-model="chatModelId" class="field" aria-label="对话模型">
            <option v-for="model in chatProvider.models" :key="model.id" :value="model.id">{{ model.name || model.id }}</option>
          </select>
        </div>
        <span v-if="!llmProviders.length" class="setting-desc warn">还没有添加 LLM：请先在「服务商」页添加一个</span>
        <span v-else-if="chatProvider && !chatProvider.models.length" class="setting-desc warn">没有读取到这个 Provider 的模型列表：请在「服务商」页检查地址和密钥</span>
      </div>
    </section>

    <section v-for="group in GROUPS" :key="group.title" class="tile">
      <header class="tile-head">
        <span class="tile-icon">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path :d="group.icon" />
          </svg>
        </span>
        <span class="tile-title">{{ group.title }}</span>
      </header>

      <ModelRoleField
        v-for="item in group.items"
        :key="item.role"
        :role="item.role"
        :desc="item.desc"
        :idle-note="item.idle?.()"
      />
    </section>
  </div>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped src="../../css/settings/ModelSetting.css"></style>
