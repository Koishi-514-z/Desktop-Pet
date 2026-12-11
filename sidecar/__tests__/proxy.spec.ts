// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { hasEnvProxy, parseRegQuery, parseWindowsProxy } from '../proxy'

describe('Windows 的系统代理设置', () => {
  it('解析 reg query 的输出', () => {
    const output = [
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    localhost;127.*;*.lan;<local>',
      '',
    ].join('\r\n')
    expect(parseRegQuery(output)).toEqual({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7890', ProxyOverride: 'localhost;127.*;*.lan;<local>' })
  })

  it('所有协议共用一个代理；不走代理的主机换成 undici 认识的写法，本机地址总是直连', () => {
    expect(parseWindowsProxy({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7890', ProxyOverride: 'localhost;127.*;*.lan;intranet.example.com;<local>' })).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      noProxy: 'localhost,127.0.0.1,::1,.lan,intranet.example.com',
    })
  })

  it('按协议分别设置的代理；只设置了 http 时 https 也用它', () => {
    expect(parseWindowsProxy({ ProxyEnable: '0x1', ProxyServer: 'http=proxy:8080;https=secure:8443;socks=socks:1080' })).toMatchObject({
      httpProxy: 'http://proxy:8080',
      httpsProxy: 'http://secure:8443',
    })
    expect(parseWindowsProxy({ ProxyEnable: '0x1', ProxyServer: 'http=proxy:8080' })).toMatchObject({
      httpProxy: 'http://proxy:8080',
      httpsProxy: 'http://proxy:8080',
    })
  })

  it('没有开启代理、只有 SOCKS 代理或没有填地址时不使用代理', () => {
    expect(parseWindowsProxy({ ProxyEnable: '0x0', ProxyServer: '127.0.0.1:7890' })).toBeNull()
    expect(parseWindowsProxy({ ProxyEnable: '0x1', ProxyServer: 'socks=127.0.0.1:1080' })).toBeNull()
    expect(parseWindowsProxy({ ProxyEnable: '0x1' })).toBeNull()
    expect(parseWindowsProxy({})).toBeNull()
  })

  it('代理地址带协议时保留', () => {
    expect(parseWindowsProxy({ ProxyEnable: '1', ProxyServer: 'https://proxy.example.com:443' })).toMatchObject({ httpsProxy: 'https://proxy.example.com:443' })
  })
})

describe('环境变量中的代理', () => {
  it('大小写的写法都认', () => {
    expect(hasEnvProxy({ HTTPS_PROXY: 'http://proxy:8080' })).toBe(true)
    expect(hasEnvProxy({ http_proxy: 'http://proxy:8080' })).toBe(true)
    expect(hasEnvProxy({ NO_PROXY: 'localhost' })).toBe(false)
    expect(hasEnvProxy({ HTTP_PROXY: '' })).toBe(false)
  })
})
