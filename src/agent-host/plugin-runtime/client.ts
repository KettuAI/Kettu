// The agent host's side of the plugin host: it asks for the process when a plugin's script must
// run, wakes plugins for what their manifests declare, calls them, delivers events and lets the
// process go once no plugin is loaded.

import { createRedactor } from '@shared/log/redact'
import { isPluginAsked } from '@shared/plugin-asked'
import {
  isPluginId,
  pluginCallWaitMs,
  PLUGIN_CRASH_WINDOW_MS,
  PLUGIN_HOST_IDLE_STOP_MS,
  PLUGIN_LOG_BUFFER_LIMIT,
  PLUGIN_LOG_LINE_CHARS,
  PluginRequestError,
  type AgentToPluginHost,
  type PluginDeadline,
  type PluginError,
  type PluginHookReply,
  type PluginHostToAgent,
  type PluginLogEntry,
  type PluginLogLevel,
  type PluginLogSource,
  type PluginScript,
  type PluginStatus,
} from '@shared/plugin-host'
import { hasSyncBackendActivation } from '@shared/plugin-sync'
import type { PortChannel } from '@shared/port-channel'
import type { PluginActivitySink } from './activity'
import { askedNow, whileAsked } from './asked'
import { missingPermission, type PluginApiCall } from './call'

export interface PluginHostClientTimings {
  startMs: number
  idleStopMs: number
  crashWindowMs: number
}

export interface PluginHostClientOptions {
  /** Tells the process that runs the hosts whether the plugin host is needed. */
  want(run: boolean): void
  /**
   * Every host function plugins may call here, by name; only own keys are looked up. A call is
   * answered only to a plugin that has the permission the entry names.
   */
  functions: Readonly<Record<string, PluginApiCall>>
  /** Where what a plugin's calls reached is kept. */
  activity?: PluginActivitySink
  log(level: 'info' | 'warn', message: string): void
  /**
   * Called with every plugin's status whenever one changes, plus plugin ids that just dropped out
   * of tracked/active state (such as on host disconnect or status removal).
   */
  onStatus?(plugins: PluginStatus[], dropped: readonly string[]): void
  /** Masks secrets and host paths before storing a plugin log line in memory. */
  redact?(pluginId: string, text: string): string
  now?(): number
  timings?: PluginHostClientTimings
}

type Request = AgentToPluginHost extends infer M
  ? M extends { requestId: number }
    ? Omit<M, 'requestId'>
    : never
  : never

interface Pending {
  resolve(value: unknown): void
  reject(error: PluginRequestError): void
}

interface Waiter {
  resolve(): void
  reject(error: PluginRequestError): void
  timer: ReturnType<typeof setTimeout>
}

const TIMINGS: PluginHostClientTimings = {
  startMs: 30_000,
  idleStopMs: PLUGIN_HOST_IDLE_STOP_MS,
  crashWindowMs: PLUGIN_CRASH_WINDOW_MS,
}

function unavailable(message: string): PluginRequestError {
  return new PluginRequestError({ code: 'unavailable', message })
}

const LOG_LEVELS: ReadonlySet<string> = new Set(['debug', 'info', 'warn', 'error'])

function isPluginError(value: unknown): value is PluginError {
  if (typeof value !== 'object' || value === null) return false
  const { code, message } = value as Record<string, unknown>
  return typeof code === 'string' && typeof message === 'string'
}

export class PluginHostClient {
  private port: PortChannel<AgentToPluginHost> | null = null
  private wanted = false
  private stopped = false
  private nextRequest = 1
  private readonly pending = new Map<number, Pending>()
  private readonly waiters = new Set<Waiter>()
  private readonly plugins = new Map<string, PluginScript>()
  private readonly grants = new Map<string, readonly string[]>()
  private readonly generations = new Map<string, number>()
  private readonly activeGeneration = new Map<string, number>()
  private readonly lastActivationGeneration = new Map<string, number>()
  private readonly inFlightActivations = new Map<string, number>()
  private readonly deactivatedGeneration = new Map<string, number>()
  private statuses = new Map<string, PluginStatus>()
  /** Who hears of each event, kept because some are asked about for every word an agent writes. */
  private readonly heard = new Map<string, { id: string; permissions: readonly string[] }[]>()
  private readonly logBuffers = new Map<string, PluginLogEntry[]>()
  private nextLogId = 1
  private readonly defaultRedact = createRedactor()
  private readonly now: () => number
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private readonly timings: PluginHostClientTimings

