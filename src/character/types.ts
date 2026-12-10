import type { LanguageModel } from 'ai'

/**
 * 角色认知引擎（Character Engine）：角色自己的、与对话独立的状态。
 *
 * 人设（stores/persona.ts）是写好的固定设定；这里保存的是会随着相处变化的部分：
 * 人格的变化、此刻的情绪、和用户的关系、自己的喜好、正在做的事、自己的小目标。
 * 也有只由时间决定、不保存数据的项（如一天中不同时间的作息）。
 * 状态按人设分别保存，不属于某个会话：换一个会话，角色还是同一个心情、同样熟悉用户。
 * 与长期记忆（memory/）的区别：记忆是角色记得的「关于用户的事实」，这里是「角色自己」的状态。
 *
 * 每一项状态是一个模块（CharacterModule），由引擎（engine.ts）统一调度：
 * - 读取：每次回复前（普通聊天、总结技能执行结果、主动交互、提醒等），先按经过的时间推进状态（advance），
 *   再由各模块整理成一段说明（describe），附在这一轮的参考信息中交给角色扮演阶段；
 * - 更新：每轮回复结束后，在后台先做不需要模型的更新（observe），
 *   再把各模块要模型判断的内容（appraisal）合在一次请求里，由模型判断这一轮带来的变化；
 * - 推导：由人设得出的项（derive，如人格、情绪的基准）不随对话更新，人设改了才在后台重新推导。
 */

/** 角色状态的各个组成部分 */
export type CharacterStateKey =
  | 'personality'
  | 'circadian'
  | 'emotion'
  | 'relationship'
  | 'preferences'
  | 'currentActivity'
  | 'goals'

/**
 * 读取角色状态、产生一轮对话的场景：
 * - chat：普通聊天（用户发来消息，不需要技能）
 * - task：总结技能的执行结果（用户的请求用到了技能）
 * - proactive：主动交互（判断要不要说、主动开口）
 * - event：其他系统事件，如提醒到时
 */
export type CharacterScene = 'chat' | 'task' | 'proactive' | 'event'

export const CHARACTER_SCENE_LABELS: Record<CharacterScene, string> = {
  chat: '普通聊天',
  task: '帮用户完成任务后回复',
  proactive: '主动找用户说话',
  event: '系统事件（如提醒到时）',
}

/** 角色的基本信息（来自人设），供各项状态生成初始值、整理说明时参考 */
export interface CharacterProfile {
  /** 人设的 id，角色状态按它分别保存 */
  id: string
  name: string
  personality: string
  background: string
  speakingStyle: string
}

export interface ReadContext {
  scene: CharacterScene
  now: number
  profile: CharacterProfile
}

export interface AdvanceContext {
  now: number
  /** 上次推进到的时间（新建的状态为创建的时间） */
  since: number
  profile: CharacterProfile
}

export interface CharacterDialogLine {
  role: 'user' | 'assistant'
  content: string
}

/** 一轮回复的结果，交给各项状态更新 */
export interface CharacterTurn {
  scene: CharacterScene
  /** 回复结束的时间 */
  at: number
  /** 触发这一轮的内容：用户说的话（附件只有简短说明），或者事件的说明（如主动交互、提醒） */
  request: string
  /** 角色这一轮说的话（去掉情绪标签、动作标签） */
  reply: string
  /** 角色这一轮说的话的原文，带着情绪标签与动作标签 */
  rawReply: string
  /** 回复中用到的情绪标签（英文小写，按出现的顺序，不重复） */
  emotionTags: string[]
  /** 这一轮之前最近的几条对话，帮助理解这一轮 */
  history: CharacterDialogLine[]
  /** 这一轮用到的技能（显示给用户的名称，如「网页搜索」） */
  skills: string[]
  /** 主动交互的时机名称（如「午饭时间」） */
  trigger?: string
  /** 回复被用户打断了，reply 为打断前已经说出的部分 */
  interrupted: boolean
}

export interface UpdateContext {
  now: number
  profile: CharacterProfile
}

/**
 * 需要模型判断的更新。引擎把所有模块的 appraisal 合在一次请求里：
 * 模型输出一个 JSON 对象，以模块的 key 为键，各模块从中取出自己的那部分
 */
