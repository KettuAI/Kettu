// Opening the app over a host's link, which the served page and the hosted one share: the link,
// `window.kettu` on it, the media worker, and following the host's names and version.

import type { KettuApi } from '@shared/ipc'
import type { KeyPair } from '@shared/remote/noise'
import type { P2pFailureReason, PeerSystem } from '@shared/remote/p2p'
import { WebDataLane, type WebDataLaneOptions } from '@shared/remote/web-data-lane'
import {
  BACKGROUND_PACE_MS,
  parseHostRenamed,
  type DirectAddress,
  type Hello,
  type Welcome,
} from '@shared/remote/protocol'
import { commandOn, webApi } from './api'
import { refreshWebCache } from './cache-refresh'
import { hello, HostLink, retryDelay, type Dial, type LinkRoute } from '@shared/remote/link'
import { startMediaWorker } from './media'
import mediaWorker from './media-worker.ts?worker&url'
import type { Paired } from '@shared/remote/pair'
import { encodeRelayBytes } from '@shared/remote/relay'
import type { OtherLink } from './links'
import { markWebAppMounted, registerWebTeardown } from './lock-lifecycle'
import { PoolPush } from './pool-push'
import { WebPush } from './push'
import { webHostMoved } from '@renderer/stores/web-host'
import type { HostPool } from './host-pool'
import type { WebSettings } from './settings'

export interface LaunchOptions {
  dial: Dial
  /** The routes to the host the link races and moves between; `dial` alone when absent. */
  routes?: () => LinkRoute[]
  /** Manually selected relay route key (`relay <url>`), or null in automatic mode. */
  preferredRelay?: () => string | null
  /** Called whenever the active session's route changes. */
  onRoute?: (route: LinkRoute | null) => void
  /** Called whenever a route drops unexpectedly, drains, or fails to take over. */
  onRouteFailed?: (route: LinkRoute) => void
  key: KeyPair
  hostKey: Uint8Array
  /** The names this browser kept from the last welcome, shown until the next one. */
  known: { name: string; deviceName: string }
  /** The connection pairing left open, which the link takes as its first. */
  paired: Paired | null
  client: Hello['client']
  /** The Kettu account this browser is signed in to, which the hello names; none when absent. */
  account?: string | null
  /** What the hello names beyond the shared link's own, as the hosted build's regions. */
  features?: string[]
  settings: WebSettings
  /** Where this browser reaches the host directly; null through the relay. */
  address: DirectAddress | null
  /** Browser-native WebRTC P2P backend (hosted web client). */
  peers?: PeerSystem | null
  /** Anonymous daily P2P punch reporting callback. */
  punched?: (opened: boolean, reason?: P2pFailureReason) => void
  /** Direct (non-official-relay) WebSocket dialer for binary Data Lanes. */
  dataLaneDirect?: WebDataLaneOptions['direct']
  /** True on hosted official-relay web pages where Remote Desktop must never use official relays. */
  officialRelayOnly?: boolean
  storage: Pick<Storage, 'getItem' | 'setItem'> | null
  /** Clears what this browser keeps for the host, and goes back to pairing. */
  forget(link: HostLink): Promise<void>
  /** The host removed this browser. */
  removed(): void
  /** The names, or the welcome, changed: what the next start shows until the host says. */
  remember(known: { name: string; deviceName: string }, welcome: Welcome | null): void
  /** The host's id on the relay as this browser paired with it, which its push key must give. */
  relayId?: string
  /** What the hosted build puts in place of the served page's own, given the link and that API. */
  overrides?: (link: HostLink, api: KettuApi) => Partial<KettuApi>
  /** Hosted and relay web clients cannot reach a host's direct port and render live artifacts via virtual sandboxed frames instead. */
  virtualFrames?: boolean
  /** A try to reach the host is over, and none of its routes did. */
  onUnreached?: () => void
  /** The other computers this page shows beside this one, connected on their own. */
  pool?: HostPool
  /** Called once `window.kettu` is set, before the app starts. */
  ready?: () => void
}

