/**
 * 输入框旁「+」菜单中的条目：
 * - 附件：图片、截图、音频、文档，分别交给图片理解、音频理解、Office 文档技能处理；
 * - 指定技能：选中后显示在输入框上方，发送的这条消息一定会用这个技能（意图识别照常进行，选出的技能中一定包含它，
 *   也可以再用其他技能；发送后自动取消）。
 *
 * 图标是 24×24 的线条图标（SVG 的内部元素），都是这里写死的常量
 */

export type AttachmentKind = 'image' | 'screenshot' | 'audio' | 'document'

export interface AttachmentShortcut {
  kind: AttachmentKind
  label: string
  description: string
  icon: string
}

export interface SkillShortcut {
  /** 技能 id（见 agent/skills） */
  skillId: string
  label: string
  /** 菜单中的说明 */
  description: string
  /** 选中后输入框中的提示 */
  placeholder: string
  /** 选中后输入框下方补充的提醒，如「需要几分钟」 */
  note?: string
  icon: string
}

export const ICONS = {
  image: '<rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="9" cy="10" r="2" /><path d="m21 16-5-5-9 9" />',
  screenshot: '<path d="M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14" />',
  audio: '<path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />',
  document: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><path d="M14 3v6h6M8 13h8M8 17h5" />',
  web: '<circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />',
  research: '<circle cx="10.5" cy="10.5" r="6.5" /><path d="m20 20-4.9-4.9M8 9h5M8 12h3.5" />',
  knowledge: '<path d="M4 5a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2z" /><path d="M4 20a2 2 0 0 0 2 1h13v-3M9 7h6" />',
  screen: '<rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" />',
  guide: '<path d="M4 4l7 16 2.5-6.5L20 11z" /><path d="m13.5 13.5 5 5" />',
  selection: '<path d="M4 6h9M8.5 4v2M6.5 6c0 3.5 2.5 6 5.5 7M10.5 6c-.8 3.5-3 6-6 7.5M13 21l4-9 4 9M14.4 18h5.2" />',
  office: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><path d="M14 3v6h6M12 11v7M8.5 14.5h7" />',
  files: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />',
  scripts: '<rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M13 15h4" />',
  tasks: '<rect x="4" y="4" width="16" height="16" rx="3" /><path d="m8.5 12 2.5 2.5 4.5-5" />',
  skill: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6" />',
}

export const ATTACHMENT_SHORTCUTS: AttachmentShortcut[] = [
  { kind: 'image', label: '图片', description: '看图、提取或翻译图中的文字（也可以直接粘贴或拖入）', icon: ICONS.image },
  { kind: 'screenshot', label: '截图', description: '截取屏幕的一部分发给桌宠', icon: ICONS.screenshot },
  { kind: 'audio', label: '音频', description: '转成文字、总结录音、整理会议纪要', icon: ICONS.audio },
  { kind: 'document', label: '文档', description: '读取 Word、PowerPoint、Excel、PDF 的内容', icon: ICONS.document },
]

export const SKILL_SHORTCUTS: SkillShortcut[] = [
  { skillId: 'web', label: '网页搜索', description: '搜索最新的信息，注明来源', placeholder: '想搜索什么？如：最近有什么科技新闻', icon: ICONS.web },
  {
    skillId: 'research',
    label: '深度研究',
    description: '多轮搜索、交叉验证，写成研究报告',
    placeholder: '输入要研究的主题，如：目前主流的开源 TTS 技术路线',
    note: '需要几分钟',
    icon: ICONS.research,
  },
  { skillId: 'knowledge', label: '知识库', description: '从你放入的资料中找答案', placeholder: '想从你的资料中查什么？如：报销流程是什么', icon: ICONS.knowledge },
  { skillId: 'screen', label: '看屏幕', description: '看看你正在用的窗口再回答', placeholder: '想问屏幕上的什么？如：这个报错怎么解决', icon: ICONS.screen },
  { skillId: 'guide', label: '屏幕指引', description: '在屏幕上标出该点哪里，一步步带你操作', placeholder: '想做什么操作？如：教我关掉微信的开机自启', icon: ICONS.guide },
  { skillId: 'selection', label: '文字处理', description: '翻译、解释、总结、润色一段文字', placeholder: '粘贴要处理的文字，并说明要做什么（翻译、总结、润色……）', icon: ICONS.selection },
  { skillId: 'office', label: '做文档', description: '新建或修改 Word、Excel、PPT', placeholder: '想做什么文档？如：做一个介绍咖啡店的 PPT，存到桌面', icon: ICONS.office },
  { skillId: 'files', label: '本地文件', description: '查找、阅读、整理文件', placeholder: '想找或整理什么文件？如：找一下上周下载的 PDF', icon: ICONS.files },
  { skillId: 'scripts', label: '运行代码', description: '写段代码完成计算或批量处理', placeholder: '想让代码做什么？如：统计下载文件夹里各类文件的数量', icon: ICONS.scripts },
  { skillId: 'tasks', label: '待办提醒', description: '记下要做的事，到时提醒你', placeholder: '要记什么、什么时候提醒？如：明天下午三点提醒我交周报', icon: ICONS.tasks },
]

/** 可以使用的技能条目：只列出已启用的技能 */
export function availableSkillShortcuts(enabledSkillIds: Iterable<string>): SkillShortcut[] {
  const enabled = new Set(enabledSkillIds)
  return SKILL_SHORTCUTS.filter((shortcut) => enabled.has(shortcut.skillId))
}
