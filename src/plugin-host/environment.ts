// One plugin's script in an engine of its own. The script sees no host object: it gets `kettu`,
// `console`, `setTimeout`, `clearTimeout`, `module` and `exports`, which the bootstrap below
// builds inside the engine over six host functions that take and return only numbers and
// strings. Every value crosses as JSON text of a bounded size, and every entry into the script
// runs against a deadline.

import type { QuickJSContext, QuickJSHandle, QuickJSRuntime } from 'quickjs-emscripten-core'
import type { LogLevel } from '@shared/log/process-log'
import type { PluginAsked } from '@shared/plugin-asked'
import {
  PLUGIN_ACTION_TIMEOUT_MS,
  PLUGIN_ANSWER_TIMEOUT_MS,
  PLUGIN_BEFORE_SEND_DEADLINE_MS,
  PLUGIN_CALL_DEADLINE_MS,
  PLUGIN_LOG_LINE_CHARS,
  PLUGIN_MEMORY_LIMIT_BYTES,
  PLUGIN_MESSAGE_LIMIT_CHARS,
  PLUGIN_PENDING_LIMIT,
  PLUGIN_STACK_LIMIT_BYTES,
  PLUGIN_SYNC_MESSAGE_LIMIT_CHARS,
  PLUGIN_TOOL_ANSWER_MAX_MS,
  PLUGIN_TOOL_CALL,
  PluginRequestError,
  type PluginCrashReason,
  type PluginDeadline,
  type PluginHookReply,
  type PluginLogSource,
} from '@shared/plugin-host'
import { PLUGIN_BOT_CHANNEL_EVENTS } from '@shared/plugin-bot-channels'
import type { Engine } from './engine'
import { CallOrigins, type Origin } from './origins'

export interface EnvironmentLimits {
  callMs: number
  beforeSendMs: number
  answerMs: number
  actionMs: number
  memoryBytes: number
  stackBytes: number
  messageChars: number
  pending: number
}

export const DEFAULT_LIMITS: EnvironmentLimits = {
  callMs: PLUGIN_CALL_DEADLINE_MS,
  beforeSendMs: PLUGIN_BEFORE_SEND_DEADLINE_MS,
  answerMs: PLUGIN_ANSWER_TIMEOUT_MS,
  actionMs: PLUGIN_ACTION_TIMEOUT_MS,
  memoryBytes: PLUGIN_MEMORY_LIMIT_BYTES,
  stackBytes: PLUGIN_STACK_LIMIT_BYTES,
  messageChars: PLUGIN_MESSAGE_LIMIT_CHARS,
  pending: PLUGIN_PENDING_LIMIT,
}

export interface EnvironmentOptions {
  engine: Engine
  /**
   * Answers a host function the script calls for the sessions in `asked`; a rejection reaches the
   * script as an error.
   */
  callHost(name: string, args: unknown[], asked: readonly PluginAsked[]): unknown
  log(level: LogLevel, text: string, source?: PluginLogSource): void
  /** The script passed a limit; the environment is already disposed. */
  onCrash(reason: PluginCrashReason): void
  /** Whether the plugin declares `syncBackend`, expanding `network.fetch` host-call payloads. */
  syncBackend?: boolean
  limits?: Partial<EnvironmentLimits>
}

const OUT_OF_MEMORY = 'InternalError: out of memory'
const LOG_LEVELS: readonly string[] = ['debug', 'info', 'warn', 'error']
const MAX_TIMER_MS = 2 ** 31 - 1
// What a hook keeps of the listeners that threw: how many messages, and how long each.
const HOOK_ERRORS_KEPT = 5
const HOOK_ERROR_CHARS = 500

