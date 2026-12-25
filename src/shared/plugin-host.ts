// The plugin host: the process that runs plugins' scripts, each in an engine of its own, and the
// one port the agent host reaches it through. Nothing else connects to it.

import type { PluginAsked } from './plugin-asked'
import { pluginToolWaitMs } from './plugin-tools'

/** How long one entry into a plugin's script may run: a call, an event, a timer or an answer. */
export const PLUGIN_CALL_DEADLINE_MS = 2000
/**
 * The same for a call on a path that is not kept waiting: a message about to be sent and a
 * permission request about to be shown.
 */
export const PLUGIN_BEFORE_SEND_DEADLINE_MS = 500
/** How long a call may wait for the plugin's answer, across everything the plugin awaits. */
export const PLUGIN_ANSWER_TIMEOUT_MS = 30_000
/** How long interactive plugin view/Search actions may wait (e.g. while awaiting user confirmation). */
export const PLUGIN_ACTION_TIMEOUT_MS = 115_000
/** The host function that runs one of Kettu's own tools for a plugin. */
export const PLUGIN_TOOL_CALL = 'tools.call'
/** The most an answer may take in all when the script waits for Kettu's own tools meanwhile. */
export const PLUGIN_TOOL_ANSWER_MAX_MS = 10 * 60_000
/** How long `network.download` waits for the response when its `timeoutMs` is left out. */
export const PLUGIN_DOWNLOAD_TIMEOUT_MS = 60_000
/** The same for `network.upload`, which sends a file of up to 10 MB first. */
export const PLUGIN_UPLOAD_TIMEOUT_MS = 60_000
/** 流式文件投递 `remote.inbox.send` 的宿主等待超时（120 秒）。 */
export const PLUGIN_INBOX_SEND_WAIT_MS = 120_000
/** Host-side wait cap for `projects.add` (exceeds the 90s confirmation card timeout so expiry settles cleanly). */
export const PLUGIN_PROJECT_ADD_WAIT_MS = 100_000
const PLUGIN_NETWORK_WAIT_MAX_MS = 65_000
/** A program `process.run` runs, when the plugin names no time, and the most it may name. */
export const PLUGIN_RUN_TIMEOUT_MS = 60_000
export const PLUGIN_RUN_TIMEOUT_MAX_MS = 10 * 60_000
/** Beyond its own time: until a program that takes no notice is killed and its output read. */
const PLUGIN_RUN_SPARE_MS = 15_000
/** What goes through a whole folder, talks to a remote repository or waits for its hooks. */
const PLUGIN_LONG_WAIT_MS = 5 * 60_000
const LONG_CALLS: ReadonlySet<string> = new Set([
  'files.list',
  'files.search',
  'files.copy',
  'files.move',
  'files.delete',
  'git.commit',
  'git.push',
  'git.pull',
  'git.fetch',
  'git.switch',
  'git.createBranch',
  'git.discard',
  'git.stash',
  'git.pullRequest',
  'git.createPullRequest',
  'git.mergePullRequest',
  // The system may ask the user before it opens the program for the first time.
  'native.start',
])
export const PLUGIN_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024
// Below the stack the engine's own WebAssembly instance has, which a deeper script would overflow.
export const PLUGIN_STACK_LIMIT_BYTES = 256 * 1024
/** The JSON of one value crossing between a plugin and the host, either way, in characters. */
export const PLUGIN_MESSAGE_LIMIT_CHARS = 1024 * 1024
/** 同步后端钩子（`sync.*`）跨沙箱 JSON 载荷上限（3 MiB，可完整承载 2 MiB 密文 Base64 与元数据）。 */
export const PLUGIN_SYNC_MESSAGE_LIMIT_CHARS = 3 * 1024 * 1024
export const PLUGIN_SCRIPT_LIMIT_BYTES = 8 * 1024 * 1024
/** Timers and unanswered host calls one plugin may hold at a time. */
export const PLUGIN_PENDING_LIMIT = 256
export const PLUGIN_LOG_LINE_CHARS = 8 * 1024
/** Maximum number of runtime log entries kept in memory per plugin. */
export const PLUGIN_LOG_BUFFER_LIMIT = 200
/** This many crashes within the window disable a plugin until it is enabled again. */
export const PLUGIN_CRASH_LIMIT = 3
export const PLUGIN_CRASH_WINDOW_MS = 60_000
/** How long the process stays once no plugin is active, so a plugin woken again finds it. */
export const PLUGIN_HOST_IDLE_STOP_MS = 30_000
export const PLUGIN_HOST_PING_INTERVAL_MS = 15_000
/** A process that leaves a ping unanswered this long is killed and started again. */
export const PLUGIN_HOST_PING_TIMEOUT_MS = 10_000

const PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._@/-]{0,127}$/

export function isPluginId(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_ID.test(value)
}

/** A plugin's script as the plugin host needs it. */
export interface PluginScript {
  id: string
  /** The plugin's one bundled JavaScript file. */
  scriptPath: string
  /** What wakes the plugin, as its manifest declares it: event names, command names, panel ids. */
  activation: string[]
}

export function isPluginScript(value: unknown): value is PluginScript {
  if (typeof value !== 'object' || value === null) return false
  const { id, scriptPath, activation } = value as Record<string, unknown>
  return (
    isPluginId(id) &&
    typeof scriptPath === 'string' &&
    scriptPath.length > 0 &&
    Array.isArray(activation) &&
    activation.every((entry) => typeof entry === 'string')
  )
}

export type PluginDeadline = 'call' | 'before-send' | 'action'

/**
 * What the listeners of a hook gave: what each one returned or resolved to, and the message of
 * each that threw or rejected, for a caller that says why nothing answered.
 */
export interface PluginHookReply {
  answers: unknown[]
  errors: string[]
}

export type PluginErrorCode =
  | 'invalid' // the request itself is malformed
  | 'not_declared' // the plugin's manifest does not name what would wake it
  | 'not_active' // nothing woke the plugin yet
  | 'disabled' // it crashed too often
  | 'crashed' // it passed a limit during this request and was stopped
  | 'timeout' // it did not answer in time
  | 'too_large' // a value is past what may cross
  | 'unknown_function' // no host function has this name
  | 'permission_denied' // the plugin was not given the permission the function needs
  | 'unavailable' // the plugin host is not running
  | 'failed' // the plugin's own code threw

export interface PluginError {
  code: PluginErrorCode
  message: string
}

export class PluginRequestError extends Error {
  readonly code: PluginErrorCode

  constructor(error: PluginError) {
    super(error.message)
    this.name = 'PluginRequestError'
    this.code = error.code
  }
}

export type PluginLogLevel = 'debug' | 'info' | 'warn' | 'error'

export type PluginLogSource = 'plugin' | 'host'

export interface PluginLogEntry {
  id: number
  at: number
  level: PluginLogLevel
  text: string
  source?: PluginLogSource
}

export type PluginCrashReason = 'deadline' | 'memory'

export interface PluginStatus {
  id: string
  /** `active`: its script is loaded. `disabled`: it crashed too often and waits to be enabled. */
  state: 'idle' | 'active' | 'disabled'
  /** Crashes within the last window. */
  crashes: number
  /** Why it last crashed, which for a disabled plugin is why it is disabled. */
  reason: PluginCrashReason | null
}

/** What the agent host sends on the port; every request is answered by its `requestId`. */
export type AgentToPluginHost =
  | { type: 'activate'; requestId: number; plugin: PluginScript; trigger: string }
  | {
      type: 'call'
      requestId: number
      pluginId: string
      name: string
      args: unknown[]
      deadline: PluginDeadline
      /** The sessions the call is for, other than the owner's own. */
      asked?: readonly PluginAsked[]
    }
  | { type: 'event'; requestId: number; pluginId: string; name: string; payload: unknown }
  // An event whose listeners answer: what each returned or resolved to, within the hook deadline,
  // or within the call's when `deadline` says `call`.
  | {
      type: 'hook'
      requestId: number
      pluginId: string
      name: string
      payload: unknown
      deadline?: PluginDeadline
    }
  | { type: 'deactivate'; requestId: number; pluginId: string; forget?: boolean }
  | { type: 'enable'; requestId: number; pluginId: string }
  // The plugins disabled before this process started, which a restart must not enable.
  | { type: 'restore'; disabled: { id: string; reason: PluginCrashReason | null }[] }
  // The answer to a function-call.
  | { type: 'function-result'; callId: number; result: unknown }
  | { type: 'function-result'; callId: number; error: PluginError }

