import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand/vanilla'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { pluginViewRevision } from '@shared/plugins'
import type { PluginViewResult } from '@shared/plugin-views'
import type { HostRequest } from '@renderer/lib/host'
import { surfacesOf } from '@renderer/stores/plugin-surfaces'

vi.mock('zustand', async () => {
  const { createStore } = await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
  return {
    create:
      <T>() =>
      (initializer: StateCreator<T>) => {
        const store = createStore<T>()(initializer)
        const useBound = <U>(selector?: (state: T) => U) =>
          selector ? selector(store.getState()) : (store.getState() as unknown as U)
        return Object.assign(useBound, store)
      },
  }
})

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en' },
    }),
  }
})

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

// Minimal React hook harness to exercise `usePluginView` mount, rerender, effect, and unmount
// semantics under Vitest's node environment.
interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}
interface HookInstance {
  cursor: number
  slots: unknown[]
  effects: (EffectSlot | undefined)[]
  pendingEffects: number[]
  mounted: boolean
  renderFn: () => unknown
  lastResult: unknown
}

let activeInstance: HookInstance | null = null
let useRealReact = false

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
  return false
}

function flushInstance(inst: HookInstance): void {
  const queue = inst.pendingEffects.splice(0)
  for (const idx of queue) {
    const slot = inst.effects[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.create()
  }
}

function runRender<T>(inst: HookInstance): T {
  inst.cursor = 0
  const prev = activeInstance
  activeInstance = inst
  try {
    inst.lastResult = inst.renderFn()
  } finally {
    activeInstance = prev
  }
  flushInstance(inst)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    slots: [],
    effects: [],
    pendingEffects: [],
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
    },
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      if (useRealReact || !activeInstance) return actual.useState(initial)
      const inst = activeInstance
      const idx = inst.cursor++
      if (!(idx in inst.slots)) {
        inst.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const current = inst.slots[idx] as T
        const value = typeof next === 'function' ? (next as (prev: T) => T)(current) : next
        if (Object.is(current, value)) return
        inst.slots[idx] = value
        if (inst.mounted) runRender(inst)
      }
      return [inst.slots[idx] as T, setState] as const
    },
    useRef: <T>(initial: T) => {
      if (useRealReact || !activeInstance) return actual.useRef(initial)
      const inst = activeInstance
      const idx = inst.cursor++
      if (!(idx in inst.slots)) inst.slots[idx] = { current: initial }
      return inst.slots[idx] as { current: T }
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T => {
      if (useRealReact || !activeInstance) return actual.useCallback(fn, deps)
      const inst = activeInstance
      const idx = inst.cursor++
      const prev = inst.slots[idx] as { fn: T; deps: readonly unknown[] } | undefined
      if (prev && !depsChanged(prev.deps, deps)) return prev.fn
      inst.slots[idx] = { fn, deps }
      return fn
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      if (useRealReact || !activeInstance) return actual.useEffect(create, deps)
      const inst = activeInstance
      const idx = inst.cursor++
      const prev = inst.effects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
        inst.pendingEffects.push(idx)
      }
    },
  }
})

function samplePlugin(overrides: Partial<InstalledKettuPlugin> = {}): InstalledKettuPlugin {
  return {
    id: 'p0123456789ab',
    source: { kind: 'local', path: '/tmp/plugin' },
    development: true,
    enabled: true,
    installedAt: 1000,
    updatedAt: 1000,
    revision: null,
    origin: null,
    contents: {
      name: 'demo',
      title: 'Demo Plugin',
      description: 'Demo',
      version: '1.0.0',
      author: null,
      homepage: null,
      repository: null,
      license: null,
      titles: {},
      descriptions: {},
      kettu: null,
      icon: null,
      skills: [],
      servers: [],
      commands: [],
      roles: [],
      workflows: [],
      themes: [],
      templates: [],
      script: { entry: 'sh.kettu/main.js', api: 1 },
      permissions: [],
      events: [],
      settings: [
        { key: 'appId', type: 'string', title: 'App ID', required: true },
        { key: 'appSecret', type: 'secret', title: 'App Secret', required: true },
      ],
      tools: [],
      views: [{ id: 'status', kind: 'detail', title: { en: 'Status' }, page: true, pane: true }],
      actions: [],
      mentions: [],
      links: [],
      channels: [],
      botChannels: [],
      hooks: false,
      warnings: [],
    },
    kept: { skills: [], servers: [], workflows: [] },
    skipped: [],
    previous: null,
    held: null,
    updateError: null,
    values: { appId: '' },
    secretsSet: [],
    channelKinds: {},
    scriptState: 'idle',
    status: null,
    toolAgents: 'all',
    ...overrides,
  }
}

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('pluginViewRevision and surface revision', () => {
  it('changes when updatedAt, enabled, values or secretsSet change, ignores key order and status', () => {
    const base = samplePlugin({
      updatedAt: 100,
      values: { a: '1', b: '2' },
      secretsSet: ['s1', 's2'],
      status: 'Connected',
    })
    const sameDifferentOrder = samplePlugin({
      updatedAt: 100,
      values: { b: '2', a: '1' },
      secretsSet: ['s2', 's1'],
      status: 'Different status line',
    })
    expect(pluginViewRevision(base)).toBe(pluginViewRevision(sameDifferentOrder))

    expect(pluginViewRevision(samplePlugin({ ...base, updatedAt: 101 }))).not.toBe(
      pluginViewRevision(base),
    )
    expect(pluginViewRevision(samplePlugin({ ...base, enabled: false }))).not.toBe(
      pluginViewRevision(base),
    )
    expect(pluginViewRevision(samplePlugin({ ...base, values: { a: '1', b: '3' } }))).not.toBe(
      pluginViewRevision(base),
    )
    expect(pluginViewRevision(samplePlugin({ ...base, secretsSet: ['s1'] }))).not.toBe(
      pluginViewRevision(base),
    )

    // Side panel surfaces use the same revision fingerprint so PluginPane reloads on setting edits.
    const [surface1] = surfacesOf([base])
    const [surface2] = surfacesOf([samplePlugin({ ...base, values: { a: 'changed', b: '2' } })])
    expect(surface1!.revision).not.toBe(surface2!.revision)
  })
})

