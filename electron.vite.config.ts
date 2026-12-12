import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { cn } from 'cn/vite'
import { csstreeInlineData } from './tools/build/csstree-inline-data'
import { pageRuntime } from './tools/build/page-runtime'
import { pdfjsData } from './tools/build/pdfjs-data'
import { ssh2PureJs } from './tools/build/ssh2-pure-js'
import { themeIcons } from './tools/build/theme-icons'
import { thirdPartyNotices } from './tools/build/third-party-notices'

const sharedAlias = { '@shared': resolve('src/shared') }
const notices = thirdPartyNotices(resolve('.'))
const runtime = (): ReturnType<typeof pageRuntime> =>
  pageRuntime(resolve('src/shared/artifact-runtime/runtime.ts'))

const normalizeId = (id: string): string => id.split('?')[0]!.replaceAll('\\', '/')

// Icons shared with the standalone overlay and tray entries stay outside the main window's
// vendor-icons chunk so lightweight windows never preload the full app icon set.
const LIGHTWEIGHT_ENTRY_ICONS = new Set([
  'Alert02Icon',
  'AlignBoxTopCenterIcon',
  'ArrowRight01Icon',
  'ArrowTurnBackwardIcon',
  'ArrowUpRight01Icon',
  'Cancel01Icon',
  'Coffee01Icon',
  'Coins01Icon',
  'ComputerIcon',
  'ComputerPhoneSyncIcon',
  'Cursor02Icon',
  'DarkModeIcon',
  'Key01Icon',
  'MinusSignIcon',
  'Moon02Icon',
  'PencilEdit02Icon',
  'PieChartIcon',
  'PlusSignIcon',
  'RefreshIcon',
  'SlidersHorizontalIcon',
  'StackStarIcon',
  'StopCircleIcon',
  'Store01Icon',
  'Sun03Icon',
  'Tick02Icon',
  'TimeScheduleIcon',
  'VolumeHighIcon',
  'VolumeOffIcon',
])

const LIGHTWEIGHT_LOCALE_FILES = new Set(['control.json', 'session.json', 'tray.json'])

const INDEX_CORE_PRELOAD_RE =
  /^assets\/(?:vendor-|app-locales-|shell-app-|theme-shared-|control-shared-|tray-shared-|rolldown-runtime-|preload-helper-)/

function isAppLocaleModule(id: string): boolean {
  const path = normalizeId(id)
  const marker = '/src/shared/locales/'
  const idx = path.indexOf(marker)
  if (idx < 0 || !path.endsWith('.json')) return false
  const file = path.slice(path.lastIndexOf('/') + 1)
  return !LIGHTWEIGHT_LOCALE_FILES.has(file)
}

function isMainVendorIcon(id: string): boolean {
  const path = normalizeId(id)
  const marker = '/@hugeicons/core-free-icons/dist/esm/'
  const idx = path.indexOf(marker)
  if (idx < 0 || !path.endsWith('.js')) return false
  const name = path.slice(idx + marker.length, -3)
  return !LIGHTWEIGHT_ENTRY_ICONS.has(name)
}

function isMainShellModule(id: string): boolean {
  const path = normalizeId(id)
  const marker = '/src/renderer/src/'
  const idx = path.indexOf(marker)
  if (idx < 0 || (!path.endsWith('.ts') && !path.endsWith('.tsx'))) return false
  const rel = path.slice(idx + marker.length)
  if (
    rel === 'stores/surface-pill.ts' ||
    rel === 'lib/storage.ts' ||
    rel === 'components/affect/agent-cursors.tsx' ||
    rel.startsWith('components/control/') ||
    rel.startsWith('components/agents/marks/') ||
    rel.startsWith('features/tray/') ||
    rel.startsWith('features/control-overlay/') ||
    rel.startsWith('features/computer-overlay/')
  ) {
    return false
  }
  return (
    rel.startsWith('app/') ||
    rel.startsWith('stores/') ||
    rel.startsWith('hooks/') ||
    rel.startsWith('lib/') ||
    rel.startsWith('components/') ||
    rel.startsWith('features/')
  )
}

export default defineConfig({
  main: {
    resolve: { alias: sharedAlias },
    plugins: [ssh2PureJs(), csstreeInlineData(), notices(), runtime()],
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
      react(),
      tailwindcss(),
      cn({ full: true, out: 'src/lib/cn-tables.ts' }),
      notices(),
      runtime(),
      pdfjsData(),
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
        input: {
          index: resolve('src/renderer/index.html'),
          tray: resolve('src/renderer/tray.html'),
          overlay: resolve('src/renderer/overlay.html'),
          'computer-overlay': resolve('src/renderer/computer-overlay.html'),
        },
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
              {
                name: 'theme-shared',
                test: /[\\/]src[\\/](?:renderer[\\/]src[\\/]lib[\\/](?:color-mode|theme-style|user-fonts)\.ts|shared[\\/](?:themes|theme-tokens|theme-paths|font-stack|user-fonts|notification-sounds)\.ts|shared[\\/]contrast-pairs\.json)$/,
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
                name: 'app-locales',
                test: isAppLocaleModule,
                tags: ['$initial'],
                priority: 32,
              },
              {
                name: 'vendor-icons',
                test: isMainVendorIcon,
                tags: ['$initial'],
                priority: 30,
              },
              {
                name: 'tray-shared',
                test: /[\\/]src[\\/]renderer[\\/]src[\\/](?:components[\\/](?:plan-rings\.tsx|ui[\\/]protected-surface-context\.ts)|features[\\/](?:routines[\\/]signal\.ts|session[\\/](?:turn-dots\.tsx|dot-loops\.ts|turn-dot-patterns\.ts)|shell[\\/]glyph\.tsx|usage[\\/](?:model|plan-cards)\.ts)|hooks[\\/]use-dark\.ts|lib[\\/](?:cn-tables|host|host-paths|i18n|page-visibility|plan-limit|plan-readings|plan-tier|platform|theme-assets|theme-code-registry|theme-fonts|theme-icon-registry|use-now|utils)\.ts|lib[\\/]themed-hugeicons\.tsx|stores[\\/](?:settings|settings-store|themes|thread-width)\.ts)$/,
                tags: ['$initial'],
                includeDependenciesRecursively: false,
                priority: 25,
              },
              {
                name: 'shell-app',
                test: isMainShellModule,
                tags: ['$initial'],
                includeDependenciesRecursively: false,
                priority: 15,
              },
            ],
          },
        },
      },
    },
  },
})
