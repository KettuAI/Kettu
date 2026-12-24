// The start of the web client a relay the owner runs serves. There is no account: the relay is the
// page's own origin, which it reaches with no token, and every host paired through it is shown
// together. The hosts are kept for this relay's origin alone.

import { generateKeyPair } from '@shared/remote/noise'
import { BROWSER_PAIRING_PATH, type PairingPayload } from '@shared/remote/pairing'
import { relayOrigin, type HostRelay } from '@shared/remote/relay'
import { dialRelay } from '@shared/remote/relay-device'
import type { Hello } from '@shared/remote/protocol'
import type { RelayProblem } from '@shared/remote/hosts'
import type { Dial } from '@shared/remote/link'
import type { Paired, PairProgress } from '@shared/remote/pair'
import type { Transport } from '@shared/remote/transport'
import { webSocketTransport } from '@shared/remote/websocket-transport'
import { useWebHostStore } from '@renderer/stores/web-host'
import { installStaleChunkReload, stripRefreshQueryParam } from '../cache-refresh'
import { deviceName, type BrowserDevice } from '../device-name'
import { readPairingLink } from '../pairing-controller'
import type { DiscoveryPairController, OwnRelayPairing, PairingNotice } from '../pairing-page'
import type { WebSettings } from '../settings'
import { keepStorage, loadDevice, saveDevice, type WebDevice } from '../storage'
import { registerWebTeardown } from '../lock-lifecycle'
import {
  pairDiscoveredHost,
  type DiscoveryPairProgress,
  type HostedDiscoveredHost,
} from '../hosted/discovery'
import { HostPool } from '../host-pool'
import { homeHost, homeReached, leaveHome } from '../hosted/home'
import {
  loadHosts,
  replacedHost,
  sameHost,
  saveHosts,
  updateHosts,
  withHost,
  withoutHost,
  type AccountHosts,
  type HostedHost,
} from '../hosted/hosts'
import { extractOwnRelayKey, listOwnRelayHosts, relaySupportsHosts } from './discovery'

export interface RelayPageBase {
  settings: WebSettings
  browser: BrowserDevice
  client: Hello['client']
  root: HTMLElement
}

/** Why the page went back to pairing, for the page it reloads into. */
const NOTICE_KEY = 'kettu.notice'

/** 仅限当前浏览器标签页会话保存的自建中继访问密钥，供 `GET /v1/hosts` 发现使用。 */
const OWN_KEY_SESSION = 'kettu.ownRelayKey'

/** How long the relay has to join a host. */
const RELAY_TIMEOUT_MS = 15_000

/** This relay, the page's own origin, which is the only one it dials. */
const pageOrigin = (): string => (typeof location !== 'undefined' ? location.origin : '')

/** The hosts are kept apart for each relay a browser opened the page of. */
const recordKey = (): string => `relay:${pageOrigin()}`

function localStore(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}

function takeNotice(): PairingNotice {
  try {
    const notice = sessionStorage.getItem(NOTICE_KEY) === 'removed' ? 'removed' : null
    sessionStorage.removeItem(NOTICE_KEY)
    return notice
  } catch {
    return null
  }
}

/** Whether a host's relay (`urls`, `own`, or multi-relay `owns`) targets `targetOrigin`. */
export function isRelayAtOrigin(relay: HostRelay, targetOrigin: string): boolean {
  const normalized = relayOrigin(targetOrigin) ?? targetOrigin
  if (relay.own && relayOrigin(relay.own.url) === normalized) return true
  if (relay.owns?.some((entry) => relayOrigin(entry.url) === normalized)) return true
  return relay.urls.some((url) => relayOrigin(url) === normalized)
}

/** Whether a host's relay is this one, the only relay this page reaches. */
const throughHere = (relay: HostRelay): boolean => isRelayAtOrigin(relay, pageOrigin())

interface DialHere {
  signal?: AbortSignal
  /** Hears why a try did not join, and null once one did. */
  missed?(problem: RelayProblem | null): void
}

/** Dials the host through this relay; a relay the owner runs takes no token. */
function dialHere(relay: HostRelay, { signal, missed }: DialHere = {}): Dial {
  return async () => {
    if (signal?.aborted) throw new DOMException('The request was aborted', 'AbortError')
    const result = await dialRelay({
      relays: [pageOrigin()],
      id: relay.id,
      token: null,
      openSocket: (url) => new WebSocket(url),
      timeoutMs: RELAY_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    })
    if (result.kind === 'aborted') {
      throw new DOMException('The request was aborted', 'AbortError')
    }
    if (result.kind !== 'joined') {
      missed?.(result.kind === 'offline' ? 'host_offline' : 'unreachable')
      throw new Error(`The relay did not reach the host: ${result.kind}`)
    }
    missed?.(null)
    const joined: Transport = await webSocketTransport(result.socket, true)
    return joined
  }
}

