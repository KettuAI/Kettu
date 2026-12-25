import http from 'node:http'
import https from 'node:https'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { guardKettuFetch, isKettuServiceUrl } from '@shared/kettu-hosts'
import {
  effectiveDesktopCloudEnabled,
  effectiveDesktopMarketplaceCatalogEnabled,
  isOnboardingModeSelected,
} from '@shared/settings'
import { runMarketCall } from '../../main/market-api'
import { SettingsStore } from '../../main/settings'
import { hostSettings } from '../../main/settings-schema'
import { AgentHost } from '../host'

interface InterceptedRequest {
  layer: 'fetch' | 'http' | 'https'
  url: string
}

function urlFromNodeRequest(
  protocol: 'http:' | 'https:',
  input: string | URL | http.RequestOptions,
): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  const host = input.hostname ?? input.host ?? 'localhost'
  const port = input.port ? `:${input.port}` : ''
  const reqPath = input.path ?? '/'
  return `${protocol}//${host}${port}${reqPath}`
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve()
  }
}

describe('fresh onboarding network isolation in agent-host', () => {
  let dir: string
  let host: AgentHost | null = null
  const recorded: InterceptedRequest[] = []

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-onboarding-host-'))
    recorded.length = 0
    vi.useFakeTimers({
      toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'],
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        recorded.push({ layer: 'fetch', url })
        return new Response(JSON.stringify({ ok: false }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )

    vi.spyOn(http, 'request').mockImplementation(((input: string | URL | http.RequestOptions) => {
      recorded.push({ layer: 'http', url: urlFromNodeRequest('http:', input) })
      throw new Error('Outbound http.request blocked in test')
    }) as typeof http.request)

    vi.spyOn(https, 'request').mockImplementation(((input: string | URL | http.RequestOptions) => {
      recorded.push({ layer: 'https', url: urlFromNodeRequest('https:', input) })
      throw new Error('Outbound https.request blocked in test')
    }) as typeof https.request)
  })

  afterEach(async () => {
    vi.useRealTimers()
    if (host) {
      await host.shutdown()
      host = null
    }
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  async function startFreshDesktopHost() {
    const store = await SettingsStore.load(dir)
    const buildSettings = () => {
      const current = store.get()
      return hostSettings(current, 'en', {
        onboardingPending: !isOnboardingModeSelected(current.onboarding),
      })
    }
    const rawFetch = async (url: string, init?: RequestInit): Promise<Response> =>
      globalThis.fetch(url, init)
    const cloudOn = () => effectiveDesktopCloudEnabled(store.get())
    const marketCatalogOn = () => effectiveDesktopMarketplaceCatalogEnabled(store.get())
    const accountFetch = guardKettuFetch(rawFetch, cloudOn, ['https://www.kettu.sh'])
    const publicMarketFetch = guardKettuFetch(rawFetch, cloudOn, ['https://www.kettu.sh'], {
      publicMarketplace: marketCatalogOn,
    })

    let started: AgentHost | null = null
    const firstStartSeen = Promise.withResolvers<void>()
    host = await AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: buildSettings(),
      baseEnv: {
        PATH: '',
        HOME: dir,
        USERPROFILE: dir,
      },
      send: (message) => {
        if (message.type === 'host:first-start') {
          firstStartSeen.resolve()
          return
        }
        if (message.type !== 'host:market-call') return
        void runMarketCall(message.call, {
          base: 'https://www.kettu.sh',
          fetch: accountFetch,
          anonymousFetch: publicMarketFetch,
          withToken: () => Promise.reject(new Error('signed_out')),
          signedOut: () => true,
          allowAnonymous: marketCatalogOn,
        }).then((answer) => {
          const deliver = () => {
            if (started) started.marketResult(message.callId, answer)
            else queueMicrotask(deliver)
          }
          deliver()
        })
      },
    })
    started = host
    await firstStartSeen.promise
    return { store, buildSettings, host }
  }

  it('sends no request to Kettu servers or update registries while waiting on onboarding', async () => {
    const { store } = await startFreshDesktopHost()
    expect(store.get().onboarding).toEqual({ done: false, step: 'welcome' })

    // Advance well past all startup delays (plugin recalls at 0 s, provider manifest and harness
    // manifest / ACP registry at 60 s, plugin update checks at 60 s).
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await flushMicrotasks()

    expect(recorded.filter((req) => isKettuServiceUrl(req.url))).toEqual([])
    expect(recorded).toEqual([])
  })

  it('keeps Kettu servers silent after selecting Local mode while catching up non-Kettu agent checks', async () => {
    const { store, buildSettings, host: started } = await startFreshDesktopHost()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(recorded).toEqual([])

    store.update({ cloud: { enabled: false }, onboarding: { step: 'agents' } })
    await started.updateSettings(buildSettings())
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await flushMicrotasks()

    expect(recorded.filter((req) => isKettuServiceUrl(req.url))).toEqual([])
    expect(
      recorded.some(
        (req) => req.url === 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
      ),
    ).toBe(true)
  })

  it('catches up Kettu recalls, harnesses, and providers manifests immediately after selecting Account mode', async () => {
    const { store, buildSettings, host: started } = await startFreshDesktopHost()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(recorded).toEqual([])

    store.update({ cloud: { enabled: true }, onboarding: { step: 'sign-in' } })
    await started.updateSettings(buildSettings())
    await flushMicrotasks()

    const urls = recorded.map((req) => req.url)
    expect(urls).toContain('https://www.kettu.sh/api/v1/marketplace/plugin-recalls')
    expect(urls).toContain('https://download.kettu.sh/harnesses.json')
    expect(urls).toContain('https://download.kettu.sh/providers.json')
  })
})
