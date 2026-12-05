/**
 * 逐个执行：上一个任务结束（无论成败）后才开始下一个，用于一次只能处理一个请求的本地服务。
 * 轮到时已经取消的任务不再执行
 */
export function createSerialRunner() {
  let lastTask: Promise<unknown> = Promise.resolve()

  return function run<T>(task: () => Promise<T>, abortSignal?: AbortSignal): Promise<T> {
    const result = lastTask.then(() => {
      abortSignal?.throwIfAborted()
      return task()
    })
    lastTask = result.catch(() => {})
    return result
  }
}
