import type { LanguageModel } from 'ai'
import type { CharacterModule, CharacterProfile, CharacterScene, CharacterState, CharacterStateKey, CharacterTurn } from '@/character/types'
import type { Persona } from '@/stores/persona'
import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, ref, shallowReactive, watch } from 'vue'
import { errorMessage } from '@/agent/utils'
import {
  advanceCharacterState,
  deriveCharacterParts,
  describeCharacterSections,
  describeCharacterState,
  resetCharacterState,
  restoreCharacterState,
  staleDerivations,
  updateCharacterState,
} from '@/character/engine'
import { CHARACTER_MODULES } from '@/character/modules'
import { useModelsStore } from '@/stores/models'
import { usePersonaStore } from '@/stores/persona'
import { resolveLanguageModel } from '@/utils/llm'

// 读取前最多等多久正在进行的更新：上一轮的更新（一次模型请求）还没完成时稍等一下，读到的才是最新的状态；
// 等不及时先用更新前的状态，不拖慢回复
const UPDATE_WAIT = 3_000
// 一次更新的超时时间
const UPDATE_TIMEOUT = 60_000
// 人设或对话模型改了以后等多久再重新推导（连续保存几次时只推导一次）
const DERIVE_DELAY = 1_000
// 一次推导的超时时间
const DERIVE_TIMEOUT = 60_000
// 推导失败后，人设没有再改时过多久再试：第一次失败后 30 秒，之后每次翻倍，最长 5 分钟
const DERIVE_RETRY_FIRST = 30_000
const DERIVE_RETRY_MAX = 5 * 60_000
// 失败后在后台自动重试几次。一直失败（如模型配置有误）时不在后台反复请求，
// 之后在聊天前读取状态、换了对话模型或者改了人设时再试
const DERIVE_AUTO_RETRIES = 5

/** 一项推导失败的情况 */
interface DeriveFailure {
  /** 上次失败的时间 */
  at: number
  /** 连续失败的次数 */
  count: number
}

/** 当前角色推导失败的一项：retryAt 为后台自动重试的时间，不再自动重试时为 null */
export interface DerivationFailure {
  count: number
  retryAt: number | null
}

function retryDelay(failure: DeriveFailure): number {
  return Math.min(DERIVE_RETRY_FIRST * 2 ** (failure.count - 1), DERIVE_RETRY_MAX)
}

/** 读取到的角色状态（已按经过的时间推进），可以按场景整理成说明 */
export interface CharacterReading {
  profile: CharacterProfile
  state: CharacterState
  /** 整理成交给角色扮演阶段的说明（带标题与使用要求），没有要说的时为空字符串 */
  describe: (scene: CharacterScene) => string
  /** 只有各项的说明，交给角色扮演以外的模块参考（如主动交互判断要不要说），没有要说的时为空字符串 */
  sections: (scene: CharacterScene) => string
}

