import type { ToolExecutionOptions } from 'ai'
import type { PermissionRequest } from '@/agent/types'
import type { AddOutcome, KnowledgeDocument, PendingChunk, SearchHit, SearchRequest } from '@/knowledge/api'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface FakeChunk {
  id: number
  documentId: number
  text: string
  /** 模型 id → 向量 */
  vectors: Record<string, number[]>
}

// Rust 端的知识库换成内存中的模拟：文档、片段与各模型的向量
const kb = vi.hoisted(() => ({
  documents: [] as Omit<KnowledgeDocument, 'chunks' | 'embedded'>[],
  chunks: [] as FakeChunk[],
  nextId: 1,
  chunksPerFile: 3,
  calls: [] as string[],
  searches: [] as SearchRequest[],
  hits: [] as SearchHit[],
  /** 每次调用 Embedding 模型时的输入 */
  embedded: [] as { model: string, values: string[] }[],
  embedError: null as string | null,
  memoryModel: { providerId: 'openai', modelId: 'text-embedding-3-small' } as { providerId: string, modelId: string } | null,
  attachments: new Map<string, { name: string, data: { arrayBuffer: () => Promise<ArrayBuffer> } }>(),
  /** 没有待生成的片段之后，下一次读取统计时先运行它（模拟这时正好又加入了文档） */
  afterLastBatch: null as (() => Promise<unknown>) | null,
  statsHook: null as (() => Promise<unknown>) | null,
}))

vi.mock('@/knowledge/api', () => {
  const view = (document: (typeof kb.documents)[number], model?: string): KnowledgeDocument => {
    const chunks = kb.chunks.filter((chunk) => chunk.documentId === document.id)
    return { ...document, chunks: chunks.length, embedded: model ? chunks.filter((chunk) => chunk.vectors[model]).length : 0 }
  }
  const add = (name: string, model?: string, source: string | null = null): AddOutcome => {
    const existing = kb.documents.find((document) => document.name === name)
    if (existing) return { name, document: view(existing, model), duplicate: true, error: null }
    if (name.endsWith('.exe')) return { name, document: null, duplicate: false, error: '不支持的文件类型：.exe' }
    const document = { id: kb.nextId++, name, file: name, source, size: 2048, hash: name, format: 'pdf', chars: 1000, addedAt: Date.now(), indexedAt: Date.now() }
    kb.documents.unshift(document)
    for (let index = 0; index < kb.chunksPerFile; index++) {
      kb.chunks.push({ id: kb.nextId++, documentId: document.id, text: `${name} 第 ${index + 1} 段`, vectors: {} })
    }
    return { name, document: view(document, model), duplicate: false, error: null }
  }
  return {
    knowledgeAvailable: true,
    listDocuments: async (model?: string) => kb.documents.map((document) => view(document, model)),
    getStats: async (model?: string) => {
      const hook = kb.statsHook
      kb.statsHook = null
      await hook?.()
      return {
        documents: kb.documents.length,
        chunks: kb.chunks.length,
        embedded: model ? kb.chunks.filter((chunk) => chunk.vectors[model]).length : 0,
        path: 'C:\\知识库',
      }
    },
    addFile: async (name: string, data: ArrayBuffer, model?: string) => {
      kb.calls.push(`addFile ${name} ${data.byteLength} ${model ?? '-'}`)
      return add(name, model)
    },
    addPaths: async (roots: string[], paths: string[], model?: string) => {
      kb.calls.push(`addPaths ${roots.join(',')} ${paths.join(',')}`)
      return paths.map((path) => add(path.split('\\').pop()!, model, path))
    },
    reindexDocument: async (id: number) => {
      kb.calls.push(`reindex ${id}`)
      for (const chunk of kb.chunks) {
        if (chunk.documentId === id) chunk.vectors = {}
      }
    },
    removeDocuments: async (ids: number[]) => {
      kb.calls.push(`remove ${ids.join(',')}`)
      const before = kb.documents.length
      kb.documents = kb.documents.filter((document) => !ids.includes(document.id))
      kb.chunks = kb.chunks.filter((chunk) => !ids.includes(chunk.documentId))
      return before - kb.documents.length
    },
    getChunks: async () => [],
    getPendingChunks: async (model: string, limit: number): Promise<PendingChunk[]> => {
      kb.calls.push(`pending ${limit}`)
      const pending = kb.chunks.filter((chunk) => !chunk.vectors[model]).slice(0, limit)
      if (pending.length === 0 && kb.afterLastBatch) {
        kb.statsHook = kb.afterLastBatch
        kb.afterLastBatch = null
      }
      return pending.map((chunk) => {
        const document = kb.documents.find((item) => item.id === chunk.documentId)
        return { id: chunk.id, text: `《${document?.name}》\n${chunk.text}` }
      })
    },
    setEmbeddings: async (model: string, items: { id: number, embedding: number[] }[]) => {
      let updated = 0
      for (const item of items) {
        const chunk = kb.chunks.find((candidate) => candidate.id === item.id)
        if (chunk) {
          chunk.vectors[model] = item.embedding
          updated++
        }
      }
      return updated
    },
    searchKnowledge: async (request: SearchRequest) => {
      kb.searches.push(request)
      return kb.hits
    },
  }
})

