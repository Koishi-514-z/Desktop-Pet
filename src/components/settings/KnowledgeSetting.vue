<script setup lang="ts">
import type { AddOutcome, ChunkInfo, KnowledgeDocument, SearchHit } from '@/knowledge/api'
import { computed, onMounted, ref } from 'vue'
import { formatDate } from '@/agent/utils'
import { formatSize } from '@/files/api'
import * as api from '@/knowledge/api'
import { useKnowledgeStore } from '@/stores/knowledge'
import { useMemoryStore } from '@/stores/memory'
import { useProvidersStore } from '@/stores/providers'
import { supportsEmbedding } from '@/utils/llm'

const knowledgeStore = useKnowledgeStore()
const memoryStore = useMemoryStore()
const providersStore = useProvidersStore()

onMounted(() => void knowledgeStore.refresh())

const FORMAT_LABELS: Record<string, string> = { docx: 'Word', pptx: 'PPT', pdf: 'PDF', spreadsheet: '表格', text: '文本' }
const ACCEPT = '.docx,.pptx,.pdf,.xlsx,.xlsm,.xls,.xlsb,.ods,.txt,.md,.markdown,.csv,.tsv,.html,.htm,.json'

// ===== 向量模型：默认与长期记忆相同 =====

const embeddingProviders = computed(() => providersStore.getLLMProviders().filter(supportsEmbedding))
const embeddingProviderId = computed({
  get: () => knowledgeStore.embeddingModel?.providerId ?? '',
  set: (id: string) => {
    knowledgeStore.embeddingModel = id ? { providerId: id, modelId: knowledgeStore.embeddingModel?.modelId ?? memoryStore.embeddingModel?.modelId ?? '' } : null
  },
})
const embeddingModelId = computed({
  get: () => knowledgeStore.embeddingModel?.modelId ?? '',
  set: (modelId: string) => {
    if (knowledgeStore.embeddingModel) knowledgeStore.embeddingModel = { ...knowledgeStore.embeddingModel, modelId: modelId.trim() }
  },
})
const embeddingModelOptions = computed(() => {
  const models = providersStore.getProviderById(embeddingProviderId.value)?.models ?? []
  const embeddings = models.filter((model) => /embed|bge|m3e|gte|bce|e5/i.test(model.id))
  return embeddings.length ? embeddings : models
})
const memoryModelLabel = computed(() => memoryStore.embeddingModel?.modelId || '未配置')
const currentModel = computed(() => knowledgeStore.resolveEmbedding()?.id ?? '')
const missingVectors = computed(() => Math.max(0, (knowledgeStore.stats?.chunks ?? 0) - (knowledgeStore.stats?.embedded ?? 0)))

// ===== 加入文档：拖入、选择文件、授权文件夹中的路径 =====

const dragging = ref(false)
const adding = ref(false)
const outcomes = ref<AddOutcome[]>([])
const pathInput = ref('')
const fileInput = ref<HTMLInputElement>()

async function addFiles(files: FileList | File[] | null | undefined) {
  const list = [...(files ?? [])]
  if (list.length === 0) return
  adding.value = true
  try {
    outcomes.value = await knowledgeStore.addFiles(list)
  }
  finally {
    adding.value = false
  }
}

function onDrop(event: DragEvent) {
  dragging.value = false
  event.preventDefault()
  void addFiles(event.dataTransfer?.files)
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  void addFiles(input.files)
  input.value = ''
}

async function addPath() {
  const paths = pathInput.value.split('\n').map((path) => path.trim()).filter(Boolean)
  if (paths.length === 0) return
  adding.value = true
  try {
    outcomes.value = await knowledgeStore.addPaths(paths)
    if (outcomes.value.every((outcome) => !outcome.error)) pathInput.value = ''
  }
  catch (error) {
    outcomes.value = [{ name: paths.join('、'), document: null, duplicate: false, error: error instanceof Error ? error.message : String(error) }]
  }
  finally {
    adding.value = false
  }
}

function describeOutcome(outcome: AddOutcome): string {
  if (outcome.error) return outcome.error
  if (outcome.duplicate) return '已经在知识库中'
  return `已加入，${outcome.document?.chunks ?? 0} 段`
}

// ===== 检索测试 =====

