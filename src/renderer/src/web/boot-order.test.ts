import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEBUG_OFF } from '@shared/debug'
import type { DiagnosticsStatus, HostAdminEvent, HostInfo } from '@shared/remote/host-admin'
import type { HostLink, LinkState } from '@shared/remote/link'

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(WEB_DIR, '../../../..')
const RENDERER_SRC = path.join(REPO_ROOT, 'src/renderer/src')

const ALIASES: readonly [string, string][] = [
  ['@shared/', path.join(REPO_ROOT, 'src/shared/')],
  ['@renderer/', `${RENDERER_SRC}/`],
]

const SOURCE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mts',
  '.mjs',
  '/index.ts',
  '/index.tsx',
]

function resolveLocalSpecifier(fromFile: string, specifier: string): string | null {
  const clean = specifier.includes('?') ? specifier.slice(0, specifier.indexOf('?')) : specifier
  let base: string | null = null
  for (const [prefix, target] of ALIASES) {
    if (clean.startsWith(prefix)) {
      base = path.join(target, clean.slice(prefix.length))
      break
    }
  }
  if (!base && (clean.startsWith('./') || clean.startsWith('../'))) {
    base = path.resolve(path.dirname(fromFile), clean)
  }
  if (!base) return null
  for (const ext of SOURCE_EXTENSIONS) {
    const candidate = `${base}${ext}`
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function staticValueImports(file: string): string[] {
  const source = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const specs: string[] = []
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause
      if (clause?.isTypeOnly) continue
      if (clause) {
        const hasDefault = Boolean(clause.name)
        const bindings = clause.namedBindings
        if (!hasDefault && bindings && ts.isNamedImports(bindings)) {
          if (!bindings.elements.some((el) => !el.isTypeOnly)) continue
        }
      }
      specs.push(stmt.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (stmt.isTypeOnly) continue
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        if (!stmt.exportClause.elements.some((el) => !el.isTypeOnly)) continue
      }
      specs.push(stmt.moduleSpecifier.text)
    }
  }
  return specs
}

function collectStaticGraph(entryRel: string): Map<string, string[]> {
  const entry = path.join(REPO_ROOT, entryRel)
  const visited = new Map<string, string[]>([[entry, [entryRel]]])
  const queue: [string, string[]][] = [[entry, [entryRel]]]
  while (queue.length > 0) {
    const [current, chain] = queue.shift()!
    if (!/\.(ts|tsx|js|jsx|mts|mjs)$/.test(current)) continue
    for (const spec of staticValueImports(current)) {
      const resolved = resolveLocalSpecifier(current, spec)
      if (!resolved || visited.has(resolved)) continue
      const nextChain = [...chain, path.relative(REPO_ROOT, resolved)]
      visited.set(resolved, nextChain)
      queue.push([resolved, nextChain])
    }
  }
  return visited
}

function isWindowKettuAccess(node: ts.Node): boolean {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== 'kettu') return false
  const target = node.expression
  if (ts.isIdentifier(target) && target.text === 'window') return true
  if (
    ts.isPropertyAccessExpression(target) &&
    target.name.text === 'window' &&
    ts.isIdentifier(target.expression) &&
    target.expression.text === 'globalThis'
  ) {
    return true
  }
  return false
}

function isWriteTarget(node: ts.Node): boolean {
  const parent = node.parent
  return (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    parent.left === node
  )
}

function isImmediatelyInvokedFunction(node: ts.Node): boolean {
  let expr: ts.Node = node
  while (ts.isParenthesizedExpression(expr.parent)) expr = expr.parent
  return ts.isCallExpression(expr.parent) && expr.parent.expression === expr
}

/**
 * Returns true if the module reads `window.kettu` or `globalThis.window.kettu` during top-level
 * module evaluation (excluding function/method bodies that are not immediately invoked, and
 * excluding direct `window.kettu = ...` initialization assignments).
 */
