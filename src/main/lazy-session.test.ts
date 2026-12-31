import type { ProxyConfig, Session } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { WINDOW_PROXY } from './artifacts/policy'
import { serveArtifacts } from './artifacts/protocol'
import { lazyFixedSession, LazySessionPool } from './lazy-session'
import { createDesktopNetworkGate } from './onboarding-network-gate'

const direct: ProxyConfig = { mode: 'direct' }
const system: ProxyConfig = { mode: 'system' }
const url = 'https://example.test/'
const base = 'https://account.test'
const catalog = `${base}/api/v1/marketplace/directory`

function network(enabled: boolean) {
  const settings = {
    ...DEFAULT_SETTINGS,
    onboarding: { ...DEFAULT_SETTINGS.onboarding, done: true },
    cloud: { ...DEFAULT_SETTINGS.cloud, enabled, marketplaceCatalog: true },
  }
  const gate = createDesktopNetworkGate(() => settings, base)
  return { gate, cloud: settings.cloud }
}

function setup() {
  const target = {
    setProxy: vi.fn<Session['setProxy']>(async () => {}),
    clearAuthCache: vi.fn(async (): Promise<void> => {}),
    clearCache: vi.fn(async (): Promise<void> => {}),
    fetch: vi.fn(async (): Promise<Response> => new Response('ok')),
  }
  const fromPartition = vi.fn(() => target as unknown as Session)
  const onCreated = vi.fn<(session: Session) => void>()
  const pool = new LazySessionPool({ fromPartition, onCreated, proxy: direct })
  const first = pool.partition('first')
  const second = pool.partition('second', { cache: false })
  return { pool, first, second, target, fromPartition, onCreated }
}

