// A harness whose one process applies a folder's own config to every session it serves, and has a
// switch only for all of them, runs two: one with the folder config turned off for every session,
// and, once the user let a folder's own settings apply, another without the switch for that
// folder's sessions. Both read and write the same stored sessions, so a session moves between
// them by attaching again. A session on a model provider runs on a process of its own, started
// with the provider's environment, since the harness takes its endpoint for the whole process.
// A harness with no switch for folder config, which still takes its endpoint for the whole
// process, runs the one for every session but those on a model provider (`shared`).

import {
  AgentRequestError,
  type AgentConnection,
  type AgentInit,
  type CollectedTurn,
  type CollectOptions,
  type ForkPoint,
  type ListedSession,
  type OpenedSession,
  type PromptBlock,
  type PromptOptions,
  type PromptResult,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  type SignInClient,
  type UpstreamSync,
} from './connection'
import type { ConfigOption } from '@shared/thread'
import type { ProviderDaemon } from './providers/hermes-gateway'
import type { PrivateRunCheck, PrivateRunMirror } from './providers/private-run'

/** What the process of a session on a model provider is started with, beside the harness's own launch. */
export interface ProviderProcessLaunch {
  env: Readonly<Record<string, string>>
  /** Placed before the harness's own launch arguments, where a flag must come ahead of its subcommand. */
  argsBefore?: readonly string[]
  /** Placed after them. */
  args?: readonly string[]
  /** Files, and mirrors of the user's folders, for the folder of the process's own that only the user can read. */
  files?: Readonly<Record<string, string>>
  mirrors?: readonly PrivateRunMirror[]
  /** Files of the user's the start is refused over. */
  checks?: readonly PrivateRunCheck[]
  /** A process the harness starts on its own and leaves running, which stops as the session ends. */
  daemon?: ProviderDaemon
}

function carriesLaunch(launch: ProviderProcessLaunch): boolean {
  return (
    Object.keys(launch.env).length > 0 ||
    (launch.argsBefore?.length ?? 0) > 0 ||
    (launch.args?.length ?? 0) > 0 ||
    Object.keys(launch.files ?? {}).length > 0 ||
    (launch.mirrors?.length ?? 0) > 0
  )
}

function abortReasonError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  const error = new Error(
    typeof signal.reason === 'string' && signal.reason !== '' ? signal.reason : 'Aborted',
  )
  error.name = 'AbortError'
  return error
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortReasonError(signal))
  let onAbort: (() => void) | null = null
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortReasonError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  aborted.catch(() => {})
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

export interface FolderConnectionsOptions<C extends AgentConnection> {
  /** A connection that loads no folder's own config (`held`), or one that does. */
  make(held: boolean): C
  /**
   * A connection for one session on a model provider, its process started in the session's folder
   * `cwd` with the provider's launch, and the folder's own config held back as for `held`. Its
   * process stops once `signal` aborts, since closing a connection leaves the process running.
   */
  makeForProvider?(
    held: boolean,
    launch: ProviderProcessLaunch,
    cwd: string,
    signal: AbortSignal,
    sessionId?: string,
  ): C | Promise<C>
  /** Whether the one process serves every session that is not on a model provider. */
  shared?: boolean
  /** Whether a connection runs a session, for ids the host never attached, such as a subagent's. */
  has?(connection: C, sessionId: string): boolean
}

type Optional<K extends keyof AgentConnection> = NonNullable<AgentConnection[K]>

type Members = Record<string, ((...args: unknown[]) => unknown) | undefined>

/** The members the held connection answers outside any session. */
const HELD_ANSWERS = ['readAuthStatus', 'answerQuestion', 'readLimits', 'readLiveLimits', 'request']

/** The members whose first argument is a session, which the connection that runs it answers. */
const SESSION_ANSWERS = [
  'copySession',
  'canRewind',
  'canForkRewind',
  'rewindSession',
  'stageRewind',
  'unstageRewind',
  'stopTask',
  'cancelTaskPrompt',
  'taskOutput',
  'taskLog',
  'sideQuestion',
  'injectHistory',
  'readContext',
  'readContextEstimates',
  'isAgySessionPoisoned',
]

/** The members whose second argument is the session the connection that runs it answers for. */
const PARENT_ANSWERS = ['ensureSubagentLoaded']

