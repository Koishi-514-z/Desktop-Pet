<script setup lang="ts">
import type { McpServerConfig, McpServerState, McpToolInfo, McpTransportKind } from '@/mcp/config'
import { computed, ref } from 'vue'
import { describeEndpoint, formatMcpServers, mcpPermissionKind, transportKind } from '@/mcp/config'
import { useAgentStore } from '@/stores/agent'
import { useMcpStore } from '@/stores/mcp'

const agentStore = useAgentStore()
const mcpStore = useMcpStore()

// ===== 服务器列表 =====

const entries = computed(() => Object.entries(mcpStore.servers))

/** 显示的状态：没有连上 Agent 进程时还不知道服务器的状态 */
type DisplayState = McpServerState | 'waiting'

function stateOf(name: string, config: McpServerConfig): DisplayState {
  if (config.disabled) return 'disabled'
  return mcpStore.statusOf(name)?.state ?? 'waiting'
}

const STATE_LABELS: Record<DisplayState, string> = {
  connecting: '正在连接…',
  ready: '已连接',
  failed: '连接失败',
  disabled: '已停用',
  waiting: '等待 Agent 进程',
}

const KIND_LABELS: Record<McpTransportKind, string> = {
  stdio: '本机',
  http: 'HTTP',
  sse: 'SSE',
}

function stateLabel(name: string, config: McpServerConfig): string {
  const state = stateOf(name, config)
  const status = mcpStore.statusOf(name)
  if (state === 'ready' && status) {
    const server = status.server ? ` · ${status.server.name} ${status.server.version}` : ''
    const enabled = status.tools.filter((tool) => isToolEnabled(config, tool)).length
    const tools = status.tools.length === 0
      ? '没有工具'
      : enabled === status.tools.length ? `${enabled} 个工具` : `启用了 ${enabled} / ${status.tools.length} 个工具`
    return `已连接 · ${tools}${server}`
  }
  return STATE_LABELS[state]
}

// 标题右侧的概要：有连接失败的服务器时为黄色
const summary = computed(() => {
  const enabled = entries.value.filter(([, config]) => !config.disabled)
  if (enabled.length === 0) return entries.value.length ? '全部已停用' : ''
  const failed = enabled.filter(([name, config]) => stateOf(name, config) === 'failed').length
  if (failed) return `${failed} 个连接失败`
  const ready = enabled.filter(([name, config]) => stateOf(name, config) === 'ready').length
  return `已连接 ${ready} / ${enabled.length}`
})
const summaryWarn = computed(() => summary.value.includes('失败'))

// 工具列表默认收起
const openTools = ref(new Set<string>())

function toggleTools(name: string) {
  const set = new Set(openTools.value)
  if (set.has(name)) set.delete(name)
  else set.add(name)
  openTools.value = set
}

function toolsOf(name: string): McpToolInfo[] {
  return mcpStore.statusOf(name)?.tools ?? []
}

// 按配置判断（状态要等 Agent 进程报告回来，切换开关时会慢一拍）
function isToolEnabled(config: McpServerConfig, tool: McpToolInfo) {
  return !config.disabledTools?.includes(tool.mcpName)
}

function isToolProactive(config: McpServerConfig, tool: McpToolInfo) {
  return !!tool.readOnly && isToolEnabled(config, tool) && !!config.proactiveTools?.includes(tool.mcpName)
}

function setToolEnabled(server: string, tool: McpToolInfo, event: Event) {
  mcpStore.setToolEnabled(server, tool.mcpName, (event.target as HTMLInputElement).checked)
}

function setToolProactive(server: string, tool: McpToolInfo, event: Event) {
  mcpStore.setToolProactive(server, tool.mcpName, (event.target as HTMLInputElement).checked)
}

// 用户在授权卡片上选择「始终允许」，或在这里勾选后，调用这个工具不再询问
function isAutoAllowed(server: string, tool: McpToolInfo) {
  return agentStore.isAlwaysAllowed(mcpPermissionKind(server, tool.mcpName))
}

