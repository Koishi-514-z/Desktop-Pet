import type { LanguageModel } from 'ai'
import type { Provider } from '@/stores/providers'
import type { ModelSpec } from '@/utils/language-models'
import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { useProvidersStore } from '@/stores/providers'
import { resolveLanguageModel, toModelSpec } from '@/utils/llm'

/** 指定使用某个 provider 的某个模型；modelId 为空时用这个 provider 选中的模型 */
export interface ModelChoice {
  providerId: string
  modelId: string
}

/**
 * 用到语言模型的各个部分（角色回复用的「对话模型」除外：它就是「服务商」页选用的那个，也是各部分默认跟随的模型）
 */
export type ModelRole =
  | 'router'
  | 'executor'
  | 'coding'
  | 'vision'
  | 'audio'
  | 'memoryExtract'
  | 'memoryConsolidate'
  | 'characterAppraisal'
  | 'characterDerive'
  | 'proactiveJudge'
  | 'speechTranslation'

export interface ModelRoleDefinition {
  id: ModelRole
  label: string
  /** 没有单独指定（或指定的 provider 被删除）时跟随的部分；省略时跟随对话模型 */
  follows?: ModelRole
}

export const MODEL_ROLES: ModelRoleDefinition[] = [
  { id: 'router', label: '意图识别' },
  { id: 'executor', label: '工具执行' },
  // 编程工具（OpenCode）用它写代码：默认与工具执行相同
  { id: 'coding', label: '编程工具', follows: 'executor' },
  { id: 'vision', label: '识图' },
  { id: 'audio', label: '听声音' },
  { id: 'memoryExtract', label: '记忆提取' },
  { id: 'memoryConsolidate', label: '记忆整理' },
  { id: 'characterAppraisal', label: '角色状态判断' },
  { id: 'characterDerive', label: '由人设推导角色状态' },
  // 这两项和意图识别一样，只需要很短的输出，适合便宜快速的小模型
  { id: 'proactiveJudge', label: '主动搭话判断', follows: 'router' },
  { id: 'speechTranslation', label: '台词翻译', follows: 'router' },
]

const ROLE_BY_ID = Object.fromEntries(MODEL_ROLES.map((role) => [role.id, role])) as Record<ModelRole, ModelRoleDefinition>

/** 一个部分实际使用的模型 */
export interface ModelTarget {
  provider: Provider
  modelId: string
  /** 来自哪里：这一部分自己指定的、跟随的另一部分指定的，或者对话模型（chat） */
  from: ModelRole | 'chat'
}

type ModelChoices = Partial<Record<ModelRole, ModelChoice>>

const STORAGE_KEY = 'settings/models/choices'

// 之前意图识别、识图、听声音的模型记在 Agent 设置中，第一次打开时搬过来
const LEGACY_KEYS: Partial<Record<ModelRole, string>> = {
  router: 'settings/agent/routerModel',
  vision: 'settings/agent/visionModel',
  audio: 'settings/agent/audioModel',
}

function isModelChoice(value: unknown): value is ModelChoice {
  const choice = value as Partial<ModelChoice> | null
  return !!choice && typeof choice.providerId === 'string' && !!choice.providerId && typeof choice.modelId === 'string'
}

function readLegacyChoices(): ModelChoices {
  const choices: ModelChoices = {}
  if (typeof localStorage === 'undefined') return choices
  for (const [role, key] of Object.entries(LEGACY_KEYS) as [ModelRole, string][]) {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
      if (isModelChoice(value)) choices[role] = { providerId: value.providerId, modelId: value.modelId }
    }
    catch {
      // 内容损坏的旧设置直接丢掉
    }
  }
  return choices
}

