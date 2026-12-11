// 把 Agent 进程做成单文件可执行程序（Node.js SEA），供 Tauri 打包时作为 externalBin 带上：
//   1. 用 Vite 打包 sidecar/main.ts → sidecar/dist/agent.cjs
//   2. 生成 SEA 数据块
//   3. 复制当前的 node 可执行文件，注入数据块 → src-tauri/binaries/agent-<目标平台>[.exe]
// Tauri 打包时去掉文件名中的目标平台，放在应用的可执行文件旁边（见 src-tauri/src/sidecar.rs）
//
// 复制来的 node 可执行文件带着 Node.js 官方的签名，注入后就不成立了，注入前先去掉：
// macOS 上用 codesign，注入后再做临时签名（ad-hoc）；Windows 上见 pe-signature.mjs。
// 生成的文件没有签名，Tauri 打包时如果配置了签名证书，会连同应用一起签名（见 README）
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inject } from 'postject'
import { removeSignature, signatureRange, updateChecksum } from './pe-signature.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'sidecar', 'dist')
const binaries = join(root, 'src-tauri', 'binaries')
const isWindows = process.platform === 'win32'
const isMac = process.platform === 'darwin'

// 不经过 shell 运行（路径中可能有空格）
function run(command, args) {
  console.log(`> ${command} ${args.join(' ')}`)
  execFileSync(command, args, { cwd: root, stdio: 'inherit' })
}

/** Rust 的目标平台（与 Tauri 查找 externalBin 时用的相同） */
function targetTriple() {
  const output = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
  const host = /^host: (\S+)$/m.exec(output)?.[1]
  if (!host) throw new Error('无法从 rustc -vV 的输出中读出目标平台')
  return host
}

const vite = join(dirname(createRequire(import.meta.url).resolve('vite/package.json')), 'bin', 'vite.js')
run(process.execPath, [vite, 'build', '--config', 'vite.sidecar.config.ts'])

const blob = join(dist, 'agent.blob')
const seaConfig = join(dist, 'sea-config.json')
writeFileSync(seaConfig, JSON.stringify({
  main: join(dist, 'agent.cjs'),
  output: blob,
  disableExperimentalSEAWarning: true,
  useCodeCache: true,
}, null, 2))
run(process.execPath, ['--experimental-sea-config', seaConfig])

mkdirSync(binaries, { recursive: true })
const target = join(binaries, `agent-${targetTriple()}${isWindows ? '.exe' : ''}`)
rmSync(target, { force: true })
if (isWindows) writeFileSync(target, removeSignature(readFileSync(process.execPath)))
else copyFileSync(process.execPath, target)
if (isMac) run('codesign', ['--remove-signature', target])

console.log(`> postject ${target}`)
await inject(target, 'NODE_SEA_BLOB', readFileSync(blob), {
  sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ...(isMac ? { machoSegmentName: 'NODE_SEA' } : {}),
})
if (isMac) run('codesign', ['--sign', '-', target])
if (isWindows) {
  // postject 重排了节：确认没有留下签名的目录项，重新计算校验和
  const output = readFileSync(target)
  if (signatureRange(output)) throw new Error(`${target} 中还有签名的目录项，这样的文件不能签名`)
  writeFileSync(target, updateChecksum(output))
}

console.log(`Agent 进程已生成：${target}`)
