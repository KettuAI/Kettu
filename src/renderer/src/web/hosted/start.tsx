// The hosted web client's start. Nothing of Kettu shows until the browser is signed in to a Kettu
// account: then it pairs with a host over the relay, or opens the host it showed last. The account's
// hosts are kept apart from any other account's that signed in on the same browser.

import type { AccountStatus, SignedOutReason } from '@shared/account'
import type { KettuApi } from '@shared/ipc'
import { generateKeyPair, type KeyPair } from '@shared/remote/noise'
import { BROWSER_PAIRING_PATH, type PairingPayload } from '@shared/remote/pairing'
import type { RelayProblem } from '@shared/remote/hosts'
import { isOwnRelay, trustedRelay, type HostRelay } from '@shared/remote/relay'
import type { Hello } from '@shared/remote/protocol'
import { useWebHostStore } from '@renderer/stores/web-host'
import { installStaleChunkReload, stripRefreshQueryParam } from '../cache-refresh'
import { deviceName, type BrowserDevice } from '../device-name'
import type { HostLink, LinkRoute } from '@shared/remote/link'
import type { Paired, PairFailure, PairProgress } from '@shared/remote/pair'
import { readPairingLink } from '../pairing-controller'
import { browserPeers } from '../peers'
import type { DiscoveryPairController, PairingNotice } from '../pairing-page'
import type { WebSettings } from '../settings'
import { keepStorage, loadDevice, saveDevice, type WebDevice } from '../storage'
import { registerWebTeardown } from '../lock-lifecycle'
import { HostedAccount } from './account'
import { accountUrl, regionListKeys, relayUrl } from './config'
import { HOSTED_FEATURES, HostedRelay } from './relay-regions'
import { clearBrowser } from './clear'
import {
  listAccountHosts,
  pairDiscoveredHost,
  shouldShowHostedPairing,
  type DiscoveryPairFailure,
  type DiscoveryPairProgress,
  type HostedDiscoveredHost,
} from './discovery'
import { HostPool, type PoolEnd, type PoolRoute } from '../host-pool'
import { homeChosen, homeHost, homeReached, leaveHome } from './home'
import {
  foldedHosted,
  loadHosts,
  namedRelays,
  prioritizeRelays,
  relayDial,
  RelayMiss,
  replacedHost,
  sameHost,
  saveHosts,
  updateHosts,
  withHost,
  withoutHost,
  type AccountHosts,
  type HostedHost,
} from './hosts'
import { showProblems } from './problems'

export interface HostedBase {
  settings: WebSettings
  browser: BrowserDevice
  client: Hello['client']
  root: HTMLElement
}

/** Why the page went back to pairing, for the page it reloads into. */
const NOTICE_KEY = 'kettu.notice'
/** Why the service ended the sign-in, for the sign-in page it reloads into. */
const SIGNED_OUT_KEY = 'kettu.signedOut'

const SIGNED_OUT_REASONS: readonly SignedOutReason[] = [
  'account-page',
  'admin',
  'disabled',
  'reused',
  'expired',
  'invalid',
]

