// 深度研究的类型：不引用 IndexedDB，Agent 进程中也可以使用

export interface StoredReport {
  id: string
  title: string
  topic: string
  markdown: string
  createdAt: number
}
