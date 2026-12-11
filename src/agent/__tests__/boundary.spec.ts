// @vitest-environment node
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Agent 与技能只通过宿主（AgentHost）使用外部能力，在独立的 Node.js 进程（sidecar/）中运行。
// 这里沿着运行时的 import 找出 Agent 进程用到的所有模块，检查其中没有引用界面、Tauri 或浏览器 API。
// （类型由 tsconfig.sidecar.json 按 Node.js 环境检查）

const SRC = fileURLToPath(new URL('../..', import.meta.url))
// Agent 进程直接用到的模块（见 sidecar/）：网页搜索与读取网页的公共部分由 sidecar/web.ts 引用
const ENTRIES = ['agent/index.ts', 'agent/skills/index.ts', 'agent/remote/server.ts', 'utils/language-models.ts', 'mcp/config.ts', 'web/reader.ts', 'web/search-api.ts', 'web/article.ts']

/** 不能引用的模块：界面框架、状态管理、Tauri，以及界面一侧的代码 */
const FORBIDDEN_IMPORTS = [
  /^@tauri-apps\//,
  /^pinia$/,
  /^vue$/,
  /^@vueuse\//,
  /^@\/stores\//,
  /^@\/composables\//,
  /^@\/host(\/|$)/,
  /^@\/utils\/db$/,
  /^@\/utils\/http$/,
]

/** 只有浏览器中才有的 API（只列出不会与变量名混淆的写法） */
const BROWSER_APIS = [
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bindexedDB\b/,
  /\b(Offline)?AudioContext\b/,
  /\bdocument\.(createElement|querySelector|getElementById|body)\b/,
  /\bwindow\.(inner|outer|location|addEventListener|devicePixelRatio|matchMedia|__TAURI)/,
  /\bnavigator\./,
  /\bnew Image\(/,
  /\bcreateImageBitmap\b/,
  /\bURL\.createObjectURL\b/,
  /\bDOMParser\b/,
  /\bOffscreenCanvas\b/,
]

/** 模块中运行时的 import（不含 import type、export type 与 ?raw 等资源） */
function runtimeImports(source: string): string[] {
  const specifiers = [
    ...[...source.matchAll(/^\s*(?:import|export)\s+(type\s+)?[^'"]*?\sfrom\s+'([^']+)'/gm)].filter((match) => !match[1]).map((match) => match[2]!),
    ...[...source.matchAll(/^\s*import\s+'([^']+)'/gm)].map((match) => match[1]!),
    ...[...source.matchAll(/\bimport\(\s*'([^']+)'\s*\)/g)].map((match) => match[1]!),
  ]
  return specifiers.filter((specifier) => !specifier.includes('?'))
}

function resolveModule(from: string, specifier: string): string | null {
  const base = specifier.startsWith('@/') ? join(SRC, specifier.slice(2)) : specifier.startsWith('.') ? join(dirname(from), specifier) : null
  if (!base) return null
  for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  throw new Error(`找不到模块 ${specifier}（${relative(SRC, from)}）`)
}

/** 沿着运行时的 import 找出用到的所有模块，以及每个模块是从哪里引入的 */
function collectModules(): Map<string, { source: string, importedBy: string | null, imports: string[] }> {
  const modules = new Map<string, { source: string, importedBy: string | null, imports: string[] }>()
  const queue: [string, string | null][] = ENTRIES.map((entry) => [join(SRC, entry), null])
  while (queue.length) {
    const [file, importedBy] = queue.shift()!
    if (modules.has(file)) continue
    const source = readFileSync(file, 'utf8')
    const imports = runtimeImports(source)
    modules.set(file, { source, importedBy, imports })
    for (const specifier of imports) {
      const resolved = resolveModule(file, specifier)
      if (resolved) queue.push([resolved, file])
    }
  }
  return modules
}

const name = (file: string) => relative(SRC, file).replaceAll('\\', '/')

describe('Agent 的边界', () => {
  const modules = collectModules()

  /** 从入口到这个模块的引用链，便于找到是从哪里引入的 */
  function chain(file: string): string {
    const names = [name(file)]
    for (let current = modules.get(file)?.importedBy; current; current = modules.get(current)?.importedBy) names.unshift(name(current))
    return names.join(' → ')
  }

  it('能找到 Agent 与技能用到的模块', () => {
    expect(modules.size).toBeGreaterThan(ENTRIES.length)
    expect([...modules.keys()].map(name)).toContain('agent/skills/files.ts')
  })

  it('不引用界面、状态管理、Tauri 与界面一侧的宿主', () => {
    const violations = [...modules].flatMap(([file, { imports }]) => imports
      .filter((specifier) => FORBIDDEN_IMPORTS.some((pattern) => pattern.test(specifier)))
      .map((specifier) => `${chain(file)} 引用了 ${specifier}`))
    expect(violations).toEqual([])
  })

  it('不使用只有浏览器中才有的 API', () => {
    const violations = [...modules].flatMap(([file, { source }]) => source.split('\n').flatMap((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return []
      const api = BROWSER_APIS.find((pattern) => pattern.test(line))
      return api ? [`${chain(file)}:${index + 1} ${line.trim()}`] : []
    }))
    expect(violations).toEqual([])
  })
})
