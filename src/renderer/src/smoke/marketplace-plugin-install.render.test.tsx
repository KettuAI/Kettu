import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PluginPlan, PluginSource } from '@shared/plugins'
import type { HostsStatus } from '@shared/remote/hosts'
import { Toaster } from '@renderer/components/ui/toast'
import { PluginAsk } from '@renderer/features/marketplace/plugin-ask'
import {
  pluginInstallHostClosed,
  usePluginInstall,
  useSourceProgress,
  useSourceReading,
} from '@renderer/features/marketplace/plugin-hooks'
import { PluginInstallHost } from '@renderer/features/marketplace/plugin-install-host'
import { applyLanguage } from '@renderer/lib/i18n'
import { HostScopeContext, LOCAL_SCOPE, type HostScope } from '@renderer/stores/host-scope'
import { useHostsStore } from '@renderer/stores/hosts'
import {
  createMarketplaceStore,
  pluginProgressed,
  type MarketplaceStoreHook,
} from '@renderer/stores/marketplace'
import { useViewStore } from '@renderer/stores/view'

const SOURCE: PluginSource = { kind: 'kettu', id: 'theme-widgets' }
const SECOND_SOURCE: PluginSource = { kind: 'kettu', id: 'code-notes' }

function makePlan(token = 'tok-1', title = 'Theme Widgets', source = SOURCE): PluginPlan {
  return {
    token,
    source,
    contents: {
      name: source.kind === 'kettu' ? source.id : 'theme-widgets',
      title,
      description: 'Widgets theme plugin',
      version: '1.0.0',
      author: 'acme',
      homepage: null,
      repository: null,
      license: 'MIT',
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
      allows: [],
      settings: [],
      script: null,
      permissions: [],
      events: [],
      tools: [],
      views: [],
      mentions: [],
      links: [],
      hooks: false,
      warnings: [],
    },
    replaces: null,
    blocked: null,
    recall: null,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeHost(
  onInspect: (source: PluginSource) => Promise<PluginPlan>,
  onDiscard: (token: string) => void = () => {},
  hostId: string | null = null,
) {
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'plugins.inspect') return onInspect(params.source as PluginSource)
    if (method === 'plugins.discard') {
      onDiscard(params.token as string)
      return undefined
    }
    return undefined
  })
  const useMarketplace: MarketplaceStoreHook = createMarketplaceStore(
    request as never,
    vi.fn().mockResolvedValue(undefined) as never,
  )
  const scope = {
    ...LOCAL_SCOPE,
    hostId,
    request,
    useMarketplaceStore: useMarketplace,
  } as unknown as HostScope
  return { scope, request, useMarketplace }
}

function ListPage({ onOpenDetail, onLeave }: { onOpenDetail: () => void; onLeave: () => void }) {
  const install = usePluginInstall()
  const reading = useSourceReading(SOURCE)
  return (
    <div>
      <button
        type="button"
        disabled={reading}
        onClick={() => void install.start(SOURCE, { meta: { publisher: 'acme' } })}
      >
        Install from list
      </button>
      <button
        type="button"
        onClick={() => void install.start(SECOND_SOURCE, { meta: { publisher: 'acme' } })}
      >
        Install second
      </button>
      <button type="button" onClick={onOpenDetail}>
        Open detail
      </button>
      <button type="button" onClick={onLeave}>
        Leave marketplace
      </button>
      {install.dialogs}
    </div>
  )
}

function DetailPage() {
  const install = usePluginInstall()
  const reading = useSourceReading(SOURCE)
  const progress = useSourceProgress(SOURCE)
  return (
    <div>
      <span data-testid="detail-reading">{reading ? 'reading' : 'idle'}</span>
      <span data-testid="detail-progress">
        {progress ? `${progress.done} / ${progress.total}` : 'none'}
      </span>
      <button type="button" onClick={() => void install.start(SOURCE)}>
        Install from detail
      </button>
      {install.dialogs}
    </div>
  )
}

function Harness({ scope }: { scope: HostScope }) {
  const [page, setPage] = useState<'list' | 'detail' | 'other'>('list')
  return (
    <HostScopeContext.Provider value={scope}>
      <Toaster />
      <PluginInstallHost />
      {page === 'list' && (
        <ListPage
          onOpenDetail={() => {
            useViewStore.setState({
              main: { kind: 'marketplace', item: 'community:theme-widgets', tab: 'plugins' },
            })
            setPage('detail')
          }}
          onLeave={() => {
            useViewStore.setState({ main: { kind: 'session', sessionId: 'sess-1' } })
            setPage('other')
          }}
        />
      )}
      {page === 'detail' && <DetailPage />}
      {page === 'other' && <div data-testid="other-page">Session</div>}
    </HostScopeContext.Provider>
  )
}

beforeEach(() => {
  applyLanguage('en')
  useHostsStore.setState({ status: null, kept: [] })
  useViewStore.setState({
    main: { kind: 'marketplace', tab: 'plugins' },
    settings: { open: false, section: null, item: null },
    hostFilter: null,
  })
})

