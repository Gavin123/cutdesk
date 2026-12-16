import { builtinModules } from 'node:module';
import js from '@eslint/js';
import pluginVue from 'eslint-plugin-vue';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import vueParser from 'vue-eslint-parser';

/** 全部 Node 内置模块匹配表（同时覆盖裸模块名与 node: 前缀，如 fs / fs/promises / node:fs） */
const NODE_BUILTIN_PATTERNS = Array.from(
  new Set(
    builtinModules.flatMap((mod) => {
      const bare = mod.replace(/^node:/, '');
      return [bare, `${bare}/*`, `node:${bare}`, `node:${bare}/*`];
    }),
  ),
);

/** 禁止 @cutdesk/providers 直接调用底层 I/O、网络或子进程模块（必须走 ProviderContext DI） */
const PROVIDERS_FORBIDDEN_IO_MODULES = [
  'fs',
  'fs/*',
  'node:fs',
  'node:fs/*',
  'child_process',
  'node:child_process',
  'http',
  'node:http',
  'https',
  'node:https',
  'http2',
  'node:http2',
  'net',
  'node:net',
  'tls',
  'node:tls',
  'dns',
  'dns/*',
  'node:dns',
  'node:dns/*',
  'undici',
  'undici/*',
];

/** 禁止在无 Node 环境包中使用的 Node 全局变量 */
const FORBIDDEN_NODE_GLOBALS = [
  { name: 'process', message: '该包必须保持浏览器/跨端纯净，严禁访问 Node 全局变量 process。' },
  { name: 'Buffer', message: '该包必须保持浏览器/跨端纯净，严禁访问 Node 全局变量 Buffer。' },
  { name: '__dirname', message: '严禁访问 Node 全局变量 __dirname。' },
  { name: '__filename', message: '严禁访问 Node 全局变量 __filename。' },
  { name: 'global', message: '严禁访问 Node 全局变量 global，请使用标准 globalThis。' },
];

/** 禁止在 @cutdesk/shared 中使用的浏览器 DOM 全局变量 */
const FORBIDDEN_DOM_GLOBALS = [
  { name: 'window', message: '@cutdesk/shared 严禁依赖浏览器 DOM 全局变量 window。' },
  { name: 'document', message: '@cutdesk/shared 严禁依赖浏览器 DOM 全局变量 document。' },
  { name: 'navigator', message: '@cutdesk/shared 严禁依赖浏览器 DOM 全局变量 navigator。' },
  { name: 'localStorage', message: '@cutdesk/shared 严禁依赖浏览器存储 localStorage。' },
  { name: 'sessionStorage', message: '@cutdesk/shared 严禁依赖浏览器存储 sessionStorage。' },
];

/** 全仓绝对禁引依赖（任何目录均不得引入） */
const GLOBAL_FORBIDDEN_IMPORTS = [
  {
    group: ['@mastra', '@mastra/*'],
    message: '全站已清退 @mastra/*，统一经 apps/server/src/agent/pi-adapter/ 使用 Pi 引擎。',
  },
  {
    group: ['@ai-sdk/*'],
    message: '全站已清退 @ai-sdk/*，统一经 apps/server/src/agent/pi-adapter/ 使用 Pi 引擎。',
  },
  {
    group: ['@mariozechner/pi-*'],
    message: '该包已被上游废弃，请统一使用 @earendil-works/pi-*（仅允许在 pi-adapter/ 内导入）。',
  },
  {
    group: ['fluent-ffmpeg'],
    message: '禁止引入已废弃的 fluent-ffmpeg，统一使用 apps/server/src/media/ffmpeg-runner.ts。',
  },
];

/** Pi SDK 单点防腐封锁规则（仅 apps/server/src/agent/pi-adapter/** 豁免） */
const PI_SDK_FORBIDDEN_IMPORTS = [
  {
    group: ['@earendil-works/pi-*'],
    message: '仅 apps/server/src/agent/pi-adapter/** 允许直接导入 @earendil-works/pi-*，业务代码须通过内部 Port 调用。',
  },
];