describe('usePluginView revision-driven hot refresh', () => {
  beforeEach(() => {
    useRealReact = false
  })

  afterEach(() => {
    useRealReact = false
  })

  it('re-fetches viewData in place when revision changes without flashing loading or losing stack', async () => {
    const calls: { viewId: string; params: unknown }[] = []
    const resolvers: ((value: PluginViewResult) => void)[] = []
    const request = vi.fn((method: string, params: unknown) => {
      if (method !== 'plugins.viewData') throw new Error(`Unexpected method: ${method}`)
      const p = params as { viewId: string; params?: unknown }
      calls.push({ viewId: p.viewId, params: p.params })
      return new Promise<PluginViewResult>((resolve) => {
        resolvers.push(resolve)
      })
    }) as unknown as HostRequest

    let revision = 'rev-1'
    const entry = { view: 'status', params: {} }
    const { usePluginView } = await import('./use-plugin-view')
    const hook = mountHook(() => usePluginView(request, 'p0123456789ab', entry, revision))

    expect(hook.current.state).toEqual({ status: 'loading' })
    expect(calls).toHaveLength(1)

    // Initial load: action button is disabled until credentials are saved.
    resolvers.shift()!({
      ok: true,
      view: {
        kind: 'detail',
        title: 'Waiting for credentials',
        actions: [{ id: 'test', label: 'Test connection', disabled: true }],
      },
    })
    await flushMicrotasks()
    expect(hook.current.state).toMatchObject({
      status: 'ready',
      view: {
        title: 'Waiting for credentials',
        actions: [{ id: 'test', disabled: true }],
      },
    })

    // Navigate to a nested view to verify revision refresh preserves the navigation stack.
    hook.current.open({ view: 'details', params: { id: '42' } })
    expect(hook.current.depth).toBe(2)
    expect(calls).toHaveLength(2)
    resolvers.shift()!({
      ok: true,
      view: {
        kind: 'detail',
        title: 'Nested v1',
        actions: [{ id: 'test', label: 'Test connection', disabled: true }],
      },
    })
    await flushMicrotasks()
    expect(hook.current.state).toMatchObject({ status: 'ready', view: { title: 'Nested v1' } })

    // Settings/secret saved -> revision changes -> refreshes in place with refreshing=true.
    revision = 'rev-2'
    hook.rerender()
    expect(calls).toHaveLength(3)
    expect(calls[2]).toEqual({ viewId: 'details', params: { id: '42' } })
    expect(hook.current.depth).toBe(2)
    expect(hook.current.refreshing).toBe(true)
    // Previous content stays visible instead of flashing back to loading.
    expect(hook.current.state).toMatchObject({ status: 'ready', view: { title: 'Nested v1' } })

    // Another rapid revision bump supersedes call #3 before it answers.
    revision = 'rev-3'
    hook.rerender()
    expect(calls).toHaveLength(4)

    // Call #4 resolves first with unlocked button.
    resolvers[1]!({
      ok: true,
      view: {
        kind: 'detail',
        title: 'Connected',
        actions: [{ id: 'test', label: 'Test connection', disabled: false }],
      },
    })
    await flushMicrotasks()
    expect(hook.current.refreshing).toBe(false)
    expect(hook.current.state).toMatchObject({
      status: 'ready',
      view: {
        title: 'Connected',
        actions: [{ id: 'test', disabled: false }],
      },
    })

    // Stale call #3 resolves late and must be ignored.
    resolvers[0]!({
      ok: true,
      view: {
        kind: 'detail',
        title: 'Stale',
        actions: [{ id: 'test', label: 'Test connection', disabled: true }],
      },
    })
    await flushMicrotasks()
    expect(hook.current.state).toMatchObject({
      status: 'ready',
      view: {
        title: 'Connected',
        actions: [{ id: 'test', disabled: false }],
      },
    })

    hook.unmount()
  })
})