// Embedding 模型：向量是 [字数, 1]
vi.mock('@/utils/llm', async () => {
  const { MockEmbeddingModelV3 } = await import('ai/test')
  return {
    supportsEmbedding: () => true,
    resolveEmbeddingModel: (_provider: unknown, modelId: string) => new MockEmbeddingModelV3({
      modelId,
      maxEmbeddingsPerCall: null,
      doEmbed: async ({ values }) => {
        if (kb.embedError) throw new Error(kb.embedError)
        kb.embedded.push({ model: modelId, values })
        return { embeddings: values.map((value) => [value.length, 1]), warnings: [] }
      },
    }),
  }
})
vi.mock('@/stores/providers', () => ({
  useProvidersStore: () => ({ getProviderById: (id: string) => ({ id, name: id, protocol: 'openai', models: [] }) }),
}))
vi.mock('@/stores/memory', () => ({
  useMemoryStore: () => ({
    get embeddingModel() {
      return kb.memoryModel
    },
  }),
}))
vi.mock('@/stores/tools', () => ({
  useToolsStore: () => ({
    rootPaths: ['C:\\Users\\me\\Desktop'],
    resolvePath: (path: string) => path.replace(/^桌面[\\/]/, 'C:\\Users\\me\\Desktop\\'),
  }),
}))
vi.mock('@/utils/documents', () => ({ loadDocument: async (id: string) => kb.attachments.get(id) }))

import { createFakeHost } from '@/agent/__tests__/fake-host'
import { KNOWLEDGE_REMOVE_PERMISSION, knowledgeSkill } from '@/agent/skills/knowledge'
import { knowledgeHost } from '@/host/data'
import { EMBED_BATCH, useKnowledgeStore } from '@/stores/knowledge'

// 技能通过界面中的宿主使用知识库 store
const host = createFakeHost({ knowledge: knowledgeHost })

const file = (name: string, size = 8) => ({ name, arrayBuffer: async () => new ArrayBuffer(size) })

function hit(document: string, location: string, text: string, similarity: number | null): SearchHit {
  return { chunkId: kb.nextId++, documentId: 1, document, location, text, score: 0.03, similarity, keyword: similarity === null ? 2.5 : 0 }
}

function run(name: keyof typeof knowledgeSkill.tools, input: Record<string, unknown>, context: Record<string, unknown> = {}) {
  const options = { toolCallId: 'call', messages: [], experimental_context: { model: {}, visionModel: {}, host, setStatus: () => {}, ...context } } as unknown as ToolExecutionOptions
  return knowledgeSkill.tools[name]!.execute!(input as never, options) as Promise<Record<string, unknown>>
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  Object.assign(kb, {
    documents: [],
    chunks: [],
    chunksPerFile: 3,
    calls: [],
    searches: [],
    hits: [],
    embedded: [],
    embedError: null,
    memoryModel: { providerId: 'openai', modelId: 'text-embedding-3-small' },
    afterLastBatch: null,
    statsHook: null,
  })
  kb.attachments.clear()
})