function toProfile(persona: Persona): CharacterProfile {
  return {
    id: persona.id,
    name: persona.name,
    personality: persona.personality ?? '',
    background: persona.background ?? '',
    speakingStyle: persona.speakingStyle ?? '',
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 角色认知引擎（见 character/types.ts）：保存各角色的状态，回复前读取，回复后在后台更新。
 * 状态按人设分别保存在 localStorage 中，与会话无关
 */
export const useCharacterStore = defineStore('character', () => {
  const personaStore = usePersonaStore()
  const modelsStore = useModelsStore()
  const modules = CHARACTER_MODULES

  // 各角色的状态，键为人设 id
  const states = useLocalStorage<Record<string, CharacterState>>('character/states', {})
  // 是否正在更新、是否正在由人设推导、上一次更新或推导中出错的原因
  const updating = ref(false)
  const deriving = ref(false)
  const lastError = ref('')

  // 更新与推导按顺序进行：前一个完成后再开始下一个
  let pending: Promise<unknown> = Promise.resolve()
  // 正在推导（或排队等着推导）的角色
  const derivingIds = new Set<string>()
  // 推导失败的情况，键为「人设 id / 项 / 人设指纹」：人设没有再改时过一会儿再试，免得每次读取都重试
  const deriveFailures = shallowReactive(new Map<string, DeriveFailure>())

  // 删除了人设时，一并删除它的状态
  watch(() => personaStore.personas.map((persona) => persona.id), (ids) => {
    const orphaned = Object.keys(states.value).filter((id) => !ids.includes(id))
    for (const id of orphaned) delete states.value[id]
  }, { immediate: true })

  function profileOf(personaId: string): CharacterProfile | null {
    const persona = personaStore.getPersonaById(personaId)
    return persona ? toProfile(persona) : null
  }

  /** 取出一个角色最新保存的状态（补全、迁移后） */
  function load(profile: CharacterProfile): CharacterState {
    return restoreCharacterState(states.value[profile.id], modules, profile, Date.now())
  }

  /** 当前角色保存的状态，还没有时为 null（界面显示用） */
  const current = computed(() => states.value[personaStore.currentPersonaId] ?? null)

  function enqueue(run: () => Promise<void>): Promise<void> {
    const task = pending.then(run)
    pending = task.catch(() => {})
    return task
  }

  /** 一次推导的标识：同一个角色的同一项、依据同一份人设内容 */
  function attemptKey(profile: CharacterProfile, module: CharacterModule): string {
    return `${profile.id}/${module.key}/${module.derive!.source(profile)}`
  }

  /**
   * 人设改了（或者还没推导过）时，在后台重新推导由人设得出的项（如人格）。
   * 没有可用的对话模型时不推导（配置好以后再推导）；已经在推导时不重复开始；
   * 失败的项过一会儿再试（见 retryDelay），当前角色的在后台自动重试（见 scheduleRetry）
   */
  function ensureDerived(profile: CharacterProfile): Promise<void> | null {
    if (derivingIds.has(profile.id)) return null
    const now = Date.now()
    const targets = staleDerivations(load(profile), modules, profile).filter((module) => {
      const failure = deriveFailures.get(attemptKey(profile, module))
      return !failure || now - failure.at >= retryDelay(failure)
    })
    if (!targets.length) return null
    // 由人设推导用的模型：可以单独指定，没有指定时用对话模型
    const target = modelsStore.resolveTarget('characterDerive')
    if (!target) return null
    let model: LanguageModel
    try {
      model = resolveLanguageModel(target.provider, target.modelId)
    }
    catch (error) {
      lastError.value = `由人设推导角色状态失败：${errorMessage(error)}`
      return null
    }

    derivingIds.add(profile.id)
    return enqueue(async () => {
      deriving.value = true
      let failed = targets.map((module) => module.key)
      try {
        const result = await deriveCharacterParts({
          targets,
          profile,
          load: () => load(profile),
          model,
          abortSignal: AbortSignal.timeout(DERIVE_TIMEOUT),
        })
        failed = result.failed
        // 推导期间人设被删除了
        if (!profileOf(profile.id)) return
        states.value[profile.id] = result.state
        lastError.value = result.errors.join('；')
        if (lastError.value) console.warn('[character] 由人设推导角色状态时出错：', lastError.value)
      }
      catch (error) {
        lastError.value = `由人设推导角色状态失败：${errorMessage(error)}`
        console.warn('[character]', lastError.value)
      }
      finally {
        // 记下失败的项（连续失败的次数决定下次过多久再试），成功的项清掉
        for (const module of targets) {
          const key = attemptKey(profile, module)
          if (failed.includes(module.key)) deriveFailures.set(key, { at: Date.now(), count: (deriveFailures.get(key)?.count ?? 0) + 1 })
          else deriveFailures.delete(key)
        }
        deriving.value = false
        derivingIds.delete(profile.id)
        // 推导期间人设又改了：再推导一次；否则有失败的项时到时间在后台再试
        const latest = profileOf(profile.id)
        if (latest && JSON.stringify(latest) !== JSON.stringify(profile)) void ensureDerived(latest)
        else scheduleRetry()
      }
    })
  }

  /** 推导当前角色（如果需要） */
  function deriveCurrent() {
    const profile = profileOf(personaStore.currentPersonaId)
    if (profile) void ensureDerived(profile)
  }

  /** 当前角色推导失败的一项（界面显示用），没有失败时为 null */
  function derivationFailure(key: CharacterStateKey): DerivationFailure | null {
    const profile = profileOf(personaStore.currentPersonaId)
    const module = modules.find((item) => item.key === key)
    if (!profile || !module?.derive) return null
    const failure = deriveFailures.get(attemptKey(profile, module))
    if (!failure) return null
    return { count: failure.count, retryAt: failure.count <= DERIVE_AUTO_RETRIES ? failure.at + retryDelay(failure) : null }
  }

  // 后台自动重试：当前角色有推导失败的项时，到了最早的重试时间再推导一次
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleRetry() {
    clearTimeout(retryTimer)
    const retryAts = pendingDerivations().flatMap((key) => derivationFailure(key)?.retryAt ?? [])
    if (!retryAts.length) return
    // 稍微晚一点，免得计时器提前一点点触发时还没到重试的时间
    retryTimer = setTimeout(deriveCurrent, Math.max(0, Math.min(...retryAts) - Date.now()) + 100)
  }

  // 当前人设改了（保存了修改、换了一个人设），以及启动时：稍等一下再检查要不要重新推导
  let deriveTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleDerive() {
    clearTimeout(deriveTimer)
    deriveTimer = setTimeout(deriveCurrent, DERIVE_DELAY)
  }
  watch(() => {
    const persona = personaStore.currentPersona
    return persona ? JSON.stringify(toProfile(persona)) : ''
  }, scheduleDerive, { immediate: true })

  // 换了推导用的模型（或者改了地址、密钥）：之前失败可能是配置的问题，不用等到重试的时间，稍等一下就再推导
  watch(() => {
    const target = modelsStore.resolveTarget('characterDerive')
    if (!target) return ''
    const { provider, modelId } = target
    return [provider.id, provider.protocol, provider.baseUrl, provider.apiKey, modelId].join('\n')
  }, () => {
    deriveFailures.clear()
    scheduleDerive()
  })

  /**
   * 读取当前角色的状态：等一会儿正在进行的更新，再按经过的时间推进（推进后的状态保存下来）。
   * 由人设得出的项需要重新推导时在后台开始（这一次先用之前的结果）。没有人设时返回 null
   */
  async function read(): Promise<CharacterReading | null> {
    await Promise.race([pending, delay(UPDATE_WAIT)])
    const profile = profileOf(personaStore.currentPersonaId)
    if (!profile) return null

    const now = Date.now()
    const state = advanceCharacterState(load(profile), modules, profile, now)
    states.value[profile.id] = state
    void ensureDerived(profile)
    return readingOf(profile, state, now)
  }

  function readingOf(profile: CharacterProfile, state: CharacterState, now: number): CharacterReading {
    return {
      profile,
      state,
      describe: (scene) => describeCharacterState(state, modules, { scene, now, profile }),
      sections: (scene) => describeCharacterSections(state, modules, { scene, now, profile }),
    }
  }

  /**
   * 当前角色在 now 时的状态（按经过的时间推进），界面显示用：不保存推进后的状态，也不开始推导。
   * 保存的状态变了时（在 computed 中调用）会跟着变。没有人设时返回 null
   */
  function inspect(now = Date.now()): CharacterReading | null {
    const profile = profileOf(personaStore.currentPersonaId)
    if (!profile) return null
    return readingOf(profile, advanceCharacterState(load(profile), modules, profile, now), now)
  }

  /** 当前角色由人设得出、还没推导（或者人设改了、要重新推导）的项 */
  function pendingDerivations(): CharacterStateKey[] {
    const profile = profileOf(personaStore.currentPersonaId)
    return profile ? staleDerivations(load(profile), modules, profile).map((module) => module.key) : []
  }

  /**
   * 一轮回复结束后，用这一轮更新角色状态。在后台按顺序进行，不阻塞下一轮对话；出错时记下原因，不会抛出。
   * reading 为这一轮回复前读到的状态：更新的是那时的角色（之后切换了人设也不会更新错）
   */
  function afterTurn(reading: CharacterReading, turn: CharacterTurn, options: { model?: LanguageModel | null } = {}): Promise<void> {
    return enqueue(async () => {
      const profile = profileOf(reading.profile.id)
      // 人设已经被删除
      if (!profile) return

      updating.value = true
      try {
        const result = await updateCharacterState({
          modules,
          turn,
          profile,
          load: () => load(profile),
          model: options.model,
          abortSignal: AbortSignal.timeout(UPDATE_TIMEOUT),
        })
        // 等模型判断期间人设被删除了
        if (!profileOf(profile.id)) return
        states.value[profile.id] = result.state
        lastError.value = result.errors.join('；')
        if (lastError.value) console.warn('[character] 更新角色状态时出错：', lastError.value)
      }
      catch (error) {
        lastError.value = `更新角色状态失败：${errorMessage(error)}`
        console.warn('[character]', lastError.value)
      }
      finally {
        updating.value = false
      }
    })
  }

  /**
   * 把角色的状态恢复成初始的样子（默认为当前角色）。
   * 由人设得出的部分（如人格、情绪的基准）不是相处中形成的，保留下来，不用重新推导
   */
  function reset(personaId = personaStore.currentPersonaId) {
    const profile = profileOf(personaId)
    if (!profile) return
    states.value[profile.id] = resetCharacterState(load(profile), modules, profile, Date.now())
    lastError.value = ''
  }

  return {
    states,
    current,
    updating,
    deriving,
    lastError,

    read,
    inspect,
    pendingDerivations,
    derivationFailure,
    afterTurn,
    reset,
  }
})