function readsWindowKettuAtTopLevel(file: string): boolean {
  if (!/\.(ts|tsx|js|jsx|mts|mjs)$/.test(file)) return false
  const source = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  let found = false

  const visit = (node: ts.Node): void => {
    if (found) return
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      return
    }
    if (
      (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) &&
      !isImmediatelyInvokedFunction(node)
    ) {
      return
    }
    if (isWindowKettuAccess(node) && !isWriteTarget(node)) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return found
}

function stubPreBootGlobals(options?: {
  languages?: readonly string[]
  userAgent?: string
  href?: string
}): { windowObj: Record<string, unknown> } {
  const href = options?.href ?? 'https://app.kettu.sh/'
  const url = new URL(href)
  const localMap = new Map<string, string>()
  const sessionMap = new Map<string, string>()
  const makeStorage = (map: Map<string, string>) => ({
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  })
  const loc = {
    href: url.href,
    origin: url.origin,
    protocol: url.protocol,
    host: url.host,
    hostname: url.hostname,
    port: url.port,
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    replace: vi.fn(),
    assign: vi.fn(),
  }
  const hist = {
    state: null,
    replaceState: vi.fn(),
  }
  const windowObj: Record<string, unknown> = {
    kettu: undefined,
    isSecureContext: url.protocol === 'https:',
    location: loc,
    history: hist,
    localStorage: makeStorage(localMap),
    sessionStorage: makeStorage(sessionMap),
    focus: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    matchMedia: () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  }

  vi.stubGlobal('__KETTU_VERSION__', '0.1.37')
  vi.stubGlobal('__KETTU_HOSTED__', false)
  vi.stubGlobal('__KETTU_RELAY_BUILD__', false)
  vi.stubGlobal('__KETTU_ACCOUNT_URL__', '')
  vi.stubGlobal('__KETTU_RELAY_URL__', '')
  vi.stubGlobal('__KETTU_REGION_KEYS__', '')
  vi.stubGlobal('window', windowObj)
  vi.stubGlobal('location', loc)
  vi.stubGlobal('history', hist)
  vi.stubGlobal('localStorage', windowObj.localStorage)
  vi.stubGlobal('sessionStorage', windowObj.sessionStorage)
  vi.stubGlobal('navigator', {
    userAgent:
      options?.userAgent ??
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/135.0.0.0',
    languages: options?.languages ?? ['zh-CN', 'en-US'],
  })
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    hasFocus: () => true,
    getElementById: (id: string) => (id === 'root' ? { id: 'root' } : null),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    documentElement: {
      lang: 'en',
      toggleAttribute: vi.fn(),
    },
  })

  return { windowObj }
}

function makeStatus(overrides: Partial<DiagnosticsStatus> = {}): DiagnosticsStatus {
  return {
    recording: null,
    debug: DEBUG_OFF,
    canRecord: true,
    canClearVerbose: true,
    canRestartNormally: true,
    ...overrides,
  }
}