/** 各部分使用的模型：每一部分可以单独指定，没有指定时跟随对话模型（或另一部分） */
export const useModelsStore = defineStore('models', () => {
  const providersStore = useProvidersStore()

  const hasStoredChoices = typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) !== null
  const choices = useLocalStorage<ModelChoices>(STORAGE_KEY, hasStoredChoices ? {} : readLegacyChoices())
  if (typeof localStorage !== 'undefined') {
    for (const key of Object.values(LEGACY_KEYS)) localStorage.removeItem(key)
  }

  function choiceOf(role: ModelRole): ModelChoice | null {
    return choices.value[role] ?? null
  }

  /** 单独指定一部分的模型；为 null 时改回跟随 */
  function setChoice(role: ModelRole, choice: ModelChoice | null) {
    const next = { ...choices.value }
    if (choice) next[role] = { providerId: choice.providerId, modelId: choice.modelId.trim() }
    else delete next[role]
    choices.value = next
  }

  /** 对话模型：「服务商」页选用的 LLM 与其中选中的模型，角色回复使用它 */
  function chatTarget(): ModelTarget | null {
    const provider = providersStore.getCurrentLLMProvider()
    return provider ? { provider, modelId: provider.selectedModelId, from: 'chat' } : null
  }

  /** 这一部分自己指定的模型；没有指定，或指定的 provider 已被删除时返回 null */
  function ownTarget(role: ModelRole): ModelTarget | null {
    const choice = choices.value[role]
    if (!choice) return null
    const provider = providersStore.getProviderById(choice.providerId)
    if (!provider || provider.category !== 'llm') return null
    return { provider, modelId: choice.modelId || provider.selectedModelId, from: role }
  }

  /** 指定过模型，但那个 provider 已被删除（现在跟随别的部分） */
  function isChoiceMissing(role: ModelRole): boolean {
    return !!choices.value[role] && !ownTarget(role)
  }

  /** 没有单独指定时跟随的部分；为 undefined 时跟随对话模型 */
  function followsOf(role: ModelRole): ModelRole | undefined {
    return ROLE_BY_ID[role].follows
  }

  /** 一部分实际使用的模型：自己指定的，否则沿着跟随的部分往上找，最后是对话模型；什么都没有配置时返回 null */
  function resolveTarget(role: ModelRole): ModelTarget | null {
    const visited = new Set<ModelRole>()
    let current: ModelRole | undefined = role
    while (current && !visited.has(current)) {
      visited.add(current)
      const own = ownTarget(current)
      if (own) return own
      current = followsOf(current)
    }
    return chatTarget()
  }

  /** 一部分使用的模型；什么都没有配置时返回 null。协议不支持对话时抛出 */
  function resolveModel(role: ModelRole): LanguageModel | null {
    const target = resolveTarget(role)
    return target ? resolveLanguageModel(target.provider, target.modelId) : null
  }

  /** 同 resolveModel，但出错时返回 null：给在后台进行、失败了也不影响对话的部分使用 */
  function tryResolveModel(role: ModelRole): LanguageModel | null {
    try {
      return resolveModel(role)
    }
    catch (error) {
      console.warn(`[models] ${ROLE_BY_ID[role].label}的模型不可用：`, error)
      return null
    }
  }

  /** 一部分使用的模型，可以发给 Agent 进程；什么都没有配置时返回 null。协议不支持对话时抛出 */
  function resolveSpec(role: ModelRole): ModelSpec | null {
    const target = resolveTarget(role)
    return target ? toModelSpec(target.provider, target.modelId) : null
  }

  /** 同 resolveSpec，但出错时返回 null */
  function tryResolveSpec(role: ModelRole): ModelSpec | null {
    try {
      return resolveSpec(role)
    }
    catch (error) {
      console.warn(`[models] ${ROLE_BY_ID[role].label}的模型不可用：`, error)
      return null
    }
  }

  return {
    choices,
    choiceOf,
    setChoice,
    chatTarget,
    isChoiceMissing,
    followsOf,
    resolveTarget,
    resolveModel,
    tryResolveModel,
    resolveSpec,
    tryResolveSpec,
  }
})