const query = ref('')
const searching = ref(false)
const hits = ref<SearchHit[] | null>(null)
const searchNote = ref('')

async function runSearch() {
  if (!query.value.trim()) return
  searching.value = true
  searchNote.value = ''
  try {
    const result = await knowledgeStore.search(query.value.trim(), { limit: 6 })
    hits.value = result.hits
    searchNote.value = result.keywordOnly ?? ''
  }
  catch (error) {
    hits.value = []
    searchNote.value = `检索失败：${error instanceof Error ? error.message : String(error)}`
  }
  finally {
    searching.value = false
  }
}

// ===== 文档：查看片段、重新切分、删除 =====

const openId = ref<number | null>(null)
const chunks = ref<ChunkInfo[]>([])
const confirmingId = ref<number | null>(null)
const busyId = ref<number | null>(null)
const actionError = ref('')

async function toggleChunks(document: KnowledgeDocument) {
  if (openId.value === document.id) {
    openId.value = null
    return
  }
  openId.value = document.id
  chunks.value = await api.getChunks(document.id, 20)
}

async function reindex(document: KnowledgeDocument) {
  busyId.value = document.id
  actionError.value = ''
  try {
    await knowledgeStore.reindex(document.id)
    if (openId.value === document.id) chunks.value = await api.getChunks(document.id, 20)
  }
  catch (error) {
    actionError.value = `重新切分「${document.name}」失败：${error instanceof Error ? error.message : String(error)}`
  }
  finally {
    busyId.value = null
  }
}

async function remove(document: KnowledgeDocument) {
  if (confirmingId.value !== document.id) {
    confirmingId.value = document.id
    return
  }
  confirmingId.value = null
  await knowledgeStore.remove([document.id])
  if (openId.value === document.id) openId.value = null
}

function vectorStatus(document: KnowledgeDocument): string {
  if (!currentModel.value) return '只能按关键词检索'
  if (document.embedded >= document.chunks) return '向量已生成'
  return `向量 ${document.embedded}/${document.chunks}`
}
</script>

