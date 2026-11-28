import { fileURLToPath } from 'node:url'
import { defineConfig, mergeConfig } from 'vitest/config'
import viteConfig from './vite.config'

// Agent 评测（npm run eval）：用真实的模型跑 evals/cases.ts 中的用例，见 evals/agent.eval.ts。
// 与单元测试分开运行：要调用模型的接口，需要配置 API Key，也会产生费用
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      include: ['evals/**/*.eval.ts'],
      root: fileURLToPath(new URL('./', import.meta.url)),
      // 一条用例可能要调用好几次模型
      testTimeout: 300_000,
      maxConcurrency: Number(process.env.EVAL_CONCURRENCY) || 4,
      // 列出每条用例是否通过
      reporters: ['verbose'],
    },
  }),
)
