import type { AgentHost } from '@/agent/host'
import type { HostState } from '@/agent/remote/protocol'
import { resolveRootPath } from '@/files/paths'

/** 一个命名空间中的同步方法（读取宿主的状态，或者不需要结果的记录、显示） */
type SyncMethods<T> = { [K in keyof T as T[K] extends (...args: never[]) => Promise<unknown> ? never : K]: T[K] }

/** 宿主的全部同步方法：在 Agent 进程中直接实现。宿主新增了同步方法时这里会报类型错误，提醒在这里处理 */
type SyncHost = { [N in keyof AgentHost]: SyncMethods<AgentHost[N]> }

/** 在 Agent 进程中直接实现的宿主方法（如网页搜索）：按命名空间提供其中的一部分，其余的照常转发给界面 */
export type LocalHost = { [N in keyof AgentHost]?: Partial<AgentHost[N]> }

export interface RemoteHostChannel {
  /** 调用宿主的异步方法 */
  call: (namespace: string, method: string, args: unknown[]) => Promise<unknown>
  /** 调用宿主不需要结果的方法（不等待） */
  notify: (namespace: string, method: string, args: unknown[]) => void
}

/**
 * Agent 进程中的宿主：异步方法转发给界面；同步方法读取运行开始时界面读取的状态（见 HostState），
 * 不需要结果的记录、显示以事件发给界面。路径按授权的文件夹在这里解析，不需要跨进程。
 * local 中的方法在 Agent 进程中直接实现，优先使用（界面断开时也能用）。
 */
export function createRemoteHost(state: HostState, channel: RemoteHostChannel, local: LocalHost = {}): AgentHost {
  const notify = (namespace: keyof AgentHost, method: string) => (...args: unknown[]) => channel.notify(namespace, method, args)
  const sync: SyncHost = {
    files: {
      roots: () => state.files.roots,
      resolvePath: (path) => resolveRootPath(state.files.roots, path),
      recordMoves: notify('files', 'recordMoves'),
      recordWrite: notify('files', 'recordWrite'),
      recordChange: notify('files', 'recordChange'),
    },
    scripts: {
      runtimes: () => state.scripts.runtimes,
      record: notify('scripts', 'record'),
    },
    office: { support: () => state.office.support },
    documents: {},
    images: {},
    audio: {},
    screen: {},
    guide: {
      show: notify('guide', 'show'),
      dismiss: notify('guide', 'dismiss'),
    },
    apps: {},
    diagnostics: {},
    web: { canSearch: () => state.web.canSearch },
    research: {},
    tasks: {},
    schedules: {},
    memory: {},
    knowledge: {
      documents: () => state.knowledge.documents,
      canEmbed: () => state.knowledge.canEmbed,
    },
    background: { tasks: () => state.background.tasks },
  }

  const namespaces = new Map<string, object>()
  return new Proxy({} as AgentHost, {
    get(_, namespace) {
      if (typeof namespace !== 'string' || !Object.hasOwn(sync, namespace)) return undefined
      let proxy = namespaces.get(namespace)
      if (!proxy) {
        const implemented = { ...sync[namespace as keyof AgentHost], ...local[namespace as keyof AgentHost] } as Record<string, unknown>
        proxy = new Proxy(implemented, {
          get(target, method) {
            // then：避免被当成 Promise
            if (typeof method !== 'string' || method === 'then') return undefined
            if (Object.hasOwn(target, method)) return target[method]
            return (...args: unknown[]) => channel.call(namespace, method, args)
          },
        })
        namespaces.set(namespace, proxy)
      }
      return proxy
    },
  })
}
