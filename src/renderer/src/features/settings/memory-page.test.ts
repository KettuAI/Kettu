import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import enSettings from '@shared/locales/en/settings.json'
import type { MemoryEntry } from '@shared/memory'

const state = vi.hoisted(() => ({
  hostId: null as string | null,
  entries: [] as MemoryEntry[],
}))

vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)

vi.mock('@hugeicons/react', () => ({
  HugeiconsIcon: ({ icon }: { icon: unknown }) =>
    createElement('span', { 'data-icon': String(icon) }),
}))

// In renderToStaticMarkup (SSR), React reads Zustand's getInitialState instead of live getState.
// Wrap zustand's `create` so selector reads during static markup reflect current store state.
vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  const make = <T>(initializer: StateCreator<T, [], []>) => {
    const api = actual.createStore(initializer)
    const read = <U = T>(selector?: (state: T) => U): U =>
      selector ? selector(api.getState()) : (api.getState() as unknown as U)
    return Object.assign(read, api)
  }
  const create = <T>(initializer?: StateCreator<T, [], []>) =>
    initializer ? make(initializer) : (fn: StateCreator<T, [], []>) => make(fn)
  return { ...actual, create }
})

vi.mock('@renderer/stores/host-scope', () => ({
  useHostScope: () => ({
    hostId: state.hostId,
    request: vi.fn(),
  }),
}))

vi.mock('./memory-data', () => ({
  useMemoryEntries: () => ({
    value: state.entries,
    error: null,
    retry: vi.fn(),
  }),
  useProjectName: (_hostId: string | null, project: string | null) =>
    project ? (project.split('/').at(-1) ?? '') : '',
  writerName: () => null,
  useImportScan: () => ({ value: null, error: null, retry: vi.fn() }),
}))

vi.mock('@renderer/features/session/markdown', () => ({
  Markdown: ({ markdown }: { markdown: string }) => createElement('div', null, markdown),
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/stores/view', () => ({
  openSession: vi.fn(),
  openSettingsItem: vi.fn(),
  useViewStore: { subscribe: vi.fn() },
}))

vi.mock('@renderer/stores/memory', () => ({
  chooseMemoryProject: vi.fn(),
}))

const i18n = i18next.createInstance()

function makeEntry(id: string): MemoryEntry {
  return {
    id,
    title: 'Bot escalation policy',
    description: 'Ask before force pushing.',
    body: 'Always ask the maintainer before force pushing.',
    createdAt: 1_000,
    updatedAt: 1_000,
    source: { agentId: null, sessionId: null },
  }
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    ns: ['settings'],
    defaultNS: 'settings',
    resources: { en: { settings: enSettings } },
    interpolation: { escapeValue: false },
  })
})

beforeEach(() => {
  state.hostId = null
  state.entries = [makeEntry('bot-rule')]
  vi.stubGlobal('window', {
    kettu: {
      platform: 'darwin',
      hostPlatform: () => 'darwin',
    },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Settings memory views with bot scope (#3163)', () => {
  type Loaded = {
    MemoryEntryPage: typeof import('./memory-page').MemoryEntryPage
    EmptyLayer: typeof import('./memory-rows').EmptyLayer
    memoryItemKey: typeof import('./memory-items').memoryItemKey
    useBotsStore: typeof import('@renderer/stores/bots').useBotsStore
  }
  let mods: Loaded

  beforeAll(async () => {
    vi.stubGlobal('window', {
      kettu: {
        platform: 'darwin',
        hostPlatform: () => 'darwin',
      },
    })
    const [{ MemoryEntryPage }, { EmptyLayer }, { memoryItemKey }, { useBotsStore }] =
      await Promise.all([
        import('./memory-page'),
        import('./memory-rows'),
        import('./memory-items'),
        import('@renderer/stores/bots'),
      ])
    mods = { MemoryEntryPage, EmptyLayer, memoryItemKey, useBotsStore }
  }, 30_000)

  it('renders the Bot name in LayerTag when viewing a local Bot memory entry', () => {
    mods.useBotsStore.setState({
      byId: {
        'bot-1': { id: 'bot-1', name: 'Release Coordinator' } as never,
      },
    })
    const item = mods.memoryItemKey({ layer: 'bot', botId: 'bot-1' }, 'bot-rule')
    const html = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(mods.MemoryEntryPage, { item })),
    )
    expect(html).toContain('data-icon="RoboticIcon"')
    expect(html).toContain('Release Coordinator')
    expect(html).toContain('Bot escalation policy')
  })

  it('falls back to the generic Bot label when the Bot is unknown or on a remote host', () => {
    mods.useBotsStore.setState({
      byId: {
        'bot-1': { id: 'bot-1', name: 'Release Coordinator' } as never,
      },
    })

    const unknownItem = mods.memoryItemKey({ layer: 'bot', botId: 'bot-missing' }, 'bot-rule')
    const unknownHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(mods.MemoryEntryPage, { item: unknownItem }),
      ),
    )
    expect(unknownHtml).toContain('data-icon="RoboticIcon"')
    expect(unknownHtml).toContain('>Bot<')

    state.hostId = 'remote-host-1'
    const remoteItem = mods.memoryItemKey({ layer: 'bot', botId: 'bot-1' }, 'bot-rule')
    const remoteHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(mods.MemoryEntryPage, { item: remoteItem }),
      ),
    )
    expect(remoteHtml).toContain('>Bot<')
    expect(remoteHtml).not.toContain('Release Coordinator')
  })

  it('renders Bot-specific empty copy in EmptyLayer for bot scope', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(mods.EmptyLayer, {
          scope: { layer: 'bot', botId: 'bot-1' },
          projectName: '',
        }),
      ),
    )
    expect(html).toContain('Nothing in Bot memory yet')
    expect(html).not.toContain('Nothing remembered for  yet')
  })
})
