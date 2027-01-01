import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { cn } from 'cn/vite'
import { SCRIPT_ORIGIN } from './src/shared/app-scheme'
import { asciiSources } from './tools/build/ascii-source'
import { csstreeInlineData } from './tools/build/csstree-inline-data'
import { mermaidCore } from './tools/build/mermaid-core'
import { noCircularChunks } from './tools/build/no-circular-chunks'
import { pageRuntime } from './tools/build/page-runtime'
import { partFiles } from './tools/build/part-files'
import { pdfjsData } from './tools/build/pdfjs-data'
import { plainStyles } from './tools/build/plain-styles'
import { pluginFrame } from './tools/build/sandbox-shim'
import { scriptNames } from './tools/build/script-names'
import { ssh2PureJs } from './tools/build/ssh2-pure-js'
import { startupGroup } from './tools/build/startup-groups'
import { iconSet } from './tools/build/icon-set'
import { themeIcons } from './tools/build/theme-icons'
import { thirdPartyNotices } from './tools/build/third-party-notices'

const sharedAlias = { '@shared': resolve('src/shared') }
const notices = thirdPartyNotices(resolve('.'))
const runtime = (): ReturnType<typeof pageRuntime> =>
  pageRuntime(resolve('src/shared/artifact-runtime/runtime.ts'))

const normalizeId = (id: string): string => id.split('?')[0]!.replaceAll('\\', '/')

// Icons shared with the standalone overlay and tray entries stay outside the main window's
// vendor-icons chunk so lightweight windows never preload the full app icon set. They include those
// a plugin may name for its tile.
const LIGHTWEIGHT_ENTRY_ICONS = new Set([
  'Alert02Icon',
  'AlignBoxTopCenterIcon',
  'ArrowReloadHorizontalIcon',
  'ArrowRight01Icon',
  'ArrowTurnBackwardIcon',
  'ArrowUpRight01Icon',
  'Bug01Icon',
  'Calendar01Icon',
  'Cancel01Icon',
  'ChartLineData01Icon',
  'Clock01Icon',
  'CodeIcon',
  'Coffee01Icon',
  'Coins01Icon',
  'Comment01Icon',
  'ComputerIcon',
  'ComputerPhoneSyncIcon',
  'Cursor02Icon',
  'DarkModeIcon',
  'DatabaseIcon',
  'Delete02Icon',
  'File01Icon',
  'Flag01Icon',
  'Folder01Icon',
  'GitBranchIcon',
  'GitPullRequestIcon',
  'GlobeIcon',
  'InformationCircleIcon',
  'Key01Icon',
  'Link01Icon',
  'ListViewIcon',
  'LockIcon',
  'Mail01Icon',
  'MinusSignIcon',
  'Moon02Icon',
  'Notification01Icon',
  'PencilEdit02Icon',
  'PieChartIcon',
  'PlayIcon',
  'PlusSignIcon',
  'PuzzleIcon',
  'RefreshIcon',
  'RocketIcon',
  'Search01Icon',
  'Settings01Icon',
  'SlidersHorizontalIcon',
  'SparklesIcon',
  'StackStarIcon',
  'StarIcon',
  'StopCircleIcon',
  'Store01Icon',
  'Sun03Icon',
  'Tag01Icon',
  'Tick02Icon',
  'TimeScheduleIcon',
  'UserIcon',
  'VolumeHighIcon',
  'VolumeOffIcon',
  'Wrench01Icon',
])

const INDEX_CORE_PRELOAD_RE =
  /^assets\/(?:vendor-|theme-shared-|control-shared-|tray-shared-|startup-|rolldown-runtime-|preload-helper-)/

function isMainVendorIcon(id: string): boolean {
  const path = normalizeId(id)
  const marker = '/@hugeicons/core-free-icons/dist/esm/'
  const idx = path.indexOf(marker)
  if (idx < 0 || !path.endsWith('.js')) return false
  const name = path.slice(idx + marker.length, -3)
  return !LIGHTWEIGHT_ENTRY_ICONS.has(name)
}

// Only a theme with templates uses these; every page reads the theme format, which names them.
const PURE_MODULES = [{ test: /[\\/]src[\\/]shared[\\/]theme-components[\\/]/, sideEffects: false }]

const PAGES = {
  index: resolve('src/renderer/index.html'),
  tray: resolve('src/renderer/tray.html'),
  overlay: resolve('src/renderer/overlay.html'),
  computer: resolve('src/renderer/computer-overlay.html'),
  screen: resolve('src/renderer/screen.html'),
}

