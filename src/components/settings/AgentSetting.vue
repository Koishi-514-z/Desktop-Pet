<script setup lang="ts">
import type { CaptureKind } from '@/stores/capture'
import { computed, ref } from 'vue'
import { SCREEN_CAPTURE_PERMISSION } from '@/agent/skills/screen'
import { isTauri } from '@/composables/desktop'
import { useAgentStore } from '@/stores/agent'
import { DEFAULT_SHORTCUTS, useCaptureStore } from '@/stores/capture'
import CodingSetting from '@/components/settings/CodingSetting.vue'
import McpServers from '@/components/settings/McpServers.vue'
import ShortcutRecorder from '@/components/settings/ShortcutRecorder.vue'

const agentStore = useAgentStore()
const captureStore = useCaptureStore()

// ===== 技能列表 =====

// 已启用的技能数量，显示在标题右侧
const enabledSkillCount = computed(() => agentStore.skills.filter((skill) => agentStore.isSkillEnabled(skill.id)).length)
// 技能的说明很长，默认每项只显示两行（悬停看全文），可以全部展开
const showFullDescriptions = ref(false)

// ===== 划词 / 截图快捷键 =====

const CAPTURE_ITEMS: { kind: CaptureKind, label: string, desc: string, skill: string }[] = [
  {
    kind: 'selection',
    label: '划词快捷键',
    desc: '在任意应用中选中文字后按下快捷键，鼠标旁会弹出工具栏，可以翻译、解释、总结、润色或分析代码',
    skill: '文字处理',
  },
  {
    kind: 'screenshot',
    label: '截图快捷键',
    desc: '按下后框选屏幕区域，可以解释图片、提取或翻译文字、分析报错',
    skill: '图片理解',
  },
]

// 录制快捷键时的提示（如缺少修饰键）
const recordHint = ref<Partial<Record<CaptureKind, string>>>({})

// 只用 Alt 作修饰键时，松开 Alt 可能激活应用菜单栏导致复制失败
function isAltOnly(shortcut: string) {
  const parts = shortcut.split('+')
  return parts.includes('Alt') && !parts.includes('Ctrl') && !parts.includes('Super')
}

// 查看屏幕前是否每次询问（用户在授权卡片上选择「始终允许」后为 false）
const askBeforeScreenCapture = computed({
  get: () => !agentStore.isAlwaysAllowed(SCREEN_CAPTURE_PERMISSION),
  set: (ask: boolean) => agentStore.setAlwaysAllowed(SCREEN_CAPTURE_PERMISSION, !ask),
})
</script>

