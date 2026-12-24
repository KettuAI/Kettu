import js from '@eslint/js'
import eslintConfigPrettier from 'eslint-config-prettier/flat'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import kettu from './tools/lint/eslint-plugin.mjs'

const LAZY_MESSAGE =
  'Use lazyPart from @renderer/components/lazy-part: React keeps the fallback of its own lazy for 300 ms.'
const SDK_MESSAGE = 'Load the SDK with loadClaudeSdk from src/agent-host/claude/sdk.ts.'
const SDK_PATHS = [{ name: '@anthropic-ai/claude-agent-sdk', message: SDK_MESSAGE }]
const SDK_PATTERNS = [{ group: ['@anthropic-ai/claude-agent-sdk/*'], message: SDK_MESSAGE }]
const HOST_MESSAGE =
  "The hosts and the daemon run under Node.js; only the hosts' index.ts adapts Electron to them."
const TRANS_MESSAGE =
  "Import Trans from '@renderer/components/trans' instead of 'react-i18next' so TypeScript and tsgo do not expand every locale namespace."

const RANDOM_ID = {
  selector: "MemberExpression[property.name='randomUUID']",
  message: 'Use randomId from @shared/random-id: a page over plain http has no crypto.randomUUID.',
}

export default defineConfig([
  globalIgnores([
    'out',
    'dist',
    '.worktrees',
    'src/renderer/src/lib/cn-tables.ts',
    // affectUI's own files, kept as the registry ships them.
    'src/renderer/src/components/affect',
  ]),
  {
    files: ['**/*.{ts,tsx,mts,mjs}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
  },
  {
    files: [
      'electron.vite.config.ts',
      'vitest.config.mts',
      'vite.daemon.config.mts',
      'vite.web.config.mts',
      'vite.viewers.config.mts',
      'src/main/**/*.ts',
      'src/preload/**/*.ts',
      'src/agent-host/**/*.ts',
      'src/terminal-host/**/*.ts',
      'src/plugin-host/**/*.ts',
      'src/remote-host/**/*.ts',
      'src/daemon/**/*.ts',
      'tools/**/*.{ts,mjs}',
      'packages/plugin-api/**/*.mjs',
    ],
    languageOptions: { globals: globals.node },
  },
  {
    // The Claude Agent SDK's license grants no right to ship it, so Kettu installs it on first use
    // and loads it from there with its own types; an import would bundle it or need it installed.
    files: ['**/*.{ts,tsx,mts,mjs}'],
    rules: {
      'no-restricted-imports': ['error', { paths: SDK_PATHS, patterns: SDK_PATTERNS }],
    },
  },
  {
    // The hosts run under Node.js too, so only their utility-process entries may use Electron, and
    // the daemon never does. A later config replaces the rule's options, so this one repeats the
    // SDK's.
    files: [
      'src/agent-host/**/*.ts',
      'src/terminal-host/**/*.ts',
      'src/plugin-host/**/*.ts',
      'src/remote-host/**/*.ts',
      'src/daemon/**/*.ts',
    ],
    ignores: [
      'src/agent-host/index.ts',
      'src/terminal-host/index.ts',
      'src/plugin-host/index.ts',
      'src/remote-host/index.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...SDK_PATHS, { name: 'electron', message: HOST_MESSAGE }],
          patterns: [...SDK_PATTERNS, { group: ['electron/*'], message: HOST_MESSAGE }],
        },
      ],
    },
  },
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended, reactRefresh.configs.vite],
    languageOptions: { globals: globals.browser },
  },
  {
    // react-i18next's TransLegacy generic order causes multi-gigabyte type expansion during cold
    // renderer checks and breaks tsgo namespace inference; route every call site through our thin
    // typed wrapper instead.
    files: ['src/renderer/**/*.{ts,tsx}'],
    ignores: ['src/renderer/src/components/trans.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...SDK_PATHS,
            { name: 'react-i18next', importNames: ['Trans'], message: TRANS_MESSAGE },
          ],
          patterns: SDK_PATTERNS,
        },
      ],
      // By syntax, since a restricted import name would also refuse `import * as React`.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "ImportDeclaration[source.value='react'] > ImportSpecifier[imported.name='lazy']",
          message: LAZY_MESSAGE,
        },
        RANDOM_ID,
      ],
    },
  },
  {
    // The web client loads the shared code too.
    files: ['src/shared/**/*.ts'],
    ignores: ['src/shared/random-id.ts'],
    rules: { 'no-restricted-syntax': ['error', RANDOM_ID] },
  },
  {
    // Colors live in src/renderer/src/styles/tokens.css; tools/lint/css-colors.mjs covers the CSS.
    // Store selectors whose snapshot is a new reference on every call trigger React #185, and a hook
    // passed as state is called by React as an initializer or updater.
    files: ['src/renderer/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts', '**/*.test.tsx'],
    plugins: { kettu },
    rules: {
      'kettu/no-color-literals': 'error',
      'kettu/no-unstable-store-selector': 'error',
      'kettu/no-hook-as-state': 'error',
    },
  },
  {
    // Loops and clocks on frames of their own have the window drawn far more often than one beat does.
    files: ['src/renderer/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', 'src/renderer/src/viewers/**'],
    plugins: { kettu },
    rules: { 'kettu/one-beat': 'error' },
  },
  {
    // A failed host request rejects with a plain object, so its text comes from errorMessage. The
    // files left out meet only errors of their own work: workers, which cannot load it, the diagram
    // and image renderers, and the smoke tests' console.
    files: ['src/renderer/**/*.{ts,tsx}'],
    ignores: [
      '**/*.test.{ts,tsx}',
      '**/*-worker.ts',
      'src/renderer/src/smoke/**',
      'src/renderer/src/features/session/markdown/mermaid-render.ts',
      'src/renderer/src/features/session/composer/image-work.ts',
    ],
    plugins: { kettu },
    rules: { 'kettu/no-raw-error-text': 'error' },
  },
  {
    // A window outlives its page while it closes, and reading either once destroyed ends the app.
    files: ['src/main/**/*.ts'],
    ignores: ['src/main/live-contents.ts', '**/*.test.ts'],
    plugins: { kettu },
    rules: { 'kettu/no-unguarded-window-contents': 'error' },
  },
  {
    // What an artifact or Office file holds goes into its XML or HTML, and onto the page, as it is:
    // replace() would expand $& and the like in it and break the file or show other words.
    files: [
      'src/agent-host/artifacts/**/*.ts',
      'src/main/artifacts/**/*.ts',
      'src/renderer/src/viewers/**/*.{ts,tsx}',
      'src/shared/{office-xml,xlsx-read,pptx-deck}.ts',
    ],
    ignores: ['**/*.test.ts'],
    plugins: { kettu },
    rules: { 'kettu/no-replacement-text': 'error' },
  },
  {
    // The host's, the daemon's and the remote host's requests take the proxy from one place each,
    // the last from src/remote-host/network.ts. The files left out
    // are that place and what it is made of: the proxy's own check, and the transports that are
    // handed the way out.
    files: ['src/agent-host/**/*.ts', 'src/daemon/**/*.ts', 'src/remote-host/**/*.ts'],
    ignores: [
      '**/*.test.ts',
      'src/remote-host/{network,proxy-tunnel,relay-net}.ts',
      'src/agent-host/testing/**',
      'src/agent-host/network.ts',
      'src/agent-host/proxy-{fetch,resolve,health}.ts',
      'src/agent-host/plugin-runtime/{http-open,ws}.ts',
      'src/daemon/proxy.ts',
    ],
    plugins: { kettu },
    rules: { 'kettu/one-way-out': 'error' },
  },
  {
    files: ['src/agent-host/**/*.ts'],
    // Beside the network itself, the files left out start only tools of this computer that reach no
    // network, `ssh`, which goes by its own configuration, and the session router's children, which
    // get the environment the router was started with.
    ignores: [
      '**/*.test.ts',
      'src/agent-host/testing/**',
      'src/agent-host/network.ts',
      'src/agent-host/{desktop-app-binary,host-places,idle-release,proxy-resolve}.ts',
      'src/agent-host/{stderr-decode,windows-nvm-proxy}.ts',
      'src/agent-host/file-access/probe.ts',
      'src/agent-host/load/system.ts',
      'src/agent-host/providers/hermes-gateway.ts',
      'src/agent-host/session-router/router.ts',
      'src/agent-host/ssh/system-transport.ts',
      'src/agent-host/vendor-usage/cursor.ts',
    ],
    plugins: { kettu },
    rules: { 'kettu/child-env': 'error' },
  },
  {
    files: ['src/**/*.ts'],
    ignores: ['src/renderer/**', 'src/agent-host/watch-until-gone.ts', '**/*.test.ts'],
    plugins: { kettu },
    rules: { 'kettu/no-bare-watch': 'error' },
  },
  {
    // Where the shared parts themselves are drawn, and affectUI's own. A sheet's charts are the file's.
    files: ['src/renderer/src/**/*.tsx'],
    ignores: [
      '**/*.test.tsx',
      'src/renderer/src/components/affect/**',
      'src/renderer/src/components/ui/**',
      'src/renderer/src/components/plan-rings.tsx',
      'src/renderer/src/features/theme-components/**',
      'src/renderer/src/viewers/**',
    ],
    plugins: { kettu },
    rules: { 'kettu/shared-parts': 'error' },
  },
  {
    // shadcn/ui components export their variant helpers next to the component.
    files: ['src/renderer/src/components/ui/**/*.tsx'],
    rules: { 'react-refresh/only-export-components': 'off' },
  },
  eslintConfigPrettier,
])