describe('PluginView bar, StatusSection and PluginPane wiring', () => {
  beforeEach(() => {
    useRealReact = true
    vi.stubGlobal('window', {
      kettu: {
        platform: 'darwin',
        client: 'desktop',
        systemLocale: 'en',
      },
    })
  })

  afterEach(() => {
    useRealReact = false
    vi.unstubAllGlobals()
  })

  it('renders the refresh bar by default so embedded status views always have manual refresh', async () => {
    const { PluginView } = await import('./plugin-view')
    const request = vi.fn(() => new Promise(() => {})) as unknown as HostRequest
    const html = renderToStaticMarkup(
      createElement(PluginView, {
        request,
        pluginId: 'p0123456789ab',
        viewId: 'status',
        revision: 'rev-1',
      }),
    )
    expect(html).toContain('kpv-bar')
    expect(html).toContain('kpv-refresh')
  })

  it('renders StatusSection with the refresh bar visible and updates PluginView revision on setting edits', async () => {
    const { HostScopeContext, LOCAL_SCOPE } = await import('@renderer/stores/host-scope')
    const { StatusSection } = await import('@renderer/features/marketplace/plugin-home')
    const request = vi.fn(() => new Promise(() => {})) as unknown as HostRequest
    const scope = { ...LOCAL_SCOPE, request }

    const before = samplePlugin({ updatedAt: 100, values: { appId: '' }, secretsSet: [] })
    const after = samplePlugin({
      updatedAt: 101,
      values: { appId: 'app-1' },
      secretsSet: ['appSecret'],
    })

    const html = renderToStaticMarkup(
      createElement(
        HostScopeContext.Provider,
        { value: scope },
        createElement(StatusSection, { plugin: before }),
      ),
    )
    expect(html).toContain('kpv-bar')
    expect(html).toContain('kpv-refresh')
    expect(pluginViewRevision(after)).not.toBe(pluginViewRevision(before))
  })

  it('renders PluginPane with surface revision and switches out of SetUp once required settings are filled', async () => {
    const { usePluginSurfacesStore } = await import('@renderer/stores/plugin-surfaces')
    const { openPluginPane } = await import('@renderer/stores/view')
    const { default: PluginPane } = await import('./plugin-pane')

    const missingPlugin = samplePlugin({ updatedAt: 100, values: { appId: '' }, secretsSet: [] })
    const readyPlugin = samplePlugin({
      updatedAt: 101,
      values: { appId: 'app-1' },
      secretsSet: ['appSecret'],
    })

    openPluginPane('s1', { pluginId: missingPlugin.id, viewId: 'status' })

    usePluginSurfacesStore.setState({
      byHost: {
        '': { plugins: surfacesOf([missingPlugin]), settings: [], loaded: true },
      },
    })
    const setupHtml = renderToStaticMarkup(
      createElement(PluginPane, { panel: 's1', projectPath: '/repo' }),
    )
    expect(setupHtml).toContain('setup.title')
    expect(setupHtml).not.toContain('kpv-refresh')

    // Once settings and secret are saved, surfacesOf produces a new revision with no missing
    // fields and PluginPane renders PluginView with its refresh bar.
    const nextSurfaces = surfacesOf([readyPlugin])
    expect(nextSurfaces[0]!.missing).toEqual([])
    expect(nextSurfaces[0]!.revision).toBe(pluginViewRevision(readyPlugin))
    usePluginSurfacesStore.setState({
      byHost: {
        '': { plugins: nextSurfaces, settings: [], loaded: true },
      },
    })
    const readyHtml = renderToStaticMarkup(
      createElement(PluginPane, { panel: 's1', projectPath: '/repo' }),
    )
    expect(readyHtml).toContain('kpv-refresh')
    expect(readyHtml).not.toContain('setup.title')
  })

  it('queues a follow-up loadPluginSurfaces read when plugins.changed arrives mid-flight', async () => {
    vi.resetModules()
    const firstPlugin = samplePlugin({ updatedAt: 100, values: { appId: 'a' } })
    const secondPlugin = samplePlugin({ updatedAt: 101, values: { appId: 'b' } })
    let releaseFirst!: (value: { plugins: InstalledKettuPlugin[] }) => void
    let calls = 0
    vi.doMock('@renderer/lib/host', () => ({
      hostAt: () => {
        calls++
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve
          })
        }
        return Promise.resolve({ plugins: [secondPlugin] })
      },
      errorMessage: (error: unknown) => String(error),
    }))
    try {
      const mod = await import('@renderer/stores/plugin-surfaces')
      const first = mod.loadPluginSurfaces('remote-2')
      const second = mod.loadPluginSurfaces('remote-2')
      releaseFirst({ plugins: [firstPlugin] })
      await Promise.all([first, second])
      await flushMicrotasks()
      expect(calls).toBe(2)
      expect(mod.usePluginSurfacesStore.getState().byHost['remote-2']?.plugins[0]?.revision).toBe(
        pluginViewRevision(secondPlugin),
      )
    } finally {
      vi.doUnmock('@renderer/lib/host')
    }
  })
})