export class FolderConnections<C extends AgentConnection> implements AgentConnection {
  readonly closed: Promise<void>
  // What the held connection offers, read as it is asked, since one that negotiates its protocol
  // only has these once it has initialized.
  declare readAuthStatus?: Optional<'readAuthStatus'>
  declare copySession?: Optional<'copySession'>
  declare canRewind?: Optional<'canRewind'>
  declare canForkRewind?: Optional<'canForkRewind'>
  declare rewindSession?: Optional<'rewindSession'>
  declare stageRewind?: Optional<'stageRewind'>
  declare unstageRewind?: Optional<'unstageRewind'>
  declare stopTask?: Optional<'stopTask'>
  declare cancelTaskPrompt?: Optional<'cancelTaskPrompt'>
  declare taskOutput?: Optional<'taskOutput'>
  declare taskLog?: Optional<'taskLog'>
  declare sideQuestion?: Optional<'sideQuestion'>
  declare injectHistory?: Optional<'injectHistory'>
  declare answerQuestion?: Optional<'answerQuestion'>
  declare readLimits?: Optional<'readLimits'>
  declare readLiveLimits?: Optional<'readLiveLimits'>
  declare request?: Optional<'request'>
  declare readContext?: Optional<'readContext'>
  declare readContextEstimates?: Optional<'readContextEstimates'>
  declare isAgySessionPoisoned?: Optional<'isAgySessionPoisoned'>
  declare ensureSubagentLoaded?: Optional<'ensureSubagentLoaded'>
  protected readonly held: C
  protected open: C | null = null
  private opening: Promise<C> | null = null
  private readonly starting = new Set<C>()
  private readonly closing = new AbortController()
  private closedSelf = false
  private appVersion = ''
  /** Which connection runs each session the host opened through this one. */
  private readonly on = new Map<string, C>()
  /** The connections that each run one session on a model provider. */
  private readonly own = new Set<C>()
  /** Own connections being closed on purpose, whose process signal aborts and mappings clear on close. */
  private readonly ending = new Set<C>()
  /** Sessions on an own connection the host just let go, stopped unless it takes them back. */
  private readonly leaving = new Map<string, C>()
  /** What stops each own connection's process. */
  private readonly stops = new Map<C, AbortController>()
  private readonly targets = new Map<string, SessionTarget>()

  constructor(private readonly options: FolderConnectionsOptions<C>) {
    const held = options.make(true)
    this.held = held
    this.closed = held.closed
    void held.closed.then(() => {
      this.close()
    })
    // What the process answers for itself, outside any session, comes from the held one.
    for (const name of HELD_ANSWERS) this.forward(name, null)
    // What a session asks goes to the connection that runs it.
    for (const name of SESSION_ANSWERS) this.forward(name, 0)
    for (const name of PARENT_ANSWERS) this.forward(name, 1)
  }

  /**
   * Makes `name` answer as the connection it stands for does, when that has it: for a session's
   * question the connection that runs the session, named by the argument at `sessionAt`, else the
   * held one.
   */
  private forward(name: string, sessionAt: number | null): void {
    Object.defineProperty(this, name, {
      configurable: true,
      enumerable: true,
      get: (): ((...args: unknown[]) => unknown) | undefined => {
        if (typeof (this.held as unknown as Members)[name] !== 'function') return undefined
        return (...args: unknown[]) => {
          const target: C = sessionAt === null ? this.held : this.of(String(args[sessionAt]))
          return (target as unknown as Members)[name]?.(...args)
        }
      },
    })
  }

  get ownInstructions(): boolean | undefined {
    return this.held.ownInstructions
  }

  get systemPromptAppend(): boolean | undefined {
    return this.held.systemPromptAppend
  }

  get reportsBack(): boolean | undefined {
    return this.held.reportsBack
  }

  get rewindsOpen(): boolean | undefined {
    return this.held.rewindsOpen
  }

  /** Whether the harness offers full access; the held connection knows once it has initialized. */
  get offersFullAccess(): (() => boolean) | undefined {
    const offers = this.held.offersFullAccess
    return offers ? () => offers.call(this.held) : undefined
  }

  get isClosed(): boolean {
    return this.held.isClosed
  }

  get hiddenSessions(): boolean {
    return this.held.hiddenSessions
  }

  get unpromptedSessions(): boolean {
    return this.held.unpromptedSessions
  }

  get allowsKettuTools(): boolean | undefined {
    return this.held.allowsKettuTools
  }

