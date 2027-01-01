// The other computers a hosted or relay page connects to beside the one it opened with: a link to
// each, and `window.kettu.hosts` over them as main gives a window its remote hosts. What a host
// says of its browser and its artifacts' streams is main's alone there, so the page never hears it
// here either; what needs the user goes to the page's own notifications.

import { hostRequestLimit } from '@shared/host-request-limits'
import { isOtherHostMethod, type HostSessionChange } from '@shared/host-sessions'
import type { HostEvent } from '@shared/agent-host'
import type { KettuApi } from '@shared/ipc'
import type { PortErrorCode } from '@shared/port-rpc'
import { deviceId } from '@shared/remote/device'
import type { HostAttention } from '@shared/remote/host-admin'
import type {
  ClientRelayNodes,
  HostConnection,
  HostsStatus,
  HostStatus,
  RelayProblem,
} from '@shared/remote/hosts'
import {
  hello,
  HostLink,
  retryDelay,
  type HostLinkOptions,
  type LinkError,
  type LinkState,
} from '@shared/remote/link'
import type { KeyPair } from '@shared/remote/noise'
import type { Paired } from '@shared/remote/pair'
import { BACKGROUND_PACE_MS, parseHostRenamed, type Hello } from '@shared/remote/protocol'
import { parseWithdrawn } from '@shared/remote/web-push'
import type { RemoteDesktopEvent } from '@shared/remote-desktop'
import type { TerminalEvent } from '@shared/terminal-host'
import { WebDataLane, type WebDataLaneOptions } from '@shared/remote/web-data-lane'
import { useWebHostStore } from '@renderer/stores/web-host'
import type { HostedHost } from './hosted/hosts'
import { mediaRequest } from './media'
import { closeNotifications, forgetPushHost } from './push'
import { refused } from './refused-hosts'

/** How long a request waits for a host whose first connection is under way, as main holds one. */
const HOLD_MS = 20_000

/** What main keeps to itself of a remote host's events. */
const KEPT_EVENTS: ReadonlySet<string> = new Set([
  'artifacts.runtime',
  'browser.call',
  'browser.originDecided',
  'browser.turnEnded',
  'browser.askAnswered',
])

/** How a page reaches one host, all of `HostLinkOptions` that differs between the pages. */
export type PoolRoute = Pick<
  HostLinkOptions,
  'dial' | 'routes' | 'preferredRelay' | 'onRouteFailed' | 'peers' | 'punched'
>

/** Whose route it is, its link once there is one, and where the route says why it did not join. */
export interface PoolEnd {
  /** The host as last known, whose relays a welcome may have changed. */
  host(): HostedHost
  link(): HostLink | null
  missed(problem: RelayProblem | null): void
}

export interface HostPoolOptions {
  hosts: HostedHost[]
  key: KeyPair
  client: Hello['client']
  /** The Kettu account the hellos name; none on a relay's own page. */
  account?: string | null
  features?: string[]
  /** The computer the page opened with, `self` in the status. */
  home: { hostKey: Uint8Array }
  route(end: PoolEnd): PoolRoute
  /** A new link was made for the host, before it starts. */
  linked?(link: HostLink, host: HostedHost): void
  /** The direct dialer of the host's Data Lane, as `WebDataLane` takes it. */
  direct?(host: HostedHost): WebDataLaneOptions['direct']
  /** The relay a connected link goes through. */
  relayOf(link: HostLink): { relay: string; own?: true }
  /** What this browser keeps of a host changed. */
  keep(host: HostedHost): void
  /** The browser forgets the host: removed here, or the host removed this browser. */
  forget(host: HostedHost): void
  relayNodes?(): ClientRelayNodes | undefined
  measureRelays?(): Promise<void>
}

interface Entry {
  id: string
  publicKey: string
  host: HostedHost
  link: HostLink
  dataLane: WebDataLane
  connection: HostConnection
  /** What the relay last said of a route that did not reach it. */
  problem: RelayProblem | null
  /** The session's lists were announced as open, and its end not yet. */
  open: boolean
  terminal: boolean
  /** The user disconnected it, until they reconnect it or the page loads again. */
  disconnected: boolean
  /** The requests that wait for the first connection. */
  waiting: Set<(open: boolean) => void>
}

type SessionListener = (hostId: string, change: HostSessionChange) => void

function failure(code: PortErrorCode, message: string): LinkError {
  return { name: 'PortRequestError', code, message }
}

const offline = (): LinkError => failure('host_offline', 'The host is not connected')

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
}

