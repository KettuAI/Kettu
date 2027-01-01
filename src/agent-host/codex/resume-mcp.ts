// Codex per-thread MCP config construction and post-`thread/resume` verification/recovery for
// Kettu's own MCP server (such as `report_step` in workflow steps) across release-and-restore cycles.

import type { McpServer, SessionOptions } from '../connection'
import { SERVICE_NAME } from '../service-name'
import {
  CODEX_BUNDLED_COMPUTER_USE_PLUGINS,
  CODEX_COMPUTER_USE_MCP_SERVERS,
  type ConfiguredMcpServers,
} from './configured-mcp'
import type { ThreadWindow } from './context-windows'
import type { McpStartup, StartupState } from './mcp-status'
import type {
  ConfigReadResponse,
  JsonValue,
  McpServerStartupNotification,
  McpServerStatus,
  ThreadResponse,
} from './protocol'
import type { SkillPlan } from './skill-lists'
import { CLOSING_RETRY_MS } from './thread-lifecycle'

/** How long post-resume verification waits when `kettu` MCP is still in `starting` state. */
export const KETTU_MCP_STARTUP_WAIT_MS = 5_000

export type CodexLogFn = (level: 'info' | 'warn' | 'error', message: string) => void

/**
 * Per-session config Codex takes at start: the folder trusted only once the user let its own
 * `.codex` settings apply, and otherwise untrusted, which loads none of them and keeps app-server
 * from writing the folder as trusted into the user's own `config.toml`; Kettu's MCP, with the
 * folder's own servers off, since Kettu runs those the user let start; the question tool in
 * Default mode for interactive user sessions (including manually created sub-sessions; turned off
 * via `disableDefaultModeRequestUserInput` on delegated child sessions and automated runs so they
 * report blockers back to their parent instead of emitting dangling async question cards);
 * `mcp_tool_list_changed` so Codex refreshes MCP tools mid-session after
 * `notifications/tools/list_changed`; and with Kettu's memory Codex's own off, so it neither reads
 * its memories nor makes them from it.
 */
export interface BuiltSessionConfig {
  config: Record<string, JsonValue>
  /** MCP server keys injected dynamically for this thread only (absent from `config.toml`). */
  dynamicMcpServers: ReadonlySet<string>
  /** Resolved key in `config.mcp_servers` for Kettu's own MCP server, or null when not injected. */
  kettuMcpName: string | null
  /** `config/read` response reused when checking Codex's configured `service_tier`. */
  configResponse?: ConfigReadResponse | null
  /** True when the user explicitly configured `model_reasoning_summary` in Codex's `config.toml`. */
  configuredReasoningSummary?: boolean
  /** Effective `features.default_mode_request_user_input` applied when opening/resuming the thread. */
  defaultModeRequestUserInput?: boolean
  /** Configured `model_auto_compact_token_limit` for this thread, or null when unset. */
  autoCompactLimit?: number | null
  window?: ThreadWindow
  skills?: SkillPlan
}

/** A server as a thread's `mcp_servers` entry; none for SSE, which Codex cannot speak. */
export function codexServer(server: McpServer): JsonValue | null {
  if (server.type === 'stdio') {
    return {
      command: server.command,
      args: [...server.args],
      ...(server.env.length > 0
        ? { env: Object.fromEntries(server.env.map((v) => [v.name, v.value])) }
        : {}),
    }
  }
  if (server.type === 'sse') return null
  return {
    url: server.url,
    http_headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
    ...(server.autoAllow && server.autoAllow.length > 0
      ? {
          tools: Object.fromEntries(
            server.autoAllow.map((tool) => [tool, { approval_mode: 'approve' }]),
          ),
        }
      : {}),
  }
}

