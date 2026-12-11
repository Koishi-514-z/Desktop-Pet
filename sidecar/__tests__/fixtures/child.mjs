// sidecar/process.ts 测试用的子进程。用法：node child.mjs <模式> [参数…]
// - echo：把标准输入逐行加上前缀写回标准输出，标准输入关闭后退出；启动时在错误输出写一行 UTF-8、一行 GBK
// - args：把参数（JSON）写到标准输出后退出
// - stubborn：忽略标准输入关闭，一直运行；再启动一个同样一直运行的孙进程，把两者的 pid 写到标准输出
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const [mode, ...rest] = process.argv.slice(2)

if (mode === 'args') {
  process.stdout.write(`${JSON.stringify(rest)}\n`)
}
else if (mode === 'echo') {
  process.stderr.write('启动了\n')
  // 「错误」的 GBK 编码
  process.stderr.write(Buffer.from([0xB4, 0xED, 0xCE, 0xF3, 0x0A]))
  let pending = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    pending += chunk
    let index
    while ((index = pending.indexOf('\n')) !== -1) {
      process.stdout.write(`echo: ${pending.slice(0, index)}\n`)
      pending = pending.slice(index + 1)
    }
  })
  process.stdin.on('end', () => process.exit(0))
}
else if (mode === 'stubborn') {
  const grandchild = spawn(process.execPath, [fileURLToPath(import.meta.url), 'stubborn-leaf'], { stdio: 'ignore' })
  process.stdout.write(`${JSON.stringify({ pid: process.pid, grandchild: grandchild.pid })}\n`)
  process.stdin.resume()
  setInterval(() => {}, 1_000)
}
else if (mode === 'stubborn-leaf') {
  setInterval(() => {}, 1_000)
}
