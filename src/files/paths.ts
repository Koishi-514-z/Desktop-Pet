import type { NamedFolder } from '@/files/types'

/**
 * 把用户或 LLM 给出的路径解析为完整路径：
 * 支持以授权文件夹的名称开头（如「下载」「下载/发票」），其余原样返回（由 Rust 端校验）
 */
export function resolveRootPath(roots: readonly NamedFolder[], path: string): string {
  const trimmed = path.trim().replace(/^["'「]|["'」]$/g, '')
  for (const root of roots) {
    if (trimmed === root.name) return root.path
    for (const separator of ['/', '\\']) {
      const prefix = `${root.name}${separator}`
      if (trimmed.startsWith(prefix)) return `${root.path}${root.path.includes('\\') ? '\\' : '/'}${trimmed.slice(prefix.length)}`
    }
  }
  return trimmed
}