// Runs inside the engine, before the plugin's script. `native` holds the host functions, which
// only this closure keeps; it returns the one function the host enters the script through.
const BOOTSTRAP = `(function (native) {
  'use strict'
  const module = { exports: {} }
  const pending = new Map()
  const timers = new Map()
  const listeners = new Map()
  let nextId = 1
  const json = (value) => {
    const text = JSON.stringify(value)
    return text === undefined ? 'null' : text
  }
  const describe = (error) => {
    try {
      return error instanceof Error ? error.name + ': ' + error.message : String(error)
    } catch {
      return 'Error'
    }
  }
  const outOfMemory = (error) => describe(error) === '${OUT_OF_MEMORY}'
  const format = (args) =>
    args
      .map((arg) => {
        if (typeof arg === 'string') return arg
        if (arg instanceof Error) return arg.stack ? describe(arg) + '\\n' + arg.stack : describe(arg)
        try {
          return json(arg)
        } catch {
          return String(arg)
        }
      })
      .join(' ')
  const print = (level) => (...args) => native.log(level, format(args))
  globalThis.module = module
  globalThis.exports = module.exports
  globalThis.console = Object.freeze({
    log: print('info'),
    info: print('info'),
    warn: print('warn'),
    error: print('error'),
    debug: print('debug'),
  })
  globalThis.kettu = Object.freeze({
    call(name, ...args) {
      return new Promise((resolve, reject) => {
        const id = nextId++
        pending.set(id, [resolve, reject])
        try {
          native.call(id, String(name), json(args))
        } catch (error) {
          pending.delete(id)
          reject(error)
        }
      })
    },
    on(name, listener) {
      if (typeof listener !== 'function') throw new TypeError('The listener must be a function')
      let set = listeners.get(name)
      if (!set) listeners.set(name, (set = new Set()))
      set.add(listener)
      return () => {
        set.delete(listener)
      }
    },
  })
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (typeof callback !== 'function') throw new TypeError('The callback must be a function')
    const id = nextId++
    native.timer(id, Number(ms) || 0)
    timers.set(id, () => callback(...args))
    return id
  }
  globalThis.clearTimeout = (id) => {
    if (timers.delete(id)) native.clearTimer(id)
  }
  const fail = (callId, error) => native.settle(callId, 0, describe(error))
  return (kind, a, b, c) => {
    if (kind === 'result') {
      const entry = pending.get(a)
      if (!entry) return
      pending.delete(a)
      if (b) entry[0](JSON.parse(c))
      else entry[1](new Error(c))
    } else if (kind === 'timer') {
      const run = timers.get(a)
      if (!run) return
      timers.delete(a)
      run()
    } else if (kind === 'event') {
      const set = listeners.get(a)
      if (!set) return
      const payload = JSON.parse(b)
      const failed = (error) => native.log('error', 'A listener of "' + a + '" failed: ' + describe(error))
      for (const listener of [...set]) {
        try {
          const result = listener(payload)
          if (result && typeof result.then === 'function') result.then(undefined, failed)
        } catch (error) {
          if (outOfMemory(error)) throw error
          failed(error)
        }
      }
    } else if (kind === 'hook') {
      const set = listeners.get(b)
      const payload = JSON.parse(c)
      const errors = []
      // Nothing reads what a reply's listeners return: it must not fail a message that went, and
      // a failure is told at once, since another listener may never settle.
      const unread = b === '${PLUGIN_BOT_CHANNEL_EVENTS.reply}'
      const failed = (error) => {
        const text = describe(error)
        if (errors.length < ${HOOK_ERRORS_KEPT}) {
          const kept = text.slice(0, ${HOOK_ERROR_CHARS})
          errors.push(kept)
          if (unread) native.failed(a, kept)
        }
        native.log('error', 'A listener of "' + b + '" failed: ' + text)
      }
      const runs = []
      for (const listener of set ? [...set] : []) {
        try {
          const run = Promise.resolve(listener(payload))
          runs.push(unread ? run.then(() => {}, failed) : run)
        } catch (error) {
          if (outOfMemory(error)) throw error
          failed(error)
        }
      }
      Promise.allSettled(runs).then((settled) => {
        const answers = []
        for (const one of settled) {
          if (one.status === 'rejected') failed(one.reason)
          else if (!unread) answers.push(one.value === undefined ? null : one.value)
        }
        let text
        try {
          text = json({ answers, errors })
        } catch (error) {
          fail(a, error)
          return
        }
        native.settle(a, 1, text)
      })
    } else if (kind === 'call') {
      const exported = module.exports
      const fn =
        exported !== null && typeof exported === 'object' && Object.hasOwn(exported, b)
          ? exported[b]
          : undefined
      if (typeof fn !== 'function') {
        native.settle(a, 0, 'The plugin exports no function "' + b + '"')
        return
      }
      let value
      try {
        value = fn(...JSON.parse(c))
      } catch (error) {
        if (outOfMemory(error)) throw error
        fail(a, error)
        return
      }
      Promise.resolve(value).then((settled) => {
        let text
        try {
          text = json(settled)
        } catch (error) {
          fail(a, error)
          return
        }
        native.settle(a, 1, text)
      }, (error) => fail(a, error))
    }
  }
})`