afterEach(async () => {
  cleanup()
  // Flush the 1-tick StrictMode unmount defer so coordinator state resets cleanly between tests.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  vi.restoreAllMocks()
})

it('opens the consent dialog when navigating from list to detail before inspect completes', async () => {
  const inspect = deferred<PluginPlan>()
  const discarded: string[] = []
  const host = makeHost(
    () => inspect.promise,
    (token) => discarded.push(token),
  )

  render(<Harness scope={host.scope} />)

  fireEvent.click(screen.getByRole('button', { name: 'Install from list' }))
  await waitFor(() =>
    expect(host.request).toHaveBeenCalledWith('plugins.inspect', { source: SOURCE }),
  )

  // Navigate to detail page while inspect is still running: list unmounts.
  fireEvent.click(screen.getByRole('button', { name: 'Open detail' }))
  expect(screen.getByTestId('detail-reading').textContent).toBe('reading')

  // Clicking Install again on detail page while inspecting does not start a second inspect.
  fireEvent.click(screen.getByRole('button', { name: 'Install from detail' }))
  expect(host.request.mock.calls.filter(([method]) => method === 'plugins.inspect')).toHaveLength(1)

  await act(async () => {
    inspect.resolve(makePlan('tok-1', 'Theme Widgets'))
    await inspect.promise
  })

  expect(discarded).toEqual([])
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('Theme Widgets')
  expect(screen.getByTestId('detail-reading').textContent).toBe('idle')

  // Canceling discards the staged token.
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(discarded).toEqual(['tok-1']))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('shows a reminder toast with Review instead of interrupting when user moved to another page', async () => {
  const inspect = deferred<PluginPlan>()
  const discarded: string[] = []
  const host = makeHost(
    () => inspect.promise,
    (token) => discarded.push(token),
  )

  render(<Harness scope={host.scope} />)

  fireEvent.click(screen.getByRole('button', { name: 'Install from list' }))
  await waitFor(() =>
    expect(host.request).toHaveBeenCalledWith('plugins.inspect', { source: SOURCE }),
  )

  // Switch to a session page while inspect is running.
  fireEvent.click(screen.getByRole('button', { name: 'Leave marketplace' }))
  expect(screen.getByTestId('other-page')).toBeTruthy()

  await act(async () => {
    inspect.resolve(makePlan('tok-away', 'Theme Widgets'))
    await inspect.promise
  })

  // No consent dialog covers the session; a toast names the plugin with a Review action.
  expect(discarded).toEqual([])
  expect(screen.queryByRole('dialog')).toBeNull()
  const review = await screen.findByRole('button', { name: 'Review' })
  expect(document.body.textContent).toContain('Theme Widgets')

  // Clicking Review opens the confirmation card.
  fireEvent.click(review)
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('Theme Widgets')

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(discarded).toEqual(['tok-away']))
})

