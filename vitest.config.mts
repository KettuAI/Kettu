import { resolve } from 'node:path'
import type { Plugin } from 'vite'
import { defineConfig } from 'vitest/config'
import { iconSet } from './tools/build/icon-set.ts'
import { mermaidCore } from './tools/build/mermaid-core.ts'
import { pageRuntime } from './tools/build/page-runtime.ts'
import { pluginFrame, sandboxShim } from './tools/build/sandbox-shim.ts'
import { coreInTests } from './tools/testing/core.mts'
import { INTEGRATION_TESTS, ISOLATED_UNIT_TESTS } from './tools/testing/projects.mjs'

// Replaces barrel imports from `@hugeicons/core-free-icons` (~42 MB across thousands of ESM files)
// with lightweight icon stubs in Node tests so no test pays a ~900 ms / ~100 MB import tax.
function hugeiconsStub(): Plugin {
  const IMPORT_RE = /^\s*import\s*\{([^}]+)\}\s*from\s*['"]@hugeicons\/core-free-icons['"]\s*;?/gm
  return {
    name: 'kettu:test-hugeicons-stub',
    enforce: 'pre',
    transform(code, id) {
      if (!code.includes('@hugeicons/core-free-icons') || id.includes('node_modules')) return null
      return code.replace(IMPORT_RE, (_match, specifiers: string) => {
        const names = specifiers
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => {
            const parts = part.split(/\s+as\s+/)
            return (parts[1] ?? parts[0]!).trim()
          })
          .filter((name) => !name.startsWith('type '))
        return names.map((name) => `const ${name} = [];`).join(' ')
      })
    },
  }
}

export default defineConfig({
  plugins: [
    hugeiconsStub(),
    iconSet(resolve('.'), true),
    pageRuntime(resolve('src/shared/artifact-runtime/runtime.ts')),
    sandboxShim(resolve('src/renderer/src/web/sandbox-shim.ts')),
    pluginFrame(resolve('src/renderer/src/lib/plugin-frame/runtime.ts')),
    mermaidCore(),
    // `pnpm test:core` runs the tests of what native/core does against that program.
    ...(process.env.KETTU_TEST_CORE ? [coreInTests()] : []),
  ],
  resolve: {
    alias: [
      // Tests read strings and switch the language without waiting for a chunk.
      {
        find: '@renderer/lib/locale-catalogs',
        replacement: resolve('src/renderer/src/smoke/locale-catalogs.ts'),
      },
      { find: '@shared', replacement: resolve('src/shared') },
      { find: '@renderer', replacement: resolve('src/renderer/src') },
    ],
  },
  test: {
    environment: 'node',
    // Refuses requests to other computers; every project below takes it in.
    setupFiles: ['tools/testing/setup.mts'],
    // A wait ends as soon as its condition holds, so a long one costs a passing test nothing and
    // keeps a busy machine from failing it. `vi.waitFor` and `vi.waitUntil` get the same in
    // tools/testing/setup.mts. A test and a hook have longer, so the wait is what reports.
    expect: { poll: { timeout: 10_000 } },
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // Cap local concurrency to half the machine's cores so full test runs stay fast without
    // exhausting memory or starving interactive apps on developer laptops.
    maxWorkers: process.env.CI ? undefined : '50%',
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: [
            'src/**/*.test.ts',
            'tools/lint/eslint-plugin.test.mjs',
            'tools/harness-checks/drift-logic.test.mjs',
          ],
          exclude: [
            '**/node_modules/**',
            '**/.git/**',
            ...INTEGRATION_TESTS,
            ...ISOLATED_UNIT_TESTS,
          ],
          pool: 'threads',
          isolate: false,
        },
      },
      {
        extends: true,
        test: {
          name: 'isolated',
          include: ISOLATED_UNIT_TESTS,
          pool: 'threads',
          isolate: true,
        },
      },
      {
        extends: true,
        test: {
          // Mounts every page and Settings section in a simulated DOM, so a view that throws as it
          // opens fails here. Isolated, since mounting leaves stores and the document behind.
          name: 'render',
          include: ['src/renderer/src/smoke/**/*.render.test.tsx'],
          environment: 'happy-dom',
          setupFiles: ['src/renderer/src/smoke/setup.ts'],
          pool: 'threads',
          isolate: true,
          // Styles are left out, except the tokens the theme code reads as text.
          css: { include: [/\/styles\/tokens\.css/] },
          // A file's first mount transforms most of the renderer, which takes seconds on a runner
          // busy with the rest of the suite.
          testTimeout: 60_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: INTEGRATION_TESTS,
          pool: 'forks',
          isolate: true,
        },
      },
    ],
  },
})