<template>
  <div class="scene-setting">
    <section class="overview">
      <div class="overview-text">
        <span class="overview-label">本地知识库</span>
        <span class="overview-level">{{ knowledgeStore.stats?.documents ?? 0 }} 个文档</span>
        <span class="overview-hint">放入自己的文档，桌宠回答问题时会先在这里检索，并注明出处</span>
        <div v-if="knowledgeStore.stats?.documents" class="overview-stats">
          <span class="stat"><b>{{ knowledgeStore.stats.chunks }}</b>段</span>
          <span class="stat"><b>{{ currentModel ? `${knowledgeStore.stats.embedded}/${knowledgeStore.stats.chunks}` : '—' }}</b>已生成向量</span>
        </div>
      </div>
    </section>

    <p v-if="!knowledgeStore.available" class="knowledge-note">知识库需要在桌面应用中使用</p>

    <!-- 向量模型 -->
    <section class="tile">
      <header class="tile-head">
        <span class="tile-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg></span>
        <span class="tile-title">检索</span>
      </header>
      <div class="setting">
        <div class="setting-label">
          <span>向量模型</span>
          <span class="setting-desc">用于按语义检索，如 text-embedding-3-small、bge-m3；没有时只按关键词检索。换了模型后会为所有片段重新生成向量</span>
        </div>
        <div class="row">
          <select v-model="embeddingProviderId" class="field">
            <option value="">与长期记忆相同（{{ memoryModelLabel }}）</option>
            <option v-for="provider in embeddingProviders" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
          </select>
          <template v-if="knowledgeStore.embeddingModel">
            <input v-model.lazy="embeddingModelId" class="field" list="knowledge-embedding-models" placeholder="模型 ID" />
            <datalist id="knowledge-embedding-models">
              <option v-for="model in embeddingModelOptions" :key="model.id" :value="model.id">{{ model.name }}</option>
            </datalist>
          </template>
        </div>
        <span v-if="knowledgeStore.indexing" class="setting-desc">
          正在生成向量… {{ knowledgeStore.indexing.done }}/{{ knowledgeStore.indexing.total }}
          <span class="progress"><span :style="{ width: `${(knowledgeStore.indexing.done / Math.max(1, knowledgeStore.indexing.total)) * 100}%` }" /></span>
        </span>
        <span v-else-if="currentModel && missingVectors" class="setting-desc warn">
          有 {{ missingVectors }} 段还没有向量，只能按关键词检索
          <button class="link-button" type="button" @click="knowledgeStore.embedPending()">立即生成</button>
        </span>
        <span v-else-if="currentModel" class="setting-desc ok">语义检索已启用（{{ currentModel }}）</span>
        <span v-else class="setting-desc warn">没有配置向量模型，只按关键词检索</span>
        <span v-if="knowledgeStore.lastError" class="setting-desc warn">{{ knowledgeStore.lastError }}</span>
      </div>

      <div class="setting">
        <div class="setting-label">
          <span>检索测试</span>
          <span class="setting-desc">看看一个问题能检索到哪些片段</span>
        </div>
        <div class="row">
          <input v-model="query" class="field" placeholder="如：报销流程是什么" @keydown.enter="runSearch" />
          <button class="reset-button" type="button" :disabled="searching || !query.trim()" @click="runSearch">{{ searching ? '检索中…' : '检索' }}</button>
        </div>
        <span v-if="searchNote" class="setting-desc warn">{{ searchNote }}</span>
        <p v-if="hits && hits.length === 0" class="knowledge-note">没有找到相关的内容</p>
        <ol v-if="hits?.length" class="hits">
          <li v-for="hit in hits" :key="hit.chunkId" class="hit">
            <div class="hit-head">
              <span class="hit-source">《{{ hit.document }}》{{ hit.location }}</span>
              <span class="hit-score">
                <template v-if="hit.similarity !== null">相似度 {{ hit.similarity.toFixed(2) }}</template>
                <template v-if="hit.keyword > 0"> · 关键词 {{ hit.keyword.toFixed(1) }}</template>
              </span>
            </div>
            <p class="hit-text">{{ hit.text }}</p>
          </li>
        </ol>
      </div>
    </section>

    <!-- 加入文档 -->
    <section class="tile">
      <header class="tile-head">
        <span class="tile-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg></span>
        <span class="tile-title">加入文档</span>
      </header>
      <div
        class="drop-zone"
        :class="{ dragging, busy: adding }"
        @dragover.prevent="dragging = true"
        @dragleave="dragging = false"
        @drop="onDrop"
        @click="fileInput?.click()"
      >
        <span>{{ adding ? '正在提取文字并切分…' : '把文档拖到这里，或点击选择文件' }}</span>
        <span class="setting-desc">支持 Word、PowerPoint、Excel、PDF、文本与 Markdown；知识库会保存一份副本</span>
        <input ref="fileInput" type="file" multiple :accept="ACCEPT" hidden @change="onFileChange" />
      </div>
      <div class="row">
        <input v-model="pathInput" class="field" placeholder="或者填写授权文件夹中文件、文件夹的路径（文件夹会加入其中的文档）" @keydown.enter="addPath" />
        <button class="reset-button" type="button" :disabled="adding || !pathInput.trim()" @click="addPath">加入</button>
      </div>
      <ul v-if="outcomes.length" class="outcomes">
        <li v-for="(outcome, index) in outcomes" :key="index" :class="{ failed: !!outcome.error }">
          {{ outcome.document?.name ?? outcome.name }}：{{ describeOutcome(outcome) }}
        </li>
      </ul>
    </section>

    <!-- 文档列表 -->
    <section v-if="knowledgeStore.documents.length" class="tile">
      <header class="tile-head">
        <span class="tile-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><path d="M14 3v6h6" /></svg></span>
        <span class="tile-title">文档</span>
      </header>
      <p v-if="actionError" class="knowledge-note warn">{{ actionError }}</p>
      <ul class="documents">
        <li v-for="document in knowledgeStore.documents" :key="document.id" class="document">
          <div class="document-main">
            <span class="badge">{{ FORMAT_LABELS[document.format] ?? document.format }}</span>
            <div class="document-text">
              <span class="document-name" :title="document.source ?? document.name">{{ document.name }}</span>
              <span class="setting-desc">
                {{ formatSize(document.size) }} · {{ document.chunks }} 段 · {{ vectorStatus(document) }} · {{ formatDate(new Date(document.addedAt)) }} 加入
              </span>
            </div>
            <div class="document-actions">
              <button class="small-button" type="button" @click="toggleChunks(document)">{{ openId === document.id ? '收起' : '查看分段' }}</button>
              <button class="small-button" type="button" :disabled="busyId === document.id" @click="reindex(document)">{{ busyId === document.id ? '切分中…' : '重新切分' }}</button>
              <button class="small-button danger" :class="{ confirming: confirmingId === document.id }" type="button" @click="remove(document)" @blur="confirmingId = null">
                {{ confirmingId === document.id ? '再点一次移除' : '移除' }}
              </button>
            </div>
          </div>
          <ol v-if="openId === document.id" class="chunks">
            <li v-for="chunk in chunks" :key="chunk.id">
              <span class="chunk-location">{{ chunk.location || `第 ${chunk.ordinal + 1} 段` }}</span>
              <p>{{ chunk.text }}</p>
            </li>
            <li v-if="document.chunks > chunks.length" class="setting-desc">只显示了前 {{ chunks.length }} 段，共 {{ document.chunks }} 段</li>
          </ol>
        </li>
      </ul>
    </section>

    <p v-if="knowledgeStore.stats?.path" class="setting-desc">知识库保存在 {{ knowledgeStore.stats.path }}（移除文档不会删除原文件）</p>
  </div>
