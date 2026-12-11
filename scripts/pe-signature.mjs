// Windows 可执行文件（PE）的数字签名（Authenticode）：打包 Agent 进程时，去掉复制来的 node.exe 上 Node.js 官方的签名。
//
// 签名保存在文件末尾的证书表中，可选头的数据目录第 5 项（IMAGE_DIRECTORY_ENTRY_SECURITY）记录它的位置（文件偏移）与大小。
// 不先去掉的话：postject 注入 SEA 数据块时会重排节，证书表被丢掉了，目录项却还指着原来的位置（那里已经是别的节的数据），
// 这样的文件 signtool 不能签名（报 0x800700C1，不是有效的 Win32 程序），配置了签名证书时 Tauri 打包会失败。
//
// 文件改动后要重新计算可选头中的校验和（Windows 加载普通程序时不检查它，但签名工具与部分安全软件会看）。

const MZ = 0x5A4D
const PE_SIGNATURE = 0x00004550
const PE32 = 0x10B
const PE32_PLUS = 0x20B
/** 数据目录中证书表的序号 */
const SECURITY_DIRECTORY = 4

/**
 * PE 头中用到的位置：校验和，以及证书表的目录项（没有这一项时为 null）
 * @param {Buffer} buffer
 */
function layout(buffer) {
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== MZ) throw new Error('不是 Windows 可执行文件：缺少 MZ 头')
  const pe = buffer.readUInt32LE(0x3C)
  const optional = pe + 24
  if (optional + 2 > buffer.length || buffer.readUInt32LE(pe) !== PE_SIGNATURE) throw new Error('不是 Windows 可执行文件：缺少 PE 头')
  const magic = buffer.readUInt16LE(optional)
  if (magic !== PE32 && magic !== PE32_PLUS) throw new Error(`不认识的可选头格式：0x${magic.toString(16)}`)
  const plus = magic === PE32_PLUS
  const directories = optional + (plus ? 112 : 96)
  if (directories > buffer.length) throw new Error('PE 头不完整')
  const count = buffer.readUInt32LE(optional + (plus ? 108 : 92))
  const security = directories + SECURITY_DIRECTORY * 8
  const checksum = optional + 64
  // 校验和按 16 位累加，字段的位置必须对齐（实际的文件都是）
  if (checksum % 2) throw new Error('PE 头的位置没有对齐')
  return { checksum, security: count > SECURITY_DIRECTORY && security + 8 <= buffer.length ? security : null }
}

/**
 * 证书表的位置与大小；没有签名时返回 null
 * @param {Buffer} buffer
 * @returns {{ offset: number, size: number } | null}
 */
export function signatureRange(buffer) {
  const { security } = layout(buffer)
  if (security === null) return null
  const offset = buffer.readUInt32LE(security)
  const size = buffer.readUInt32LE(security + 4)
  return offset || size ? { offset, size } : null
}

/**
 * PE 校验和（与 Windows 的 CheckSumMappedFile 相同）：按 16 位小端累加（进位折回），跳过校验和字段本身，再加上文件长度
 * @param {Buffer} buffer
 */
export function computeChecksum(buffer) {
  const { checksum } = layout(buffer)
  const { length } = buffer
  let sum = 0
  for (let i = 0; i + 1 < length; i += 2) {
    if (i === checksum || i === checksum + 2) continue
    sum += buffer[i] | (buffer[i + 1] << 8)
    sum = (sum & 0xFFFF) + (sum >>> 16)
  }
  if (length % 2) {
    sum += buffer[length - 1]
    sum = (sum & 0xFFFF) + (sum >>> 16)
  }
  return (((sum & 0xFFFF) + (sum >>> 16)) + length) >>> 0
}

/**
 * 重新计算并写入校验和（直接修改 buffer）
 * @param {Buffer} buffer
 */
export function updateChecksum(buffer) {
  buffer.writeUInt32LE(computeChecksum(buffer), layout(buffer).checksum)
  return buffer
}

/**
 * 去掉签名，返回新的文件内容（没有签名时原样返回）。证书表在文件末尾时（正常签名的文件都是这样）一并截掉；
 * 目录项指向别处时（如 postject 处理过的文件）只清空目录项，那里的数据不动
 * @param {Buffer} buffer
 */
export function removeSignature(buffer) {
  const range = signatureRange(buffer)
  if (!range) return buffer
  const security = /** @type {number} */ (layout(buffer).security)
  const end = range.offset + range.size
  // 证书表在 PE 头之后，按 8 字节对齐，后面最多是补齐用的 0
  const atEnd = range.offset >= security + 8 && end <= buffer.length && buffer.length - end < 8 && buffer.subarray(end).every((byte) => byte === 0)
  const result = Buffer.from(atEnd ? buffer.subarray(0, range.offset) : buffer)
  result.fill(0, security, security + 8)
  return updateChecksum(result)
}