const inView = (): boolean => document.visibilityState === 'visible'

/** The request's answer, or `timeout` once the limit a window gives its host passes. */
function limited(method: string, answer: Promise<unknown>): Promise<unknown> {
  const ms = hostRequestLimit(method)
  if (ms === null) return answer
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(failure('timeout', `The host did not answer ${method} in ${ms / 1000} s`)),
      ms,
    )
    answer.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

export class HostPool {
  private readonly entries = new Map<string, Entry>()
  private readonly sessionListeners = new Set<SessionListener>()
  private readonly changeListeners = new Set<(status: HostsStatus) => void>()
  private readonly attentionListeners = new Set<
    (hostId: string, attention: HostAttention) => void
  >()
  private announced = false
  private stopped = false

  private constructor(
    private readonly options: HostPoolOptions,
    private readonly homeId: string,
  ) {}

  /** Connects to every host given; `paired` is one's connection that pairing left open. */
  static async start(
    options: HostPoolOptions,
    paired?: { relayId: string; paired: Paired },
  ): Promise<HostPool> {
    const pool = new HostPool(options, await deviceId(options.home.hostKey))
    const ids = await Promise.all(options.hosts.map((host) => deviceId(host.hostKey)))
    options.hosts.forEach((host, index) => {
      const id = ids[index]!
      if (id === pool.homeId) return
      pool.connect(id, host, paired?.relayId === host.relay.id ? paired.paired : undefined)
    })
    document.addEventListener('visibilitychange', pool.onVisibility)
    window.addEventListener('online', pool.wake)
    // The page's own computer is `self` there, as its link says.
    useWebHostStore.subscribe((state, previous) => {
      if (state.host !== previous.host || state.relayNodes !== previous.relayNodes) pool.changed()
    })
    return pool
  }

  /** The link to a host, null for one the pool does not know. */
  linkOf(hostId: string): HostLink | null {
    return this.entries.get(hostId)?.link ?? null
  }

  dataLaneOf(hostId: string): WebDataLane | null {
    return this.entries.get(hostId)?.dataLane ?? null
  }

  /** The host's id for the one with this relay id, null for one the pool does not know. */
  idOf(relayId: string): string | null {
    for (const entry of this.entries.values()) if (entry.host.relay.id === relayId) return entry.id
    return null
  }

  /** The relay id of a host in the pool, null for one the pool does not know. */
  relayIdOf(hostId: string): string | null {
    return this.entries.get(hostId)?.host.relay.id ?? null
  }

  /** The name the page shows for a host. */
  nameOf(hostId: string): string {
    const host = this.entries.get(hostId)?.host
    return host?.displayName ?? host?.name ?? ''
  }

  /** The hosts connected now, with their links. */
  connected(): { id: string; host: HostedHost; link: HostLink }[] {
    return [...this.entries.values()].filter((entry) => entry.connection.state === 'online')
  }

  onAttention(listener: (hostId: string, attention: HostAttention) => void): () => void {
    this.attentionListeners.add(listener)
    return () => this.attentionListeners.delete(listener)
  }