</template>

<style scoped src="../../css/settings/SceneSetting.css"></style>
<style scoped src="../../css/settings/MemorySetting.css"></style>
<style scoped>
.knowledge-note {
  margin: 0;
  font-size: 12px;
  color: rgb(255 255 255 / 45%);
}

.knowledge-note.warn {
  color: #ffb3c0;
}

.progress {
  display: inline-block;
  width: 120px;
  height: 4px;
  margin-left: 8px;
  overflow: hidden;
  vertical-align: middle;
  background: rgb(255 255 255 / 12%);
  border-radius: 2px;
}

.progress span {
  display: block;
  height: 100%;
  background: var(--mint);
  transition: width 0.3s;
}

.drop-zone {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: center;
  padding: 18px;
  font-size: 13px;
  color: rgb(255 255 255 / 80%);
  cursor: pointer;
  border: 1px dashed rgb(255 255 255 / 25%);
  border-radius: 12px;
  transition: background 0.15s, border-color 0.15s;
}

.drop-zone:hover,
.drop-zone.dragging {
  background: rgb(255 255 255 / 6%);
  border-color: var(--mint);
}

.drop-zone.busy {
  cursor: progress;
  opacity: 0.7;
}

.outcomes {
  padding: 0;
  margin: 0;
  font-size: 12px;
  color: rgb(255 255 255 / 70%);
  list-style: none;
}

.outcomes .failed {
  color: #ffb3c0;
}

.hits,
.chunks {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.hit,
.chunks li {
  padding: 8px 10px;
  background: rgb(255 255 255 / 4%);
  border-radius: 8px;
}

.hit-head {
  display: flex;
  gap: 8px;
  justify-content: space-between;
  font-size: 12px;
}

.hit-source,
.chunk-location {
  font-size: 12px;
  font-weight: 600;
  color: var(--mint);
}

.hit-score {
  flex-shrink: 0;
  color: rgb(255 255 255 / 40%);
}

.hit-text,
.chunks p {
  display: -webkit-box;
  margin: 4px 0 0;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.55;
  color: rgb(255 255 255 / 75%);
  white-space: pre-wrap;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
}

.documents {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.document {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  background: rgb(255 255 255 / 4%);
  border: 1px solid rgb(255 255 255 / 8%);
  border-radius: 10px;
}

.document-main {
  display: flex;
  gap: 10px;
  align-items: center;
}

.badge {
  flex-shrink: 0;
  min-width: 40px;
  padding: 2px 6px;
  text-align: center;
  font-size: 11px;
  color: var(--mint);
  background: rgb(52 211 153 / 12%);
  border-radius: 6px;
}

.document-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.document-name {
  overflow: hidden;
  font-size: 13px;
  color: rgb(255 255 255 / 90%);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.document-actions {
  display: flex;
  flex-shrink: 0;
  gap: 6px;
}

.small-button.danger:hover,
.small-button.danger.confirming {
  color: #ff8a9b;
  border-color: #ff8a9b;
}
</style>
