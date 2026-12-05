<script setup lang="ts">
import type { AttachmentKind, SkillShortcut } from '@/components/composer-skills'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ATTACHMENT_SHORTCUTS } from '@/components/composer-skills'

// 输入框旁的「+」菜单：添加图片、截图、音频、文档，或者指定这条消息要用的技能（见 composer-skills.ts）

const props = defineProps<{
  /** 可以指定的技能（已启用的） */
  skills: SkillShortcut[]
  /** 已经指定的技能 id */
  selected: string | null
  /** 各类附件是否还能添加（数量没有到上限、也不在添加中） */
  canAdd: Record<AttachmentKind, boolean>
  /** 是否能截图（只在桌面应用中） */
  canScreenshot: boolean
  disabled?: boolean
}>()

const emit = defineEmits<{
  attach: [kind: AttachmentKind]
  select: [skillId: string]
}>()

const open = ref(false)
const root = ref<HTMLElement>()

const attachments = computed(() => ATTACHMENT_SHORTCUTS.filter((item) => item.kind !== 'screenshot' || props.canScreenshot))

function toggle() {
  if (!props.disabled) open.value = !open.value
}

function close() {
  open.value = false
}

function attach(kind: AttachmentKind) {
  close()
  emit('attach', kind)
}

function select(skillId: string) {
  close()
  emit('select', skillId)
}

// 点击菜单外面时收起
function onPointerDown(event: PointerEvent) {
  if (!root.value?.contains(event.target as Node)) close()
}

watch(open, (value) => {
  if (value) document.addEventListener('pointerdown', onPointerDown, true)
  else document.removeEventListener('pointerdown', onPointerDown, true)
})
watch(() => props.disabled, (value) => {
  if (value) close()
})
onBeforeUnmount(() => document.removeEventListener('pointerdown', onPointerDown, true))

// Esc 只收起菜单，不再传给面板（面板上的 Esc 会打断桌宠）
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !open.value) return
  event.stopPropagation()
  close()
}
</script>

<template>
  <div ref="root" class="composer-menu" @keydown="onKeydown">
    <button
      type="button"
      class="menu-toggle"
      :class="{ open, active: !!selected }"
      :title="disabled ? '回答问题时不能添加附件或指定技能' : '添加图片、音频、文档，或指定技能'"
      aria-haspopup="menu"
      :aria-expanded="open"
      :disabled="disabled"
      @click="toggle"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>

    <Transition name="menu">
      <div v-if="open" class="menu" role="menu">
        <p class="menu-label">添加</p>
        <div class="attachments">
          <button
            v-for="item in attachments"
            :key="item.kind"
            type="button"
            class="attachment"
            role="menuitem"
            :title="canAdd[item.kind] ? item.description : '已经达到数量上限'"
            :disabled="!canAdd[item.kind]"
            @click="attach(item.kind)"
          >
            <!-- eslint-disable-next-line vue/no-v-html -- 图标是 composer-skills.ts 中写死的常量 -->
            <svg viewBox="0 0 24 24" aria-hidden="true" v-html="item.icon" />
            <span>{{ item.label }}</span>
          </button>
        </div>

        <template v-if="skills.length">
          <p class="menu-label">指定技能<span>这条消息一定会用它</span></p>
          <div class="skills">
            <button
              v-for="skill in skills"
              :key="skill.skillId"
              type="button"
              class="skill"
              :class="{ selected: skill.skillId === selected }"
              role="menuitemradio"
              :aria-checked="skill.skillId === selected"
              :title="skill.description"
              @click="select(skill.skillId)"
            >
              <!-- eslint-disable-next-line vue/no-v-html -- 图标是 composer-skills.ts 中写死的常量 -->
              <svg viewBox="0 0 24 24" aria-hidden="true" v-html="skill.icon" />
              <span class="skill-text">
                <span class="skill-name">{{ skill.label }}</span>
                <span class="skill-description">{{ skill.description }}</span>
              </span>
            </button>
          </div>
        </template>
      </div>
    </Transition>
  </div>
</template>

<style scoped src="../css/ComposerMenu.css"></style>