describe('知识库 store', () => {
  it('没有单独设置时用长期记忆的向量模型，单独设置后用自己的', () => {
    const store = useKnowledgeStore()
    expect(store.resolveEmbedding()?.id).toBe('text-embedding-3-small')
    store.embeddingModel = { providerId: 'local', modelId: 'bge-m3' }
    expect(store.resolveEmbedding()?.id).toBe('bge-m3')
    store.embeddingModel = null
    kb.memoryModel = null
    expect(store.resolveEmbedding()).toBeNull()
  })

  it(`加入文件后在后台每批 ${EMBED_BATCH} 段生成向量，生成时带上文档名`, async () => {
    kb.chunksPerFile = 40
    const store = useKnowledgeStore()
    const [outcome] = await store.addFiles([file('员工手册.pdf', 12)])
    expect(outcome).toMatchObject({ duplicate: false, error: null, document: { name: '员工手册.pdf', chunks: 40 } })
    expect(kb.calls[0]).toBe('addFile 员工手册.pdf 12 text-embedding-3-small')

    expect(await store.waitForIndexing(5000)).toBe(true)
    expect(kb.embedded.map((call) => call.values.length)).toEqual([EMBED_BATCH, 40 - EMBED_BATCH])
    expect(kb.embedded[0]!.values[0]).toBe('《员工手册.pdf》\n员工手册.pdf 第 1 段')
    expect(store.stats).toMatchObject({ documents: 1, chunks: 40, embedded: 40 })
    expect(store.indexing).toBeNull()
    expect(store.lastError).toBe('')
  })

  it('一轮生成快结束时又加入了文档，也会为新文档生成向量', async () => {
    const store = useKnowledgeStore()
    let second: Promise<AddOutcome[]> | undefined
    // 第一个文档的片段都生成完、这一轮还没结束时，加入第二个文档
    kb.afterLastBatch = async () => {
      second = store.addFiles([file('二.pdf')])
      await second
    }
    await store.addFiles([file('一.pdf')])
    await store.waitForIndexing(5000)
    expect(second).toBeDefined()
    expect(store.stats).toMatchObject({ chunks: 6, embedded: 6 })
  })

  it('已经在知识库中的文件不重复加入，也不重新生成向量', async () => {
    const store = useKnowledgeStore()
    await store.addFiles([file('员工手册.pdf')])
    await store.waitForIndexing(5000)
    const calls = kb.embedded.length
    const [outcome] = await store.addFiles([file('员工手册.pdf')])
    expect(outcome?.duplicate).toBe(true)
    await store.waitForIndexing(5000)
    expect(kb.embedded).toHaveLength(calls)
  })

  it('换了向量模型后为已有的片段生成新模型的向量', async () => {
    const store = useKnowledgeStore()
    await store.addFiles([file('员工手册.pdf')])
    await store.waitForIndexing(5000)
    store.embeddingModel = { providerId: 'local', modelId: 'bge-m3' }
    await vi.waitFor(() => expect(kb.embedded.some((call) => call.model === 'bge-m3')).toBe(true))
    await store.waitForIndexing(5000)
    expect(store.stats).toMatchObject({ chunks: 3, embedded: 3 })
    expect(kb.chunks.every((chunk) => chunk.vectors['bge-m3'] && chunk.vectors['text-embedding-3-small'])).toBe(true)
  })

  it('生成向量失败时记下错误，片段仍然可以按关键词检索', async () => {
    kb.embedError = '额度不足'
    const store = useKnowledgeStore()
    await store.addFiles([file('员工手册.pdf')])
    await store.waitForIndexing(5000)
    expect(store.lastError).toContain('额度不足')
    expect(store.stats).toMatchObject({ chunks: 3, embedded: 0 })
  })

  it('检索时带上查询的向量与模型', async () => {
    const store = useKnowledgeStore()
    await store.addFiles([file('员工手册.pdf')])
    await store.waitForIndexing(5000)
    const result = await store.search('报销流程', { limit: 3, documentIds: [1] })
    expect(result.keywordOnly).toBeUndefined()
    expect(kb.searches[0]).toEqual({ query: '报销流程', embedding: [4, 1], embeddingModel: 'text-embedding-3-small', limit: 3, documentIds: [1] })
  })

  it('没有向量模型、生成查询向量失败或片段还没有向量时只按关键词检索', async () => {
    kb.memoryModel = null
    const store = useKnowledgeStore()
    expect((await store.search('报销')).keywordOnly).toContain('没有配置 Embedding 模型')
    expect(kb.searches[0]).not.toHaveProperty('embedding')

    kb.memoryModel = { providerId: 'openai', modelId: 'text-embedding-3-small' }
    kb.embedError = '网络错误'
    expect((await store.search('报销')).keywordOnly).toContain('生成查询向量失败，只按关键词检索：网络错误')
    expect(kb.searches[1]).not.toHaveProperty('embedding')

    // 片段还没有向量：查询向量照常带上，但提示只能按关键词检索
    kb.memoryModel = null
    await store.addFiles([file('员工手册.pdf')])
    kb.memoryModel = { providerId: 'openai', modelId: 'text-embedding-3-small' }
    kb.embedError = null
    await store.refresh()
    expect((await store.search('报销')).keywordOnly).toBe('文档还没有生成向量，只按关键词检索')
  })
})