  onChanged(listener: (status: HostsStatus) => void): () => void {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  /** Relay names, preferences or times changed, which the status shows. */
  readonly changed = (): void => {
    if (this.announced || this.stopped) return
    // Several changes of one moment are told once.
    this.announced = true
    queueMicrotask(() => this.announce())
  }

  stop(): void {
    this.stopped = true
    document.removeEventListener('visibilitychange', this.onVisibility)
    window.removeEventListener('online', this.wake)
    for (const entry of this.entries.values()) {
      entry.dataLane.close()
      entry.link.stop()
    }
    this.entries.clear()
  }

  status(): HostsStatus {
    const home = useWebHostStore.getState().host
    const hosts = [...this.entries.values()]
      .filter((entry) => !isOtherAccount(entry.connection))
      .map((entry) => this.statusOf(entry))
    const relayNodes = this.options.relayNodes?.()
    return {
      self: {
        name: home?.name ?? '',
        hostId: this.homeId,
        ...(home?.device.id ? { deviceId: home.device.id } : {}),
        platform: home?.platform ?? 'linux',
        version: home?.version ?? '',
        model: '',
      },
      hosts,
      plainTextKey: false,
      keyFailed: false,
      otherAccount: useWebHostStore.getState().otherAccount,
      ...(relayNodes ? { relayNodes } : {}),
    }
  }

  async request(hostId: string, method: string, params: unknown): Promise<unknown> {
    if (!isOtherHostMethod(method)) {
      throw failure('unknown_method', `Unknown method "${String(method)}"`)
    }
    const entry = this.entries.get(hostId)
    if (!entry) throw offline()
    if (!entry.open && !(await this.opens(entry))) throw offline()
    return limited(
      method,
      mediaRequest(entry.link, method, params) ?? entry.link.request(method, params),
    )
  }

  readonly api: KettuApi['hosts'] = {
    status: () => Promise.resolve(this.status()),
    onChanged: (listener) => this.onChanged(listener),
    request: (hostId, method, params) => this.request(hostId, method, params),
    onSession: (listener) => {
      this.sessionListeners.add(listener)
      // As main opens a window's port: the hosts connected before it listened are open to it too.
      const open = this.connected().map((entry) => entry.id)
      queueMicrotask(() => {
        if (!this.sessionListeners.has(listener)) return
        for (const id of open) if (this.entries.get(id)?.open) listener(id, { kind: 'open' })
      })
      return () => this.sessionListeners.delete(listener)
    },
    rename: async (id, name) => {
      const entry = this.entries.get(id)
      if (!entry?.open) return 'not_connected'
      entry.link.send({ type: 'rename', name })
      return null
    },
    setDisplayName: async (id, name) => {
      const entry = this.entries.get(id)
      if (!entry) return 'unknown_host'
      const next = { ...entry.host }
      if (name === null) delete next.displayName
      else next.displayName = name
      this.keep(entry, next)
      return null
    },
    remove: async (id) => {
      const entry = this.entries.get(id)
      if (!entry) return 'unknown_host'
      this.drop(entry)
      return null
    },
    disconnect: async (id) => {
      const entry = this.entries.get(id)
      if (!entry) return 'unknown_host'
      entry.disconnected = true
      entry.dataLane.close()
      entry.link.stop()
      this.close(entry, { state: 'offline', disconnected: true })
      return null
    },
    reconnect: async (id) => {
      const entry = this.entries.get(id)
      if (!entry) return { ok: false, reason: 'unknown_host' }
      if (entry.open) return { ok: true }
      if (entry.disconnected || entry.connection.state === 'stopped') {
        this.connect(id, entry.host)
      } else {
        this.set(entry, { state: 'connecting' })
        entry.link.wake()
      }
      const opened = await this.opens(this.entries.get(id)!)
      return opened ? { ok: true } : { ok: false, reason: 'ssh_unreachable' }
    },
    retry: async () => this.wake(),
    retryP2p: async (id) => {
      if (id) this.entries.get(id)?.link.retryP2p()
      else for (const entry of this.entries.values()) if (!entry.disconnected) entry.link.retryP2p()
    },
    measureRelays: () => this.options.measureRelays?.() ?? Promise.resolve(),
    // Pairing has a page of its own here, and the rest is about SSH, WSL and direct addresses,
    // none of which a browser reaches.
    pair: () => refused('pair from here'),
    closePairing: () => refused('pair from here'),
    discover: () => refused('pair from here'),
    pairDiscovered: () => refused('pair from here'),
    matchPairing: () => refused('pair from here'),
    onPairing: () => () => {},
    setAddresses: () => refused('reach a host at an address'),
    setRelayRoute: () => refused('choose the relay of one host'),
    sshConfig: () => refused('use SSH'),
    addSsh: () => refused('use SSH'),
    chooseKeyFile: () => refused('use SSH'),
    updateSsh: () => refused('use SSH'),
    changeSsh: () => refused('use SSH'),
    setSshStartup: () => refused('use SSH'),
    setSshIdleTimeout: () => refused('use SSH'),
    uninstall: () => refused('use SSH'),
    wslDistros: () => refused('use WSL'),
    addWsl: () => refused('use WSL'),
    updateWsl: () => refused('use WSL'),
    wakeWsl: () => refused('use WSL'),
    disconnectWsl: () => refused('use WSL'),
    setWslStartup: () => refused('use WSL'),
    uninstallWsl: () => refused('use WSL'),
  }

  private connect(id: string, host: HostedHost, paired?: Paired): void {
    let entry: Entry | null = null
    const said = hello(this.options.client, undefined, this.options.account)
    const link: HostLink = new HostLink({
      ...this.options.route({
        host: () => entry?.host ?? host,
        link: () => entry?.link ?? null,
        missed: (problem) => {
          if (problem && entry) entry.problem = problem
        },
      }),
      // The status names the route a connected host is reached by.
      onRoute: () => {
        if (entry?.connection.state === 'online') this.set(entry, this.online(entry))
      },
      // Asked as a session drops, and then once each try is over and no route reached the host.
      retryDelay: (failures) => {
        if (entry && !(entry.open && failures <= 1)) this.unreached(entry)
        return retryDelay(failures)
      },
      hostKey: host.hostKey,
      key: this.options.key,
      hello: {
        ...said,
        features: [...(said.features ?? []), ...(this.options.features ?? [])],
      },
      ...(paired ? { adopt: paired } : {}),
      visible: inView,
    })
    const made: Entry = {
      id,
      publicKey: base64(host.hostKey),
      host,
      link,
      dataLane: new WebDataLane({ link, direct: this.options.direct?.(host) ?? null }),
      connection: { state: 'connecting' },
      problem: null,
      open: false,
      terminal: false,
      disconnected: false,
      waiting: new Set(),
    }
    entry = made
    this.entries.set(id, made)
    this.options.linked?.(link, host)
    this.follow(made)
    link.setPace(inView() ? 0 : BACKGROUND_PACE_MS)
    link.start()
    this.changed()
  }

  private follow(entry: Entry): void {
    const { id, link } = entry
    // A link replaced by a reconnect says nothing more.
    const current = (): boolean => this.entries.get(id) === entry && !entry.disconnected
    const emit = (change: HostSessionChange): void => {
      if (current()) this.emit(id, change)
    }
    link.onState((state) => {
      if (current()) this.moved(entry, state)
    })
    link.onHostEvent((event) => {
      if (!KEPT_EVENTS.has((event as HostEvent).type)) {
        emit({ kind: 'event', event: event as HostEvent })
      }
    })
    link.onTerminalEvent((event) => emit({ kind: 'event', event: event as TerminalEvent }))
    link.onRemoteDesktopEvent((event) =>
      emit({ kind: 'event', event: event as RemoteDesktopEvent }),
    )
    link.onAdminEvent((event) => {
      if (event.type !== 'attention') return emit({ kind: 'event', event: event as never })
      if (!current()) return
      for (const listener of this.attentionListeners) listener(id, event.attention)
    })
    link.onMessage((message) => {
      if (message.type === 'resync') return emit({ kind: 'resync' })
      if (message.type === 'terminals.restarted' && Array.isArray(message.ids)) {
        const ids = message.ids.filter((value): value is string => typeof value === 'string')
        return emit({ kind: 'terminals-restarted', ids })
      }
      const withdrawn = parseWithdrawn(message)
      if (withdrawn) return void closeNotifications(withdrawn)
      if (!current()) return
      if (message.type === 'terminal') {
        entry.terminal = message.allowed === true
        if (entry.open) this.set(entry, this.online(entry))
        return
      }
      if (message.type === 'renamed' && typeof message.name === 'string') {
        return this.keep(entry, { ...entry.host, deviceName: message.name })
      }
      const name = parseHostRenamed(message)
      if (name) this.keep(entry, { ...entry.host, name })
    })
  }

  private moved(entry: Entry, state: LinkState): void {
    switch (state.kind) {
      case 'connecting':
        return
      case 'connected': {
        const { host, device, relay, account, terminal } = state.welcome
        entry.terminal = terminal
        const known = { ...entry.host }
        delete known.otherAccount
        this.keep(entry, {
          ...known,
          name: host.name,
          deviceName: device.name,
          platform: host.platform,
          version: host.version,
          lastOnlineAt: Date.now(),
          ...(relay ? { relay } : {}),
          ...(this.options.account ? { account: account ?? null } : {}),
        })
        const resumed = entry.open
        entry.open = true
        this.set(entry, this.online(entry))
        this.settle(entry, true)
        // A resumed session goes on where it was; a new one is read again.
        if (!resumed) this.emit(entry.id, { kind: 'open' })
        return
      }
      case 'reconnecting':
        // While the host keeps the session nothing is lost yet, and its requests wait in the link:
        // it shows as offline only once a try fails.
        if (state.kept) {
          if (entry.connection.state === 'online') this.set(entry, { state: 'connecting' })
          return
        }
        return this.close(entry, { state: 'offline' })
      case 'stopped':
        this.close(entry, { state: 'stopped', reason: state.reason })
        if (state.reason === 'removed') {
          void forgetPushHost(entry.host.relay.id)
          this.options.forget(entry.host)
        }
        if (state.reason === 'other_account') {
          this.keep(entry, { ...entry.host, otherAccount: true })
        }
    }
  }

  /** The relay a link runs through, the page's own computer's included. */
  relayOf(link: HostLink): { relay: string; own?: true } {
    return this.options.relayOf(link)
  }

  private online(entry: Entry): HostConnection {
    const { state } = entry.link
    const features = state.kind === 'connected' ? state.welcome.features : []
    const allowed = {
      ...(entry.terminal ? { terminal: true as const } : {}),
      ...(features.length > 0 ? { features: [...features] } : {}),
    }
    if (entry.link.currentRoute?.key === 'p2p') {
      return { state: 'online', peer: true, ...allowed }
    }
    return {
      state: 'online',
      ...this.relayOf(entry.link),
      ...allowed,
    }
  }

  private statusOf(entry: Entry): HostStatus {
    const { host } = entry
    return {
      id: entry.id,
      publicKey: entry.publicKey,
      name: host.name,
      ...(host.displayName ? { displayName: host.displayName } : {}),
      platform: host.platform ?? 'linux',
      version: host.version ?? '',
      addresses: [],
      deviceName: host.deviceName,
      addedAt: 0,
      lastOnlineAt: host.lastOnlineAt ?? null,
      removed: false,
      relay: host.relay,
      ...(host.account !== undefined ? { account: host.account } : {}),
      connection: entry.connection,
    }
  }

  /** A try is over without a session; one the host keeps can still be resumed by the next. */
  private unreached(entry: Entry): void {
    if (entry.disconnected || this.entries.get(entry.id) !== entry) return
    const { problem } = entry
    entry.problem = null
    this.set(entry, { state: 'offline', ...(problem ? { relay: problem } : {}) })
    this.settle(entry, false)
  }

  private close(entry: Entry, connection: HostConnection): void {
    const wasOpen = entry.open
    entry.open = false
    if (wasOpen) this.keep(entry, { ...entry.host, lastOnlineAt: Date.now() })
    this.set(entry, connection)
    this.settle(entry, false)
    if (wasOpen) this.emit(entry.id, { kind: 'closed' })
  }

  private drop(entry: Entry): void {
    entry.dataLane.close()
    entry.link.stop()
    const { open } = entry
    entry.open = false
    this.settle(entry, false)
    this.entries.delete(entry.id)
    void forgetPushHost(entry.host.relay.id)
    this.options.forget(entry.host)
    this.changed()
    if (open) this.emit(entry.id, { kind: 'closed' })
  }

  private keep(entry: Entry, host: HostedHost): void {
    entry.host = host
    this.options.keep(host)
    this.changed()
  }

  private set(entry: Entry, connection: HostConnection): void {
    entry.connection = connection
    this.changed()
  }

  /** Whether the host opens: now, or once its try under way ends, within the hold. */
  private opens(entry: Entry): Promise<boolean> {
    if (entry.open) return Promise.resolve(true)
    if (entry.connection.state !== 'connecting') return Promise.resolve(false)
    return new Promise((resolve) => {
      const done = (open: boolean): void => {
        clearTimeout(timer)
        entry.waiting.delete(done)
        resolve(open)
      }
      const timer = setTimeout(() => done(false), HOLD_MS)
      entry.waiting.add(done)
    })
  }

  private settle(entry: Entry, open: boolean): void {
    for (const done of [...entry.waiting]) done(open)
  }

  private emit(hostId: string, change: HostSessionChange): void {
    // The status goes first, so a session never opens on a host the page does not list yet.
    if (change.kind === 'open' || change.kind === 'closed') this.announce()
    for (const listener of [...this.sessionListeners]) {
      try {
        listener(hostId, change)
      } catch (error) {
        console.error('A listener for another host failed', error)
      }
    }
  }

  private announce(): void {
    this.announced = false
    if (this.stopped || this.changeListeners.size === 0) return
    const status = this.status()
    for (const listener of [...this.changeListeners]) listener(status)
  }

  private readonly wake = (): void => {
    for (const entry of this.entries.values()) if (!entry.disconnected) entry.link.wake()
  }

  private readonly onVisibility = (): void => {
    const shown = inView()
    for (const { link } of this.entries.values()) link.setPace(shown ? 0 : BACKGROUND_PACE_MS)
    if (shown) this.wake()
  }
}

const isOtherAccount = (connection: HostConnection): boolean =>
  connection.state === 'stopped' && connection.reason === 'other_account'
