import type { FromPartitionOptions, ProxyConfig, Session } from 'electron'
import type { DesktopNetworkGate, SessionFetchOptions } from './onboarding-network-gate'
import { createLogger } from './log'

const log = createLogger('lazy-session')

/** Resume at the first unfinished guard on retry. Never expose a session before its proxy is set. */
export function lazyFixedSession(
  create: () => Session,
  steps: readonly ((session: Session) => void)[],
  proxy: ProxyConfig,
): () => Promise<Session> {
  let session: Session | undefined
  let installed = 0
  let ready: Promise<Session> | undefined
  const install = async (): Promise<Session> => {
    session ??= create()
    while (installed < steps.length) {
      steps[installed]!(session)
      installed++
    }
    await session.setProxy(proxy)
    return session
  }
  return () => {
    ready ??= install().catch((error: unknown) => {
      ready = undefined
      throw error
    })
    return ready
  }
}

interface PoolOptions {
  fromPartition: (partition: string, options?: FromPartitionOptions) => Session
  onCreated: (session: Session) => void
  proxy: ProxyConfig
}

/** One handle per partition. Publish a session only after its synchronous guards are in place. */
export class LazySession {
  private session: Session | undefined
  private ready = Promise.resolve()

  constructor(
    private readonly create: () => Session,
    private readonly proxy: () => ProxyConfig,
  ) {}

  private async use<T>(run: (session: Session) => T | Promise<T>): Promise<T> {
    if (!this.session) {
      const session = this.create()
      this.ready = session.setProxy(this.proxy())
      this.session = session
    }
    // A settings change can replace the barrier while the first proxy is still being applied.
    let current: Promise<void>
    do {
      current = this.ready
      await current
    } while (current !== this.ready)
    return run(this.session)
  }

  /** Wait for an existing session without creating it, e.g. before retrying account work. */
  get proxyReady(): Promise<void> {
    return this.ready
  }

  get(): Promise<Session> {
    return this.use((session) => session)
  }

  readonly fetch = (url: string, init?: RequestInit): Promise<Response> =>
    this.use((session) => session.fetch(url, init) as unknown as Promise<Response>)

  guardedFetch(
    gate: DesktopNetworkGate,
    options?: SessionFetchOptions,
  ): ReturnType<DesktopNetworkGate['sessionFetch']> {
    // Refuse before opening the partition, then recheck after the latest proxy barrier.
    let send: ReturnType<DesktopNetworkGate['sessionFetch']> | undefined
    return gate.guardFetch(
      (url, init) =>
        this.use((session) => {
          send ??= gate.sessionFetch(session, undefined, options)
          return send(url, init)
        }),
      options,
    )
  }

  updateProxy(proxy: ProxyConfig): Promise<void> {
    const session = this.session
    if (!session) return this.ready
    const apply = async (): Promise<void> => {
      await session.setProxy(proxy)
      await session.clearAuthCache().catch((error: unknown) => {
        log.warn(`Could not clear proxy credentials: ${String(error)}`)
      })
    }
    // Serialize changes, but allow a later setting to repair a failed proxy.
    this.ready = this.ready.then(apply, apply)
    return this.ready
  }

  clearCache(): Promise<void> | undefined {
    return this.session?.clearCache()
  }
}

/** Only app-proxied sessions belong here. The system proxy resolver stays independent. */
export class LazySessionPool {
  private proxy: ProxyConfig
  private readonly sessions: LazySession[] = []
  private readonly cached: LazySession[] = []

  constructor(private readonly options: PoolOptions) {
    this.proxy = options.proxy
  }

  partition(name: string, options?: FromPartitionOptions): LazySession {
    const lazy = new LazySession(
      () => {
        const session = this.options.fromPartition(name, options)
        this.options.onCreated(session)
        return session
      },
      () => this.proxy,
    )
    this.sessions.push(lazy)
    if (options?.cache !== false) this.cached.push(lazy)
    return lazy
  }

  async updateProxy(proxy: ProxyConfig): Promise<void> {
    this.proxy = proxy
    await Promise.all(this.sessions.map((session) => session.updateProxy(proxy)))
  }

  async clearCaches(): Promise<void> {
    await Promise.allSettled(this.cached.map((session) => session.clearCache()))
  }
}
