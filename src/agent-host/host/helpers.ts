// Small helpers and types of the host's calls.

import type { HostMethod } from '@shared/agent-host'
import { effectiveIdleArchiveDays, type IdleArchiveDays } from '@shared/idle-archive'
import type { Platform } from '@shared/platform'
import type { TerminalCallErrorCode } from '@shared/terminal-agent'
import { IdleArchiver } from '../sessions/idle-archive'
import type { MigrationService } from '../migration/service'
import { pathKey } from '../paths'
import type { Handlers, PortHub } from '../rpc'
import type { SessionManager } from '../sessions'
import type { LogFn } from '../storage'
import type { HarnessId } from '@shared/agents'
import type { PortErrorCode } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import type { MemorySource } from '@shared/memory'
import type { DigestedThreadEntry, FromDevice, ThreadEntry } from '@shared/thread'
import { HostError } from '../errors'
import { MemoryError, type MemoryErrorCode } from '../memory/errors'
import type { RequestContext } from '../rpc'
import { digestEntries } from '../threads/digest'
import type { ImageMode } from '../threads/model'

/** The harnesses whose connection answers a page's question in a session with no tools at all. */
export const QUESTION_HARNESSES: ReadonlySet<HarnessId> = new Set(['claude-code'])

/** Refuses a port that is not a desktop app's: only one runs browser calls for the host. */
export function browserApp(ctx: RequestContext): void {
  if (!ctx.device?.browser) {
    throw new HostError('forbidden', 'Only a paired desktop app answers browser calls')
  }
}

/** A window, and a device that said so, read stored images by hash; other devices get bytes. */
export function imagesFor(device: PortDevice | null): ImageMode {
  return device && !device.imageRefs ? 'inline' : 'refs'
}

/**
 * A desktop window, and a paired device that negotiated `TOOL_DIGESTS_FEATURE`, read long folded
 * tool outputs and inputs as digests and fetch the full entry on demand via `sessions.entry`.
 */
export function digestsFor<T extends { entries: ThreadEntry[] }>(
  device: PortDevice | null,
  page: T,
): T | (Omit<T, 'entries'> & { entries: DigestedThreadEntry[] }) {
  return !device || device.toolDigests ? digestEntries(page) : page
}

/** What a message or answer from a paired device's port keeps of it; none from a window. */
export function fromDevice(device: PortDevice | null): FromDevice | undefined {
  return device ? { id: device.id, name: device.name } : undefined
}

/** The user's own writes to Kettu's memory, from Settings, name no agent or session. */
export const BY_USER: MemorySource = { agentId: null, sessionId: null }

const MEMORY_ERRORS: Record<MemoryErrorCode, PortErrorCode> = {
  invalid: 'invalid_params',
  secret: 'invalid_params',
  full: 'conflict',
  not_found: 'not_found',
  conflict: 'conflict',
  off: 'unavailable',
  unavailable: 'unavailable',
  read_only: 'forbidden',
}

/** The address of Kettu's connector service, which development may point elsewhere. */
export function connectorUrl(): string {
  return (
    process.env.KETTU_CONNECTORS_URL?.trim().replace(/\/+$/, '') || 'https://connectors.kettu.sh'
  )
}

/** The tools a library server gave a session, as last read. */
export interface SessionToolNames {
  /** Of the server's command or address the names belong to. */
  digest: string
  names: string[] | null
}

/** How a session's agent reached a library server it was handed. */
export interface McpHanded {
  name: string
  /** `own` is a server the agent has in its own configuration already. */
  how: 'router' | 'agent' | 'gateway' | 'own'
}

/** Runs a memory request, its refusals crossing the port with `memory_<code>` as `data.reason`. */
export async function memoryCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof MemoryError)) throw error
    throw new HostError(MEMORY_ERRORS[error.code], error.message, {
      reason: `memory_${error.code}`,
    })
  }
}

/** The harnesses whose sessions hold a folder's own servers and settings for the user. */
export const FOLDER_HELD_HARNESSES: ReadonlySet<HarnessId> = new Set([
  'claude-code',
  'codex',
  'opencode',
  'kilo',
  'qwen',
  'kiro',
  'deveco',
])

export const REPLY_RUN_ERRORS: Record<TerminalCallErrorCode, PortErrorCode> = {
  not_found: 'not_found',
  restricted: 'restricted',
  not_allowed: 'terminal_not_allowed',
  stopped: 'busy',
  unavailable: 'unavailable',
  failed: 'conflict',
}

/** Whether the user referenced a surface in a message to `sessionId`, or to New session's. */
export function sharedWith(
  shared: Map<string, string | null>,
  id: string,
  sessionId: string,
): boolean {
  const to = shared.get(id)
  return to !== undefined && (to === null || to === sessionId)
}

/** Merges workflow task update timestamps into the session project activity snapshot. */
export function mergeTaskProjectActivity<T extends { byProject: Map<string, number> }>(
  snapshot: T,
  tasks: readonly { updatedAt?: number; projectPath: string }[],
  findProject: (folderPath: string) => { path: string } | undefined,
  platform: Platform,
): T {
  for (const task of tasks) {
    const activityAt = task.updatedAt || 0
    if (!(activityAt > 0)) continue
    const owner = findProject(task.projectPath)
    const key = pathKey(owner?.path ?? task.projectPath, platform)
    const prev = snapshot.byProject.get(key) ?? 0
    if (activityAt > prev) snapshot.byProject.set(key, activityAt)
  }
  return snapshot
}

/** Builds the host's idle-session archiver wired to current settings and sessions. */
export function createHostIdleArchiver(
  settings: () => {
    archiveInactiveDays?: IdleArchiveDays | null
    archiveInactiveConfirmedDays?: IdleArchiveDays | null
  },
  hub: () => PortHub,
  sessions: () => SessionManager,
  log: LogFn,
): IdleArchiver {
  return new IdleArchiver({
    now: () => Date.now(),
    days: () => {
      const s = settings()
      return effectiveIdleArchiveDays(s.archiveInactiveDays, s.archiveInactiveConfirmedDays)
    },
    connected: () => hub().interactivePorts().length > 0,
    candidates: (idleMs) => sessions().inactiveSessions(idleMs),
    archive: (sessionId, idleMs, wanted) => sessions().archiveInactive(sessionId, idleMs, wanted),
    log,
  })
}

/** Host RPC handlers for external workbench migration calls. */
export function migrationHandlers(
  migration: MigrationService,
): Pick<Handlers, Extract<HostMethod, `migration.${string}`>> {
  return {
    'migration.detect': () => migration.detect(),
    'migration.cacheStatus': () => migration.cacheStatus(),
    'migration.clearCache': () => migration.clearCache(),
    'migration.scan': (params) => migration.scan(params),
    'migration.cancelScan': ({ scanId }) => migration.cancelScan(scanId),
    'migration.inspectOffline': (params) => migration.inspectOffline(params),
    'migration.apply': (params) => migration.apply(params),
    'migration.cancelApply': ({ applyId }) => migration.cancelApply(applyId),
  }
}
