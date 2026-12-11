<script setup lang="ts">
import { computed } from 'vue'
import { useCodingStore } from '@/stores/coding'
import { useModelsStore } from '@/stores/models'

const codingStore = useCodingStore()
const modelsStore = useModelsStore()

type CheckState = 'ready' | 'checking' | 'failed' | 'unknown'

const state = computed<CheckState>(() => {
  if (codingStore.checking) return 'checking'
  const status = codingStore.status
  if (!status) return 'unknown'
  return status.found && status.version ? 'ready' : 'failed'
})

const summary = computed(() => {
  const status = codingStore.status
  if (state.value === 'ready') return `OpenCode ${status!.version}`
  if (state.value === 'failed') return status!.found ? 'OpenCode 无法运行' : '没有找到 OpenCode'
  return ''
})

const statusText = computed(() => {
  if (state.value === 'checking') return '正在检查…'
  const status = codingStore.status
  if (!status) return codingStore.connected ? '还没有检查' : '连上 Agent 进程后检查'
  if (status.error) return status.error
  return `OpenCode ${status.version}`
})

// 现在交给 OpenCode 的模型
const modelText = computed(() => {
  const target = modelsStore.resolveTarget('coding')
  return target ? `${target.provider.name} · ${target.modelId || '还没有选择模型'}` : '还没有配置对话模型'
})
</script>

<template>
  <section class="tile">
    <header class="tile-head">
      <span class="tile-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" />
        </svg>
      </span>
      <span class="tile-title">编程</span>
      <span v-if="summary" class="tile-summary" :class="{ warn: state === 'failed' }">{{ summary }}</span>
    </header>

    <span class="setting-desc">
      「编程」技能把编程任务交给 OpenCode（开源的编程 Agent），在「工具」页授权的项目文件夹中完成：读代码、改文件、运行构建与测试。
      改文件、运行命令前都会请你确认，改动记录在文件操作中，可以撤销。OpenCode 需要另外安装：npm install -g opencode-ai
    </span>
    <span v-if="!codingStore.available" class="setting-desc warn">需要在桌面应用中使用：OpenCode 由 Agent 进程运行</span>
    <span v-else-if="!codingStore.skillEnabled" class="setting-desc warn">「编程」技能没有启用（在上面的技能列表中开启）</span>

    <div v-if="codingStore.available" class="status" :class="state">
      <span class="state-dot" />
      <div class="status-text">
        <span class="setting-desc" :class="{ ok: state === 'ready', warn: state === 'failed' }">{{ statusText }}</span>
        <span v-if="codingStore.status?.path" class="setting-desc path" :title="codingStore.status.path">{{ codingStore.status.path }}</span>
      </div>
      <button class="small-button" type="button" :disabled="!codingStore.connected || codingStore.checking" @click="codingStore.check()">
        重新检查
      </button>
    </div>

    <div class="setting">
      <div class="setting-label">
        <span>OpenCode 的位置</span>
        <span class="setting-desc">留空时在命令行的 PATH 中查找 opencode；装在别处时填写 opencode 程序的完整路径</span>
      </div>
      <input v-model="codingStore.command" class="field" type="text" spellcheck="false" placeholder="自动查找 opencode" />
    </div>

    <label class="toggle-setting">
      <span class="setting-label">
        <span>使用 OpenCode 自己配置的模型</span>
        <span v-if="codingStore.useOpenCodeModel" class="setting-desc">
          使用你在 OpenCode 中登录或配置的模型；没有配置时是 OpenCode 提供的免费模型，代码会发给 OpenCode 的服务
        </span>
        <span v-else class="setting-desc">
          关闭时使用「模型」页中「编程工具」的模型（现在是 {{ modelText }}），只支持 OpenAI、Anthropic、Google 协议的服务商
        </span>
      </span>
      <span class="switch">
        <input v-model="codingStore.useOpenCodeModel" type="checkbox" />
        <span class="switch-track" />
      </span>
    </label>

    <div class="setting">
      <div class="setting-label">
        <span>始终允许的操作</span>
        <span class="setting-desc">在确认卡片上选了「始终允许」的操作，之后不再询问。包含多条命令、重定向的命令每次都会询问</span>
      </div>
      <p v-if="!codingStore.allowedPermissions.length" class="setting-empty">没有</p>
      <ul v-else class="permissions">
        <li v-for="item in codingStore.allowedPermissions" :key="item.kind" class="permission">
          <span>{{ item.label }}</span>
          <button class="small-button danger" type="button" @click="codingStore.revokePermission(item.kind)">每次询问</button>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped>
.field {
  width: 100%;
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

.status {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 10px 12px;
  background: rgb(255 255 255 / 4%);
  border-radius: 12px;
}

.state-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  margin-top: 6px;
  background: rgb(255 255 255 / 25%);
  border-radius: 50%;
}

.status.ready .state-dot {
  background: var(--mint);
  box-shadow: 0 0 6px rgb(52 211 153 / 60%);
}

.status.checking .state-dot {
  background: var(--sky);
  animation: pulse 1.2s ease-in-out infinite;
}

.status.failed .state-dot {
  background: #fbbf24;
}

@keyframes pulse {
  50% {
    opacity: 0.35;
  }
}

.status-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  white-space: pre-line;
}

.path {
  overflow: hidden;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.permissions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.permission {
  display: flex;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  font-size: 13px;
  color: rgb(255 255 255 / 85%);
  background: rgb(255 255 255 / 4%);
  border-radius: 10px;
}

.small-button {
  flex-shrink: 0;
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

.small-button:hover:not(:disabled) {
  color: var(--mint);
  border-color: var(--mint);
}

.small-button:disabled {
  cursor: default;
  opacity: 0.5;
}

.small-button.danger:hover {
  color: #ff8a9b;
  border-color: #ff8a9b;
}
</style>