/** 合并全局禁引、Pi 封锁与各包专属跨层禁引，避免 ESLint Flat Config 覆盖前序规则 */
function buildRestrictedImports(extraPatterns = [], allowPiSdk = false) {
  return [
    'error',
    {
      patterns: [
        ...GLOBAL_FORBIDDEN_IMPORTS,
        ...(allowPiSdk ? [] : PI_SDK_FORBIDDEN_IMPORTS),
        ...extraPatterns,
      ],
    },
  ];
}

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/release/**',
      '**/out/**',
      '**/coverage/**',
      '**/.stage/**',
      '**/.vitest/**',
      'data/**',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  // 1. 全仓 TypeScript / JavaScript 通用质量基线（默认仅启用 ES2023，避免向跨端包泄露 Node 全局）
  {
    files: ['**/*.{ts,mts,js,mjs}'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.es2023,
      },
    },
    rules: {
      'max-lines': ['error', { max: 400, skipBlankLines: true, skipComments: true }],
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-restricted-imports': buildRestrictedImports(),
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },

  // 1b. 仅对明确运行在 Node 环境的包、配置文件与测试启用 Node 全局变量
  {
    files: [
      'apps/server/**/*.{ts,mts,js,mjs}',
      'apps/desktop/**/*.{ts,mts,js,mjs}',
      'packages/skills/**/*.{ts,mts,js,mjs}',
      '*.{js,mjs,ts,mts}',
      '**/*.config.{js,mjs,ts,mts}',
      '**/*.test.ts',
      '**/*.spec.ts',
    ],
    languageOptions: {
      globals: {
        ...globals.es2023,
        ...globals.node,
      },
    },
  },

  // 2. Vue 3.5 SFC 专属解析与规则（@cutdesk/web）
  ...pluginVue.configs['flat/recommended'].map((config) => ({
    ...config,
    files: ['**/*.vue'],
  })),
  {
    files: ['**/*.vue'],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        parser: tseslint.parser,
        ecmaVersion: 2023,
        sourceType: 'module',
        extraFileExtensions: ['.vue'],
      },
      globals: {
        ...globals.es2023,
        ...globals.browser,
      },
    },
    rules: {
      'max-lines': ['error', { max: 400, skipBlankLines: true, skipComments: true }],
      'no-empty': ['error', { allowEmptyCatch: false }],
      'no-restricted-globals': ['error', ...FORBIDDEN_NODE_GLOBALS],
      'no-restricted-imports': buildRestrictedImports([
        {
          group: [
            '@cutdesk/server',
            '@cutdesk/server/*',
            '@cutdesk/providers',
            '@cutdesk/providers/*',
            '@cutdesk/skills',
            '@cutdesk/skills/*',
            '@cutdesk/desktop',
            '@cutdesk/desktop/*',
            ...NODE_BUILTIN_PATTERNS,
          ],
          message: '@cutdesk/web 仅允许依赖 @cutdesk/shared，严禁引用服务端、插件、技能包或任何 Node 内置模块。',
        },
      ]),
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      'vue/multi-word-component-names': 'off',
      'vue/max-attributes-per-line': 'off',
      'vue/singleline-html-element-content-newline': 'off',
      'vue/html-self-closing': 'off',
    },
  },

  // 3. 跨包单向依赖 DAG 门禁：@cutdesk/shared（零 Node、零 DOM、零其他内部包）
  {
    files: ['packages/shared/src/**/*.{ts,mts}'],
    languageOptions: {
      globals: {
        ...globals.es2023,
      },
    },
    rules: {
      'no-restricted-globals': ['error', ...FORBIDDEN_NODE_GLOBALS, ...FORBIDDEN_DOM_GLOBALS],
      'no-restricted-imports': buildRestrictedImports([
        {
          group: [...NODE_BUILTIN_PATTERNS, '@cutdesk/*'],
          message: '@cutdesk/shared 必须保持零 Node 内置依赖与零内部包反向依赖。',
        },
      ]),
    },
  },

  // 4. 跨包单向依赖 DAG + DI 门禁：@cutdesk/providers（仅允许依赖 @cutdesk/shared，严禁绕过 ProviderContext）
  {
    files: ['packages/providers/src/**/*.{ts,mts}'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: '@cutdesk/providers 严禁直接调用全局 fetch，必须经 ProviderContext.httpClient（safeFetch）发起请求。',
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'MemberExpression[object.name=/^(globalThis|global|window|self)$/][property.name="fetch"]',
          message: '@cutdesk/providers 严禁通过 globalThis.fetch 绕过 ProviderContext.httpClient（safeFetch）。',
        },
        {
          selector: 'MemberExpression[object.name=/^(globalThis|global|window|self)$/][computed=true][property.value="fetch"]',
          message: '@cutdesk/providers 严禁通过 globalThis["fetch"] 绕过 ProviderContext.httpClient（safeFetch）。',
        },
      ],
      'no-restricted-imports': buildRestrictedImports([
        {
          group: [
            '@cutdesk/server',
            '@cutdesk/server/*',
            '@cutdesk/skills',
            '@cutdesk/skills/*',
            '@cutdesk/web',
            '@cutdesk/web/*',
            '@cutdesk/desktop',
            '@cutdesk/desktop/*',
            'hono',
            'hono/*',
            'drizzle-orm',
            'drizzle-orm/*',
            'better-sqlite3',
            'sharp',
            ...PROVIDERS_FORBIDDEN_IO_MODULES,
          ],
          message: '@cutdesk/providers 仅允许依赖 @cutdesk/shared，严禁耦合服务端框架、原生媒体库、底层网络或文件/子进程模块。',
        },
      ]),
    },
  },

  // 5. 跨包单向依赖 DAG 门禁：@cutdesk/skills（仅允许依赖 @cutdesk/shared）
  {
    files: ['packages/skills/src/**/*.{ts,mts}'],
    rules: {
      'no-restricted-imports': buildRestrictedImports([
        {
          group: [
            '@cutdesk/providers',
            '@cutdesk/providers/*',
            '@cutdesk/server',
            '@cutdesk/server/*',
            '@cutdesk/web',
            '@cutdesk/web/*',
            '@cutdesk/desktop',
            '@cutdesk/desktop/*',
            'hono',
            'hono/*',
            'drizzle-orm',
            'drizzle-orm/*',
          ],
          message: '@cutdesk/skills 仅允许依赖 @cutdesk/shared。',
        },
      ]),
    },
  },

  // 6. 跨包单向依赖 DAG 门禁：@cutdesk/web TypeScript 文件
  {
    files: ['apps/web/src/**/*.{ts,mts}'],
    languageOptions: {
      globals: {
        ...globals.es2023,
        ...globals.browser,
      },
    },
    rules: {
      'no-restricted-globals': ['error', ...FORBIDDEN_NODE_GLOBALS],
      'no-restricted-imports': buildRestrictedImports([
        {
          group: [
            '@cutdesk/server',
            '@cutdesk/server/*',
            '@cutdesk/providers',
            '@cutdesk/providers/*',
            '@cutdesk/skills',
            '@cutdesk/skills/*',
            '@cutdesk/desktop',
            '@cutdesk/desktop/*',
            ...NODE_BUILTIN_PATTERNS,
          ],
          message: '@cutdesk/web 仅允许依赖 @cutdesk/shared，严禁引用服务端、插件、技能包或任何 Node 内置模块。',
        },
      ]),
    },
  },

  // 7. Pi SDK 单点防腐层放行（仅放行 @earendil-works/pi-*，依然严守全局禁引与 400 行红线）
  {
    files: ['apps/server/src/agent/pi-adapter/**/*.{ts,mts}'],
    rules: {
      'no-restricted-imports': buildRestrictedImports([], true),
    },
  },

  // 8. 对外 mcp-stdio.ts 薄转发桥门禁（严禁直连 SQLite、Drizzle、app 或 engine）
  {
    files: ['apps/server/src/mcp-stdio.ts'],
    rules: {
      'no-restricted-imports': buildRestrictedImports([
        {
          group: [
            'better-sqlite3',
            'drizzle-orm',
            'drizzle-orm/*',
            './db',
            './db/*',
            '../db',
            '../db/*',
            './app',
            './app.*',
            '../app',
            '../app.*',
            './engine',
            './engine/*',
            '../engine',
            '../engine/*',
          ],
          message: 'mcp-stdio.ts 仅允许作为转发本机 /api/v1/mcp 的薄代理桥，严禁直连 SQLite、应用入口或核心引擎。',
        },
      ]),
    },
  },

  // 9. max-lines 显式豁免：单测、数据库迁移与纯静态模型能力字典
  {
    files: [
      '**/*.test.ts',
      '**/*.spec.ts',
      'apps/server/src/db/migrations/**/*',
      'packages/providers/src/capabilities/family-catalog.ts',
      'packages/providers/src/capabilities/catalogs/**/*.ts',
    ],
    rules: {
      'max-lines': 'off',
    },
  },
);