export type PluginHostToAgent =
  | { type: 'answer'; requestId: number; result: unknown }
  | { type: 'answer'; requestId: number; error: PluginError }
  // Every plugin the process knows, sent whenever one changes.
  | { type: 'status'; plugins: PluginStatus[] }
  // A plugin calls a host function the plugin host does not answer itself.
  | {
      type: 'function-call'
      callId: number
      pluginId: string
      name: string
      args: unknown[]
      /** The sessions the script does this for, of those its calls were for. */
      asked?: readonly PluginAsked[]
    }
  // A runtime log line from a plugin script or plugin host lifecycle event.
  | {
      type: 'log'
      pluginId: string
      level: PluginLogLevel
      text: string
      at: number
      source?: PluginLogSource
    }

export type MainToPluginHost =
  | {
      type: 'plugin-host:init'
      /** The engine's WebAssembly file. */
      wasmPath: string
      // Under Node.js, the local socket the host takes its port on; the desktop app hands it over.
      socketPath?: string
    }
  // The agent host's port, which travels in the transfer list.
  | { type: 'plugin-host:connect' }
  | { type: 'plugin-host:ping'; id: number }
  | { type: 'plugin-host:shutdown' }

export type PluginHostToMain =
  | { type: 'plugin-host:ready' }
  | { type: 'plugin-host:pong'; id: number }
  | { type: 'plugin-host:stopped' }

/** How long the headers of an answer may take whose body is then read in parts. */
export const PLUGIN_OPEN_TIMEOUT_MS = 60_000
export const PLUGIN_OPEN_MAX_TIMEOUT_MS = 300_000
/** How long a model may take to answer `models.ask`, a wait for its turn included. */
export const PLUGIN_MODEL_WAIT_MS = 310_000

function openWaitMs(init: unknown): number {
  const asked =
    typeof init === 'object' && init !== null ? (init as { timeoutMs?: unknown }).timeoutMs : null
  const timeout = typeof asked === 'number' && asked > 0 ? asked : PLUGIN_OPEN_TIMEOUT_MS
  return Math.min(PLUGIN_OPEN_MAX_TIMEOUT_MS, timeout) + 5_000
}

/**
 * How long the hosts wait for a host function a plugin called: a network call that asks for a
 * longer timeout than the usual wait gets it, with a few seconds to spare, up to 65 s, a program
 * as long as it may run, and one of Kettu's own tools is waited for past its own longest wait.
 */
export function pluginCallWaitMs(name: string, args: readonly unknown[]): number {
  if (name === 'remote.inbox.send') return PLUGIN_INBOX_SEND_WAIT_MS
  if (name === 'projects.add') return PLUGIN_PROJECT_ADD_WAIT_MS
  if (LONG_CALLS.has(name)) return PLUGIN_LONG_WAIT_MS
  if (name === 'process.run') {
    const asked = (args[0] as { timeoutMs?: unknown } | null | undefined)?.timeoutMs
    const timeout = typeof asked === 'number' && asked > 0 ? asked : PLUGIN_RUN_TIMEOUT_MS
    return Math.min(PLUGIN_RUN_TIMEOUT_MAX_MS, timeout) + PLUGIN_RUN_SPARE_MS
  }
  if (name === PLUGIN_TOOL_CALL) return pluginToolWaitMs(args[0], args[1])
  if (name === 'network.open') return openWaitMs(args[1])
  if (name === 'network.finish') return openWaitMs(args[1])
  if (name === 'models.ask') return PLUGIN_MODEL_WAIT_MS
  const upload = name === 'network.upload'
  if (name !== 'network.fetch' && name !== 'network.download' && !upload) {
    return PLUGIN_ANSWER_TIMEOUT_MS
  }
  const init = upload ? args[0] : args[1]
  const asked =
    typeof init === 'object' && init !== null ? (init as { timeoutMs?: unknown }).timeoutMs : null
  const timeout =
    typeof asked === 'number' && Number.isFinite(asked) && asked > 0
      ? asked
      : name === 'network.download'
        ? PLUGIN_DOWNLOAD_TIMEOUT_MS
        : upload
          ? PLUGIN_UPLOAD_TIMEOUT_MS
          : 0
  return Math.min(PLUGIN_NETWORK_WAIT_MAX_MS, Math.max(PLUGIN_ANSWER_TIMEOUT_MS, timeout + 5_000))
}