  constructor(private readonly options: PluginHostClientOptions) {
    this.timings = options.timings ?? TIMINGS
    this.now = options.now ?? Date.now
  }

  /**
   * Makes an installed plugin's script known, or replaces what was known of it; nothing is
   * loaded until something it declares wakes it. `permissions` are the ones the user agreed to
   * for this version, which its calls are checked against.
   */
  register(plugin: PluginScript, permissions: readonly string[] = []): void {
    this.bumpGeneration(plugin.id)
    this.plugins.set(plugin.id, { ...plugin, activation: [...plugin.activation] })
    this.grants.set(plugin.id, [...permissions])
    this.heard.clear()
  }

  /**
   * Forgets a plugin, as when it is removed, turned off or replaced by another version,
   * unloading its script and clearing any crash-disabled state on the plugin host.
   */
  async unregister(pluginId: string): Promise<void> {
    const generation = this.bumpGeneration(pluginId)
    const hadPlugin = this.plugins.delete(pluginId)
    this.grants.delete(pluginId)
    this.heard.clear()
    const needsUnload =
      this.statuses.has(pluginId) ||
      this.lastActivationGeneration.has(pluginId) ||
      (this.inFlightActivations.get(pluginId) ?? 0) > 0
    try {
      if (this.port && needsUnload) {
        this.deactivatedGeneration.set(pluginId, generation)
        try {
          await this.request({ type: 'deactivate', pluginId, forget: true })
        } catch (error) {
          if (!(error instanceof PluginRequestError && error.code === 'unavailable')) throw error
        }
      }
    } finally {
      const hadStatus = this.statuses.delete(pluginId)
      this.activeGeneration.delete(pluginId)
      this.lastActivationGeneration.delete(pluginId)
      if (hadPlugin || hadStatus || needsUnload) {
        this.changed([pluginId])
      }
      this.settleIdle()
    }
  }

