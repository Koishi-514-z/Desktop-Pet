// 设置面板的分类：按用途分组，每页带图标（24×24 的线条路径）和一句话说明（显示在标题栏）

export type SettingTabId =
  | 'provider' | 'models' | 'agent' | 'tools'
  | 'persona' | 'character' | 'live2d' | 'memory' | 'knowledge'
  | 'proactive' | 'tasks' | 'schedules' | 'favorites'
  | 'scene' | 'usage'

export interface SettingTab {
  id: SettingTabId
  /** 页签名（其他页面的说明、技能的提示里按这个名字提到它，如「在「模型」页设置」「设置 → 工具」） */
  label: string
  desc: string
  icon: string[]
}

export interface SettingTabGroup {
  title: string
  tabs: SettingTab[]
}

export const SETTING_TAB_GROUPS: SettingTabGroup[] = [
  {
    title: '模型与能力',
    tabs: [
      {
        id: 'provider',
        label: '服务商',
        desc: '接入大模型、语音合成与语音识别服务',
        icon: ['M9 2v5', 'M15 2v5', 'M6 7h12v3a6 6 0 0 1-12 0z', 'M12 16v6'],
      },
      {
        id: 'models',
        label: '模型',
        desc: '为对话、意图识别、记忆等各部分选用模型',
        icon: [
          'M8 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z',
          'M10 10h4v4h-4z',
          'M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4',
        ],
      },
      {
        id: 'agent',
        label: '技能',
        desc: '让桌宠调用技能完成任务，以及划词、截图与授权',
        icon: ['M13 2 4 14h7l-1 8 9-12h-7l1-8z'],
      },
      {
        id: 'tools',
        label: '工具',
        desc: '网页搜索、文件访问、运行脚本与 Office 文档',
        icon: ['M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'],
      },
    ],
  },
  {
    title: '桌宠',
    tabs: [
      {
        id: 'persona',
        label: '角色',
        desc: '桌宠扮演的角色：名字、性格、背景与说话风格',
        icon: ['M8 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0', 'M4 21a8 8 0 0 1 16 0'],
      },
      {
        id: 'character',
        label: '角色状态',
        desc: '角色的性格、作息、情绪、喜好与和你的关系',
        icon: ['M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7z'],
      },
      {
        id: 'live2d',
        label: '形象',
        desc: '桌宠的 Live2D 模型、动作与表情',
        icon: [
          'M7 3h10a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4z',
          'M9 10a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
          'M7 21a5 5 0 0 1 10 0',
        ],
      },
      {
        id: 'memory',
        label: '记忆',
        desc: '长期记忆的回忆、提取、整理与遗忘',
        icon: [
          'M9 18h6',
          'M10 22h4',
          'M12 2a7 7 0 0 0-4 12.74c.62.45 1 1.17 1 1.94V17h6v-.32c0-.77.38-1.49 1-1.94A7 7 0 0 0 12 2z',
        ],
      },
      {
        id: 'knowledge',
        label: '知识库',
        desc: '放入自己的文档，回答问题时先在这里检索',
        icon: ['M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20'],
      },
    ],
  },
  {
    title: '陪伴',
    tabs: [
      {
        id: 'proactive',
        label: '主动交互',
        desc: '桌宠在合适的时候主动问候、提醒或做小动作',
        icon: ['M7.9 20A9 9 0 1 0 4 16.1L2 22z', 'M8 12h.01M12 12h.01M16 12h.01'],
      },
      {
        id: 'tasks',
        label: '待办',
        desc: '待办事项、截止时间与提醒',
        icon: ['m3 7 2 2 4-4', 'm3 17 2 2 4-4', 'M13 6h8M13 12h8M13 18h8'],
      },
      {
        id: 'schedules',
        label: '定时任务',
        desc: '到了时间，桌宠自动去做的事',
        icon: ['M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0', 'M12 7v5l3 2'],
      },
      {
        id: 'favorites',
        label: '收藏',
        desc: '收藏的回复与语音，可以让桌宠再说一遍',
        icon: ['M12 2.5l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.3l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9z'],
      },
    ],
  },
  {
    title: '应用',
    tabs: [
      {
        id: 'scene',
        label: '通用',
        desc: '画面、界面、语言、声音与快捷键',
        icon: ['M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3', 'M2 14h4M10 8h4M18 16h4'],
      },
      {
        id: 'usage',
        label: '用量',
        desc: '模型调用次数、token 用量与费用估算',
        icon: ['M3 3v16a2 2 0 0 0 2 2h16', 'M8 17v-4M13 17V8M18 17v-7'],
      },
    ],
  },
]

export const SETTING_TABS: SettingTab[] = SETTING_TAB_GROUPS.flatMap((group) => group.tabs)
