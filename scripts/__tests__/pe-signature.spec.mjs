// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { computeChecksum, removeSignature, signatureRange, updateChecksum } from '../pe-signature.mjs'

// 去掉 Windows 可执行文件的签名（打包 Agent 进程时用，见 build-sidecar.mjs）

const PE_OFFSET = 0x80
const OPTIONAL = PE_OFFSET + 24

/**
 * 最小的 PE 文件：只有 DOS 头、PE 头与可选头（没有节），可以在末尾带一个证书表
 * @param {{ plus?: boolean, certificate?: Buffer, padding?: number }} options
 */
function fakePe({ plus = true, certificate, padding = 0 } = {}) {
  const headerSize = 0x200
  const buffer = Buffer.alloc(headerSize + (certificate ? certificate.length + padding : 0))
  buffer.writeUInt16LE(0x5A4D, 0)
  buffer.writeUInt32LE(PE_OFFSET, 0x3C)
  buffer.writeUInt32LE(0x00004550, PE_OFFSET)
  buffer.writeUInt16LE(plus ? 0x8664 : 0x14C, PE_OFFSET + 4)
  buffer.writeUInt16LE(plus ? 240 : 224, PE_OFFSET + 20)
  buffer.writeUInt16LE(plus ? 0x20B : 0x10B, OPTIONAL)
  buffer.writeUInt32LE(16, OPTIONAL + (plus ? 108 : 92))
  // 一些内容，让校验和不只是文件长度
  buffer.write('some code', 0x150)
  if (certificate) {
    certificate.copy(buffer, headerSize)
    const security = OPTIONAL + (plus ? 112 : 96) + 4 * 8
    buffer.writeUInt32LE(headerSize, security)
    buffer.writeUInt32LE(certificate.length + padding, security + 4)
  }
  return updateChecksum(buffer)
}

/** WIN_CERTIFICATE：长度、版本 0x0200、类型 PKCS#7，后面是签名数据 */
function certificate(size = 24) {
  const buffer = Buffer.alloc(size, 0xAB)
  buffer.writeUInt32LE(size, 0)
  buffer.writeUInt16LE(0x0200, 4)
  buffer.writeUInt16LE(0x0002, 6)
  return buffer
}

const storedChecksum = (buffer) => buffer.readUInt32LE(OPTIONAL + 64)

describe('去掉 Windows 可执行文件的签名', () => {
  it('证书表在文件末尾：截掉证书表，清空目录项，重新计算校验和', () => {
    for (const plus of [true, false]) {
      const signed = fakePe({ plus, certificate: certificate() })
      expect(signatureRange(signed)).toEqual({ offset: 0x200, size: 24 })

      const stripped = removeSignature(signed)
      expect(stripped.length).toBe(0x200)
      expect(signatureRange(stripped)).toBeNull()
      expect(storedChecksum(stripped)).toBe(computeChecksum(stripped))
      // 原来的内容不变
      expect(signatureRange(signed)).not.toBeNull()
    }
  })

  it('证书表后面补齐用的 0 一并截掉', () => {
    const signed = fakePe({ certificate: certificate(20), padding: 4 })
    expect(removeSignature(signed).length).toBe(0x200)
  })

  it('目录项指向文件中间（postject 处理过的文件）：只清空目录项，内容不动', () => {
    const signed = fakePe({ certificate: certificate() })
    const appended = Buffer.concat([signed, Buffer.from('injected section data')])
    updateChecksum(appended)

    const stripped = removeSignature(appended)
    expect(stripped.length).toBe(appended.length)
    expect(signatureRange(stripped)).toBeNull()
    expect(stripped.subarray(0x200, 0x200 + 24)).toEqual(certificate())
    expect(storedChecksum(stripped)).toBe(computeChecksum(stripped))
  })

  it('没有签名时原样返回；不是可执行文件时报错', () => {
    const unsigned = fakePe()
    expect(removeSignature(unsigned)).toBe(unsigned)
    expect(() => removeSignature(Buffer.from('#!/usr/bin/env node\n'))).toThrow('缺少 MZ 头')
  })

  it('校验和：奇数长度的文件，最后一个字节也算进去', () => {
    const buffer = Buffer.concat([fakePe(), Buffer.from([0x7F])])
    const even = computeChecksum(buffer.subarray(0, buffer.length - 1))
    expect(computeChecksum(buffer)).toBe(even + 0x7F + 1)
  })

  it.runIf(process.platform === 'win32')('真实的 node.exe：算出的校验和与文件中的相同；去掉签名后没有证书表', () => {
    const node = readFileSync(process.execPath)
    const range = signatureRange(node)
    expect(range).not.toBeNull()
    const pe = node.readUInt32LE(0x3C)
    expect(computeChecksum(node)).toBe(node.readUInt32LE(pe + 24 + 64))

    const stripped = removeSignature(node)
    expect(stripped.length).toBe(range.offset)
    expect(signatureRange(stripped)).toBeNull()
  }, 30_000)
})
