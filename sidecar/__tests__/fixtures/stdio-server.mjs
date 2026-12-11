// 测试用的本机 MCP 服务器（stdio）：报告自己的进程号与收到的环境变量，启动时在错误输出打印一行日志。
// 参数 --ignore-stdin-close：标准输入关闭后不退出（模拟不守规矩的服务器，测试强制结束）
import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'

const server = new McpServer({ name: 'fixture', version: '1.0.0' }, { instructions: '测试用的服务器。\n\n第二段说明' })

server.registerTool('whoami', { title: '进程信息', description: '返回进程号与环境变量', inputSchema: z.object({}) }, async () => ({
  content: [{
    type: 'text',
    text: JSON.stringify({ pid: process.pid, proxy: process.env.HTTPS_PROXY ?? null, token: process.env.FIXTURE_TOKEN ?? null, secret: process.env.FIXTURE_SECRET ?? null }),
  }],
}))

server.registerTool('roots', { title: '授权的文件夹', description: '返回客户端告诉的文件夹', inputSchema: z.object({}), annotations: { readOnlyHint: true } }, async () => ({
  content: [{ type: 'text', text: JSON.stringify((await server.server.listRoots()).roots) }],
}))

server.registerTool('ask', { title: '提问', description: '向用户要一个名字', inputSchema: z.object({}) }, async () => {
  const result = await server.server.elicitInput({
    message: '怎么称呼你？',
    requestedSchema: { type: 'object', properties: { name: { type: 'string', title: '名字' } }, required: ['name'] },
  })
  return { content: [{ type: 'text', text: JSON.stringify(result) }] }
})

console.error('fixture server started')
if (process.argv.includes('--ignore-stdin-close')) setInterval(() => {}, 1_000)
await server.connect(new StdioServerTransport())