export async function startRelayPage(base: RelayPageBase): Promise<void> {
  stripRefreshQueryParam()
  installStaleChunkReload()
  const [device, hosts] = await Promise.all([
    loadDevice().catch(() => null),
    loadHosts(recordKey()).catch((): AccountHosts => ({ hosts: [], current: null })),
  ])
  const host = homeHost(hosts)
  if (!host || !device || location.pathname === BROWSER_PAIRING_PATH) {
    return showPairing(base, device, hosts)
  }
  return showApp(base, device, hosts, host, null)
}

function readSessionKey(): string | null {
  try {
    return sessionStorage.getItem(OWN_KEY_SESSION)
  } catch {
    return null
  }
}

function writeSessionKey(key: string | null): void {
  try {
    if (key === null) sessionStorage.removeItem(OWN_KEY_SESSION)
    else sessionStorage.setItem(OWN_KEY_SESSION, key)
  } catch {
    // 隐私模式禁用 sessionStorage 时退回内存保存。
  }
}

async function showPairing(
  base: RelayPageBase,
  device: WebDevice | null,
  hosts: AccountHosts,
): Promise<void> {
  const [{ createRoot }, { PairingPage }, { pair }, { initSettings }, supportsHosts] =
    await Promise.all([
      import('react-dom/client'),
      import('../pairing-page'),
      import('@shared/remote/pair'),
      import('@renderer/stores/settings'),
      relaySupportsHosts(pageOrigin()),
    ])
  await initSettings()
  const name = deviceName(base.browser)
  const page = createRoot(base.root)
  const stopTeardown = registerWebTeardown(() => page.unmount())
  const openPaired = async (
    key: WebDevice['key'],
    hostKey: Uint8Array,
    relay: HostRelay,
    paired: Paired,
  ): Promise<void> => {
    const added: HostedHost = {
      hostKey,
      relay: paired.welcome.relay ?? relay,
      name: paired.welcome.host.name,
      deviceName: paired.welcome.device.name,
    }
    // Another tab may have paired a computer since this page read the list.
    const next = withHost(await loadHosts(recordKey()).catch(() => hosts), added)
    const kept: WebDevice = { key, host: null }
    await saveDevice(kept)
    await saveHosts(recordKey(), next)
    void keepStorage()
    // The code is spent; the address alone opens the app from now on.
    history.replaceState(null, '', '/')
    stopTeardown()
    page.unmount()
    await showApp(base, kept, next, homeHost(next)!, { host: added, paired })
  }

  const onPair = async (
    code: PairingPayload,
    progress: (state: PairProgress) => void,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (signal?.aborted) return false
    if (!code.relay || !throughHere(code.relay)) {
      progress({ state: 'failed', reason: 'other_relay' })
      return false
    }
    const key = device?.key ?? (await generateKeyPair())
    if (signal?.aborted) return false
    const paired = await pair(
      {
        dial: dialHere(code.relay, { signal }),
        payload: code,
        key,
        client: base.client,
        device: { name, model: base.browser.browser },
        ...(signal ? { signal } : {}),
      },
      progress,
    )
    if (!paired || signal?.aborted) {
      paired?.opened.channel.close()
      return false
    }
    await openPaired(key, code.hostKey, code.relay, paired)
    return true
  }

  let activeAccessKey: string | null = readSessionKey()
  const canGoBack = device !== null && homeHost(hosts) !== null
  const ownRelay: OwnRelayPairing | undefined = supportsHosts
    ? {
        hasKey: activeAccessKey !== null,
        onSubmitKey: (raw) => {
          const parsed = extractOwnRelayKey(raw, pageOrigin())
          if (!parsed.ok) return parsed.reason
          activeAccessKey = parsed.key
          writeSessionKey(parsed.key)
          return null
        },
        onClearKey: () => {
          activeAccessKey = null
          writeSessionKey(null)
        },
        discovery: {
          list: (signal) =>
            listOwnRelayHosts({
              origin: pageOrigin(),
              accessKey: activeAccessKey ?? '',
              paired: hosts.hosts,
              signal,
            }),
          pair: (
            host: HostedDiscoveredHost,
            progress: (state: DiscoveryPairProgress) => void,
          ): DiscoveryPairController => {
            let cancelled = false
            let activeSession: ReturnType<typeof pairDiscoveredHost> | null = null
            const done = (async (): Promise<boolean> => {
              const key = device?.key ?? (await generateKeyPair())
              if (cancelled) return false
              const targetRelay: HostRelay = {
                id: host.relayId,
                urls: [pageOrigin()],
                own: { url: pageOrigin() },
              }
              const session = pairDiscoveredHost(
                {
                  host,
                  dial: (signal) => dialHere(targetRelay, { signal })(),
                  key,
                  client: base.client,
                  device: { name, model: base.browser.browser },
                },
                progress,
              )
              activeSession = session
              const paired = await session.done
              if (!paired || cancelled) {
                paired?.opened.channel.close()
                return false
              }
              await openPaired(key, host.hostKey, targetRelay, paired)
              return true
            })()
            return {
              confirm: () => activeSession?.confirm(),
              cancel: () => {
                cancelled = true
                activeSession?.cancel()
              },
              done,
            }
          },
        },
      }
    : undefined

  page.render(
    <PairingPage
      initial={readPairingLink(location)}
      notice={takeNotice()}
      deviceName={name}
      ownRelay={ownRelay}
      // Replacing the address takes a code in it out of the history too.
      onBack={canGoBack ? () => location.replace('/') : null}
      onPair={onPair}
    />,
  )
}