  /** Asks for the plugin host and settles once its port is here. */
  start(): Promise<void> {
    if (this.stopped) return Promise.reject(unavailable('The plugin host is stopping'))
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    if (this.port) return Promise.resolve()
    if (!this.wanted) {
      this.wanted = true
      this.options.want(true)
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          // Asked again by the next start, which also restarts a process that gave up.
          this.wanted = false
          reject(unavailable('The plugin host did not start'))
        }, this.timings.startMs),
      }
      this.waiters.add(waiter)
    })
  }

  /**
   * Loads the plugin's script because `trigger` happened, starting the plugin host if it is not
   * running. Rejects with `not_declared` when the plugin's manifest does not name `trigger`.
   */
  async activate(pluginId: string, trigger: string): Promise<void> {
    const plugin = this.plugins.get(pluginId)
    if (!plugin) throw new PluginRequestError({ code: 'invalid', message: 'Unknown plugin' })
    if (!plugin.activation.includes(trigger)) {
      throw new PluginRequestError({
        code: 'not_declared',
        message: `The plugin does not declare "${trigger}"`,
      })
    }
    const status = this.statuses.get(pluginId)
    if (status?.state === 'disabled') {
      throw new PluginRequestError({
        code: 'disabled',
        message: 'The plugin crashed too often and is disabled',
      })
    }
    const generation = this.generationOf(pluginId)
    if (
      status?.state === 'active' &&
      this.port &&
      this.activeGeneration.get(pluginId) === generation
    ) {
      return
    }
    await this.start()
    if (this.generationOf(pluginId) !== generation || !this.plugins.has(pluginId)) {
      this.settleIdle()
      throw this.staleActivationError(pluginId)
    }
    const currentStatus = this.statuses.get(pluginId)
    if (currentStatus?.state === 'disabled') {
      this.settleIdle()
      throw new PluginRequestError({
        code: 'disabled',
        message: 'The plugin crashed too often and is disabled',
      })
    }
    if (
      currentStatus?.state === 'active' &&
      this.port &&
      this.activeGeneration.get(pluginId) === generation
    ) {
      return
    }
    const port = this.port
    if (!port) {
      this.settleIdle()
      throw unavailable('The plugin host stopped')
    }
    // If register() replaced a previously activated plugin directly without unregister(),
    // deactivate first so the plugin host drops the obsolete environment or load-failure backoff.
    const previousActivation = this.lastActivationGeneration.get(pluginId)
    if (
      (currentStatus?.state === 'active' && this.activeGeneration.get(pluginId) !== generation) ||
      (previousActivation !== undefined && previousActivation !== generation)
    ) {
      this.deactivatedGeneration.set(pluginId, generation - 1)
      await this.request({ type: 'deactivate', pluginId })
      if (
        this.port !== port ||
        this.generationOf(pluginId) !== generation ||
        !this.plugins.has(pluginId)
      ) {
        this.settleIdle()
        throw this.staleActivationError(pluginId)
      }
    }
    this.lastActivationGeneration.set(pluginId, generation)
    this.inFlightActivations.set(pluginId, (this.inFlightActivations.get(pluginId) ?? 0) + 1)
    try {
      await this.request({ type: 'activate', plugin, trigger })
      if (this.port === port) {
        if (this.generationOf(pluginId) !== generation || !this.plugins.has(pluginId)) {
          // Only issue a fallback deactivate when unregister() has not already deactivated this
          // generation (such as a direct register() replacement during activation).
          if ((this.deactivatedGeneration.get(pluginId) ?? 0) < generation) {
            this.deactivatedGeneration.set(pluginId, generation)
            await this.request({ type: 'deactivate', pluginId }).catch(() => undefined)
          }
          throw this.staleActivationError(pluginId)
        }
        this.activeGeneration.set(pluginId, generation)
      }
    } finally {
      if (this.port === port) {
        const remaining = (this.inFlightActivations.get(pluginId) ?? 1) - 1
        if (remaining <= 0) this.inFlightActivations.delete(pluginId)
        else this.inFlightActivations.set(pluginId, remaining)
      }
      this.settleIdle()
    }
  }

  /** Calls a function an active plugin exported, for the sessions the caller works for. */
  call(
    pluginId: string,
    name: string,
    args: unknown[],
    deadline: PluginDeadline = 'call',
  ): Promise<unknown> {
    const asked = askedNow()
    return this.request({
      type: 'call',
      pluginId,
      name,
      args,
      deadline,
      ...(asked.length > 0 ? { asked } : {}),
    })
  }

  /** Delivers an event to an active plugin's listeners. */
  async deliverEvent(pluginId: string, name: string, payload: unknown): Promise<void> {
    await this.request({ type: 'event', pluginId, name, payload })
  }

  /**
   * Asks the listeners of an active plugin for an event, which is what each returned. The wait is
   * bounded by the hook deadline, or by the call's when `deadline` is `call`, past which it
   * rejects with `timeout`.
   */
  async hook(
    pluginId: string,
    name: string,
    payload: unknown,
    deadline: PluginDeadline = 'before-send',
  ): Promise<unknown[]> {
    return (await this.hookReply(pluginId, name, payload, deadline)).answers
  }

  /** The same, with the message of each listener that threw beside what the others returned. */
  async hookReply(
    pluginId: string,
    name: string,
    payload: unknown,
    deadline: PluginDeadline = 'before-send',
  ): Promise<PluginHookReply> {
    const reply = await this.request({ type: 'hook', pluginId, name, payload, deadline })
    if (typeof reply !== 'object' || reply === null) return { answers: [], errors: [] }
    const { answers, errors } = reply as Partial<Record<keyof PluginHookReply, unknown>>
    return {
      answers: Array.isArray(answers) ? answers : [],
      errors: Array.isArray(errors)
        ? errors.filter((error): error is string => typeof error === 'string')
        : [],
    }
  }

  /**
   * The plugins an event may be sent to: those whose manifests name it and that hold one of the
   * permissions it needs, but for one that crashed too often.
   */
  subscribers(
    event: string,
    needed: readonly string[],
  ): readonly { id: string; permissions: readonly string[] }[] {
    const key = `${event} ${needed.join(' ')}`
    const known = this.heard.get(key)
    if (known) return known
    const out: { id: string; permissions: readonly string[] }[] = []
    for (const [id, plugin] of this.plugins) {
      const permissions = this.grants.get(id) ?? []
      if (!plugin.activation.includes(event)) continue
      if (!needed.some((permission) => permissions.includes(permission))) continue
      if (this.statuses.get(id)?.state === 'disabled') continue
      out.push({ id, permissions })
    }
    this.heard.set(key, out)
    return out
  }

  /** Lets a plugin that crashed too often be woken again. */
  async enable(pluginId: string): Promise<void> {
    const wasDisabled = this.statuses.get(pluginId)?.state === 'disabled'
    if (this.port) {
      try {
        await this.request({ type: 'enable', pluginId })
      } catch (error) {
        if (!(error instanceof PluginRequestError && error.code === 'unavailable')) throw error
      }
    }
    const stillDisabled = this.statuses.get(pluginId)?.state === 'disabled'
    if (stillDisabled) this.statuses.delete(pluginId)
    if (wasDisabled || stillDisabled) {
      this.recordLog(pluginId, 'info', 'Plugin re-enabled; crash counter cleared', {
        source: 'host',
      })
      this.changed()
    }
  }

  /** Appends one redacted runtime or lifecycle log entry to a plugin's bounded ring buffer. */
  recordLog(
    pluginId: string,
    level: PluginLogLevel,
    text: string,
    options?: { at?: number; source?: PluginLogSource },
  ): void {
    if (!isPluginId(pluginId)) return
    const normalizedLevel: PluginLogLevel = LOG_LEVELS.has(level) ? level : 'info'
    const redacted = this.options.redact
      ? this.options.redact(pluginId, text)
      : this.defaultRedact(text)
    const bounded =
      redacted.length > PLUGIN_LOG_LINE_CHARS
        ? `${redacted.slice(0, PLUGIN_LOG_LINE_CHARS)}...`
        : redacted
    let buffer = this.logBuffers.get(pluginId)
    if (!buffer) {
      buffer = []
      this.logBuffers.set(pluginId, buffer)
    }
    buffer.push({
      id: this.nextLogId++,
      at: typeof options?.at === 'number' && Number.isFinite(options.at) ? options.at : this.now(),
      level: normalizedLevel,
      text: bounded,
      ...(options?.source ? { source: options.source } : {}),
    })
    if (buffer.length > PLUGIN_LOG_BUFFER_LIMIT) {
      buffer.splice(0, buffer.length - PLUGIN_LOG_BUFFER_LIMIT)
    }
  }

  /** Returns the buffered redacted log entries for one plugin, oldest first. */
  logs(pluginId: string): PluginLogEntry[] {
    const buffer = this.logBuffers.get(pluginId)
    return buffer ? buffer.map((entry) => ({ ...entry })) : []
  }

  /** Clears the buffered runtime logs for one plugin. */
  clearLogs(pluginId: string): void {
    this.logBuffers.delete(pluginId)
  }

  /** Every plugin that was woken since the agent host started, with why one is disabled. */
  status(): PluginStatus[] {
    return [...this.statuses.values()]
  }

  /** Whether the plugin's script is loaded. */
  loaded(pluginId: string): boolean {
    return this.statuses.get(pluginId)?.state === 'active'
  }

  /** Whether the plugin's script is being loaded, and already makes calls. */
  loading(pluginId: string): boolean {
    return (this.inFlightActivations.get(pluginId) ?? 0) > 0
  }

  /** The plugins whose script is loaded and that hold the permission. */
  holders(permission: string): string[] {
    return [...this.statuses.values()]
      .filter(({ id, state }) => state === 'active' && this.grants.get(id)?.includes(permission))
      .map(({ id }) => id)
  }

  /** The plugin host's port, when the process is ready; it replaces the one before it. */
  attach(port: PortChannel<AgentToPluginHost>): void {
    if (this.stopped || !this.wanted) {
      port.close()
      return
    }
    this.detach()
    this.port = port
    port.onClose(() => {
      if (this.port !== port) return
      for (const [id, st] of this.statuses) {
        if (st.state === 'active') {
          this.recordLog(
            id,
            'warn',
            'Plugin host stopped unexpectedly; plugin will reload on use',
            {
              source: 'host',
            },
          )
        }
      }
      this.options.log('warn', 'The plugin host is gone; its plugins load again when woken')
      this.detach()
      this.settleIdle()
    })
    port.onMessage((data) => this.receive(port, data))
    const disabled = this.status()
      .filter((plugin) => plugin.state === 'disabled')
      .map(({ id, reason }) => ({ id, reason }))
    if (disabled.length > 0) port.send({ type: 'restore', disabled })
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
    this.waiters.clear()
    this.settleIdle()
  }

  /** Unloads every plugin and lets the plugin host go, for good. */
  stop(): void {
    this.stopped = true
    this.release()
  }

  private release(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(unavailable('The plugin host is stopping'))
    }
    this.waiters.clear()
    const port = this.port
    this.detach()
    port?.close()
    if (this.wanted) this.options.want(false)
    this.wanted = false
  }

  /** Drops the port: what waited on it fails, and no plugin is loaded any more. */
  private detach(): void {
    const hadPort = this.port !== null
    this.port = null
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.reject(unavailable('The plugin host stopped'))
    }
    const dropped = new Set<string>()
    for (const [id, plugin] of this.statuses) {
      if (plugin.state !== 'disabled') dropped.add(id)
    }
    if (hadPort) {
      for (const id of this.plugins.keys()) dropped.add(id)
      for (const id of this.inFlightActivations.keys()) dropped.add(id)
    }
    this.activeGeneration.clear()
    this.lastActivationGeneration.clear()
    this.inFlightActivations.clear()
    this.deactivatedGeneration.clear()
    // Only a disabled plugin outlives the process that held it.
    this.statuses = new Map([...this.statuses].filter(([, plugin]) => plugin.state === 'disabled'))
    for (const id of this.statuses.keys()) dropped.delete(id)
    this.changed([...dropped])
  }

  private request(message: Request): Promise<unknown> {
    const port = this.port
    if (!port) {
      return Promise.reject(
        new PluginRequestError({ code: 'not_active', message: 'Nothing has woken the plugin yet' }),
      )
    }
    return new Promise((resolve, reject) => {
      const requestId = this.nextRequest++
      this.pending.set(requestId, { resolve, reject })
      port.send({ ...message, requestId } as AgentToPluginHost)
    })
  }

  private receive(port: PortChannel<AgentToPluginHost>, data: unknown): void {
    if (port !== this.port || typeof data !== 'object' || data === null) return
    const message = data as PluginHostToAgent
    switch (message.type) {
      case 'answer': {
        const pending = this.pending.get(message.requestId)
        if (!pending) return
        this.pending.delete(message.requestId)
        if (!('error' in message)) pending.resolve(message.result)
        else if (isPluginError(message.error)) pending.reject(new PluginRequestError(message.error))
        else pending.reject(new PluginRequestError({ code: 'failed', message: 'Unknown error' }))
        return
      }
      case 'status': {
        if (!Array.isArray(message.plugins)) return
        const prev = this.statuses
        const next = new Map(
          message.plugins.filter((plugin) => isPluginId(plugin?.id)).map((p) => [p.id, p]),
        )
        const dropped: string[] = []
        for (const id of prev.keys()) {
          if (!next.has(id)) {
            dropped.push(id)
            this.activeGeneration.delete(id)
          }
        }
        for (const [id, plugin] of next) {
          if (plugin.state !== 'active') this.activeGeneration.delete(id)
        }
        this.statuses = next
        this.changed(dropped)
        this.settleIdle()
        return
      }
      case 'function-call':
        this.answerFunction(port, message)
        return
      case 'log': {
        if (
          !isPluginId(message.pluginId) ||
          typeof message.level !== 'string' ||
          typeof message.text !== 'string'
        ) {
          return
        }
        const source =
          message.source === 'plugin' || message.source === 'host' ? message.source : undefined
        this.recordLog(message.pluginId, message.level, message.text, {
          at: message.at,
          source,
        })
        return
      }
    }
  }

  private answerFunction(
    port: PortChannel<AgentToPluginHost>,
    message: Extract<PluginHostToAgent, { type: 'function-call' }>,
  ): void {
    const { callId, pluginId, name, args, asked = [] } = message
    if (!Number.isSafeInteger(callId)) return
    const fail = (error: PluginError): void => port.send({ type: 'function-result', callId, error })
    const functions = this.options.functions
    const plugin = this.plugins.get(pluginId)
    if (
      !isPluginId(pluginId) ||
      !plugin ||
      typeof name !== 'string' ||
      !Array.isArray(args) ||
      !Array.isArray(asked) ||
      !asked.every(isPluginAsked) ||
      !Object.hasOwn(functions, name)
    ) {
      fail({ code: 'unknown_function', message: `No host function "${String(name)}"` })
      return
    }
    const call = functions[name]!
    const permissions = this.grants.get(pluginId) ?? []
    const syncBackend = hasSyncBackendActivation(plugin.activation)
    const missing = missingPermission(call.permission, permissions)
    if (missing !== null) {
      const denied = `"${name}" needs the permission "${missing}", which this plugin does not have`
      this.recordLog(pluginId, 'error', denied, { source: 'host' })
      fail({
        code: 'permission_denied',
        message: denied,
      })
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const waitMs = pluginCallWaitMs(name, args)
    Promise.race([
      Promise.resolve().then(() =>
        whileAsked(asked, () =>
          call.run(
            {
              pluginId,
              permissions,
              ...(syncBackend ? { syncBackend: true } : {}),
              record: (fact) => this.options.activity?.record(pluginId, fact),
            },
            args,
          ),
        ),
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${waitMs}ms`)), waitMs)
      }),
    ])
      .then(
        (result) => port.send({ type: 'function-result', callId, result: result ?? null }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          this.recordLog(pluginId, 'error', `Host call "${name}" failed: ${message}`, {
            source: 'host',
          })
          fail({ code: 'failed', message })
        },
      )
      .finally(() => clearTimeout(timer))
  }

  /**
   * With no plugin loaded, the process is let go after a while. It holds the plugins' recent
   * crashes, so it stays until those are too old to count.
   */
  private settleIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    const plugins = this.status()
    if (this.stopped || !this.wanted || plugins.some((plugin) => plugin.state === 'active')) return
    const crashed = plugins.some((plugin) => plugin.state === 'idle' && plugin.crashes > 0)
    this.idleTimer = setTimeout(
      () => {
        this.idleTimer = null
        this.options.log('info', 'No plugin is loaded; the plugin host may stop')
        this.release()
      },
      crashed
        ? Math.max(this.timings.idleStopMs, this.timings.crashWindowMs)
        : this.timings.idleStopMs,
    )
  }

  private generationOf(pluginId: string): number {
    return this.generations.get(pluginId) ?? 0
  }

  private bumpGeneration(pluginId: string): number {
    const next = this.generationOf(pluginId) + 1
    this.generations.set(pluginId, next)
    return next
  }

  private staleActivationError(pluginId: string): PluginRequestError {
    if (!this.plugins.has(pluginId)) {
      return new PluginRequestError({ code: 'invalid', message: 'Unknown plugin' })
    }
    return new PluginRequestError({
      code: 'not_active',
      message: 'The plugin was reloaded before activation completed',
    })
  }

  private changed(dropped: readonly string[] = []): void {
    this.heard.clear()
    this.options.onStatus?.(this.status(), dropped)
  }
}