describe('知识库技能', () => {
  it('技能描述中列出知识库中的文档，供意图识别判断', async () => {
    expect(knowledgeSkill.description).not.toContain('目前有')
    expect(knowledgeSkill.describe!(host)).not.toContain('目前有')
    const store = useKnowledgeStore()
    await store.addFiles([file('员工手册.pdf'), file('项目计划.docx')])
    expect(knowledgeSkill.describe!(host)).toContain('目前有 2 个文档：《项目计划.docx》《员工手册.pdf》')
  })

  it('知识库为空时说明怎么加入文档', async () => {
    const output = await run('search_knowledge', { query: '报销流程' })
    expect(output).toMatchObject({ found: 0 })
    expect(output.message).toContain('设置 → 知识库')
    expect(kb.searches).toHaveLength(0)
  })

  it('返回片段原文与出处，太长的片段截断，并展示来源卡片', async () => {
    await useKnowledgeStore().addFiles([file('员工手册.pdf')])
    kb.hits = [
      hit('员工手册.pdf', '报销流程 · 第 3 页', `报销需要在 30 天内提交。${'细则'.repeat(700)}`, 0.83123),
      hit('会议纪要.docx', '', '下周三前提交报销单', null),
    ]
    const output = await run('search_knowledge', { query: '报销流程' })
    const results = output.results as { source: string, relevance?: number, text: string }[]
    expect(output.found).toBe(2)
    expect(results[0]).toMatchObject({ source: '[1] 《员工手册.pdf》 报销流程 · 第 3 页', relevance: 0.83 })
    expect(results[0]!.text).toHaveLength(1202)
    expect(results[0]!.text.endsWith('……')).toBe(true)
    expect(results[1]).toEqual({ source: '[2] 《会议纪要.docx》', text: '下周三前提交报销单' })
    expect(output.display).toMatchObject({ title: '知识库：找到 2 段相关内容' })
    expect((output.display as { content: string }).content).toContain('[2] 《会议纪要.docx》\n下周三前提交报销单')
    expect(kb.searches[0]).toMatchObject({ query: '报销流程', limit: 6 })
  })

  it('可以按文档名（一部分）或 id 限定检索范围', async () => {
    await useKnowledgeStore().addFiles([file('员工手册.pdf'), file('项目计划.docx')])
    const manual = kb.documents.find((document) => document.name === '员工手册.pdf')!
    await run('search_knowledge', { query: '年假', documents: ['手册'], limit: 3 })
    expect(kb.searches[0]).toMatchObject({ limit: 3, documentIds: [manual.id] })

    const output = await run('search_knowledge', { query: '年假', documents: ['不存在的文档'] })
    expect(output).toMatchObject({ found: 0, documents: ['项目计划.docx', '员工手册.pdf'] })
    expect(output.message).toContain('知识库中没有找到这些文档：不存在的文档')
    expect(kb.searches).toHaveLength(1)
  })

  it('没有找到时如实说明，并带上只按关键词检索的原因', async () => {
    kb.memoryModel = null
    await useKnowledgeStore().addFiles([file('员工手册.pdf')])
    const output = await run('search_knowledge', { query: '股票期权' })
    expect(output).toEqual({ found: 0, message: '知识库中没有找到相关的内容', note: '没有配置 Embedding 模型，只按关键词检索' })
  })

  it('加入对话中发送的文件与授权文件夹中的文件，并等向量生成完', async () => {
    kb.attachments.set('doc-1', { name: '产品说明书.pdf', data: { arrayBuffer: async () => new ArrayBuffer(20) } })
    const status: string[] = []
    const output = await run('add_to_knowledge', { paths: ['桌面\\方案.docx'], documentIds: ['doc-1', 'doc-gone'] }, { setStatus: (text: string) => status.push(text) })

    expect(kb.calls).toContain('addPaths C:\\Users\\me\\Desktop C:\\Users\\me\\Desktop\\方案.docx')
    expect(kb.calls).toContain('addFile 产品说明书.pdf 20 text-embedding-3-small')
    expect(output.added).toBe(2)
    expect(output.files).toEqual([
      { name: '方案.docx', status: '已加入', chunks: 3 },
      { name: 'doc-gone', error: '找不到文件 doc-gone，它可能已经被删除' },
      { name: '产品说明书.pdf', status: '已加入', chunks: 3 },
    ])
    expect(output).not.toHaveProperty('note')
    expect(status).toEqual(['正在提取文字并切分…', '正在生成向量…'])
    expect(kb.chunks.every((chunk) => chunk.vectors['text-embedding-3-small'])).toBe(true)
    expect(output.display).toMatchObject({ title: '知识库：加入了 2 个文档' })
    expect((output.display as { content: string }).content).toBe('✓ 方案.docx（3 段）\n✗ doc-gone：找不到文件 doc-gone，它可能已经被删除\n✓ 产品说明书.pdf（3 段）')
  })

  it('没有配置向量模型时提醒只能按关键词检索；已有的文档标明已经在知识库中', async () => {
    kb.memoryModel = null
    await useKnowledgeStore().addFiles([file('员工手册.pdf')])
    const output = await run('add_to_knowledge', { paths: ['桌面\\员工手册.pdf', '桌面\\新的.pdf'] })
    expect(output.files).toEqual([{ name: '员工手册.pdf', status: '知识库中已经有这个文档' }, { name: '新的.pdf', status: '已加入', chunks: 3 }])
    expect(output.note).toContain('没有配置 Embedding 模型')
  })

  it('列出文档：类型、大小、片段数与向量进度', async () => {
    kb.memoryModel = null
    await useKnowledgeStore().addFiles([file('员工手册.pdf')])
    const output = await run('list_knowledge', {})
    expect(output.count).toBe(1)
    expect((output.documents as unknown[])[0]).toMatchObject({ name: '员工手册.pdf', type: 'PDF', size: '2.0 KB', chunks: 3, vectors: '0/3' })
  })

  it('移除文档前请求确认：拒绝时不移除，同意后移除', async () => {
    await useKnowledgeStore().addFiles([file('旧版合同.pdf'), file('员工手册.pdf')])
    const requests: PermissionRequest[] = []
    const denied = await run('remove_from_knowledge', { documents: ['旧版'], reason: '已经有新版了' }, {
      requestPermission: async (request: PermissionRequest) => {
        requests.push(request)
        return false
      },
    })
    expect(denied).toEqual({ removed: 0, message: '用户没有同意移除这些文档' })
    expect(kb.calls.some((call) => call.startsWith('remove'))).toBe(false)
    expect(requests[0]).toMatchObject({ kind: KNOWLEDGE_REMOVE_PERMISSION, title: '从知识库中移除 1 个文档', reason: '已经有新版了', allowAlways: false })
    expect(requests[0]!.target).toBe('· 旧版合同.pdf（3 段）')

    const removed = await run('remove_from_knowledge', { documents: ['旧版'], reason: '已经有新版了' }, { requestPermission: async () => true })
    expect(removed).toEqual({ removed: 1, documents: ['旧版合同.pdf'] })
    expect(useKnowledgeStore().documents.map((document) => document.name)).toEqual(['员工手册.pdf'])
  })

  it('要移除的文档不存在时报错', async () => {
    await expect(run('remove_from_knowledge', { documents: ['不存在'], reason: '清理' })).rejects.toThrow('知识库中没有找到这些文档：不存在')
  })
})