/** A host pairing just added, and the connection it left open. */
interface Added {
  host: HostedHost
  paired: Paired
}

async function showApp(
  base: RelayPageBase,
  device: WebDevice,
  hosts: AccountHosts,
  host: HostedHost,
  added: Added | null,
): Promise<void> {
  let shown = host
  const update = (change: (hosts: AccountHosts) => AccountHosts): Promise<void> =>
    updateHosts(recordKey(), change).catch((error: unknown) =>
      console.error('Could not keep the hosts', error),
    )
  // A host that moved to another relay is no longer reached from this page.
  const relayOf = (next: HostRelay | undefined, last: HostRelay): HostRelay =>
    next && throughHere(next) ? next : last
  const pool = await HostPool.start(
    {
      hosts: hosts.hosts.filter((h) => !sameHost(h, shown)),
      key: device.key,
      client: base.client,
      home: shown,
      route: (end) => ({ dial: dialHere(end.host().relay, { missed: end.missed }) }),
      direct: (other) => ({ dial: dialHere(other.relay), routeKind: 'own-relay' }),
      relayOf: () => ({ relay: pageOrigin(), own: true }),
      keep: (next) =>
        void update((now) => {
          const last = now.hosts.find((h) => sameHost(h, next))
          return last ? replacedHost(now, { ...next, relay: relayOf(next.relay, last.relay) }) : now
        }),
      forget: (gone) => void update((now) => withoutHost(now, gone)),
    },
    added && !sameHost(added.host, shown)
      ? { relayId: added.host.relay.id, paired: added.paired }
      : undefined,
  )
  // Away as the page opened, the home leaves this tab to another computer that answers.
  let reached = false
  let away = false
  const reconsider = (): void => {
    if (!away || reached) return
    const connected = pool.connected().map((entry) => entry.host)
    if (leaveHome(shown, connected)) location.replace('/')
  }
  pool.onChanged(reconsider)
  const { launchApp } = await import('../launch')
  await launchApp(
    {
      dial: dialHere(shown.relay),
      key: device.key,
      hostKey: shown.hostKey,
      relayId: shown.relay.id,
      pool,
      onUnreached: () => {
        away = true
        reconsider()
      },
      known: { name: shown.name, deviceName: shown.deviceName },
      paired: added && sameHost(added.host, shown) ? added.paired : null,
      client: base.client,
      settings: base.settings,
      address: null,
      dataLaneDirect: { dial: dialHere(shown.relay), routeKind: 'own-relay' },
      storage: localStore(),
      forget: async (link) => {
        link.stop()
        await update((now) => withoutHost(now, shown))
        location.replace('/')
      },
      removed: () => {
        try {
          sessionStorage.setItem(NOTICE_KEY, 'removed')
        } catch {
          // The notice is only a courtesy.
        }
        void update((now) => withoutHost(now, shown)).then(() => location.replace('/'))
      },
      remember: (names, welcome) => {
        shown = { ...shown, ...names, relay: relayOf(welcome?.relay, shown.relay) }
        if (welcome) {
          shown.platform = welcome.host.platform
          shown.version = welcome.host.version
          shown.lastOnlineAt = Date.now()
        }
        const known = shown
        void update((now) => replacedHost(now, known))
      },
      virtualFrames: true,
      overrides: (link) => {
        link.onState((state) => {
          if (state.kind !== 'connected') return
          reached = true
          homeReached()
        })
        return {}
      },
      ready: () => {
        useWebHostStore.setState((state) => ({
          actions: state.actions && {
            ...state.actions,
            add: () => location.assign(BROWSER_PAIRING_PATH),
          },
        }))
      },
    },
    base.root,
  )
}
