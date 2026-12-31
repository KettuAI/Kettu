// Small helpers and types of the host's calls.

import type { TerminalCallErrorCode } from '@shared/terminal-agent'
import type { HarnessId } from '@shared/agents'
import type { PortErrorCode } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import type { MemorySource } from '@shared/memory'
import type { DigestedThreadEntry, FromDevice, ThreadEntry } from '@shared/thread'
import { HostError } from '../errors'
import type { DispatchParams } from '../bots/manager-deps'
import type { SessionToolsDeps } from '../session-tools/types'
import { MemoryError, type MemoryErrorCode } from '../memory/errors'
import type { RequestContext } from '../rpc'
import { digestEntries } from '../threads/digest'
import type { ImageMode } from '../threads/model'

/** The harnesses whose connection answers a page's question in a session with no tools at all. */
export const QUESTION_HARNESSES: ReadonlySet<HarnessId> = new Set(['claude-code'])

/** Translate a session tool call to the fields a Bot may dispatch. */
export function botDispatchParams(
  params: Parameters<NonNullable<SessionToolsDeps['botDispatch']>>[0],
): DispatchParams {
  return {
    botId: params.botId,
    targetHostId: params.hostId,
    projectPath: params.projectPath,
    ...(params.workspace ? { workspace: true } : {}),
    title: params.title,
    prompt: params.prompt,
    attachmentIds: params.attachmentIds,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.model !== undefined ? { model: params.model } : {}),
    ...(params.effort !== undefined ? { effort: params.effort } : {}),
    ...(params.mode !== undefined ? { mode: params.mode } : {}),
    ...(params.serviceTier !== undefined ? { serviceTier: params.serviceTier } : {}),
    ...(params.role !== undefined ? { role: params.role } : {}),
    worktree: params.worktree === true,
    ...(params.currentBranch ? { currentBranch: true } : {}),
    ...(params.repositories ? { repositories: params.repositories } : {}),
    ...(params.baseBranch !== undefined ? { baseBranch: params.baseBranch } : {}),
    ...(params.visibility ? { visibility: params.visibility } : {}),
    ...(params.retryOf ? { retryOf: params.retryOf } : {}),
    ...(params.after ? { after: params.after } : {}),
    ...(params.report === false ? { report: false } : {}),
    ...(params.fromFolderWork
      ? { parentSessionId: params.sourceSessionId }
      : { source: { kind: 'main', sessionId: params.sourceSessionId, hostId: null } }),
  }
}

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
