import type { AgentHost, FilesHost } from '@/agent/host'
import type { NamedFolder } from '@/files/types'
import { resolveRootPath } from '@/files/paths'

/** 测试中提供的宿主能力：每个命名空间只需要给出用到的方法 */
export type HostOverrides = { [K in keyof AgentHost]?: Partial<AgentHost[K]> }

/**
 * 测试用的宿主：只有测试提供的方法可以调用，调用其他方法时报错，
 * 这样测试可以看出技能用到了哪些宿主能力，也不需要模拟 store、Tauri 或浏览器 API。
 */
export function createFakeHost(overrides: HostOverrides = {}): AgentHost {
  const namespaces = new Map<string, object>()
  return new Proxy({} as AgentHost, {
    get(_, namespace) {
      if (typeof namespace !== 'string') return undefined
      let proxy = namespaces.get(namespace)
      if (!proxy) {
        const provided = (overrides as Record<string, Record<string, unknown> | undefined>)[namespace] ?? {}
        proxy = new Proxy(provided, {
          get(target, method) {
            if (typeof method !== 'string' || method in target) return target[method as string]
            return () => { throw new Error(`测试没有提供宿主方法 host.${namespace}.${method}`) }
          },
        })
        namespaces.set(namespace, proxy)
      }
      return proxy
    },
  })
}

/** 授权的文件夹：files.roots 与按文件夹名称解析路径（与界面中的宿主一致） */
export function rootsHost(roots: NamedFolder[]): Pick<FilesHost, 'roots' | 'resolvePath'> {
  return { roots: () => roots, resolvePath: (path) => resolveRootPath(roots, path) }
}