export function sessionConfig(
  cwd: string,
  options: SessionOptions,
  folders: readonly string[] = [cwd],
  configured: ConfiguredMcpServers | null = null,
): BuiltSessionConfig {
  const trust_level = options.projectTrusted ? 'trusted' : 'untrusted'
  const features: Record<string, JsonValue> = {
    default_mode_request_user_input: !options.disableDefaultModeRequestUserInput,
    // Codex gates `notifications/tools/list_changed` catalog refreshes behind this flag
    // (off by default since 0.165.0; Kettu requires >= 0.166.0).
    mcp_tool_list_changed: true,
  }
  const config: Record<string, JsonValue> = {
    // Codex keeps a folder's trust by its repository's root, which the user may have trusted.
    projects: Object.fromEntries(
      [...new Set([cwd, ...folders])].map((folder) => [folder, { trust_level }]),
    ),
    features,
    // Codex warns in the thread that an under-development feature is on.
    suppress_unstable_features_warning: true,
    // app-server otherwise keeps a thread loaded, and its writer lock held, for 60 s after Kettu
    // lets go of it, so the user's own Codex cannot open it for that minute.
    thread_unload_delay_secs: 0,
  }
  const reserved = new Set<string>([
    ...(configured?.names ?? []),
    ...(options.mcpServers ?? []).flatMap((server) => server.replaces ?? []),
    ...(options.projectServers ?? []),
  ])
  const used = new Set<string>()
  const entries: [string, JsonValue][] = []
  const autoReplaced: string[] = []
  let kettuMcpName: string | null = null
  for (const server of options.mcpServers ?? []) {
    const entry = codexServer(server)
    if (!entry) continue
    const base = server.name.replace(/\s+/g, '_')
    const taken = (candidate: string) => reserved.has(candidate) || used.has(candidate)
    let name = base
    if (taken(name)) {
      if (configured?.enabled.has(base)) autoReplaced.push(base)
      name = `${base}-kettu`
      for (let n = 2; taken(name); n++) name = `${base}-kettu-${n}`
    }
    used.add(name)
    if (server.name === SERVICE_NAME && kettuMcpName === null) kettuMcpName = name
    entries.push([name, entry])
  }
  // Codex merges an entry into its own one of the same name, so its own copy is only turned off.
  // When Codex reported its active layers, omit `{ enabled: false }` for keys absent from those
  // layers (such as an untrusted `.codex/config.toml`), and preserve the active layer's minimal
  // transport (`command` or `url`) so Codex 0.177.1+ workspace routing reloads still deserialize a
  // valid disabled `McpServerConfig` instead of rejecting a transport-less `{ enabled: false }`.
  const off = [
    ...(options.mcpServers ?? []).flatMap((server) => server.replaces ?? []),
    ...(options.projectServers ?? []),
    ...autoReplaced,
    ...(options.disableNativeComputerUse && configured !== null
      ? CODEX_COMPUTER_USE_MCP_SERVERS.filter((name) => configured.names.has(name))
      : []),
    ...(options.leaveOwnOut ? (configured?.own ?? []) : []),
  ].filter((name) => !used.has(name) && (configured === null || configured.names.has(name)))
  for (const name of new Set(off)) {
    const transport = configured?.transports.get(name)
    entries.push([name, transport ? { ...transport, enabled: false } : { enabled: false }])
  }
  if (entries.length > 0) config.mcp_servers = Object.fromEntries(entries)
  if (options.memory) {
    features.memories = false
    config.memories = { use_memories: false, generate_memories: false }
  }
  if (options.disableNativeComputerUse) {
    features.computer_use = false
    const disabledPlugins: Record<string, JsonValue> = Object.fromEntries(
      CODEX_BUNDLED_COMPUTER_USE_PLUGINS.map((id) => [id, { enabled: false }]),
    )
    for (const pluginId of configured?.computerUsePlugins ?? []) {
      disabledPlugins[pluginId] = { enabled: false }
    }
    config.plugins = disabledPlugins
  }
  if (options.leaveOwnOut) {
    // Codex's apps are the user's own connectors.
    features.apps = false
    const plugins = [...(configured?.ownPlugins ?? [])].map((id) => [id, { enabled: false }])
    config.plugins = { ...(config.plugins as object), ...Object.fromEntries(plugins) }
  }
  return {
    config,
    dynamicMcpServers: used,
    kettuMcpName,
    defaultModeRequestUserInput: !options.disableDefaultModeRequestUserInput,
  }
}

/** Logs failed or cancelled `mcpServer/startupStatus/updated` notifications so they are never silent. */
export function logMcpStartupFailure(update: McpServerStartupNotification, log: CodexLogFn): void {
  if (update.status !== 'failed' && update.status !== 'cancelled') return
  const scope = update.threadId ? ` on thread ${update.threadId}` : ''
  const reason = update.error?.trim() || update.failureReason || 'unknown error'
  log('warn', `Codex MCP server "${update.name}" ${update.status}${scope}: ${reason}`)
}

export type ResumedKettuMcpCheck =
  { kind: 'ok' } | { kind: 'starting' } | { kind: 'unhealthy'; reason: string; detail: string }

/**
 * Evaluates whether the injected Kettu MCP server (`kettuMcpName`) is mounted and healthy on a
 * resumed Codex thread from `mcpServerStatus/list` and recent `mcpServer/startupStatus/updated`.
 */
export function inspectResumedKettuMcp(
  kettuMcpName: string,
  servers: readonly McpServerStatus[] | null,
  startupState: StartupState | null,
): ResumedKettuMcpCheck {
  if (startupState?.status === 'failed' || startupState?.status === 'cancelled') {
    const detail = startupState.error?.trim() || startupState.status
    return { kind: 'unhealthy', reason: startupState.status, detail }
  }
  if (servers === null) return { kind: 'ok' }
  const entry = servers.find((server) => server.name === kettuMcpName)
  if (!entry) {
    const present = servers.map((server) => server.name).join(', ')
    return {
      kind: 'unhealthy',
      reason: 'missing',
      detail: present ? `not listed (present: ${present})` : 'not listed by thread',
    }
  }
  if (entry.runtimeStatus === 'starting') return { kind: 'starting' }
  if (
    entry.runtimeStatus === 'failed' ||
    entry.runtimeStatus === 'cancelled' ||
    entry.runtimeStatus === 'disabled' ||
    entry.runtimeStatus === 'authenticationRequired'
  ) {
    const detail = entry.toolsError?.trim() || startupState?.error?.trim() || entry.runtimeStatus
    return { kind: 'unhealthy', reason: entry.runtimeStatus, detail }
  }
  if (entry.toolsError !== null && entry.toolsError.trim() !== '') {
    return { kind: 'unhealthy', reason: 'toolsError', detail: entry.toolsError.trim() }
  }
  if (entry.runtimeStatus === 'notStarted' && Object.keys(entry.tools ?? {}).length === 0) {
    return { kind: 'unhealthy', reason: 'notStarted', detail: 'server did not start' }
  }
  return { kind: 'ok' }
}

