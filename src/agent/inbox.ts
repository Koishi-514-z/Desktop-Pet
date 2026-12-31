import type { UserInput, UserInputQueue } from '@/agent/types'

/**
 * 执行中用户补充的消息（参考 OpenCode 的 inbox）：界面放进来，工具执行阶段在下一次调用模型前取走，
 * 追加到消息的末尾（如「等等，别放桌面，放到下载里」），模型照着调整接下来的做法。
 *
 * Agent 在 Agent 进程中运行时，界面这边的收件箱只是转发（见 forwardTo 与 host/remote.ts），
 * Agent 进程那边每次运行有自己的收件箱（见 remote/runs.ts）
 */
export class UserInbox implements UserInputQueue {
  private items: UserInput[] = []
  private forward: ((input: UserInput) => void) | null = null

  get size() {
    return this.items.length
  }

  push(input: UserInput) {
    if (this.forward) this.forward(input)
    else this.items.push(input)
  }

  take(): UserInput[] {
    return this.items.splice(0)
  }

  /** 之后放进来的都转发出去（已经在里面的先转发）；返回停止转发的函数 */
  forwardTo(send: (input: UserInput) => void): () => void {
    for (const input of this.take()) send(input)
    this.forward = send
    return () => {
      if (this.forward === send) this.forward = null
    }
  }
}