describe('web boot static import graph guard', () => {
  it('detects known top-level window.kettu readers so the static guard cannot silently miss regressions', () => {
    expect(readsWindowKettuAtTopLevel(path.join(RENDERER_SRC, 'lib/platform.ts'))).toBe(true)
    expect(readsWindowKettuAtTopLevel(path.join(RENDERER_SRC, 'lib/i18n.ts'))).toBe(true)
    expect(readsWindowKettuAtTopLevel(path.join(RENDERER_SRC, 'stores/web-host.ts'))).toBe(false)
  })

  it('keeps web/main.tsx free of non-web renderer modules and top-level window.kettu reads', () => {
    const graph = collectStaticGraph('src/renderer/src/web/main.tsx')

    const nonWebRendererModules = [...graph.entries()]
      .map(([file, chain]) => ({ rel: path.relative(REPO_ROOT, file), chain }))
      .filter(
        ({ rel }) =>
          rel.startsWith('src/renderer/src/') && !rel.startsWith('src/renderer/src/web/'),
      )

    expect(
      nonWebRendererModules.map(({ rel, chain }) => `${rel} (via ${chain.join(' -> ')})`),
    ).toEqual([])

    const topLevelReaders = [...graph.entries()]
      .filter(([file]) => readsWindowKettuAtTopLevel(file))
      .map(([file, chain]) => `${path.relative(REPO_ROOT, file)} (via ${chain.join(' -> ')})`)

    expect(topLevelReaders).toEqual([])
  })

  it.each([
    'src/renderer/src/web/api.ts',
    'src/renderer/src/web/launch.ts',
    'src/renderer/src/web/hosted/start.tsx',
    'src/renderer/src/web/relay/start.tsx',
  ])(
    '%s never statically pulls in platform, i18n, diagnostics, or top-level window.kettu readers',
    (entry) => {
      const graph = collectStaticGraph(entry)
      const forbidden = new Set([
        'src/renderer/src/lib/platform.ts',
        'src/renderer/src/lib/i18n.ts',
        'src/renderer/src/lib/host.ts',
        'src/renderer/src/stores/diagnostics.ts',
      ])

      const forbiddenHits = [...graph.entries()]
        .map(([file, chain]) => ({ rel: path.relative(REPO_ROOT, file), chain }))
        .filter(({ rel }) => forbidden.has(rel))
        .map(({ rel, chain }) => `${rel} (via ${chain.join(' -> ')})`)

      expect(forbiddenHits).toEqual([])

      const topLevelReaders = [...graph.entries()]
        .filter(([file]) => readsWindowKettuAtTopLevel(file))
        .map(([file, chain]) => `${path.relative(REPO_ROOT, file)} (via ${chain.join(' -> ')})`)

      expect(topLevelReaders).toEqual([])
    },
  )
})