export interface EnsureResumedKettuMcpOptions {
  threadId: string
  kettuMcpName: string
  response: ThreadResponse
  beforeStartupVersion: number
  startup: McpStartup
  listMcpServers(threadId: string): Promise<McpServerStatus[] | null>
  unsubscribe(threadId: string): Promise<{ status?: string } | null>
  waitClosed(threadId: string, ms: number): Promise<void>
  retryResume(): Promise<ThreadResponse>
  isClosed(): boolean
  log: CodexLogFn
  signal?: AbortSignal
  startupWaitMs?: number
  closeWaitMs?: number
}

/**
 * Verifies that `kettuMcpName` is mounted on a resumed thread after `thread/resume`. If Codex
 * dropped it (for example after reusing an already-loaded thread across a release-and-restore
 * cycle) or failed to start it, logs the failure, unsubscribes the thread, retries `thread/resume`
 * once, and logs whether recovery succeeded or still failed.
 */
export async function ensureResumedKettuMcp(
  options: EnsureResumedKettuMcpOptions,
): Promise<ThreadResponse> {
  const {
    threadId,
    kettuMcpName,
    startup,
    listMcpServers,
    unsubscribe,
    waitClosed,
    retryResume,
    isClosed,
    log,
    signal,
    startupWaitMs = KETTU_MCP_STARTUP_WAIT_MS,
    closeWaitMs = CLOSING_RETRY_MS,
  } = options

  const probe = async (afterVersion: number): Promise<ResumedKettuMcpCheck> => {
    if (isClosed() || signal?.aborted) return { kind: 'ok' }
    const servers = await listMcpServers(threadId)
    if (isClosed() || signal?.aborted) return { kind: 'ok' }
    const check = inspectResumedKettuMcp(
      kettuMcpName,
      servers,
      startup.latestFor(kettuMcpName, threadId, afterVersion),
    )
    if (check.kind !== 'starting') return check
    const abort = new AbortController()
    const onAbort = () => abort.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await startup.wait([kettuMcpName], afterVersion, threadId, abort.signal, startupWaitMs)
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
    if (isClosed() || signal?.aborted) return { kind: 'ok' }
    const afterServers = await listMcpServers(threadId)
    const afterCheck = inspectResumedKettuMcp(
      kettuMcpName,
      afterServers,
      startup.latestFor(kettuMcpName, threadId, afterVersion),
    )
    return afterCheck.kind === 'starting'
      ? {
          kind: 'unhealthy',
          reason: 'timeout',
          detail: `still starting after ${Math.round(startupWaitMs / 1000)} s`,
        }
      : afterCheck
  }

  const first = await probe(options.beforeStartupVersion)
  if (first.kind !== 'unhealthy' || isClosed() || signal?.aborted) return options.response

  // Never unsubscribe a thread whose turn is already running in Codex.
  if (options.response.thread.status.type === 'active') {
    log(
      'warn',
      `Codex thread/resume for ${threadId} did not mount MCP server "${kettuMcpName}" (${first.reason}: ${first.detail}); skipping reload while thread is active`,
    )
    return options.response
  }

  log(
    'warn',
    `Codex thread/resume for ${threadId} did not mount MCP server "${kettuMcpName}" (${first.reason}: ${first.detail}); unsubscribing and retrying thread/resume`,
  )
  const unsub = await unsubscribe(threadId)
  if (isClosed() || signal?.aborted) return options.response
  if (unsub?.status !== 'notLoaded') {
    await waitClosed(threadId, closeWaitMs)
  }
  if (isClosed() || signal?.aborted) return options.response

  const retryVersion = startup.version()
  let retried: ThreadResponse
  try {
    retried = await retryResume()
  } catch (error) {
    if (!isClosed()) {
      log(
        'error',
        `Codex thread/resume retry for ${threadId} failed while recovering MCP server "${kettuMcpName}": ${(error as Error).message}`,
      )
    }
    throw error
  }

  const second = await probe(retryVersion)
  if (second.kind === 'unhealthy' && !isClosed() && !signal?.aborted) {
    log(
      'error',
      `Codex thread/resume for ${threadId} still lacks healthy MCP server "${kettuMcpName}" after retry (${second.reason}: ${second.detail})`,
    )
  } else if (!isClosed() && !signal?.aborted) {
    log('info', `Codex thread/resume recovered MCP server "${kettuMcpName}" for ${threadId}`)
  }
  return retried
}
