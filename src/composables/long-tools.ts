import type { AgentEvent, Skill } from '@/agent/types'

/** 要运行很久的工具（见 Skill.longTools）执行多久还没有结束时，把任务转到后台 */
export const LONG_TOOL_DELAY = 3000

/**
 * 留意任务有没有在执行要运行很久的工具（如深度研究）：执行了一会儿还没有结束时调用 onLong。
 * 不在工具一开始就调用：参数有误、没有配置搜索服务等情况马上就会失败，直接回复失败的原因更自然。
 * 工具正在等用户授权或回答时不算在内，用户要先处理卡片，处理完再重新计时
 */
export function createLongToolWatch(skills: readonly Skill[], onLong: () => void) {
  const longTools = new Set(skills.flatMap((skill) => skill.longTools ?? []))
  const running = new Set<string>()
  let waiting = 0
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function update() {
    clearTimeout(timer)
    if (!stopped && running.size && !waiting) timer = setTimeout(onLong, LONG_TOOL_DELAY)
  }

  return {
    onEvent(event: AgentEvent) {
      if (event.type === 'tool-call' && longTools.has(event.toolName)) running.add(event.toolCallId)
      else if (event.type !== 'tool-result' || !running.delete(event.toolCallId)) return
      update()
    },
    /** 等用户回应期间不计时 */
    async pauseDuring<T>(reply: Promise<T>): Promise<T> {
      waiting++
      update()
      try {
        return await reply
      }
      finally {
        waiting--
        update()
      }
    },
    stop() {
      stopped = true
      update()
    },
  }
}