export default defineConfig({
  main: {
    resolve: { alias: sharedAlias },
    plugins: [ssh2PureJs(), csstreeInlineData(), notices(), runtime(), asciiSources()],
    build: {
      rolldownOptions: {
        input: {
          index: resolve('src/main/boot.ts'),
          // The app itself, which boot.ts loads by this name.
          app: resolve('src/main/index.ts'),
          // Run by its path from outside the app, so it keeps one name.
          'agents-cli': resolve('src/daemon/agents-cli-main.ts'),
        },
        output: {
          // Explicit .cjs keeps unpacked CommonJS chunks (notably the session router) immune to an
          // ancestor package.json with "type": "module" outside app.asar.
          chunkFileNames: 'chunks/[name]-[hash].cjs',
        },
      },
    },
  },
  preload: {
    resolve: { alias: sharedAlias },
    plugins: [notices()],
    // Each page's preload is one file, since a sandboxed preload can require no chunk of its own.
    build: {
      isolatedEntries: true,
      rolldownOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          tray: resolve('src/preload/tray.ts'),
          overlay: resolve('src/preload/overlay.ts'),
          'computer-overlay': resolve('src/preload/computer-overlay.ts'),
          screen: resolve('src/preload/screen.ts'),
        },
      },
    },
  },
  renderer: {
    resolve: {
      alias: [
        { find: '@shared', replacement: resolve('src/shared') },
        { find: '@renderer', replacement: resolve('src/renderer/src') },
        // The shadcn CLI imports cn from the package; give it the theme-aware instance.
        { find: /^cn$/, replacement: resolve('src/renderer/src/lib/utils.ts') },
      ],
    },
    // Full tables depend only on the theme, so tests can use the committed file as is.
    plugins: [
      themeIcons(resolve('.')),
      iconSet(resolve('.')),
      react(),
      tailwindcss(),
      cn({ full: true, out: 'src/lib/cn-tables.ts' }),
      plainStyles({ fallbacks: false }),
      notices(),
      runtime(),
      pluginFrame(resolve('src/renderer/src/lib/plugin-frame/runtime.ts')),
      mermaidCore(),
      pdfjsData(),
      partFiles(),
      noCircularChunks(),
      asciiSources(),
      scriptNames(SCRIPT_ORIGIN),
    ],
    build: {
      minify: true,
      modulePreload: {
        resolveDependencies(_filename, deps, { hostId, hostType }) {
          if (hostType !== 'html') return deps
          // Entry HTML files preload only core runtime and startup-shell chunks; secondary
          // modules stay out of the HTML parse-time preload waterfall.
          if (hostId === 'index.html') {
            return deps.filter((dep) => INDEX_CORE_PRELOAD_RE.test(dep))
          }
          return deps
        },
      },
      rolldownOptions: {
        input: { ...PAGES, storage: resolve('src/renderer/storage.html') },
        treeshake: { moduleSideEffects: PURE_MODULES },
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor-react',
                test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/,
                priority: 50,
              },
              {
                name: 'vendor-motion',
                test: /node_modules[\\/](?:motion|motion-dom|motion-utils|framer-motion)[\\/]/,
                priority: 45,
              },
              {
                name: 'vendor-i18n',
                test: /node_modules[\\/](?:i18next|react-i18next|html-parse-stringify)[\\/]/,
                priority: 40,
              },
              // Loaded for a theme with its own CSS or templates. theme-shared takes its modules' imports along,
              // which would bring the parser into every window's launch.
              {
                name: 'theme-css',
                test: /[\\/](?:src[\\/]shared[\\/](?:theme-css(?:-text)?|theme-components[\\/](?!layout).*)\.ts|node_modules[\\/](?:css-tree|mdn-data|source-map-js)[\\/].*)$/,
                includeDependenciesRecursively: false,
                priority: 41,
              },
              {
                name: 'theme-shared',
                test: /[\\/]src[\\/](?:renderer[\\/]src[\\/]lib[\\/](?:color-mode|theme-style|user-fonts)\.ts|shared[\\/](?:themes|theme-components[\\/]layout|theme-tokens|theme-paths|font-stack|user-fonts|notification-sounds)\.ts|shared[\\/]contrast-pairs\.json)$/,
                priority: 39,
              },
              {
                name: 'control-shared',
                test: /[\\/]src[\\/](?:renderer[\\/]src[\\/](?:components[\\/](?:control[\\/](?:surface-light|control-pointer|motion|overlay-runtime)\.tsx?|affect[\\/]agent-cursors\.tsx))|shared[\\/](?:control|computer-use)\.ts)$/,
                priority: 38,
              },
              {
                name: 'vendor-ui',
                test: /node_modules[\\/](?:@base-ui|@floating-ui|@dnd-kit|react-resizable-panels|@shadcn|class-variance-authority|clsx)[\\/]/,
                tags: ['$initial'],
                priority: 35,
              },
              {
                name: 'vendor-editor',
                test: /node_modules[\\/](?:@codemirror|@lezer|crelt|style-mod|w3c-keyname)[\\/]/,
                tags: ['$initial'],
                priority: 34,
              },
              {
                name: 'vendor-icons',
                test: isMainVendorIcon,
                tags: ['$initial'],
                priority: 30,
              },
              {
                name: 'tray-shared',
                test: /[\\/]src[\\/]renderer[\\/]src[\\/](?:components[\\/](?:plan-rings\.tsx|ui[\\/]protected-surface-context\.ts)|features[\\/](?:plugin-views[\\/]icons\.ts|routines[\\/]signal\.ts|session[\\/](?:turn-dots\.tsx|dot-loops\.ts|turn-dot-patterns\.ts)|shell[\\/]glyph\.tsx|slots[\\/]plugin-icon\.ts|usage[\\/](?:model|plan-cards)\.ts)|hooks[\\/]use-dark\.ts|lib[\\/](?:cn-tables|host|host-errors|host-folder-change|host-paths|host-retarget|host-session-qualify|host-session-routing|i18n|page-visibility|plan-limit|plan-readings|plan-tier|platform|theme-assets|theme-code-registry|theme-fonts|theme-icon-registry|use-now|utils)\.ts|lib[\\/]themed-hugeicons\.tsx|stores[\\/](?:settings|settings-store|themes|thread-width)\.ts)$/,
                tags: ['$initial'],
                includeDependenciesRecursively: false,
                priority: 25,
              },
              startupGroup('index', PAGES, 10),
            ],
          },
        },
      },
    },
  },
})
