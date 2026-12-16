import { defineConfig } from 'vitest/config';

/** 全仓统一 Vitest 配置（Vitest 4 采用 vitest.config.ts 替代已移除的 vitest.workspace.ts） */
export default defineConfig({
  test: {
    passWithNoTests: true,
    include: ['packages/*/tests/**/*.test.ts', 'apps/*/tests/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/.stage/**'],
  },
});
