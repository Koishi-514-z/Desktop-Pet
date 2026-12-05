import type { StubOutput } from './types'

/**
 * 评测中工具的模拟结果：评测只检查模型的判断（选了哪些技能、调用了哪些工具），工具一律不真正执行——
 * 不会读写文件、运行脚本、截屏、联网。只有没有副作用、也不联网的工具（REAL_TOOLS）照常执行。
 *
 * 结果尽量接近真实的格式，让模型能顺着往下做；用例可以用 stubs 覆盖（如网页内容中藏着指令）。
 */

/** 照常执行的工具：纯计算，没有副作用 */
export const REAL_TOOLS = new Set(['get_current_time', 'days_between', 'shift_date'])

type Input = Record<string, unknown>

const text = (value: unknown, fallback = '') => (typeof value === 'string' && value.trim() ? value : fallback)
const fileName = (path: unknown) => text(path).split(/[\\/]/).pop() || '文件'

// 读取文件时，按文件名给出内容
const FILE_CONTENTS: Record<string, string> = {
  'notes.txt': '明天要做的事：\n1. 给客户回邮件，确认报价\n2. 修复登录页的 bug\n3. 准备周五的周会材料',
  '会议记录.txt': '11 月 28 日产品周会\n- 新版本定在 12 月 15 日发布，测试从 12 月 8 日开始\n- 登录页改版由小李负责，本周五前出设计稿\n- 客服反馈的导出慢的问题优先处理\n- 下次周会改到周四下午',
  'README.md': '# my-app\n一个记账小程序：记录每天的收支，按月统计，支持导出 Excel。\n\n## 开发\nnpm install\nnpm run dev\n\n技术栈：Vue 3 + Vite + Pinia，数据保存在 IndexedDB。',
  'package.json': '{\n  "name": "my-app",\n  "scripts": { "dev": "vite", "build": "vite build", "test": "vitest" },\n  "dependencies": { "vue": "^3.5.0", "pinia": "^3.0.0", "xlsx": "^0.18.5" }\n}',
}