it('shows a failure toast even after leaving the Marketplace when inspect fails', async () => {
  const inspect = deferred<PluginPlan>()
  const host = makeHost(() => inspect.promise)

  render(<Harness scope={host.scope} />)

  fireEvent.click(screen.getByRole('button', { name: 'Install from list' }))
  await waitFor(() =>
    expect(host.request).toHaveBeenCalledWith('plugins.inspect', { source: SOURCE }),
  )

  fireEvent.click(screen.getByRole('button', { name: 'Leave marketplace' }))

  await act(async () => {
    inspect.reject(new Error('registry unreachable'))
    await inspect.promise.catch(() => {})
  })

  await waitFor(() => expect(document.body.textContent).toContain('registry unreachable'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(host.useMarketplace.getState().busy).toEqual([])
})

it('discards staged tokens and late in-flight inspections when the window closes (pagehide)', async () => {
  const firstInspect = deferred<PluginPlan>()
  const secondInspect = deferred<PluginPlan>()
  const discarded: string[] = []
  const host = makeHost(
    (source) =>
      source.kind === 'kettu' && source.id === 'theme-widgets'
        ? firstInspect.promise
        : secondInspect.promise,
    (token) => discarded.push(token),
  )

  render(<Harness scope={host.scope} />)

  fireEvent.click(screen.getByRole('button', { name: 'Install from list' }))
  fireEvent.click(screen.getByRole('button', { name: 'Install second' }))
  await waitFor(() =>
    expect(host.request.mock.calls.filter(([m]) => m === 'plugins.inspect')).toHaveLength(2),
  )

  // First plugin finishes inspecting and opens its consent card; second is still in flight.
  await act(async () => {
    firstInspect.resolve(makePlan('tok-staged', 'Theme Widgets', SOURCE))
    await firstInspect.promise
  })
  await screen.findByRole('dialog')

  // Window closes: staged token is released immediately.
  act(() => {
    window.dispatchEvent(new Event('pagehide'))
  })
  expect(discarded).toEqual(['tok-staged'])
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  // Second inspect resolves after window close: its token is discarded immediately too.
  await act(async () => {
    secondInspect.resolve(makePlan('tok-late', 'Code Notes', SECOND_SOURCE))
    await secondInspect.promise
  })
  expect(discarded).toEqual(['tok-staged', 'tok-late'])
})

it('releases staged tokens when a host disconnects or the user switches hosts', async () => {
  const inspect = deferred<PluginPlan>()
  const discarded: string[] = []
  const host = makeHost(
    () => inspect.promise,
    (token) => discarded.push(token),
    'mini',
  )

  useHostsStore.setState({
    status: {
      self: { hostId: 'local', name: 'This Mac', platform: 'darwin' },
      hosts: [
        {
          id: 'mini',
          name: 'Mini',
          platform: 'darwin',
          connection: { state: 'online', terminal: true },
          lastOnlineAt: Date.now(),
        },
      ],
    } as unknown as HostsStatus,
    kept: [],
  })

  render(<Harness scope={host.scope} />)

  fireEvent.click(screen.getByRole('button', { name: 'Install from list' }))
  await act(async () => {
    inspect.resolve(makePlan('tok-mini', 'Theme Widgets'))
    await inspect.promise
  })
  await screen.findByRole('dialog')

  // Disconnecting 'mini' discards the staged token and closes the dialog.
  act(() => {
    pluginInstallHostClosed('mini')
  })
  expect(discarded).toEqual(['tok-mini'])
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  // Starting another inspect on 'mini' while viewing All computers, then switching to 'local' releases it.
  const second = deferred<PluginPlan>()
  host.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === 'plugins.inspect') return second.promise
    if (method === 'plugins.discard') {
      discarded.push(params.token as string)
      return undefined
    }
    return undefined
  })
  fireEvent.click(screen.getByRole('button', { name: 'Install from list' }))
  await act(async () => {
    second.resolve(makePlan('tok-mini-2', 'Theme Widgets'))
    await second.promise
  })
  await screen.findByRole('dialog')

  act(() => {
    useViewStore.setState({ hostFilter: 'this-computer' })
  })
  expect(discarded).toEqual(['tok-mini', 'tok-mini-2'])
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('calls PluginAsk onDone when the app-level consent card closes', async () => {
  const inspect = deferred<PluginPlan>()
  const discarded: string[] = []
  const onDone = vi.fn()
  const requestSpy = vi.spyOn(LOCAL_SCOPE, 'request').mockImplementation((async (
    method: string,
    params: Record<string, unknown>,
  ) => {
    if (method === 'plugins.inspect') return inspect.promise
    if (method === 'plugins.discard') {
      discarded.push(params.token as string)
      return undefined
    }
    return undefined
  }) as typeof LOCAL_SCOPE.request)

  render(
    <HostScopeContext.Provider value={LOCAL_SCOPE}>
      <Toaster />
      <PluginInstallHost />
      <PluginAsk source={SOURCE} hostId={null} meta={{ publisher: 'acme' }} onDone={onDone} />
    </HostScopeContext.Provider>,
  )

  await waitFor(() =>
    expect(requestSpy).toHaveBeenCalledWith('plugins.inspect', { source: SOURCE }),
  )
  await act(async () => {
    inspect.resolve(makePlan('tok-ask', 'Theme Widgets'))
    await inspect.promise
  })
  await screen.findByRole('dialog')
  expect(onDone).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
  expect(discarded).toEqual(['tok-ask'])
})

it('shows download progress when pluginProgress events arrive and falls back cleanly without them (#12175)', async () => {
  const inspect = deferred<PluginPlan>()
  const host = makeHost(() => inspect.promise)

  render(<Harness scope={host.scope} />)

  // Before any progress event (older host), reading spins without progress text.
  fireEvent.click(screen.getByRole('button', { name: 'Install from list' }))
  await waitFor(() =>
    expect(host.request).toHaveBeenCalledWith('plugins.inspect', { source: SOURCE }),
  )
  fireEvent.click(screen.getByRole('button', { name: 'Open detail' }))
  expect(screen.getByTestId('detail-reading').textContent).toBe('reading')
  expect(screen.getByTestId('detail-progress').textContent).toBe('none')

  // Host emits market.pluginProgress events during download.
  act(() => {
    pluginProgressed({ id: 'theme-widgets', done: 120, total: 327 }, host.useMarketplace)
  })
  expect(screen.getByTestId('detail-progress').textContent).toBe('120 / 327')

  // Finishing clears busy and progress state.
  await act(async () => {
    inspect.resolve(makePlan('tok-prog', 'Theme Widgets'))
    await inspect.promise
  })
  expect(screen.getByTestId('detail-reading').textContent).toBe('idle')
  expect(screen.getByTestId('detail-progress').textContent).toBe('none')
  await screen.findByRole('dialog')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
})