interface PendingCall {
  resolve(value: unknown): void
  reject(error: PluginRequestError): void
  timer: NodeJS.Timeout
  origin: Origin | null
  /** 本次请求允许回传的最大 JSON 字符数（常规 1 MiB，`sync.*` 钩子扩展至 3 MiB 以承载 2 MiB 密文 Base64）。 */
  maxChars: number
  /** Listeners that failed, of a hook whose answers nothing reads. */
  failures: string[]
}

function failure(code: PluginRequestError['code'], message: string): PluginRequestError {
  return new PluginRequestError({ code, message })
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function disposeHandle(handle: QuickJSHandle | null | undefined): void {
  if (handle?.alive) handle.dispose()
}

function disposePart(
  part: { alive: boolean; dispose(): void } | null | undefined,
  log: EnvironmentOptions['log'],
): void {
  if (!part?.alive) return
  try {
    part.dispose()
  } catch (error) {
    // The engine's instance is dropped with it either way.
    log('debug', `Could not release the engine cleanly: ${errorText(error)}`, 'host')
  }
}

function unwrapOrDispose(
  vm: QuickJSContext,
  result: ReturnType<QuickJSContext['callFunction']>,
): QuickJSHandle {
  if (!result.error) return result.value
  try {
    return vm.unwrapResult(result)
  } finally {
    disposeHandle(result.error)
  }
}

export class PluginEnvironment {
  private readonly limits: EnvironmentLimits
  private readonly calls = new Map<number, PendingCall>()
  private readonly timers = new Map<number, NodeJS.Timeout>()
  private readonly origins = new CallOrigins()
  private nextCall = 1
  private hostCalls = 0
  /** The calls of Kettu's own tools the script waits for, and when the last one ended. */
  private toolCalls = 0
  private toolsEndedAt = -Infinity
  private deadline = Infinity
  private interrupted = false
  private outOfMemory = false
  private disposed = false

  private constructor(
    private readonly options: EnvironmentOptions,
    private readonly runtime: QuickJSRuntime,
    private readonly vm: QuickJSContext,
    private readonly entry: QuickJSHandle,
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits }
  }

  /**
   * A new engine with `source` run in it. Rejects when the script throws as it loads; when it
   * passes a limit it also reports the crash.
   */
  static async create(options: EnvironmentOptions, source: string): Promise<PluginEnvironment> {
    const limits = { ...DEFAULT_LIMITS, ...options.limits }
    const runtime = (await options.engine.instantiate()).newRuntime()
    let vm: QuickJSContext | null = null
    let native: QuickJSHandle | null = null
    let boot: QuickJSHandle | null = null
    let entry: QuickJSHandle | null = null
    let environment: PluginEnvironment
    // Set before the environment exists, so the handler and the host functions can name it.
    const self: { current: PluginEnvironment | null } = { current: null }
    try {
      runtime.setMemoryLimit(limits.memoryBytes)
      runtime.setMaxStackSize(limits.stackBytes)
      vm = runtime.newContext()
      runtime.setInterruptHandler(() => self.current?.overdue() ?? false)
      native = vm.newObject()
      const context = vm
      const nativeHandle = native
      const expose = (
        name: string,
        run: (env: PluginEnvironment, ...args: QuickJSHandle[]) => void,
      ) => {
        const handle = context.newFunction(name, (...args) => {
          if (self.current) run(self.current, ...args)
          return context.undefined
        })
        try {
          context.setProp(nativeHandle, name, handle)
        } finally {
          disposeHandle(handle)
        }
      }
      expose('call', (env, id, name, json) =>
        env.hostCall(context.getNumber(id!), context.getString(name!), context.getString(json!)),
      )
      expose('settle', (env, id, ok, text) =>
        env.settle(context.getNumber(id!), context.getNumber(ok!) === 1, context.getString(text!)),
      )
      expose('failed', (env, id, text) =>
        env.noteFailure(context.getNumber(id!), context.getString(text!)),
      )
      expose('timer', (env, id, ms) =>
        env.startTimer(context.getNumber(id!), context.getNumber(ms!)),
      )
      expose('clearTimer', (env, id) => env.clearTimer(context.getNumber(id!)))
      expose('log', (env, level, text) =>
        env.guestLog(context.getString(level!), context.getString(text!)),
      )
      boot = unwrapOrDispose(context, context.evalCode(BOOTSTRAP, 'kettu:bootstrap'))
      entry = unwrapOrDispose(context, context.callFunction(boot, context.undefined, nativeHandle))
      environment = new PluginEnvironment(options, runtime, context, entry)
      entry = null
      self.current = environment
    } catch (error) {
      disposeHandle(entry)
      disposeHandle(boot)
      boot = null
      disposeHandle(native)
      native = null
      if (runtime.alive) {
        try {
          runtime.removeInterruptHandler()
        } catch (removeError) {
          options.log(
            'debug',
            `Could not release the engine cleanly: ${errorText(removeError)}`,
            'host',
          )
        }
      }
      disposePart(vm, options.log)
      disposePart(runtime, options.log)
      throw error
    } finally {
      disposeHandle(boot)
      disposeHandle(native)
    }
    const failed = environment.enter(limits.callMs, () => vm!.evalCode(source, 'plugin.js'))
    if (failed !== null) {
      const crashed = environment.disposed
      environment.dispose()
      throw failure(crashed ? 'crashed' : 'failed', `The plugin's script failed to load: ${failed}`)
    }
    return environment
  }

  /**
   * Calls a function the script exported, with the answer it returns or resolves to. `asked` are
   * the sessions it is called for.
   */
  call(
    name: string,
    args: unknown[],
    deadline: PluginDeadline,
    asked: readonly PluginAsked[] = [],
  ): Promise<unknown> {
    return this.request('call', name, args, deadline, asked)
  }

  /**
   * Asks the listeners the script registered for an event, within the hook deadline unless
   * `deadline` is `call` or `action`: what each returned or resolved to, in the order they were
   * added. A listener that throws is left out of the answers and its message is kept beside them.
   */
  hook(
    name: string,
    payload: unknown,
    deadline: PluginDeadline = 'before-send',
  ): Promise<PluginHookReply> {
    return this.request('hook', name, payload ?? null, deadline) as Promise<PluginHookReply>
  }

  private request(
    kind: 'call' | 'hook',
    name: string,
    value: unknown,
    deadline: PluginDeadline,
    asked: readonly PluginAsked[] = [],
  ): Promise<unknown> {
    if (this.disposed) return Promise.reject(failure('crashed', 'The plugin has stopped'))
    // `sync.*` 同步后端钩子需支持传输最大 2 MiB 的密文 Base64 载荷，其他调用保持默认 1 MiB 限制。
    const maxChars =
      kind === 'hook' && name.startsWith('sync.')
        ? Math.max(this.limits.messageChars, PLUGIN_SYNC_MESSAGE_LIMIT_CHARS)
        : this.limits.messageChars
    let text: string
    try {
      text = this.encode(value, maxChars)
    } catch (error) {
      return Promise.reject(error as Error)
    }
    const quick = deadline === 'before-send'
    const answerMs = quick
      ? this.limits.beforeSendMs
      : deadline === 'action'
        ? this.limits.actionMs
        : this.limits.answerMs
    return new Promise((resolve, reject) => {
      const id = this.nextCall++
      const startedAt = performance.now()
      const expire = (): void => {
        const left = quick ? 0 : this.answerLeft(startedAt, answerMs)
        if (left > 0) {
          pending.timer = setTimeout(expire, left)
          return
        }
        this.finish(id)
        this.options.log('warn', `"${name}" did not answer within ${answerMs} ms`, 'host')
        // A listener that failed is not hidden by another that never settles.
        if (pending.failures.length > 0) resolve({ answers: [], errors: pending.failures })
        else reject(failure('timeout', `The plugin did not answer within ${answerMs} ms`))
      }
      const pending: PendingCall = {
        resolve,
        reject,
        timer: setTimeout(expire, answerMs),
        origin: this.origins.begin(asked),
        maxChars,
        failures: [],
      }
      this.calls.set(id, pending)
      const limitMs = quick ? this.limits.beforeSendMs : this.limits.callMs
      const failed = this.dispatch(limitMs, [kind, id, name, text], pending.origin)
      if (failed !== null) this.finish(id)?.reject(failure('failed', failed))
    })
  }

  /**
   * How much longer the script's answer is waited for once its time is up: while it waits for one
   * of Kettu's own tools, which may take minutes, its time does not run, and starts over after.
   */
  private answerLeft(startedAt: number, answerMs: number): number {
    const now = performance.now()
    const due = this.toolCalls > 0 ? answerMs : this.toolsEndedAt + answerMs - now
    return Math.min(due, startedAt + PLUGIN_TOOL_ANSWER_MAX_MS - now)
  }

  /** Delivers an event to the listeners the script registered for it. */
  event(name: string, payload: unknown): void {
    if (this.disposed) throw failure('crashed', 'The plugin has stopped')
    const failed = this.dispatch(this.limits.callMs, ['event', name, this.encode(payload ?? null)])
    if (failed === null) return
    throw failure(this.disposed ? 'crashed' : 'failed', failed)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const id of [...this.calls.keys()]) {
      this.finish(id)?.reject(failure('crashed', 'The plugin has stopped'))
    }
    if (this.runtime.alive) {
      try {
        this.runtime.removeInterruptHandler()
      } catch (error) {
        this.options.log(
          'debug',
          `Could not release the engine cleanly: ${errorText(error)}`,
          'host',
        )
      }
    }
    for (const part of [this.entry, this.vm, this.runtime]) {
      disposePart(part, this.options.log)
    }
  }

  private overdue(): boolean {
    if (performance.now() <= this.deadline) return false
    this.interrupted = true
    return true
  }

  private encode(value: unknown, maxChars = this.limits.messageChars): string {
    const text = JSON.stringify(value) ?? 'null'
    if (text.length > maxChars) {
      throw failure('too_large', `A value of ${text.length} characters is too large to pass`)
    }
    return text
  }

  /** Enters the script with `args`, for the call `origin` stands for. */
  private dispatch(
    limitMs: number,
    args: (string | number)[],
    origin: Origin | null = null,
  ): string | null {
    const run = (): ReturnType<QuickJSContext['callFunction']> => {
      const handles: QuickJSHandle[] = []
      try {
        for (const arg of args) {
          handles.push(typeof arg === 'string' ? this.vm.newString(arg) : this.vm.newNumber(arg))
        }
        return this.vm.callFunction(this.entry, this.vm.undefined, ...handles)
      } finally {
        for (const handle of handles) disposeHandle(handle)
      }
    }
    return this.origins.within(origin, () => this.enter(limitMs, run))
  }

  /**
   * Runs the script through `run` and then the jobs it queued, all against one deadline. Returns
   * what it threw, or null; an environment that passed a limit is disposed and reported.
   */
  private enter(
    limitMs: number,
    run: () => ReturnType<QuickJSContext['callFunction']>,
  ): string | null {
    if (this.disposed) return 'The plugin has stopped'
    let failed: string | null = null
    this.interrupted = false
    this.deadline = performance.now() + limitMs
    try {
      const result = run()
      if (result.error) failed = this.thrown(result.error)
      else disposeHandle(result.value)
      // Also after an error: a job left behind would run in the next entry, for another call.
      while (!this.interrupted && !this.outOfMemory && this.runtime.hasPendingJob()) {
        const jobs = this.runtime.executePendingJobs()
        if (jobs.error) {
          const error = this.thrown(jobs.error)
          failed ??= error
        }
      }
    } catch (error) {
      // The engine could not even take the arguments, which happens when its memory is full.
      this.outOfMemory = true
      failed = errorText(error)
    } finally {
      this.deadline = Infinity
    }
    if (this.interrupted) {
      this.crash('deadline')
      return `It ran longer than ${limitMs} ms and was stopped`
    }
    if (this.outOfMemory) {
      this.crash('memory')
      return 'It used more memory than a plugin may and was stopped'
    }
    return failed
  }

  private thrown(error: QuickJSHandle): string {
    let text: string
    try {
      const dumped: unknown = this.vm.dump(error)
      if (dumped === null) text = OUT_OF_MEMORY
      else if (typeof dumped === 'object') {
        const { name, message } = dumped as { name?: unknown; message?: unknown }
        text = `${typeof name === 'string' ? name : 'Error'}: ${String(message ?? '')}`
      } else text = String(dumped)
    } catch {
      text = 'Error'
    } finally {
      disposeHandle(error)
    }
    if (text === OUT_OF_MEMORY) this.outOfMemory = true
    return text
  }

  private crash(reason: PluginCrashReason): void {
    if (this.disposed) return
    this.dispose()
    this.options.onCrash(reason)
  }

  private finish(id: number): PendingCall | null {
    const call = this.calls.get(id)
    if (!call) return null
    this.calls.delete(id)
    this.origins.end(call.origin)
    clearTimeout(call.timer)
    return call
  }

  // The host functions. Each is called from inside the script, so it never enters the script
  // itself, and throws only what the script may see.

  private hostCallMaxChars(name: string): number {
    if (this.options.syncBackend === true && name === 'network.fetch') {
      return Math.max(this.limits.messageChars, PLUGIN_SYNC_MESSAGE_LIMIT_CHARS)
    }
    return this.limits.messageChars
  }

  private hostCall(id: number, name: string, json: string): void {
    if (this.hostCalls >= this.limits.pending) throw new Error('Too many calls wait for an answer')
    const maxChars = this.hostCallMaxChars(name)
    if (json.length > maxChars) throw new Error('The arguments are too large')
    const args: unknown = JSON.parse(json)
    if (!Array.isArray(args)) throw new Error('The arguments must be a list')
    const tool = name === PLUGIN_TOOL_CALL
    this.hostCalls++
    if (tool) this.toolCalls++
    const asked = this.origins.asked()
    const origin = this.origins.now()
    const answer = (ok: boolean, text: string): void => {
      this.hostCalls--
      if (tool) {
        this.toolCalls--
        this.toolsEndedAt = performance.now()
      }
      if (this.disposed) return
      const failed = this.dispatch(this.limits.callMs, ['result', id, ok ? 1 : 0, text], origin)
      if (failed !== null) this.options.log('error', failed, 'host')
    }
    Promise.resolve()
      .then(() => this.options.callHost(name, args, asked))
      .then((value) => this.encode(value ?? null, maxChars))
      .then(
        (text) => answer(true, text),
        (error: unknown) => answer(false, errorText(error)),
      )
  }

  private settle(id: number, ok: boolean, text: string): void {
    if (!ok && text === OUT_OF_MEMORY) this.outOfMemory = true
    // A script past a limit still runs its rejection handlers; the crash answers its calls.
    if (this.interrupted || this.outOfMemory) return
    const call = this.finish(id)
    if (!call) return
    if (!ok) return call.reject(failure('failed', text.slice(0, PLUGIN_LOG_LINE_CHARS)))
    // What the host kept stands, whatever the script made of its own list.
    if (call.failures.length > 0) return call.resolve({ answers: [], errors: call.failures })
    if (text.length > call.maxChars) {
      return call.reject(failure('too_large', 'The answer is too large to pass'))
    }
    try {
      call.resolve(JSON.parse(text))
    } catch {
      call.reject(failure('failed', 'The answer is not JSON'))
    }
  }

  // Bounded here too: the script can replace what the bootstrap's own bounds are built from.
  private noteFailure(id: number, text: string): void {
    if (this.interrupted || this.outOfMemory) return
    const call = this.calls.get(id)
    if (!call || call.failures.length >= HOOK_ERRORS_KEPT) return
    // Copied, since a slice alone keeps the whole of a long text alive.
    call.failures.push(structuredClone(text.slice(0, HOOK_ERROR_CHARS)))
  }

  private startTimer(id: number, ms: number): void {
    if (this.timers.size >= this.limits.pending) throw new Error('Too many timers')
    const delay = Math.min(Math.max(Number.isFinite(ms) ? ms : 0, 1), MAX_TIMER_MS)
    const origin = this.origins.now()
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id)
        const failed = this.dispatch(this.limits.callMs, ['timer', id], origin)
        if (failed !== null) this.options.log('error', failed, 'host')
      }, delay),
    )
  }

  private clearTimer(id: number): void {
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
  }

  private guestLog(level: string, text: string): void {
    this.options.log(
      LOG_LEVELS.includes(level) ? (level as LogLevel) : 'info',
      text.length > PLUGIN_LOG_LINE_CHARS ? `${text.slice(0, PLUGIN_LOG_LINE_CHARS)}...` : text,
      'plugin',
    )
  }
}