function setAutoAllowed(server: string, tool: McpToolInfo, event: Event) {
  agentStore.setAlwaysAllowed(mcpPermissionKind(server, tool.mcpName), (event.target as HTMLInputElement).checked)
}

function setEnabled(name: string, event: Event) {
  mcpStore.setDisabled(name, !(event.target as HTMLInputElement).checked)
}

// 删除需要再点一次确认（配置中可能有 API Key，删掉就没了）
const confirmingRemove = ref<string | null>(null)

function remove(name: string) {
  if (confirmingRemove.value !== name) {
    confirmingRemove.value = name
    return
  }
  confirmingRemove.value = null
  mcpStore.remove(name)
}

// ===== 编辑配置 =====

const EXAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/资料"]
    },
    "远程服务器": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer …" }
    }
  }
}`

const editing = ref(false)
const draft = ref('')
const draftError = ref('')

function startEdit() {
  draft.value = entries.value.length ? formatMcpServers(mcpStore.servers) : ''
  draftError.value = ''
  editing.value = true
}

function saveDraft() {
  try {
    mcpStore.save(draft.value)
    editing.value = false
  }
  catch (error) {
    draftError.value = error instanceof Error ? error.message : String(error)
  }
}
</script>

<template>
  <section class="tile">
    <header class="tile-head">
      <span class="tile-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 7V3M15 7V3M7 7h10v4a5 5 0 0 1-10 0zM12 16v5" />
        </svg>
      </span>
      <span class="tile-title">MCP 服务器</span>
      <span v-if="summary" class="tile-summary" :class="{ warn: summaryWarn }">{{ summary }}</span>
      <button class="reset-button" type="button" :disabled="editing" @click="startEdit">编辑配置</button>
    </header>

    <span class="setting-desc">
      接入 MCP 服务器提供的工具（如 GitHub、数据库、浏览器自动化）。每个服务器作为一个技能使用，调用它的工具前会先请你确认；
      工具很多时，可以只启用需要的，省 token，也不容易选错。配置的写法与 Claude Desktop、Cursor 等应用相同，可以直接粘贴。
      本机运行的服务器可以读写文件、访问网络，只添加你信任的服务器
    </span>
    <span v-if="!mcpStore.available" class="setting-desc warn">需要在桌面应用中使用：MCP 服务器由 Agent 进程启动和连接</span>
    <span v-else-if="!mcpStore.connected" class="setting-desc warn">还没有连上 Agent 进程，连上后会自动连接下面的服务器</span>
    <span v-else-if="!agentStore.enabled" class="setting-desc warn">技能已关闭，MCP 服务器的工具暂时不会使用</span>

    <div v-if="editing" class="setting">
      <textarea v-model="draft" class="field editor" spellcheck="false" rows="14" :placeholder="EXAMPLE" />
      <span v-if="draftError" class="setting-desc warn">{{ draftError }}</span>
      <span v-else class="setting-desc">
        本机运行的服务器写 command（如 npx、uvx）与 args，需要的 API Key 写在 env 中；远程服务器写 url，需要登录的在 headers 中写上令牌（暂不支持网页登录授权）。
        加上 "description" 可以说明什么时候用它，"disabled": true 可以暂时停用。
        本机运行的服务器会知道「工具」页授权的文件夹（支持的服务器会只访问这些文件夹），不想这样时写 "roots": false
      </span>
      <div class="row editor-actions">
        <button class="reset-button" type="button" @click="editing = false">取消</button>
        <button class="reset-button primary" type="button" @click="saveDraft">保存</button>
      </div>
    </div>

    <p v-if="!editing && entries.length === 0" class="setting-empty">还没有添加 MCP 服务器，点「编辑配置」粘贴服务器的配置</p>
    <ul v-else-if="entries.length" class="servers">
      <li v-for="[name, config] in entries" :key="name" class="server" :class="stateOf(name, config)">
        <div class="server-main">
          <span class="state-dot" :title="STATE_LABELS[stateOf(name, config)]" />
          <div class="server-text">
            <span class="server-name">
              {{ name }}
              <span class="badge">{{ KIND_LABELS[transportKind(config)] }}</span>
            </span>
            <span class="setting-desc endpoint" :title="describeEndpoint(config)">{{ describeEndpoint(config) }}</span>
            <span class="setting-desc" :class="{ ok: stateOf(name, config) === 'ready' }">{{ stateLabel(name, config) }}</span>
          </div>
          <div class="server-actions">
            <button v-if="toolsOf(name).length" class="small-button" type="button" @click="toggleTools(name)">
              {{ openTools.has(name) ? '收起工具' : '查看工具' }}
            </button>
            <button
              v-if="mcpStore.connected && !config.disabled && stateOf(name, config) !== 'connecting'"
              class="small-button"
              type="button"
              @click="mcpStore.reconnect(name)"
            >
              重新连接
            </button>
            <button
              class="small-button danger"
              :class="{ confirming: confirmingRemove === name }"
              type="button"
              @click="remove(name)"
              @blur="confirmingRemove = null"
            >
              {{ confirmingRemove === name ? '再点一次删除' : '删除' }}
            </button>
            <span class="switch" :title="config.disabled ? '启用' : '停用'">
              <input type="checkbox" :checked="!config.disabled" :aria-label="`启用 ${name}`" @change="setEnabled(name, $event)" />
              <span class="switch-track" />
            </span>
          </div>
        </div>

        <pre v-if="!config.disabled && mcpStore.statusOf(name)?.error" class="server-error">{{ mcpStore.statusOf(name)?.error }}</pre>

        <div v-if="openTools.has(name)" class="tools-panel">
          <div class="tools-head">
            <span class="setting-desc">
              关掉的工具不会交给模型。只读的工具可以勾选「主动交互」，桌宠主动找你聊天前也能用它查信息（不再询问）
            </span>
            <button class="small-button" type="button" @click="mcpStore.setAllToolsEnabled(name, true)">全部启用</button>
            <button class="small-button" type="button" @click="mcpStore.setAllToolsEnabled(name, false)">全部停用</button>
          </div>
          <ul class="tools">
            <li v-for="tool in toolsOf(name)" :key="tool.name" class="tool" :class="{ off: !isToolEnabled(config, tool) }">
              <span class="switch small" :title="isToolEnabled(config, tool) ? '停用这个工具' : '启用这个工具'">
                <input
                  type="checkbox"
                  :checked="isToolEnabled(config, tool)"
                  :aria-label="`启用 ${tool.title ?? tool.mcpName}`"
                  @change="setToolEnabled(name, tool, $event)"
                />
                <span class="switch-track" />
              </span>
              <div class="tool-text">
                <span class="tool-name">
                  {{ tool.title ?? tool.mcpName }}
                  <span v-if="tool.readOnly" class="badge">只读</span>
                </span>
                <span v-if="tool.description" class="setting-desc tool-desc" :title="tool.description">{{ tool.description }}</span>
              </div>
              <div v-if="isToolEnabled(config, tool)" class="tool-options">
                <label class="tool-auto" title="调用这个工具前不再询问">
                  <input type="checkbox" :checked="isAutoAllowed(name, tool)" @change="setAutoAllowed(name, tool, $event)" />
                  不用确认
                </label>
                <label v-if="tool.readOnly" class="tool-auto" title="主动交互时可以使用这个工具（主动交互时不会询问）">
                  <input type="checkbox" :checked="isToolProactive(config, tool)" @change="setToolProactive(name, tool, $event)" />
                  主动交互
                </label>
              </div>
            </li>
          </ul>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped>
.field {
  flex: 1;
  min-width: 0;
  padding: 8px 10px;
  font: inherit;
  font-size: 13px;
  color: #fff;
  background: rgb(0 0 0 / 28%);
  border: 1px solid rgb(255 255 255 / 12%);
  border-radius: 10px;
  outline: none;
}

.field:focus {
  border-color: var(--mint);
}

.editor {
  min-height: 220px;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre;
  resize: vertical;
  tab-size: 2;
}

.row {
  display: flex;
  gap: 10px;
  align-items: center;
}

.editor-actions {
  justify-content: flex-end;
}

.editor-actions .reset-button {
  margin-left: 0;
}

.reset-button.primary {
  color: var(--mint);
  background: rgb(52 211 153 / 10%);
  border-color: rgb(52 211 153 / 30%);
}

.reset-button.primary:hover {
  color: #fff;
  background: rgb(52 211 153 / 22%);
  border-color: var(--mint);
}

.tile-summary + .reset-button {
  margin-left: 8px;
}

.servers,
.tools {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.server {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: rgb(255 255 255 / 4%);
  border-radius: 12px;
}

.server.disabled .server-text {
  opacity: 0.55;
}

.server-main {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}

.state-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  margin-top: 6px;
  background: rgb(255 255 255 / 25%);
  border-radius: 50%;
}

.server.ready .state-dot {
  background: var(--mint);
  box-shadow: 0 0 6px rgb(52 211 153 / 60%);
}

.server.connecting .state-dot {
  background: var(--sky);
  animation: pulse 1.2s ease-in-out infinite;
}

.server.failed .state-dot {
  background: #fbbf24;
}

@keyframes pulse {
  50% {
    opacity: 0.35;
  }
}

.server-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.server-name,
.tool-name {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 13px;
  font-weight: 600;
  color: rgb(255 255 255 / 90%);
}

.endpoint {
  overflow: hidden;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.badge {
  padding: 0 6px;
  font-size: 10px;
  font-weight: 500;
  color: var(--mint);
  background: rgb(52 211 153 / 12%);
  border-radius: 6px;
}

.server-actions {
  display: flex;
  flex-shrink: 0;
  gap: 6px;
  align-items: center;
}

.small-button {
  padding: 2px 10px;
  font: inherit;
  font-size: 11px;
  color: rgb(255 255 255 / 70%);
  white-space: nowrap;
  cursor: pointer;
  background: transparent;
  border: 1px solid rgb(255 255 255 / 15%);
  border-radius: 999px;
  transition:
    color 0.15s,
    border-color 0.15s;
}

.small-button:hover {
  color: var(--mint);
  border-color: var(--mint);
}

.small-button.danger:hover,
.small-button.danger.confirming {
  color: #ff8a9b;
  border-color: #ff8a9b;
}

.server-error {
  max-height: 120px;
  padding: 6px 10px;
  margin: 0;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 11px;
  line-height: 1.5;
  color: #fcd34d;
  word-break: break-all;
  white-space: pre-wrap;
  background: rgb(251 191 36 / 8%);
  border: 1px solid rgb(251 191 36 / 20%);
  border-radius: 9px;
}

.tools-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tools-head {
  display: flex;
  gap: 6px;
  align-items: center;
}

.tools-head .setting-desc {
  flex: 1;
}

.tool {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 6px 8px;
  background: rgb(0 0 0 / 14%);
  border-radius: 8px;
}

.tool.off .tool-text {
  opacity: 0.5;
}

/* 工具的开关：小一号 */
.switch.small {
  width: 32px;
  height: 18px;
}

.switch.small .switch-track {
  border-radius: 9px;
}

.switch.small .switch-track::after {
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
}

.switch.small input:checked + .switch-track::after {
  transform: translateX(14px);
}

.tool-options {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  gap: 2px;
}

.tool-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.tool-name {
  font-size: 12px;
}

.tool-desc {
  display: -webkit-box;
  overflow: hidden;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.tool-auto {
  display: flex;
  flex-shrink: 0;
  gap: 4px;
  align-items: center;
  font-size: 11px;
  color: rgb(255 255 255 / 60%);
  cursor: pointer;
}

.tool-auto input {
  accent-color: var(--mint);
}
</style>