export interface CharacterAppraisal<S> {
  /**
   * 固定的判断要求：要判断什么、怎么判断、输出什么格式（输出的是 JSON 中以 key 为键的值）。
   * 写在系统提示中，不能含有随状态、时间或这一轮变化的内容：每次请求的系统提示相同，服务商的提示词缓存才能命中
   */
  guide: string
  /**
   * 这一轮判断的依据：这一项现在是什么样（以及当前时间等每轮都变的内容），附在这一轮的对话前面。
   * 返回空字符串时这一轮不需要模型判断这一项
   */
  context: (state: S, turn: CharacterTurn, ctx: UpdateContext) => string
  /** 按模型的输出更新状态；output 为模型输出中这一项的值，可能缺少或不合法，此时返回原来的状态 */
  apply: (state: S, output: unknown, turn: CharacterTurn, ctx: UpdateContext) => S
}

export interface DeriveContext {
  model: LanguageModel
  abortSignal?: AbortSignal
}

/**
 * 由人设推导出的项或其中的一部分（如由人设总结出的人格、情绪的基准）：人设改了才重新推导。
 * 推导在后台进行；完成前读到的是上次推导的结果（还没推导过时是初始状态）
 */
export interface CharacterDerivation<S> {
  /** 推导依据的人设内容的指纹（见 fingerprint）：与上次推导时的不同，就重新推导 */
  source: (profile: CharacterProfile) => string
  /** 由人设推导出这一项（可以请求模型）；出错时抛出，保留之前的结果，过一会儿再试 */
  run: (profile: CharacterProfile, ctx: DeriveContext) => Promise<S>
  /**
   * 把推导的结果放进最新的状态（推导期间状态可能已经变了）。
   * 只有一部分由人设推导、其余随对话变化的项（如情绪）用它保留随对话变化的部分；没有时直接换成推导的结果
   */
  apply?: (state: S, derived: S, ctx: UpdateContext) => S
}

/**
 * 一项角色状态。S 为这一项的数据，必须能直接保存为 JSON。
 * 所有方法都不应修改传入的状态，而是返回新的状态（不变时可以直接返回原来的）
 */
export interface CharacterModule<S = unknown> {
  key: CharacterStateKey
  /** 中文名称，显示在界面上，也用作说明的小标题 */
  label: string
  /** 数据结构的版本：结构改变时加一，读到旧版本保存的数据时交给 restore 迁移 */
  version: number
  /** 新角色（或恢复默认）时的初始状态 */
  initial: (profile: CharacterProfile, now: number) => S
  /**
   * 读到的数据版本与 version 不同时迁移；返回 null 或者没有 restore 时重新初始化。
   * 版本相同时直接使用保存的数据，不经过这里
   */
  restore?: (stored: unknown, storedVersion: number, profile: CharacterProfile, now: number) => S | null
  /** 与对话无关、随时间发生的变化（如情绪慢慢平复、做完一件事换下一件），每次读取前调用 */
  advance?: (state: S, ctx: AdvanceContext) => S
  /**
   * 整理成交给角色扮演阶段的说明，用第二人称写给角色（如「你现在有点困」），不需要小标题（引擎会加上 label）；
   * 返回空字符串时这一项不写进去
   */
  describe: (state: S, ctx: ReadContext) => string
  /** 一轮回复后不需要模型的更新（如计数、记下时间），在 appraisal 之前进行 */
  observe?: (state: S, turn: CharacterTurn, ctx: UpdateContext) => S
  /** 一轮回复后需要模型判断的更新 */
  appraisal?: CharacterAppraisal<S>
  /** 由人设推导出这一项 */
  derive?: CharacterDerivation<S>
  /**
   * 恢复成初始的样子（见 resetCharacterState）。没有时：由人设推导的项原样保留（不是相处中形成的），其他项重新初始化
   */
  reset?: (state: S, ctx: UpdateContext) => S
}

/** 保存的一项状态 */
export interface StoredCharacterPart {
  version: number
  data: unknown
  /** 由人设推导出的项：推导时依据的人设内容的指纹，还没推导过时没有 */
  source?: string
}

/** 保存的一个角色的全部状态 */
export interface CharacterState {
  parts: Partial<Record<CharacterStateKey, StoredCharacterPart>>
  /** 上次按时间推进到的时间 */
  advancedAt: number
  /** 上次用一轮回复更新的时间，还没有更新过时为 0 */
  updatedAt: number
  /** 用来更新过的回复轮数 */
  turns: number
}