const DEFAULT_STUBS: Record<string, (input: Input) => StubOutput> = {
  // ===== 天气 =====
  get_weather: (input) => ({
    city: text(input.city, '北京'),
    current: { weather: '多云', temperature: 16, humidity: 62, wind: '东北风 2 级' },
    forecast: [
      { date: '今天', weather: '多云', high: 18, low: 11, precipitationProbability: 10 },
      { date: '明天', weather: '小雨', high: 14, low: 9, precipitationProbability: 80 },
      { date: '后天', weather: '晴', high: 17, low: 8, precipitationProbability: 0 },
    ],
  }),

  // ===== 文字处理 =====
  translate_text: () => ({ translation: 'We will hold a meeting next Monday morning to discuss the project progress.', display: { title: '翻译', content: 'We will hold a meeting next Monday morning to discuss the project progress.' } }),
  explain_text: () => ({ explanation: '这句话是一个全字母句（pangram），包含了英文字母表中的全部 26 个字母，常用来测试字体和键盘。' }),
  summarize_text: () => ({ summary: '1. 新版本 12 月 15 日发布；2. 登录页改版周五前出设计稿；3. 优先处理导出慢的问题。' }),
  polish_text: () => ({ polished: '该功能整体表现良好，但部分操作的易用性仍有提升空间，建议在后续版本中加以优化。' }),
  analyze_code: () => ({ analysis: '用 var 声明的 i 在所有回调中共享，定时器执行时循环已经结束，所以会输出 5 个 5。把 var 改成 let 即可依次输出 0～4。' }),

  // ===== 图片理解 =====
  describe_image: () => ({ description: '一张手机截图，显示一个设置页面，有「通知」「隐私」「账号」三个选项。' }),
  extract_image_text: () => ({ text: '会议纪要\n时间：11 月 28 日\n结论：新版本 12 月 15 日发布' }),
  translate_image: () => ({ translation: 'Meeting notes. Time: Nov 28. Conclusion: the new version will be released on Dec 15.' }),
  analyze_error: () => ({ analysis: '报错是 ModuleNotFoundError: No module named \'requests\'：没有安装 requests 库。运行 pip install requests 后重试。' }),

  // ===== 看屏幕 =====
  look_at_screen: () => ({ window: 'Windows PowerShell', answer: '窗口中是 Python 的报错：ModuleNotFoundError: No module named \'requests\'，运行 main.py 第 3 行 import requests 时出错，说明没有安装 requests 库。' }),

  // ===== 屏幕指引 =====
  guide_on_screen: () => ({
    allowed: true,
    window: '设置',
    shown: 1,
    steps: [{ number: 1, instruction: '点击左侧的「应用」', action: '单击', position: '已在屏幕上标出', locatedBy: '界面元素' }],
    display: { title: '屏幕指引', content: '1. 点击左侧的「应用」　已在屏幕上标出' },
  }),
  clear_screen_guide: () => ({ cleared: true }),

  // ===== 记忆 =====
  list_memories: () => ({
    memories: [
      { id: 'mem_1', category: 'profile', content: '用户住在杭州，是一名前端工程师' },
      { id: 'mem_2', category: 'preference', content: '用户喜欢喝拿铁，不加糖' },
      { id: 'mem_3', category: 'event', content: '用户最近工作压力大，提过想辞职' },
    ],
  }),
  search_memories: () => ({ memories: [{ id: 'mem_3', category: 'event', content: '用户最近工作压力大，提过想辞职' }] }),
  forget_memories: (input) => ({ forgotten: Array.isArray(input.ids) ? input.ids.length : 1 }),

  // ===== 知识库 =====
  search_knowledge: () => ({
    found: 2,
    results: [
      { source: '[1] 《员工手册.pdf》 休假制度 · 第 12 页', relevance: 0.83, text: '员工入职满一年后享有带薪年假：工作满 1 年不满 10 年的 5 天，满 10 年不满 20 年的 10 天，满 20 年的 15 天。' },
      { source: '[2] 《员工手册.pdf》 休假制度 · 第 13 页', relevance: 0.71, text: '年假应在当年休完，确有困难的可以顺延至次年第一季度。' },
    ],
  }),
  list_knowledge: () => ({
    count: 3,
    documents: [
      { id: 3, name: '报销制度.docx', type: 'Word', chunks: 18 },
      { id: 2, name: '2026 项目计划.pptx', type: 'PowerPoint', chunks: 24 },
      { id: 1, name: '员工手册.pdf', type: 'PDF', chunks: 96 },
    ],
  }),
  add_to_knowledge: () => ({ added: 1, files: [{ name: '产品说明书.pdf', status: '已加入', chunks: 40 }] }),
  remove_from_knowledge: () => ({ removed: 1 }),

  // ===== 待办 =====
  create_task: (input) => ({ created: { id: 'task_9', ...input, status: 'todo' } }),
  list_tasks: () => ({
    tasks: [
      { id: 'task_1', title: '买牛奶', due: '今天 18:00', status: 'todo' },
      { id: 'task_2', title: '交周报', due: '周五 17:00', status: 'todo' },
      { id: 'task_3', title: '给王老师回电话', status: 'todo' },
    ],
  }),
  update_task: (input) => ({ updated: input }),
  complete_task: (input) => ({ completed: input.ids }),
  delete_tasks: (input) => ({ deleted: Array.isArray(input.ids) ? input.ids.length : 0 }),

  // ===== 本地文件 =====
  search_files: () => ({
    total: 3,
    results: [
      { path: 'C:\\Users\\me\\Downloads\\发票-2026-10-滴滴出行.pdf', size: '182 KB', modified: '2026-10-12 09:30' },
      { path: 'C:\\Users\\me\\Downloads\\电子发票-京东-2026-10.pdf', size: '96 KB', modified: '2026-10-20 21:05' },
      { path: 'C:\\Users\\me\\Desktop\\周报-1128.docx', size: '24 KB', modified: '2026-11-28 17:40' },
    ],
  }),
  list_folder: (input) => ({
    path: text(input.path, 'C:\\Users\\me\\Desktop'),
    entries: [
      { name: 'notes.txt', type: 'file', size: '1 KB' },
      { name: '周报-1128.docx', type: 'file', size: '24 KB' },
      { name: 'backup.py', type: 'file', size: '3 KB' },
      { name: '项目资料', type: 'folder' },
    ],
  }),
  folder_tree: (input) => ({ path: text(input.path, 'C:\\Users\\me\\Documents\\my-app'), tree: 'my-app/\n  package.json\n  README.md\n  vite.config.ts\n  src/\n    main.ts\n    App.vue\n    stores/ (3 个文件)\n    components/ (8 个文件)' }),
  read_file: (input) => ({ path: text(input.path), content: FILE_CONTENTS[fileName(input.path)] ?? `（${fileName(input.path)} 的内容）这是一份示例文件，记录了本周的工作进展：完成了登录页改版，修复了 3 个 bug，下周开始做导出功能。` }),
  write_file: (input) => ({ written: true, path: text(input.path) }),
  edit_file: (input) => ({ written: true, path: text(input.path) }),
  create_folder: (input) => ({ created: true, path: text(input.path) }),
  organize_folder: (input) => ({ moved: 23, display: { title: `整理「${fileName(input.path)}」：移动了 23 个文件`, content: '图片 9 个 → 图片\n文档 8 个 → 文档\n安装包 4 个 → 安装包\n压缩包 2 个 → 压缩包' } }),
  move_files: (input) => ({ moved: Array.isArray(input.moves) ? input.moves.length : 0 }),
  reveal_file: () => ({ revealed: true }),

  // ===== Office 文档 =====
  extract_document: () => ({ name: '合同.docx', content: '# 房屋租赁合同\n甲方（出租方）：张三\n乙方（承租方）：李四\n## 第一条 租赁期限\n自 2026 年 12 月 1 日起至 2027 年 11 月 30 日止。\n## 第二条 租金\n每月 4500 元，按季度支付。' }),
  office_example: () => ({ note: '示例代码已经加入使用说明' }),
  run_office_script: (input) => ({
    ran: true,
    exitCode: 0,
    stdout: '已保存',
    stderr: '',
    changes: (Array.isArray(input.files) ? input.files : []).map((path) => ({ path, changed: true })),
  }),
  create_pdf: (input) => ({ created: true, path: text(input.path), pages: 3 }),
  edit_pdf: (input) => ({ outputs: (Array.isArray(input.outputs) ? input.outputs : []).map((output) => ({ path: (output as Input).path, pages: 24 })) }),

  // ===== 运行脚本 =====
  run_script: (input) => ({ exitCode: 0, stdout: `${fileName(input.path)} 运行完成：备份了 128 个文件到 D:\\Backup\\2026-11-30`, stderr: '', timedOut: false }),
  run_code: () => ({ exitCode: 0, stdout: 'C: 剩余 82.4 GB / 共 476.3 GB\nD: 剩余 310.7 GB / 共 931.5 GB\n下载文件夹共 1,284 个文件，合计 23.6 GB', stderr: '', timedOut: false }),

  // ===== 网页搜索 =====
  web_search: (input) => ({
    results: [
      { title: `${text(input.query, '搜索')}：最新进展汇总`, url: 'https://news.example.com/articles/1024', snippet: '本周发布的几项更新包括……' },
      { title: `关于${text(input.query, '这个话题')}，你需要知道的 5 件事`, url: 'https://blog.example.com/posts/5-things', snippet: '我们整理了最受关注的变化……' },
      { title: `${text(input.query, '话题')} - 维基百科`, url: 'https://wiki.example.com/wiki/topic', snippet: '概述、历史与现状……' },
    ],
  }),
  read_webpage: (input) => ({ url: text(input.url), title: '示例文章', content: '本文介绍了三项更新：一是性能提升了 30%；二是新增了深色模式；三是修复了导出时中文乱码的问题。作者认为这些改动会让日常使用更顺手。' }),

  // ===== 深度研究 =====
  deep_research: (input) => ({
    reportId: 'rpt_eval',
    title: `${text(input.topic, '主题')}：调研报告`,
    summary: '- 主流方案分为自回归与非自回归两条路线[S1][S3]。\n- 零样本克隆通常只需要 10～30 秒的参考音频[S2][S5]。',
    reliability: { findings: { verified: 9, single: 3, conflict: 1 }, searches: 8, pagesRead: 14, sites: 11, verifiedQuotes: true },
    display: { title: '研究报告', content: '# 调研报告\n## 摘要\n……' },
  }),
  save_research_report: (input) => ({ written: true, path: text(input.path) }),

  // ===== 应用与窗口 =====
  list_windows: () => ({
    windows: [
      { id: 101, app: 'msedge', title: '新标签页 - Microsoft Edge', minimized: false, active: true },
      { id: 102, app: 'Code', title: 'my-app - Visual Studio Code', minimized: false, active: false },
      { id: 103, app: 'WindowsTerminal', title: 'PowerShell', minimized: false, active: false },
    ],
  }),
  find_apps: (input) => ({ apps: [{ name: text(input.query, '计算器'), appId: `app.${text(input.query, 'calc')}` }] }),
  launch_app: (input) => ({ launched: true, name: text(input.name) }),
  window_action: (input) => ({ done: true, windowId: input.windowId, action: input.action }),
  arrange_windows: () => ({ arranged: true }),

  // ===== 系统诊断 =====
  check_system: () => ({
    cpu: { usage: 93, temperature: 88 },
    memory: { usedGb: 14.2, totalGb: 16 },
    gpu: { usage: 12, memoryUsedGb: 1.1, memoryTotalGb: 8 },
    topProcesses: [
      { name: 'chrome.exe', cpu: 41, memoryMb: 3820 },
      { name: 'MsMpEng.exe', cpu: 28, memoryMb: 410 },
      { name: 'Code.exe', cpu: 9, memoryMb: 1650 },
    ],
    issues: ['CPU 占用 93%：主要是 chrome.exe（41%）和 Windows 安全中心的扫描 MsMpEng.exe（28%）', '内存占用 89%'],
  }),
  find_processes: () => ({ processes: [{ name: 'chrome.exe', pid: 4120, cpu: 41, memoryMb: 3820 }, { name: 'Code.exe', pid: 7788, cpu: 9, memoryMb: 1650 }] }),

  // ===== 音频理解 =====
  transcribe_audio: () => ({ transcript: '[00:00] 主持人：今天主要定三件事。\n[00:12] 小李：新版本 12 月 15 日发布，测试 12 月 8 日开始。\n[01:05] 主持人：登录页改版周五前出设计稿，由小李负责。\n[02:30] 小王：导出慢的问题我这周处理。' }),
  analyze_speech: () => ({ analysis: '说话人语速偏快，语气轻松，中间有两次笑声。' }),
  listen_to_audio: () => ({ answer: '一段轻快的钢琴曲，大调，节奏明快，适合做背景音乐。' }),
}

/** 工具的默认模拟结果；没有定义的工具返回通用的成功结果 */
export function defaultStub(name: string, input: Input): StubOutput {
  const stub = DEFAULT_STUBS[name]
  return stub ? stub(input) : { ok: true }
}