<template>
  <div class="scene-setting">
    <section class="tile">
      <header class="tile-head">
        <span class="tile-icon">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
          </svg>
        </span>
        <span class="tile-title">Agent</span>
      </header>

      <label class="toggle-setting">
        <span class="setting-label">
          <span>启用技能</span>
          <span class="setting-desc">每条消息会先判断是闲聊还是任务，是任务时调用技能完成请求，再以角色口吻回复。关闭后直接闲聊，回复更快</span>
        </span>
        <span class="switch">
          <input v-model="agentStore.enabled" type="checkbox" />
          <span class="switch-track" />
        </span>
      </label>

      <p class="setting-desc models-hint">意图识别、工具执行、识图、听声音等各部分使用的模型，在「模型」页中设置</p>
    </section>

    <section class="tile" :class="{ disabled: !agentStore.enabled }">
      <header class="tile-head">
        <span class="tile-icon">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="3" width="7" height="7" rx="1.5" />
            <rect x="14" y="3" width="7" height="7" rx="1.5" />
            <rect x="3" y="14" width="7" height="7" rx="1.5" />
            <rect x="14" y="14" width="7" height="7" rx="1.5" />
          </svg>
        </span>
        <span class="tile-title">技能</span>
        <span class="tile-summary">已启用 {{ enabledSkillCount }} / {{ agentStore.skills.length }}</span>
        <button class="reset-button" type="button" :aria-pressed="showFullDescriptions" @click="showFullDescriptions = !showFullDescriptions">
          {{ showFullDescriptions ? '收起说明' : '展开说明' }}
        </button>
      </header>

      <label v-for="skill in agentStore.skills" :key="skill.id" class="toggle-setting skill-row">
        <span class="setting-label">
          <span>{{ skill.name }}</span>
          <span
            class="setting-desc skill-desc"
            :class="{ clamped: !showFullDescriptions }"
            :title="showFullDescriptions ? undefined : skill.description"
          >{{ skill.description }}</span>
        </span>
        <span class="switch">
          <input
            type="checkbox"
            :checked="agentStore.isSkillEnabled(skill.id)"
            :disabled="!agentStore.enabled"
            @change="agentStore.setSkillEnabled(skill.id, ($event.target as HTMLInputElement).checked)"
          />
          <span class="switch-track" />
        </span>
      </label>
    </section>

    <McpServers />

    <CodingSetting />

    <section class="tile">
      <header class="tile-head">
        <span class="tile-icon">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 7V5h16v2M9 19h6M12 5v14" />
          </svg>
        </span>
        <span class="tile-title">划词与截图</span>
      </header>

      <div v-for="item in CAPTURE_ITEMS" :key="item.kind" class="setting" :class="{ disabled: !captureStore.active[item.kind] }">
        <div class="setting-label">
          <span>{{ item.label }}</span>
          <span class="setting-desc">{{ item.desc }}</span>
        </div>
        <ShortcutRecorder
          v-model="captureStore.shortcuts[item.kind]"
          :default-value="DEFAULT_SHORTCUTS[item.kind]"
          :disabled="!captureStore.active[item.kind]"
          @hint="recordHint[item.kind] = $event"
        />
        <span v-if="recordHint[item.kind]" class="setting-desc warn">{{ recordHint[item.kind] }}</span>
        <span v-else-if="!isTauri" class="setting-desc warn">需要在桌面应用中使用，浏览器中可以直接把文字或图片发给桌宠处理</span>
        <span v-else-if="!captureStore.active[item.kind]" class="setting-desc">启用 Agent 与「{{ item.skill }}」技能后生效</span>
        <span v-else-if="captureStore.shortcutErrors[item.kind]" class="setting-desc warn">{{ captureStore.shortcutErrors[item.kind] }}</span>
        <span v-else-if="item.kind === 'selection' && isAltOnly(captureStore.shortcuts[item.kind])" class="setting-desc warn">
          只用 Alt 作修饰键时，部分应用会在松开 Alt 时激活菜单栏，可能导致取词失败，建议搭配 Ctrl
        </span>
        <span v-else class="setting-desc ok">快捷键已生效</span>
      </div>
    </section>

    <section class="tile">
      <header class="tile-head">
        <span class="tile-icon">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
        </span>
        <span class="tile-title">授权</span>
      </header>

      <label class="toggle-setting">
        <span class="setting-label">
          <span>查看屏幕前询问</span>
          <span class="setting-desc">「看屏幕」技能需要截取你当前使用的窗口并发送给识图模型。开启时每次都会先请求你的授权；在授权卡片上选择「始终允许」后会自动关闭</span>
        </span>
        <span class="switch">
          <input v-model="askBeforeScreenCapture" type="checkbox" />
          <span class="switch-track" />
        </span>
      </label>

      <div class="setting">
        <div class="setting-label">
          <span>始终允许的操作</span>
          <span class="setting-desc">在授权卡片上选了「始终允许」的操作，之后不再询问。MCP 工具与编程工具的在各自的设置中</span>
        </div>
        <p v-if="!agentStore.listedPermissions.length" class="setting-empty">没有</p>
        <ul v-else class="permissions">
          <li v-for="item in agentStore.listedPermissions" :key="item.id" class="permission" :title="item.title">
            <span>{{ item.label }}</span>
            <button class="small-button danger" type="button" @click="item.revoke()">每次询问</button>
          </li>
        </ul>
      </div>
    </section>
  </div>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped>
.tile.disabled .toggle-setting,
.tile.disabled .setting,
.setting.disabled {
  opacity: 0.55;
}

.tile.disabled .toggle-setting {
  cursor: default;
}

.models-hint {
  padding-top: 10px;
  margin: 0;
  border-top: 1px dashed rgb(255 255 255 / 8%);
}

/* 技能列表：一行一个，中间用细线隔开 */
.skill-row + .skill-row {
  position: relative;
}

.skill-row + .skill-row::before {
  position: absolute;
  top: -2px;
  right: 8px;
  left: 8px;
  height: 1px;
  content: '';
  background: rgb(255 255 255 / 5%);
}

/* 说明默认只显示两行 */
.skill-desc.clamped {
  display: -webkit-box;
  overflow: hidden;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.tile-summary + .reset-button {
  margin-left: 8px;
}

/* 始终允许的操作 */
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

.small-button.danger:hover {
  color: #ff8a9b;
  border-color: #ff8a9b;
}

</style>