function takeSignedOutReason(): SignedOutReason | null {
  try {
    const reason = sessionStorage.getItem(SIGNED_OUT_KEY)
    sessionStorage.removeItem(SIGNED_OUT_KEY)
    return SIGNED_OUT_REASONS.find((known) => known === reason) ?? null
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

function localStore(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}

const PAIR_FAILURES: Record<RelayProblem, PairFailure> = {
  host_offline: 'host_offline',
  wrong_account: 'wrong_account',
  unreachable: 'unreachable',
  signed_out: 'unreachable',
}

const DISCOVERY_FAILURES: Record<RelayProblem, DiscoveryPairFailure> = {
  host_offline: 'host_offline',
  wrong_account: 'wrong_account',
  unreachable: 'unreachable',
  signed_out: 'signed_out',
}

let hostedRelay: HostedRelay | null = null

/** The relay regions and tokens, once per page, for the account signed in. */
function relaysOf(account: HostedAccount): HostedRelay {
  if (!hostedRelay) {
    hostedRelay = new HostedRelay(account, relayUrl, accountUrl, regionListKeys)
    void hostedRelay.start()
  }
  return hostedRelay
}

/** The host's regions a browser races and compares: the best few, as the whole path ranks them. */
const MAX_ROUTES = 3

export async function startHosted(base: HostedBase): Promise<void> {
  stripRefreshQueryParam()
  installStaleChunkReload()
  const account = new HostedAccount({
    accountUrl,
    client: {
      name: deviceName(base.browser),
      os: base.browser.platform,
      version: __KETTU_VERSION__,
    },
    locale: () => (document.documentElement.lang.startsWith('zh') ? 'zh-CN' : 'en'),
  })
  const back = await account.load().catch((error: unknown) => {
    console.error('Could not read the sign-in', error)
    return null
  })
  if (back !== null) history.replaceState(null, '', back)
  // Another tab signed out or in: this one starts again from what is kept.
  account.onOtherTab(() => location.reload())
  const payload = readPairingLink(location)
  const status = account.status()
  if (status.state === 'signed-out') {
    const reason = status.reason ?? takeSignedOutReason()
    return showSignIn(base, account, { ...status, reason }, payload !== null)
  }
  if (status.state !== 'signed-in') return
  // A sign-in the service ends while the page is open starts it over, at the sign-in page.
  account.onChanged((next) => {
    // Signing out here goes on once it is done, since leaving now would cut the revocation off.
    if (next.state !== 'signed-out' || account.leaving) return
    try {
      if (next.reason) sessionStorage.setItem(SIGNED_OUT_KEY, next.reason)
    } catch {
      // The sign-in page then says nothing of why.
    }
    location.replace('/')
  })
  const accountId = account.accountId!
  const [device, hosts] = await Promise.all([
    loadDevice().catch(() => null),
    loadHosts(accountId).catch((): AccountHosts => ({ hosts: [], current: null })),
  ])
  const host = homeHost(hosts)
  if (shouldShowHostedPairing(location.pathname, host !== null, device !== null)) {
    return showPairing(base, account, device, hosts)
  }
  return showApp(base, account, device!, hosts, host!, null)
}

async function showSignIn(
  base: HostedBase,
  account: HostedAccount,
  status: Extract<AccountStatus, { state: 'signed-out' }>,
  pairing: boolean,
): Promise<void> {
  const [{ createRoot }, { SignInPage }, { initSettings }] = await Promise.all([
    import('react-dom/client'),
    import('./sign-in-page'),
    import('@renderer/stores/settings'),
  ])
  await initSettings()
  // Signed out, the page needs no media worker, and one a clear left behind goes now; the app
  // registers it again once signed in.
  void navigator.serviceWorker
    ?.getRegistrations()
    .then((workers) => Promise.all(workers.map((worker) => worker.unregister())))
    .catch(() => {})
  const page = createRoot(base.root)
  registerWebTeardown(() => page.unmount())
  page.render(
    <SignInPage
      status={status}
      pairing={pairing}
      onSignIn={() => void account.signIn(`${location.pathname}${location.hash}`)}
    />,
  )
}

/** Signs out and goes to the website's sign-in, coming back to this page. */
async function switchAccount(account: HostedAccount): Promise<void> {
  const back = `${location.pathname}${location.hash}`
  await account.signOut()
  await account.signIn(back)
}

async function showPairing(
  base: HostedBase,
  account: HostedAccount,
  device: WebDevice | null,
  hosts: AccountHosts,
): Promise<void> {
  const [{ createRoot }, { PairingPage }, { pair }, { initSettings }] = await Promise.all([
    import('react-dom/client'),
    import('../pairing-page'),
    import('@shared/remote/pair'),
    import('@renderer/stores/settings'),
  ])
  await initSettings()
  const accountId = account.accountId!
  const name = deviceName(base.browser)
  const page = createRoot(base.root)
  const stopTeardown = registerWebTeardown(() => page.unmount())
  let generatedKey: KeyPair | null = null
  const deviceKey = async (): Promise<KeyPair> => {
    if (device?.key) return device.key
    generatedKey ??= await generateKeyPair()
    return generatedKey
  }
  const finishPairing = async (
    key: KeyPair,
    hostKey: Uint8Array,
    fallbackRelay: HostRelay,
    paired: Paired,
  ): Promise<true> => {
    const added: HostedHost = {
      hostKey,
      relay: paired.welcome.relay ?? fallbackRelay,
      name: paired.welcome.host.name,
      deviceName: paired.welcome.device.name,
      ...(paired.welcome.account !== undefined ? { account: paired.welcome.account } : {}),
    }
    // Another tab may have paired a computer since this page read the list.
    const next = withHost(await loadHosts(accountId).catch(() => hosts), added)
    const kept: WebDevice = { key, host: null }
    await saveDevice(kept)
    await saveHosts(accountId, next)
    void keepStorage()
    // The code is spent; the address alone opens the app from now on.
    history.replaceState(null, '', '/')
    stopTeardown()
    page.unmount()
    await showApp(base, account, kept, next, homeHost(next)!, { host: added, paired })
    return true
  }
  const onPair = async (
    code: PairingPayload,
    progress: (state: PairProgress) => void,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (signal?.aborted) return false
    if (!code.relay) {
      progress({ state: 'failed', reason: 'relay_off' })
      return false
    }
    // A relay the computer's owner runs has its own web client; this page never dials it.
    if (isOwnRelay(code.relay, relayUrl)) {
      progress({ state: 'failed', reason: 'own_relay' })
      return false
    }
    const key = await deviceKey()
    if (signal?.aborted) return false
    const relays = relaysOf(account)
    if (code.relay.groups?.includes('official')) {
      await relays.ensureRegions(signal)
      if (signal?.aborted) return false
    }
    const paired = await pair(
      {
        dial: relayDial(
          code.relay,
          () => relays.token(),
          () => {},
          prioritizeRelays(relays.pairingRegions(code.relay), code.relay.urls),
          signal,
        ),
        payload: code,
        key,
        client: base.client,
        device: { name, model: base.browser.browser },
        account: accountId,
        dialFailure: (error) => (error instanceof RelayMiss ? PAIR_FAILURES[error.problem] : null),
        ...(signal ? { signal } : {}),
      },
      progress,
    )
    if (!paired || signal?.aborted) {
      paired?.opened.channel.close()
      return false
    }
    return finishPairing(key, code.hostKey, code.relay, paired)
  }
  const listHosts = (signal?: AbortSignal) => {
    const relays = relaysOf(account)
    return listAccountHosts({
      main: relayUrl,
      token: () => relays.token(),
      allowed: (urls) => relays.allowed(urls),
      relayGroups: () => relays.entitledGroups(),
      signedRegions: (sig) => relays.ensureRegions(sig),
      paired: hosts.hosts,
      accountId,
      isSignedIn: () => account.status().state === 'signed-in',
      onUnauthorized: () => void account.check(),
      signal,
    })
  }
  const pairHost = (
    target: HostedDiscoveredHost,
    progress: (state: DiscoveryPairProgress) => void,
  ): DiscoveryPairController => {
    let cancelled = false
    let active: ReturnType<typeof pairDiscoveredHost> | null = null
    const hostRelay: HostRelay = { id: target.relayId, urls: target.relays }
    const relays = relaysOf(account)
    const done = (async (): Promise<boolean> => {
      progress({ state: 'connecting' })
      const key = await deviceKey()
      if (cancelled) return false
      active = pairDiscoveredHost(
        {
          host: target,
          dial: (signal) =>
            relayDial(
              hostRelay,
              () => relays.token(),
              () => {},
              prioritizeRelays(relays, target.relays),
              signal,
            )(),
          key,
          client: base.client,
          device: { name, model: base.browser.browser },
          account: accountId,
          features: HOSTED_FEATURES,
          dialFailure: (error) => {
            if (error instanceof RelayMiss) {
              if (error.problem === 'wrong_account') void account.check()
              return DISCOVERY_FAILURES[error.problem]
            }
            return null
          },
        },
        progress,
      )
      const paired = await active.done
      if (!paired || cancelled) {
        paired?.opened.channel.close()
        return false
      }
      return finishPairing(key, target.hostKey, hostRelay, paired)
    })()
    return {
      confirm: () => active?.confirm(),
      cancel: () => {
        cancelled = true
        active?.cancel()
      },
      done,
    }
  }
  const shown = device ? homeHost(hosts) : null
  page.render(
    <PairingPage
      initial={readPairingLink(location)}
      notice={takeNotice()}
      deviceName={name}
      hosted={{
        email: account.status().state === 'signed-in' ? accountEmail(account) : '',
        onSwitchAccount: () => void switchAccount(account),
        onBack: shown ? () => location.replace('/') : null,
        accountBase: accountUrl,
        discovery: { list: listHosts, pair: pairHost },
      }}
      onPair={onPair}
    />,
  )
}

function accountEmail(account: HostedAccount): string {
  const status = account.status()
  return status.state === 'signed-in' ? status.account.email : ''
}

/** A host pairing just added, and the connection it left open. */
interface Added {
  host: HostedHost
  paired: Paired
}

async function showApp(
  base: HostedBase,
  account: HostedAccount,
  device: WebDevice,
  hosts: AccountHosts,
  host: HostedHost,
  added: Added | null,
): Promise<void> {
  const accountId = account.accountId!
  let kept = hosts
  let shown = host
  const update = (change: (hosts: AccountHosts) => AccountHosts): Promise<void> => {
    kept = change(kept)
    return updateHosts(accountId, change).catch((error: unknown) =>
      console.error('Could not keep the hosts', error),
    )
  }
  const others = (): HostedHost[] => kept.hosts.filter((h) => !sameHost(h, shown))
  const problems = showProblems({
    name: () => shown.name,
    others: () => others().filter((h) => !foldedHosted(h, accountId)),
    open: (id) => open(id),
    switchAccount: () => void switchAccount(account),
    othersConnected: () => pool.connected().length > 0,
  })
  const open = (id: string): void => {
    homeChosen()
    void update((now) => ({ ...now, current: id })).then(() => location.replace('/'))
  }
  const accountApi: KettuApi['account'] = {
    status: async () => account.status(),
    check: () => account.check(),
    signIn: () => account.signIn('/'),
    cancelSignIn: async () => account.status(),
    signOut: async () => {
      const status = await account.signOut()
      location.replace('/')
      return status
    },
    signOutAndClear: async () => {
      clearing = true
      pool.stop()
      await clearBrowser({
        link: linked,
        others: others(),
        account,
        relays: relaysOf(account),
        key: device.key,
        client: base.client,
      })
      location.replace('/')
    },
    onChanged: (listener) => account.onChanged(listener),
  }
  let linked: HostLink | null = null
  // The host closes this browser's connection as it removes it; nothing more is kept then.
  let clearing = false
  const relays = relaysOf(account)
  /** The routes to a host through the regions it named, ranked by the whole path. */
  const routesTo = (end: PoolEnd): PoolRoute => {
    // A try that fails while connected compared another region, which is no problem of the page's.
    const missed = (problem: RelayProblem | null): void => {
      if (problem !== null && end.link()?.state.kind === 'connected') return
      end.missed(problem)
      // The relay refuses a sign-in the service ended as it does another account's.
      if (problem === 'wrong_account') void account.check()
    }
    /** The route through the host's region at `url` alone. */
    const routeTo = (url: string): LinkRoute => {
      const key = `relay ${url}`
      return {
        key,
        relay: true,
        penaltyMs: relays.regionPenalty(url),
        dial: relayDial(end.host().relay, () => relays.token(), missed, {
          // Asked after the token, so a region it may not go to is never dialed.
          endpoints: (hostId, named) =>
            relays.endpoints(hostId, named).filter((endpoint) => endpoint.url === url),
          dialed: (dialed, outcome) => relays.dialed(dialed, outcome),
          drained: (drained, leave) =>
            relays.drained(drained, () => {
              const link = end.link()
              if (link) link.drained(key, leave)
              else leave()
            }),
        }),
      }
    }
    return {
      dial: relayDial(end.host().relay, () => relays.token(), missed, relays),
      routes: () => {
        const { relay } = end.host()
        return relays
          .endpoints(relay.id, namedRelays(relay))
          .slice(0, MAX_ROUTES)
          .map(({ url }) => routeTo(url))
      },
      preferredRelay: () => {
        const { relay } = end.host()
        return relays.preferredRouteKey(relay.id, namedRelays(relay))
      },
      onRouteFailed: (route) => {
        const url = routeUrl(route)
        if (url) relays.failed(url)
      },
      peers: browserPeers(
        () => relays.stun(),
        () => relays.source.signed,
      ),
      punched: (opened, reason) => relays.punched(opened, reason),
    }
  }
  const syncRelayNodes = (): void => {
    const relayNodes = relays.snapshot(routeUrl(linked?.currentRoute))
    useWebHostStore.setState({ relayNodes })
  }
  const pool = await HostPool.start(
    {
      hosts: others().filter((h) => !foldedHosted(h, accountId)),
      key: device.key,
      client: base.client,
      account: accountId,
      features: HOSTED_FEATURES,
      home: shown,
      route: routesTo,
      linked: (link, added) => relays.attach(link, added.relay),
      relayOf: (link) => {
        const relay = routeUrl(link.currentRoute) ?? relayUrl
        return { relay, ...(trustedRelay(relay, relayUrl) ? {} : { own: true as const }) }
      },
      keep: (host) => void update((now) => replacedHost(now, host)),
      forget: (host) => void update((now) => withoutHost(now, host)),
      relayNodes: () => useWebHostStore.getState().relayNodes ?? undefined,
      measureRelays: () => relays.refreshSpeeds(),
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
    if (
      leaveHome(
        shown,
        pool.connected().map((entry) => entry.host),
      )
    ) {
      location.replace('/')
    }
  }
  pool.onChanged(() => {
    problems.refresh()
    reconsider()
  })
  const { launchApp } = await import('../launch')
  await launchApp(
    {
      ...routesTo({
        host: () => shown,
        link: () => linked,
        missed: (problem) => problems.report(problem),
      }),
      onRoute: () => syncRelayNodes(),
      onUnreached: () => {
        away = true
        reconsider()
      },
      features: HOSTED_FEATURES,
      key: device.key,
      hostKey: shown.hostKey,
      relayId: shown.relay.id,
      pool,
      known: { name: shown.name, deviceName: shown.deviceName },
      paired: added && sameHost(added.host, shown) ? added.paired : null,
      client: base.client,
      account: accountId,
      settings: base.settings,
      address: null,
      officialRelayOnly: true,
      storage: localStore(),
      forget: async (link) => {
        link.stop()
        await update((now) => withoutHost(now, shown))
        location.replace('/')
      },
      removed: () => {
        if (clearing) return
        try {
          sessionStorage.setItem(NOTICE_KEY, 'removed')
        } catch {
          // The notice is only a courtesy.
        }
        void update((now) => withoutHost(now, shown)).then(() => location.replace('/'))
      },
      remember: (names, welcome) => {
        shown = { ...shown, ...names }
        if (welcome) {
          if (welcome.relay) shown.relay = welcome.relay
          shown.account = welcome.account ?? null
          shown.platform = welcome.host.platform
          shown.version = welcome.host.version
          shown.lastOnlineAt = Date.now()
          delete shown.otherAccount
        }
        const known = shown
        void update((now) => replacedHost(now, known))
        useWebHostStore.setState({ otherAccount: foldedCount(kept, accountId) })
      },
      virtualFrames: true,
      overrides: (link) => {
        linked = link
        relays.attach(link, shown.relay)
        problems.follow(link)
        relays.onChanged(() => syncRelayNodes())
        // Kept, folded away, until a welcome under this account brings it back.
        link.onState((state) => {
          syncRelayNodes()
          if (state.kind === 'connected') {
            reached = true
            homeReached()
          }
          if (state.kind !== 'stopped' || state.reason !== 'other_account') return
          shown = { ...shown, otherAccount: true }
          const known = shown
          void update((now) => replacedHost(now, known))
          problems.report('other_account')
        })
        useWebHostStore.setState({
          otherAccount: foldedCount(kept, accountId),
          relayNodes: relays.snapshot(routeUrl(linked.currentRoute)),
          setRelayPreference: (preference) => {
            relays.setPreference(preference)
            link.recheckRoutes()
            for (const other of pool.connected()) other.link.recheckRoutes()
          },
          measureRelays: () => relays.refreshSpeeds(),
        })
        return {
          hosted: true,
          account: accountApi,
        }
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

/** The relay a route goes through, null for no route. */
function routeUrl(route: LinkRoute | null | undefined): string | null {
  return route?.key.startsWith('relay ') ? route.key.slice('relay '.length) : null
}

/** How many of the hosts are folded away as another account's. */
function foldedCount(hosts: AccountHosts, accountId: string): number {
  return hosts.hosts.filter((h) => foldedHosted(h, accountId)).length
}
