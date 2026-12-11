import { describe, expect, it } from 'vitest'
import { connectionKey, describeEndpoint, formatMcpServers, mcpPermissionKind, parseMcpServers, transportKind } from '@/mcp/config'

describe('解析 MCP 服务器的配置', () => {
  it('接受 Claude Desktop 等应用的写法，也接受 VS Code 的 servers 与直接写服务器', () => {
    const servers = { fs: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:/资料'] } }
    expect(parseMcpServers(JSON.stringify({ mcpServers: servers }))).toEqual(servers)
    expect(parseMcpServers(JSON.stringify({ servers }))).toEqual(servers)
    expect(parseMcpServers(JSON.stringify(servers))).toEqual(servers)
    expect(parseMcpServers('  ')).toEqual({})
  })

  it('远程服务器：地址与请求头；环境变量、请求头中的数字换成文字；其他应用特有的字段原样保留', () => {
    const parsed = parseMcpServers(JSON.stringify({
      mcpServers: {
        remote: { url: ' https://example.com/mcp ', headers: { Authorization: 'Bearer x' }, type: 'http', autoApprove: ['search'] },
        local: { command: ' uvx ', args: ['server', 8080], env: { PORT: 8080, DEBUG: true } },
      },
    }))
    expect(parsed).toEqual({
      remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' }, type: 'http', autoApprove: ['search'] },
      local: { command: 'uvx', args: ['server', '8080'], env: { PORT: '8080', DEBUG: 'true' } },
    })
  })

  it('格式不对时说明哪里有问题', () => {
    expect(() => parseMcpServers('{ "mcpServers": ')).toThrow('不是有效的 JSON')
    expect(() => parseMcpServers('[]')).toThrow('配置应该是一个对象')
    expect(() => parseMcpServers('{ "command": "npx" }')).toThrow('缺少服务器的名称')
    expect(() => parseMcpServers('{ "a": {} }')).toThrow('「a」需要 command（本机运行的服务器）或 url（远程服务器）')
    expect(() => parseMcpServers('{ "a": { "type": "stdio" } }')).toThrow('「a」需要 command')
    expect(() => parseMcpServers('{ "a": { "url": "ftp://example.com" } }')).toThrow('应该以 http:// 或 https:// 开头')
    expect(() => parseMcpServers('{ "a": { "url": "not a url" } }')).toThrow('不是有效的网址')
    expect(() => parseMcpServers('{ "a": { "command": "npx", "args": "-y x" } }')).toThrow('args 应该是一个列表')
    expect(() => parseMcpServers('{ "a": { "command": "npx", "env": { "K": {} } } }')).toThrow('env 中的「K」应该是文字')
    expect(() => parseMcpServers('{ "a": { "command": "npx", "type": "ws" } }')).toThrow('type 只能是')
    expect(() => parseMcpServers('{ "a": { "command": "npx", "disabled": "yes" } }')).toThrow('disabled 应该是 true 或 false')
    expect(() => parseMcpServers('{ " ": { "command": "npx" } }')).toThrow('名称不能为空')
    expect(() => parseMcpServers('{ "a": { "command": "npx" }, " a ": { "command": "uvx" } }')).toThrow('名称重复：a')
    expect(() => parseMcpServers(JSON.stringify({ ['x'.repeat(65)]: { command: 'npx' } }))).toThrow('名称太长')
  })

  it('工具的筛选、主动交互与 roots：工具名去重；格式不对时报错', () => {
    expect(parseMcpServers(JSON.stringify({ a: { command: 'npx', disabledTools: ['x', 'x', 'y'], proactiveTools: ['z'], roots: false } }))).toEqual({
      a: { command: 'npx', disabledTools: ['x', 'y'], proactiveTools: ['z'], roots: false },
    })
    expect(() => parseMcpServers('{ "a": { "command": "npx", "disabledTools": "x" } }')).toThrow('disabledTools 应该是工具名的列表')
    expect(() => parseMcpServers('{ "a": { "command": "npx", "proactiveTools": [1] } }')).toThrow('proactiveTools 应该是工具名的列表')
    expect(() => parseMcpServers('{ "a": { "command": "npx", "roots": "no" } }')).toThrow('roots 应该是 true 或 false')
  })

  it('改了说明、工具的筛选不用重新连接；改了命令、roots、停用要', () => {
    const base = { command: 'npx', args: ['-y', 'x'] }
    expect(connectionKey({ ...base, description: '说明', disabledTools: ['a'], proactiveTools: ['b'] })).toBe(connectionKey(base))
    expect(connectionKey({ ...base, roots: false })).not.toBe(connectionKey(base))
    expect(connectionKey({ ...base, disabled: true })).not.toBe(connectionKey(base))
    expect(connectionKey({ ...base, args: ['-y', 'y'] })).not.toBe(connectionKey(base))
  })

  it('保存后再编辑：写成 mcpServers 的形式，解析后不变', () => {
    const servers = { a: { command: 'npx', args: ['-y', 'x'], disabled: true, description: '说明' }, b: { url: 'https://example.com/sse', type: 'sse' as const } }
    const text = formatMcpServers(servers)
    expect(JSON.parse(text)).toEqual({ mcpServers: servers })
    expect(parseMcpServers(text)).toEqual(servers)
  })
})

describe('连接方式与显示', () => {
  it('按 type、command、url 判断连接方式', () => {
    expect(transportKind({ command: 'npx' })).toBe('stdio')
    expect(transportKind({ url: 'https://example.com/mcp' })).toBe('http')
    expect(transportKind({ url: 'https://example.com/mcp', type: 'streamable-http' })).toBe('http')
    expect(transportKind({ url: 'https://example.com/sse', type: 'sse' })).toBe('sse')
  })

  it('显示命令行或地址；授权类型按服务器与工具区分', () => {
    expect(describeEndpoint({ command: 'npx', args: ['-y', 'server'] })).toBe('npx -y server')
    expect(describeEndpoint({ url: 'https://example.com/mcp' })).toBe('https://example.com/mcp')
    expect(mcpPermissionKind('GitHub', 'create_issue')).toBe('mcp:GitHub:create_issue')
  })
})