  close(): void {
    if (this.closedSelf) return
    this.closedSelf = true
    this.closing.abort(new AgentRequestError('closed', 'Connection closed'))
    for (const own of [...this.own]) this.release(own)
    for (const pending of [...this.starting]) {
      this.starting.delete(pending)
      if (this.stops.has(pending)) this.stopOwn(pending)
      else if (!pending.isClosed) pending.close()
    }
    this.on.clear()
    this.leaving.clear()
    if (this.open && !this.open.isClosed) this.open.close()
    if (!this.held.isClosed) this.held.close()
  }

  initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    this.appVersion = appVersion
    return this.held.initialize(appVersion, signal)
  }

  async authenticate(methodId: string, client?: SignInClient): Promise<void> {
    await this.held.authenticate(methodId, client)
    this.recycleIdleOpen()
  }

  async logout(): Promise<void> {
    await this.held.logout()
    this.recycleIdleOpen()
  }

  /**
   * Closes an idle trusted-folder connection after `authenticate` or `logout` on `held`, so the
   * next trusted session starts fresh with updated credentials without disturbing `held`.
   */
  private recycleIdleOpen(): void {
    const open = this.open
    if (!open || open.isClosed) return
    for (const active of this.on.values()) {
      if (active === open) return
    }
    this.open = null
    open.close()
  }

  /**
   * The connection for a session attached with `options`: one of its own on a model provider, else
   * the second once the folder may load.
   */
  private async connectionFor(
    options: SessionOptions | undefined,
    cwd: string,
    sessionId?: string,
  ): Promise<C> {
    if (options?.signal?.aborted) throw abortReasonError(options.signal)
    const launch = options?.providerLaunch
    if (launch && this.options.makeForProvider && carriesLaunch(launch)) {
      if (this.isClosed || this.closing.signal.aborted) {
        throw new AgentRequestError('closed', 'Connection closed')
      }
      const stop = new AbortController()
      let own: C
      try {
        own = await this.options.makeForProvider(
          !options?.projectTrusted,
          launch,
          cwd,
          stop.signal,
          sessionId,
        )
      } catch (error) {
        stop.abort()
        throw error
      }
      this.stops.set(own, stop)
      return this.startOwn(own, options?.signal)
    }
    if (this.options.shared || !options?.projectTrusted) return this.held
    if (this.open && !this.open.isClosed) return this.open
    if (this.isClosed || this.closing.signal.aborted) {
      throw new AgentRequestError('closed', 'Connection closed')
    }
    if (!this.opening) {
      const opening: Promise<C> = (async () => {
        const open = this.options.make(false)
        this.starting.add(open)
        try {
          const initializing = open.initialize(this.appVersion, this.closing.signal)
          initializing.catch(() => {})
          await raceAbort(initializing, this.closing.signal)
          if (this.isClosed || this.closing.signal.aborted || open.isClosed) {
            if (!open.isClosed) open.close()
            throw new AgentRequestError('closed', 'Connection closed')
          }
        } catch (error) {
          if (!open.isClosed) open.close()
          throw error
        } finally {
          this.starting.delete(open)
        }
        for (const [id, target] of this.targets) open.register(id, target)
        // Its sessions end with it, as they do when the first one stops.
        void open.closed.then(() => {
          if (this.open === open) this.close()
        })
        this.open = open
        return open
      })().finally(() => {
        if (this.opening === opening) this.opening = null
      })
      // Avoid unhandled rejections if every caller aborts before the shared open settles.
      opening.catch(() => {})
      this.opening = opening
    }
    return raceAbort(this.opening, options?.signal)
  }

  private async startOwn(own: C, signal?: AbortSignal): Promise<C> {
    if (this.isClosed || this.closing.signal.aborted) {
      this.stopOwn(own)
      throw new AgentRequestError('closed', 'Connection closed')
    }
    if (signal?.aborted) {
      this.stopOwn(own)
      throw abortReasonError(signal)
    }
    const initSignal = signal ? AbortSignal.any([this.closing.signal, signal]) : this.closing.signal
    this.starting.add(own)
    try {
      const initializing = own.initialize(this.appVersion, initSignal)
      initializing.catch(() => {})
      await raceAbort(initializing, initSignal)
      if (this.isClosed || this.closing.signal.aborted || signal?.aborted || own.isClosed) {
        this.stopOwn(own)
        if (signal?.aborted) throw abortReasonError(signal)
        throw new AgentRequestError('closed', 'Connection closed')
      }
    } catch (error) {
      this.stopOwn(own)
      throw error
    } finally {
      this.starting.delete(own)
    }
    for (const [id, target] of this.targets) own.register(id, target)
    this.own.add(own)
    void own.closed.then(() => {
      this.own.delete(own)
      const expected = this.ending.delete(own)
      const stop = this.stops.get(own)
      this.stops.delete(own)
      // An own connection serves a single provider session, so its exit stays isolated from
      // held, trusted, and other provider sessions.
      if (expected) {
        stop?.abort()
        for (const [id, on] of this.on) if (on === own) this.on.delete(id)
      }
      for (const [id, left] of this.leaving) {
        if (left === own) {
          this.leaving.delete(id)
          if (this.on.get(id) === own) this.on.delete(id)
        }
      }
    })
    return own
  }

  private stopOwn(own: C): void {
    if (!own.isClosed) own.close()
    this.stops.get(own)?.abort()
    this.stops.delete(own)
  }

  private ownsOtherSession(connection: C): boolean {
    for (const on of this.on.values()) if (on === connection) return true
    return false
  }

  /** Stops an own connection once its session is gone; the shared ones keep running. */
  private release(connection: C): void {
    if (connection === this.held || connection === this.open) return
    const had = this.own.delete(connection)
    if (had) this.ending.add(connection)
    for (const [id, on] of this.on) if (on === connection) this.on.delete(id)
    for (const [id, left] of this.leaving) if (left === connection) this.leaving.delete(id)
    if (had || this.stops.has(connection)) this.stopOwn(connection)
  }

  protected of(sessionId: string): C {
    const known = this.on.get(sessionId)
    if (known) return known
    for (const own of this.own) {
      if (this.options.has?.(own, sessionId)) return own
      const root = own.rootOf(sessionId)
      if (root !== sessionId && this.on.get(root) === own) return own
    }
    const open = this.open
    if (open && this.options.has?.(open, sessionId)) return open
    if (open) {
      const root = open.rootOf(sessionId)
      if (root !== sessionId && this.on.get(root) === open) return open
    }
    return this.held
  }

  private attachOn(sessionId: string, connection: C): void {
    const before = this.on.get(sessionId)
    if (before && before !== connection) this.release(before)
    for (const other of [this.held, this.open]) {
      if (!other || other === connection) continue
      // The other one lets go of it, so two never run one session at once.
      if (before === other || this.options.has?.(other, sessionId)) {
        void other.closeSession(sessionId).catch(() => {})
      }
    }
    this.on.set(sessionId, connection)
  }

  /** Runs an attach on `connection`, stopping an own one the attach did not take. */
  private async attaching<T>(connection: C, attach: () => Promise<T>): Promise<T> {
    try {
      return await attach()
    } catch (error) {
      this.release(connection)
      throw error
    }
  }

  async newSession(cwd: string, options?: SessionOptions): Promise<OpenedSession> {
    const connection = await this.connectionFor(options, cwd)
    const opened = await this.attaching(connection, () => connection.newSession(cwd, options))
    this.on.set(opened.sessionId, connection)
    return opened
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup> {
    const connection = await this.connectionFor(options, cwd, sessionId)
    this.attachOn(sessionId, connection)
    return this.attaching(connection, () => connection.loadSession(sessionId, cwd, options))
  }

  async loadStandaloneSubagent(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup> {
    const connection = await this.connectionFor(options, cwd, sessionId)
    this.attachOn(sessionId, connection)
    return this.attaching(connection, () =>
      connection.loadStandaloneSubagent
        ? connection.loadStandaloneSubagent(sessionId, cwd, options)
        : connection.loadSession(sessionId, cwd, options),
    )
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup> {
    const connection = await this.connectionFor(options, cwd, sessionId)
    this.attachOn(sessionId, connection)
    return this.attaching(connection, () => connection.resumeSession(sessionId, cwd, options))
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    const connection = await this.connectionFor(options, cwd, sessionId)
    const opened = await this.attaching(connection, () =>
      connection.forkSession(sessionId, cwd, options, point),
    )
    this.on.set(opened.sessionId, connection)
    return opened
  }

  private async finishSession<T>(
    sessionId: string,
    run: (connection: C) => Promise<T>,
    options?: { fallbackClosedOwnToHeld?: boolean },
  ): Promise<T> {
    const connection = this.of(sessionId)
    this.on.delete(sessionId)
    this.leaving.delete(sessionId)
    const releaseOwn =
      connection !== this.held && connection !== this.open && !this.ownsOtherSession(connection)
    if (releaseOwn && this.own.has(connection)) this.ending.add(connection)
    const target =
      options?.fallbackClosedOwnToHeld && releaseOwn && connection.isClosed ? this.held : connection
    try {
      return await run(target)
    } finally {
      if (releaseOwn) this.release(connection)
    }
  }

  closeSession(sessionId: string, options?: { waitExit?: boolean }): Promise<void> {
    return this.finishSession(sessionId, (connection) =>
      options ? connection.closeSession(sessionId, options) : connection.closeSession(sessionId),
    )
  }

  deleteSession(sessionId: string): Promise<UpstreamSync> {
    return this.finishSession(sessionId, (connection) => connection.deleteSession(sessionId), {
      fallbackClosedOwnToHeld: true,
    })
  }

  removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    return this.finishSession(sessionId, (connection) => connection.removeHidden(sessionId, log))
  }

  listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    return this.held.listSessions(cwd, cursor)
  }

  // A target goes to both, since a session resumed on the second registers first.
  register(sessionId: string, target: SessionTarget): void {
    this.leaving.delete(sessionId)
    this.targets.set(sessionId, target)
    this.held.register(sessionId, target)
    this.open?.register(sessionId, target)
    for (const own of this.own) own.register(sessionId, target)
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    const current = !target || this.targets.get(sessionId) === target
    if (current) this.targets.delete(sessionId)
    this.held.unregister(sessionId, target, options)
    this.open?.unregister(sessionId, target, options)
    for (const own of this.own) own.unregister(sessionId, target, options)
    const connection = this.on.get(sessionId)
    if (!current || !connection) return
    if (connection !== this.held && connection !== this.open && !this.own.has(connection)) {
      connection.unregister(sessionId, target, options)
      this.on.delete(sessionId)
      return
    }
    if (!this.own.has(connection)) return
    // The host lets a session go without session/close when the harness has none; a quiet load
    // unregisters its replay and reopens the session in the same step, so wait for that.
    this.leaving.set(sessionId, connection)
    queueMicrotask(() => {
      if (this.leaving.get(sessionId) !== connection) return
      this.leaving.delete(sessionId)
      if (this.on.get(sessionId) === connection) this.release(connection)
    })
  }

  reopen(sessionId: string): void {
    this.leaving.delete(sessionId)
    this.held.reopen(sessionId)
    this.open?.reopen(sessionId)
    for (const own of this.own) own.reopen(sessionId)
  }

  rootOf(id: string): string {
    return this.of(id).rootOf(id)
  }

  prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    heard?: (ref: string) => void,
    options?: PromptOptions,
  ): Promise<PromptResult> {
    return this.of(sessionId).prompt(sessionId, prompt, heard, options)
  }

  collect(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<string[]> {
    return this.of(sessionId).collect(sessionId, prompt, options)
  }

  collectWithUsage(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<CollectedTurn> {
    const connection = this.of(sessionId)
    if (connection.collectWithUsage) return connection.collectWithUsage(sessionId, prompt, options)
    const startedAt = performance.now()
    return connection.collect(sessionId, prompt, options).then((texts) => ({
      texts,
      tokens: null,
      model: null,
      models: [],
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      coldStartMs: null,
    }))
  }

  steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
    options?: PromptOptions,
  ): Promise<'injected' | 'promptRequired'> {
    return this.of(sessionId).steer(sessionId, prompt, options)
  }

  promoteSteer(
    sessionId: string,
    messageRef: string,
  ): Promise<{ interrupted: boolean; ref?: string }> {
    const conn = this.of(sessionId)
    return conn.promoteSteer
      ? conn.promoteSteer(sessionId, messageRef)
      : Promise.resolve({ interrupted: false })
  }

  cancel(sessionId: string): Promise<void> {
    return this.of(sessionId).cancel(sessionId)
  }

  setMode(sessionId: string, modeId: string): Promise<void> {
    return this.of(sessionId).setMode(sessionId, modeId)
  }

  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    return this.of(sessionId).setConfigOption(sessionId, optionId, value)
  }
}