describe('web boot runtime guard when window.kettu is undefined', () => {
  afterEach(() => {
    vi.doUnmock('@shared/remote/primitives')
    vi.doUnmock('./media-worker.ts?worker&url')
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('evaluates web/api.ts, web/launch.ts, web/hosted/start.tsx, and web/relay/start.tsx without window.kettu', async () => {
    vi.resetModules()
    const { windowObj } = stubPreBootGlobals()
    vi.doMock('./media-worker.ts?worker&url', () => ({ default: '/media-worker.js' }))

    const [apiMod, launchMod, hostedMod, relayMod] = await Promise.all([
      import('./api'),
      import('./launch'),
      import('./hosted/start'),
      import('./relay/start'),
    ])

    expect(windowObj.kettu).toBeUndefined()
    expect(typeof apiMod.webApi).toBe('function')
    expect(typeof apiMod.devicePlatform).toBe('function')
    expect(typeof apiMod.pageAddress).toBe('function')
    expect(typeof launchMod.launchApp).toBe('function')
    expect(typeof hostedMod.startHosted).toBe('function')
    expect(typeof relayMod.startRelayPage).toBe('function')
  })

  it('evaluates every top-level static dependency of web/main.tsx without window.kettu', async () => {
    vi.resetModules()
    const { windowObj } = stubPreBootGlobals()
    const staticSpecs = staticValueImports(path.join(WEB_DIR, 'main.tsx')).filter(
      (spec) => !spec.endsWith('.css'),
    )

    expect(staticSpecs.length).toBeGreaterThan(0)
    for (const spec of staticSpecs) {
      await expect(import(spec)).resolves.toBeDefined()
    }
    expect(windowObj.kettu).toBeUndefined()
  })

  it('initializes window.kettu in web/main.tsx before renderer platform and i18n modules evaluate', async () => {
    vi.resetModules()
    const { windowObj } = stubPreBootGlobals({
      languages: ['zh-CN', 'en-US'],
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    })
    // Hold start() before IndexedDB/network access while still running all top-level boot code.
    vi.doMock('@shared/remote/primitives', () => ({
      loadPlatformPrimitives: () => new Promise<void>(() => {}),
    }))

    await expect(import('./main')).resolves.toBeDefined()

    expect(windowObj.kettu).toMatchObject({
      platform: 'darwin',
      client: 'web',
      clientVersion: '0.1.37',
      systemLocale: 'zh-CN',
    })

    const [platformMod, i18nMod] = await Promise.all([
      import('@renderer/lib/platform'),
      import('@renderer/lib/i18n'),
    ])
    expect(platformMod.platform).toBe('darwin')
    expect(platformMod.isWeb).toBe(true)
    expect(i18nMod.systemLocale).toBe('zh-CN')
  })

  it.each([
    { mode: 'hosted', hosted: true, relay: false },
    { mode: 'relay', hosted: false, relay: true },
  ])(
    'initializes window.kettu in web/main.tsx for $mode builds without throwing',
    async ({ hosted, relay }) => {
      vi.resetModules()
      const { windowObj } = stubPreBootGlobals({
        languages: ['en-US'],
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      })
      vi.stubGlobal('__KETTU_HOSTED__', hosted)
      vi.stubGlobal('__KETTU_RELAY_BUILD__', relay)
      vi.doMock('@shared/remote/primitives', () => ({
        loadPlatformPrimitives: () => new Promise<void>(() => {}),
      }))

      await expect(import('./main')).resolves.toBeDefined()

      expect(windowObj.kettu).toMatchObject({
        platform: 'win32',
        client: 'web',
        clientVersion: '0.1.37',
        systemLocale: 'en',
        ...(hosted ? { hosted: true } : {}),
        ...(relay ? { relayPage: true } : {}),
      })
    },
  )
})

describe('web diagnostics lazy sync ordering', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('preserves latest-wins ordering across rapid updates and null resets before module load', async () => {
    vi.resetModules()
    stubPreBootGlobals()
    const { createWebDiagnosticsSync } = await import('./api')
    const received: (DiagnosticsStatus | null)[] = []
    let resolveLoader!: (fn: (status: DiagnosticsStatus | null) => void) => void
    const loader = vi.fn(
      () =>
        new Promise<(status: DiagnosticsStatus | null) => void>((resolve) => {
          resolveLoader = resolve
        }),
    )
    const sync = createWebDiagnosticsSync(loader)

    const statusA = makeStatus({ recording: { startedAt: 1, endsAt: 10 } })
    const statusB = makeStatus({
      debug: { on: true, cdp: 9222, inspectors: [], file: null },
      recording: { startedAt: 2, endsAt: 20 },
    })

    const p1 = sync(statusA)
    const p2 = sync(statusB)
    const p3 = sync(null)
    expect(loader).toHaveBeenCalledTimes(1)

    resolveLoader((status) => received.push(status))
    await Promise.all([p1, p2, p3])
    expect(received).toEqual([null])

    // Once loaded, subsequent updates apply synchronously in call order.
    void sync(statusA)
    expect(received).toEqual([null, statusA])
    void sync(statusB)
    expect(received).toEqual([null, statusA, statusB])
    void sync(null)
    expect(received).toEqual([null, statusA, statusB, null])
  })

  it('prevents an older pending load from overwriting a newer snapshot or failing permanently', async () => {
    vi.resetModules()
    stubPreBootGlobals()
    const { createWebDiagnosticsSync } = await import('./api')
    const received: (DiagnosticsStatus | null)[] = []
    let attempt = 0
    let resolveSecond!: (fn: (status: DiagnosticsStatus | null) => void) => void
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sync = createWebDiagnosticsSync(() => {
      attempt += 1
      if (attempt === 1) return Promise.reject(new Error('transient chunk error'))
      return new Promise((resolve) => {
        resolveSecond = resolve
      })
    })

    const statusA = makeStatus({ recording: { startedAt: 10, endsAt: 20 } })
    const statusB = makeStatus({ recording: { startedAt: 30, endsAt: 40 } })

    await sync(statusA)
    expect(received).toEqual([])
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // After a failed load, the next update retries and supersedes earlier queued calls.
    const p1 = sync(statusA)
    const p2 = sync(null)
    const p3 = sync(statusB)
    resolveSecond((status) => received.push(status))
    await Promise.all([p1, p2, p3])

    expect(received).toEqual([statusB])
    warnSpy.mockRestore()
  })

  it('keeps diagnostics stores consistent under rapid webApi diagnostics.changed and null resets', async () => {
    vi.resetModules()
    const { windowObj } = stubPreBootGlobals()
    windowObj.kettu = {
      platform: 'darwin',
      client: 'web',
      systemLocale: 'en',
      hostPlatform: () => 'darwin',
    }

    const [{ webApi }, { WebSettings }, diagnosticsStore, debugStore, reportStore, webHostStore] =
      await Promise.all([
        import('./api'),
        import('./settings'),
        import('@renderer/stores/diagnostics'),
        import('@renderer/stores/debug'),
        import('@renderer/stores/report'),
        import('@renderer/stores/web-host'),
      ])

    webHostStore.useWebHostStore.setState({ info: null })
    diagnosticsStore.receiveWebDiagnostics(null)

    const adminListeners = new Set<(event: HostAdminEvent) => void>()
    const oldHostInfo: HostInfo = {
      name: 'Old Mac',
      version: '0.1.30',
      system: 'macOS',
      userDataPath: '/tmp/kettu',
      logsPath: '/tmp/kettu/logs',
      isPackaged: true,
      sharing: false,
      updates: false,
      remoteSwitch: false,
      remoteReset: false,
      thumbnails: false,
      diagnostics: undefined,
    }
    const link = {
      state: { kind: 'connecting' } as LinkState,
      request: vi.fn(async (method: string) => {
        if (method === 'host.info') return oldHostInfo
        throw new Error(`Unexpected method: ${method}`)
      }),
      send: vi.fn(),
      wake: vi.fn(),
      onState: () => () => {},
      onAdminEvent: (listener: (event: HostAdminEvent) => void) => {
        adminListeners.add(listener)
        return () => adminListeners.delete(listener)
      },
      onHostEvent: () => () => {},
      onMessage: () => () => {},
    } as unknown as HostLink

    const api = webApi(link, new WebSettings(null), {
      id: 'host-order',
      address: null,
      known: { name: 'Studio Mac', deviceName: 'Browser' },
      forget: async () => {},
      storage: null,
    })

    const status1 = makeStatus({
      debug: { on: true, cdp: 9222, inspectors: [], file: null },
      recording: { startedAt: 100, endsAt: 200 },
    })
    const status2 = makeStatus({
      debug: DEBUG_OFF,
      recording: { startedAt: 300, endsAt: 400 },
    })

    const emit = (status: DiagnosticsStatus): void => {
      for (const listener of adminListeners) listener({ type: 'diagnostics.changed', status })
    }

    emit(status1)
    emit(status2)
    await vi.waitFor(() => {
      expect(diagnosticsStore.useLocalDiagnosticsStore.getState().status).toEqual(status2)
    })
    expect(debugStore.useDebugStore.getState().status).toEqual(DEBUG_OFF)
    expect(reportStore.useReportStore.getState().recording).toEqual(status2.recording)

    // Reading diagnostics from an older host without diagnostics support resets all stores to null/off.
    expect(await api.debug.get()).toEqual(DEBUG_OFF)
    expect(diagnosticsStore.useLocalDiagnosticsStore.getState().status).toBeNull()
    expect(debugStore.useDebugStore.getState().status).toEqual(DEBUG_OFF)
    expect(reportStore.useReportStore.getState().recording).toBeNull()

    // A subsequent live status update after null reset applies immediately.
    emit(status1)
    expect(diagnosticsStore.useLocalDiagnosticsStore.getState().status).toEqual(status1)
    expect(debugStore.useDebugStore.getState().status).toEqual(status1.debug)
    expect(reportStore.useReportStore.getState().recording).toEqual(status1.recording)
  })
})