describe('lazy session network boundary', () => {
  it('does not open partitions for proxy changes or cache cleanup', async () => {
    const { pool, second, target, fromPartition, onCreated } = setup()
    await pool.updateProxy(system)
    await pool.clearCaches()
    expect(fromPartition).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
    expect(target.clearCache).not.toHaveBeenCalled()
    await second.get()
    expect(fromPartition).toHaveBeenCalledWith('second', { cache: false })
    expect(target.setProxy).toHaveBeenCalledWith(system)
    expect(target.clearAuthCache).not.toHaveBeenCalled()
  })

  it('guards synchronously and shares proxy setup across concurrent first requests', async () => {
    const { first, target, fromPartition, onCreated } = setup()
    const proxy = Promise.withResolvers<void>()
    target.setProxy.mockReturnValueOnce(proxy.promise)
    const requests = [first.fetch(url), first.fetch(url)]
    expect(fromPartition).toHaveBeenCalledTimes(1)
    expect(onCreated).toHaveBeenCalledExactlyOnceWith(target)
    expect(onCreated).toHaveBeenCalledBefore(target.setProxy)
    expect(target.setProxy).toHaveBeenCalledExactlyOnceWith(direct)
    await Promise.resolve()
    expect(target.fetch).not.toHaveBeenCalled()
    proxy.resolve()
    await Promise.all(requests)
    expect(target.fetch).toHaveBeenCalledTimes(2)
  })

  it('updates and clears only live partitions, leaving later ones on the latest proxy', async () => {
    const { pool, first, second, target, fromPartition } = setup()
    await first.get()
    await pool.updateProxy(system)
    await pool.clearCaches()
    expect(fromPartition).toHaveBeenCalledTimes(1)
    expect(target.setProxy.mock.calls).toEqual([[direct], [system]])
    expect(target.clearAuthCache).toHaveBeenCalledTimes(1)
    expect(target.clearCache).toHaveBeenCalledTimes(1)
    await second.get()
    expect(target.setProxy.mock.calls).toEqual([[direct], [system], [system]])
  })

  it('holds a first fetch through a racing proxy change and authentication reset', async () => {
    const { pool, first, target } = setup()
    const proxy = Promise.withResolvers<void>()
    const auth = Promise.withResolvers<void>()
    target.setProxy.mockReturnValueOnce(proxy.promise)
    target.clearAuthCache.mockReturnValueOnce(auth.promise)
    const request = first.fetch(url)
    const update = pool.updateProxy(system)
    expect(target.setProxy).toHaveBeenCalledTimes(1)
    proxy.resolve()
    await vi.waitFor(() => expect(target.clearAuthCache).toHaveBeenCalledTimes(1))
    expect(target.fetch).not.toHaveBeenCalled()
    auth.resolve()
    await Promise.all([request, update])
    expect(target.fetch).toHaveBeenCalledTimes(1)
  })

  it('refuses account traffic before creation and keeps public catalog reads anonymous', async () => {
    const { first, second, target, fromPartition } = setup()
    const { gate } = network(false)
    const account = first.guardedFetch(gate, { extraUrls: [base] })
    const market = second.guardedFetch(gate, { extraUrls: [base], publicMarketplace: true })
    await expect(account(catalog)).rejects.toThrow()
    await expect(market(catalog, { credentials: 'include' })).rejects.toThrow()
    expect(fromPartition).not.toHaveBeenCalled()
    await market(catalog)
    expect(target.fetch).toHaveBeenCalledExactlyOnceWith(catalog, {
      credentials: 'omit',
      redirect: 'error',
    })
  })

  it('revokes a token request while the initial proxy is pending', async () => {
    const { first, target } = setup()
    const { gate, cloud } = network(true)
    const proxy = Promise.withResolvers<void>()
    target.setProxy.mockReturnValueOnce(proxy.promise)
    const send = first.guardedFetch(gate, { extraUrls: [base] })
    const request = send(`${base}/publish`, { headers: { Authorization: 'Bearer test' } })
    await Promise.resolve()
    expect(target.setProxy).toHaveBeenCalledOnce()
    cloud.enabled = false
    proxy.resolve()
    await expect(request).rejects.toThrow()
    expect(target.fetch).not.toHaveBeenCalled()
  })

  it('rechecks the network gate after a non-lazy session readiness wait', async () => {
    const { target, fromPartition } = setup()
    const { gate, cloud } = network(true)
    const ready = Promise.withResolvers<void>()
    const send = gate.sessionFetch(fromPartition(), () => ready.promise, { extraUrls: [base] })
    const request = send(`${base}/share`, { method: 'POST' })
    cloud.enabled = false
    ready.resolve()
    await expect(request).rejects.toThrow()
    expect(target.fetch).not.toHaveBeenCalled()
  })

  it('rechecks anonymous catalog access after the latest proxy barrier', async () => {
    const { pool, first, target } = setup()
    const { gate, cloud } = network(true)
    const initial = Promise.withResolvers<void>()
    const proxy = Promise.withResolvers<void>()
    target.setProxy.mockReturnValueOnce(initial.promise).mockReturnValueOnce(proxy.promise)
    const send = first.guardedFetch(gate, { extraUrls: [base], publicMarketplace: true })
    const request = send(catalog)
    await Promise.resolve()
    const update = pool.updateProxy(system)
    initial.resolve()
    await vi.waitFor(() => expect(target.setProxy).toHaveBeenCalledTimes(2))
    expect(target.fetch).not.toHaveBeenCalled()
    cloud.enabled = false
    proxy.resolve()
    await Promise.all([request, update])
    expect(target.fetch).toHaveBeenCalledExactlyOnceWith(catalog, {
      credentials: 'omit',
      redirect: 'error',
    })
  })

  it('refuses a pending public read when the catalog is disabled', async () => {
    const { first, target } = setup()
    const { gate, cloud } = network(false)
    const proxy = Promise.withResolvers<void>()
    target.setProxy.mockReturnValueOnce(proxy.promise)
    const send = first.guardedFetch(gate, { extraUrls: [base], publicMarketplace: true })
    const request = send(catalog)
    await Promise.resolve()
    expect(target.setProxy).toHaveBeenCalledOnce()
    cloud.marketplaceCatalog = false
    proxy.resolve()
    await expect(request).rejects.toThrow()
    expect(target.fetch).not.toHaveBeenCalled()
  })

  it('retries failed request filter registration on the same Electron session', async () => {
    const { first, target, onCreated } = setup()
    const { gate } = network(true)
    const register = vi.fn().mockImplementationOnce(() => {
      throw new Error('registration failed')
    })
    Object.assign(target, { webRequest: { onBeforeRequest: register } })
    onCreated.mockImplementation((session) => gate.guardSessions([session]))
    await expect(first.fetch(url)).rejects.toThrow('registration failed')
    expect(target.fetch).not.toHaveBeenCalled()
    await first.fetch(url)
    expect(register).toHaveBeenCalledTimes(2)
    expect(register.mock.invocationCallOrder[1]).toBeLessThan(
      target.fetch.mock.invocationCallOrder[0]!,
    )
    expect(target.fetch).toHaveBeenCalledOnce()
  })

  it('fails closed when installation of the guard or proxy fails', async () => {
    const { first, target, onCreated } = setup()
    onCreated.mockImplementationOnce(() => {
      throw new Error('guard failed')
    })
    await expect(first.fetch(url)).rejects.toThrow('guard failed')
    expect(target.setProxy).not.toHaveBeenCalled()
    target.setProxy.mockRejectedValueOnce(new Error('proxy failed'))
    await expect(first.fetch(url)).rejects.toThrow('proxy failed')
    expect(target.fetch).not.toHaveBeenCalled()
  })
})

describe('offscreen session isolation', () => {
  it('retries a failed proxy without reinstalling the protocol or listeners', async () => {
    const { target, fromPartition: create } = setup()
    target.setProxy.mockRejectedValueOnce(new Error('proxy failed'))
    const handle = vi.fn()
    Object.assign(target, { protocol: { handle } })
    const protocol = vi.fn((session: Session) =>
      serveArtifacts(session, {
        contentDir: '',
        artifactOf: () => undefined,
        content: async () => ({ kind: 'failed' }),
        selected: null,
      }),
    )
    const filter = vi.fn()
    const permissions = vi.fn()
    const downloads = vi.fn()
    const get = lazyFixedSession(create, [protocol, filter, permissions, downloads], WINDOW_PROXY)
    expect(create).not.toHaveBeenCalled()
    const first = get()
    expect(get()).toBe(first)
    await expect(first).rejects.toThrow('proxy failed')
    const retry = get()
    expect(get()).toBe(retry)
    await expect(retry).resolves.toBe(target)
    expect(create).toHaveBeenCalledOnce()
    expect(handle).toHaveBeenCalledOnce()
    expect(target.setProxy.mock.calls).toEqual([[WINDOW_PROXY], [WINDOW_PROXY]])
    for (const install of [protocol, filter, permissions, downloads]) {
      expect(install).toHaveBeenCalledExactlyOnceWith(target)
      expect(install).toHaveBeenCalledBefore(target.setProxy)
    }
  })
})