export async function launchApp(options: LaunchOptions, root: HTMLElement): Promise<HostLink> {
  let known = options.known
  const { pool } = options
  const link = new HostLink({
    dial: options.dial,
    routes:
      options.routes ??
      (() => [{ key: 'host', relay: options.address === null, dial: options.dial }]),
    ...(options.preferredRelay ? { preferredRelay: options.preferredRelay } : {}),
    onRoute: (route) => {
      options.onRoute?.(route)
      if (route) {
        if (route.key === 'p2p') webHostMoved({ peer: true })
        else if (pool) webHostMoved(pool.relayOf(link))
      }
    },
    ...(options.onRouteFailed ? { onRouteFailed: options.onRouteFailed } : {}),
    hostKey: options.hostKey,
    key: options.key,
    hello: withFeatures(hello(options.client, undefined, options.account), options.features ?? []),
    ...(options.paired ? { adopt: options.paired } : {}),
    ...(options.peers ? { peers: options.peers } : {}),
    ...(options.punched ? { punched: options.punched } : {}),
    visible: () => document.visibilityState === 'visible',
    retryDelay: (failures) => {
      options.onUnreached?.()
      return retryDelay(failures)
    },
  })
  const dataLane = new WebDataLane({
    link,
    direct: options.dataLaneDirect ?? null,
  })
  const others: OtherLink | undefined = pool && ((hostId) => pool.linkOf(hostId))
  const poolPush = pool && new PoolPush(pool, () => options.settings.current())
  options.settings.attach(link)
  const push = new WebPush({
    link,
    settings: () => options.settings.current(),
    onSettingsChanged: (listener) => options.settings.onChanged(listener),
    hostId: options.relayId ?? null,
    ...(pool && poolPush
      ? {
          others: (relayId, command) => {
            const hostId = pool.idOf(relayId)
            return hostId === null ? null : commandOn(hostId, command)
          },
          synced: () => poolPush.syncAll(),
        }
      : {}),
  })
  let virtualFrames: Awaited<
    ReturnType<typeof import('./virtual-frames').createVirtualFrames>
  > | null = null
  if (options.virtualFrames) {
    const { createVirtualFrames } = await import('./virtual-frames')
    virtualFrames = createVirtualFrames(link, others)
  }
  const api = webApi(link, options.settings, {
    id: encodeRelayBytes(options.hostKey),
    address: options.address,
    known,
    forget: async () => {
      dataLane.close()
      await push.forget()
      await options.forget(link)
    },
    storage: options.storage,
    push,
    dataLane,
    officialRelayOnly: options.officialRelayOnly === true,
    ...(pool && poolPush ? { pool, pushedBy: (hostId) => poolPush.active(hostId) } : {}),
  })
  const mergedApi: KettuApi = virtualFrames
    ? {
        ...api,
        artifacts: {
          ...api.artifacts,
          open: virtualFrames.open,
          close: virtualFrames.close,
        },
      }
    : api
  Object.assign(window.kettu, mergedApi, options.overrides?.(link, mergedApi))
  options.ready?.()
  startMediaWorker(mediaWorker)
  // A page in the back takes patches a batch a second, which the host merges meanwhile.
  const pace = (): void =>
    link.setPace(document.visibilityState === 'visible' ? 0 : BACKGROUND_PACE_MS)
  pace()
  const onVisibilityChange = (): void => {
    pace()
    if (document.visibilityState === 'visible') link.wake()
  }
  const onOnline = (): void => link.wake()
  const onConnectionChange = (): void => link.wake()
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('online', onOnline)
  // Another network, as Wi-Fi joined or left: the routes are compared again.
  const connection = (navigator as Navigator & { connection?: EventTarget }).connection
  connection?.addEventListener('change', onConnectionChange)

  registerWebTeardown(() => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('online', onOnline)
    connection?.removeEventListener('change', onConnectionChange)
    dataLane.close()
    link.stop()
    pool?.stop()
  })

  const remember = (next: { name: string; deviceName: string }, welcome: Welcome | null): void => {
    if (!welcome && next.name === known.name && next.deviceName === known.deviceName) return
    known = next
    options.remember(next, welcome)
  }
  let version: string | null = null
  link.onState((state) => {
    if (state.kind === 'connected') {
      const now = state.welcome.host.version
      if (version !== null && now !== version) void offerReload(options.settings)
      version ??= now
      remember(
        { name: state.welcome.host.name, deviceName: state.welcome.device.name },
        state.welcome,
      )
    } else if (state.kind === 'stopped' && state.reason === 'removed') {
      void push.forget().finally(() => options.removed())
    }
  })
  link.onMessage((message) => {
    if (message.type === 'renamed' && typeof message.name === 'string') {
      remember({ ...known, deviceName: message.name }, null)
    }
    const name = parseHostRenamed(message)
    if (name) remember({ ...known, name }, null)
  })
  link.start()

  const [
    { bootstrap },
    { renderApp },
    { setRuntimeRelay },
    { setVirtualFrameHost },
    { attachRuntimePort },
    { initWebLockStore },
  ] = await Promise.all([
    import('@renderer/app/bootstrap'),
    import('@renderer/app/render'),
    import('@renderer/features/artifacts/frame-link'),
    import('@renderer/features/artifacts/virtual-frame-host'),
    import('./runtime-relay'),
    import('@renderer/stores/web-lock'),
    // The strings come beside the code, before anything in it asks for one.
    showLanguage(options.settings),
  ])
  setVirtualFrameHost(virtualFrames?.host ?? null)
  setRuntimeRelay((url, port) =>
    attachRuntimePort(
      virtualFrames?.linkOf(url) ?? link,
      url,
      port,
      virtualFrames?.host.allowCapability,
    ),
  )
  await Promise.all([bootstrap(), initWebLockStore()])
  const appRoot = renderApp(root)
  markWebAppMounted()
  registerWebTeardown(() => {
    appRoot.unmount()
  })
  push.start()
  return link
}

function withFeatures(said: Hello, features: string[]): Hello {
  return features.length > 0 ? { ...said, features: [...(said.features ?? []), ...features] } : said
}

/** Reads and shows the language this browser's settings choose. */
async function showLanguage(settings: LaunchOptions['settings']): Promise<void> {
  const { applyLanguage } = await import('@renderer/lib/i18n')
  await applyLanguage(settings.current().general.language)
}

async function offerReload(settings: LaunchOptions['settings']): Promise<void> {
  const [{ toast }, { i18n }] = await Promise.all([
    import('@renderer/components/ui/toast'),
    import('@renderer/lib/i18n'),
    showLanguage(settings),
  ])
  toast(i18n.t('web:connection.updated'), {
    label: i18n.t('web:connection.reload'),
    onClick: () => void refreshWebCache(),
  })
}
