import type { AgentHost } from '@/agent/host'
import { backgroundHost, knowledgeHost, memoryHost, researchHost, schedulesHost, tasksHost, webHost } from '@/host/data'
import { documentsHost, filesHost, officeHost, scriptsHost } from '@/host/files'
import { audioHost, imagesHost } from '@/host/media'
import { appsHost, diagnosticsHost, guideHost, screenHost } from '@/host/system'

/**
 * 界面提供给 Agent 的宿主能力（接口见 src/agent/host.ts）：用 store、Tauri 命令与浏览器 API 实现。
 * 各个方法在调用时才取用 store，因此可以在模块加载时创建
 */
export const agentHost: AgentHost = {
  files: filesHost,
  scripts: scriptsHost,
  office: officeHost,
  documents: documentsHost,
  images: imagesHost,
  audio: audioHost,
  screen: screenHost,
  guide: guideHost,
  apps: appsHost,
  diagnostics: diagnosticsHost,
  web: webHost,
  research: researchHost,
  tasks: tasksHost,
  schedules: schedulesHost,
  memory: memoryHost,
  knowledge: knowledgeHost,
  background: backgroundHost,
}
