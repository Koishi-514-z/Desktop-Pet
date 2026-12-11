import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'

// Agent 进程（sidecar/main.ts）打包成一个 CommonJS 文件：开发时由 node 直接运行，
// 发布时再做成单文件可执行程序（Node.js SEA，见 scripts/build-sidecar.mjs），SEA 只能运行一个 CommonJS 脚本。
// 依赖全部打进去；ws 的两个可选的原生加速模块没有安装，留作外部引用（ws 加载失败时会用 JS 实现）
const OPTIONAL_NATIVE = ['bufferutil', 'utf-8-validate']

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  publicDir: false,
  define: {
    // 连接 MCP 服务器时报告的客户端版本
    __APP_VERSION__: JSON.stringify(version),
  },
  ssr: {
    target: 'node',
    noExternal: true,
    external: OPTIONAL_NATIVE,
  },
  build: {
    ssr: 'sidecar/main.ts',
    outDir: 'sidecar/dist',
    // 文件名固定，直接覆盖：开发时边运行边重新构建，不要先清空目录
    emptyOutDir: false,
    target: 'node24',
    sourcemap: true,
    minify: false,
    reportCompressedSize: false,
    rolldownOptions: {
      external: OPTIONAL_NATIVE,
      output: {
        format: 'cjs',
        entryFileNames: 'agent.cjs',
        codeSplitting: false,
      },
    },
  },
})
