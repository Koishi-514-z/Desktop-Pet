<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useChatStore } from '@/stores/chat'

// 等待用户回应的卡片：授权请求，以及工具执行中途的提问。显示在消息列表的末尾，
// 可能来自正在回复的这一轮，也可能来自后台任务（这时注明是哪个任务，只能在卡片上回应，输入框照常聊天）
defineProps<{ personaName: string }>()

const chatStore = useChatStore()

// ===== 授权 =====

// 拒绝时说明的原因或要求（如「别覆盖，另存一份」），交给桌宠照着调整做法
const permissionFeedback = ref('')
watch(() => chatStore.pendingPermission?.id, () => {
  permissionFeedback.value = ''
})

// 「始终允许」按钮：请求带有范围时只对这个范围（如写入某个文件夹中的文件）
const alwaysAllowLabel = computed(() => {
  const request = chatStore.pendingPermission?.request
  if (!request) return ''
  if (request.scope) return `始终允许${request.scope.label}`
  return request.allowAlways === false ? '' : '始终允许'
})

function denyWithFeedback() {
  if (!permissionFeedback.value.trim()) return
  chatStore.respondPermission('deny', permissionFeedback.value)
}

// ===== 提问 =====

const questionAnswer = ref('')
const questionInputRef = ref<HTMLInputElement>()

// 是否显示输入框：没有选项，或者有选项但也允许自己输入
const questionHasInput = computed(() => {
  const question = chatStore.pendingQuestion?.question
  return !!question && (!question.options?.length || question.allowCustom !== false)
})

// 出现新的问题时清空上次的回答；只有输入框时聚焦，直接输入就能回答。
// 后台任务的问题不抢焦点：用户可能正在输入别的
watch(() => chatStore.pendingQuestion?.id, (id) => {
  questionAnswer.value = ''
  const pending = chatStore.pendingQuestion
  if (id && !pending?.task && !pending?.question.options?.length) nextTick(() => questionInputRef.value?.focus())
}, { immediate: true })

function submitQuestionAnswer() {
  if (!questionAnswer.value.trim()) return
  chatStore.answerQuestion(questionAnswer.value)
}
</script>

<template>
  <div v-if="chatStore.pendingPermission" :key="chatStore.pendingPermission.id" class="permission-card">
    <p v-if="chatStore.pendingPermission.task" class="request-task">后台任务「{{ chatStore.pendingPermission.task.title }}」</p>
    <div class="permission-head">
      <span class="permission-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="2" y="3" width="20" height="14" rx="2" />
          <path d="M8 21h8M12 17v4" />
        </svg>
      </span>
      <div class="permission-text">
        <p class="permission-title">{{ personaName }} 想{{ chatStore.pendingPermission.request.title }}</p>
        <p class="permission-reason">{{ chatStore.pendingPermission.request.reason }}</p>
      </div>
    </div>
    <p
      v-if="chatStore.pendingPermission.request.target"
      class="permission-target"
      :class="{ code: chatStore.pendingPermission.request.targetFormat === 'code' }"
    >
      <span>{{ chatStore.pendingPermission.request.targetLabel ?? '对象' }}</span>{{ chatStore.pendingPermission.request.target }}
    </p>
    <p v-if="chatStore.pendingPermission.request.notice" class="permission-notice">
      {{ chatStore.pendingPermission.request.notice }}
    </p>
    <p v-if="chatStore.queuedPermissionCount" class="permission-notice permission-queue">
      之后还有 {{ chatStore.queuedPermissionCount }} 项操作等待确认
    </p>
    <form class="question-input" @submit.prevent="denyWithFeedback">
      <input v-model="permissionFeedback" class="question-field" placeholder="不同意？说说要怎么做（可选）" />
      <button class="permission-button" type="submit" :disabled="!permissionFeedback.trim()">拒绝并说明</button>
    </form>
    <div class="permission-actions">
      <span v-if="!chatStore.pendingPermission.task" class="question-hint">也可以直接在下方的输入框中说明</span>
      <button class="permission-button" type="button" @click="chatStore.respondPermission('deny')">拒绝</button>
      <button
        v-if="alwaysAllowLabel"
        class="permission-button"
        type="button"
        :title="chatStore.pendingPermission.request.scope?.key"
        @click="chatStore.respondPermission('always')"
      >
        {{ alwaysAllowLabel }}
      </button>
      <button class="permission-button primary" type="button" @click="chatStore.respondPermission('once')">允许这一次</button>
    </div>
  </div>

  <div v-if="chatStore.pendingQuestion" :key="chatStore.pendingQuestion.id" class="permission-card question-card">
    <p v-if="chatStore.pendingQuestion.task" class="request-task">后台任务「{{ chatStore.pendingQuestion.task.title }}」</p>
    <div class="permission-head">
      <span class="permission-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17h.01" />
        </svg>
      </span>
      <div class="permission-text">
        <p class="permission-title">{{ personaName }} 想问你</p>
        <p class="permission-reason">{{ chatStore.pendingQuestion.question.question }}</p>
      </div>
    </div>
    <div v-if="chatStore.pendingQuestion.question.options?.length" class="question-options">
      <button
        v-for="option in chatStore.pendingQuestion.question.options"
        :key="option"
        class="permission-button question-option"
        type="button"
        @click="chatStore.answerQuestion(option)"
      >
        {{ option }}
      </button>
    </div>
    <form v-if="questionHasInput" class="question-input" @submit.prevent="submitQuestionAnswer">
      <input
        ref="questionInputRef"
        v-model="questionAnswer"
        class="question-field"
        :placeholder="chatStore.pendingQuestion.question.placeholder
          || (chatStore.pendingQuestion.question.options?.length ? '或者输入其他回答' : '输入你的回答')"
      />
      <button class="permission-button primary" type="submit" :disabled="!questionAnswer.trim()">回答</button>
    </form>
    <div class="permission-actions">
      <span v-if="questionHasInput && !chatStore.pendingQuestion.task" class="question-hint">也可以直接在下方的输入框中回答</span>
      <button class="permission-button" type="button" @click="chatStore.answerQuestion(null)">跳过</button>
    </div>
  </div>
</template>

<style scoped src="../css/RequestCards.css"></style>
