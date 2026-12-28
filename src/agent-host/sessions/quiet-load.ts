// Quiet `session/load` attach helper and Antigravity `session/resume` -> `session/load` fallback.

import { harnessOf, threadFromSnapshot } from '@shared/thread'
import { isAgySessionLoadFallbackError } from '../acp/agy-session-load-fallback'
import { agentError } from '../agent-manager/errors'
import {
  AgentRequestError,
  type AgentConnection,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
} from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { sessionGone } from '../resume-failure'
import { newTurnScope } from '../session-updates'
import type { Live } from './live'

/**
 * Runs `session/load` while discarding history replay updates, because Kettu already has the
 * stored thread locally. Unregisters the temporary quiet target with `unload: true` on success so
 * newly initialized connection-side session state (such as process tracking and metrics) survives
 * until the live target registers.
 */
export async function loadSessionQuietly(params: {
  live: Live
  connection: AgentConnection
  cwd: string
  attach: SessionOptions
  now: () => number
}): Promise<SessionSetup> {
  const { live, connection, cwd, attach, now } = params
  const { record } = live
  const scratch = threadFromSnapshot({ session: live.thread.session, entries: [], seq: 0 })
  let counter = 0
  const quiet: SessionTarget = {
    context: () => ({
      thread: scratch,
      hasEntry: (id) => id in scratch.byId,
      replaying: true,
      cancelling: false,
      scope: newTurnScope(),
      now: now(),
      nextId: () => `q:${++counter}`,
      sessionIdFor: () => null,
    }),
    apply: () => {},
    requestPermission: () => Promise.resolve('cancelled'),
    send: () => {},
    startMode: () => null,
  }
  let succeeded = false
  connection.register(record.acpSessionId, quiet)
  try {
    const setup = await connection.loadSession(record.acpSessionId, cwd, attach)
    succeeded = true
    return setup
  } finally {
    connection.unregister(record.acpSessionId, quiet, succeeded ? { unload: true } : undefined)
    // Updates after the replay wait for the session, which attaches once its values are set.
    connection.reopen(record.acpSessionId)
  }
}

/**
 * Attaches an existing session via `session/resume`, automatically falling back to quiet
 * `session/load` when Antigravity reports that the session could not be read and asks to load it
 * with `session/load`. If the fallback `session/load` also fails, throws a clear localized error
 * so the caller keeps the user's message and retry entry instead of looping blindly.
 */
export async function resumeOrAgyLoad(params: {
  live: Live
  connection: AgentConnection
  cwd: string
  attach: SessionOptions
  canLoad: boolean
  agentName: string
  now: () => number
  otherConfig: (error: unknown) => unknown
  log: (level: 'warn', message: string) => void
}): Promise<SessionSetup> {
  const { live, connection, cwd, attach, canLoad, agentName, now, otherConfig, log } = params
  const { record } = live
  try {
    return await connection.resumeSession(record.acpSessionId, cwd, attach)
  } catch (error) {
    if (
      attach.signal?.aborted ||
      harnessOf(record.agentId) !== 'antigravity' ||
      !canLoad ||
      !isAgySessionLoadFallbackError(error)
    ) {
      throw error
    }
    log(
      'warn',
      `Session ${live.id} (${record.agentId}): session/resume requested session/load fallback; retrying with session/load`,
    )
    try {
      return await loadSessionQuietly({ live, connection, cwd, attach, now })
    } catch (loadError) {
      if (attach.signal?.aborted) throw loadError
      if (loadError instanceof AgentRequestError && loadError.kind === 'auth_required') {
        throw loadError
      }
      const checked = otherConfig(loadError)
      if (checked !== loadError) throw checked
      // Preserve genuine missing-session AgentRequestError (e.g. `Session not found`) so
      // `sessionGone()` can route the session cleanly through recovery/recreation instead of
      // stranding it behind a HostError wrapper.
      if (sessionGone(record.agentId, record.acpSessionId, loadError)) {
        log(
          'warn',
          `Session ${live.id} (${record.agentId}): session/load fallback confirmed session is gone: ${loadError instanceof Error ? loadError.message : String(loadError)}`,
        )
        throw loadError
      }
      const mapped = agentError(loadError)
      log(
        'warn',
        `Session ${live.id} (${record.agentId}): session/load fallback failed: ${mapped.message}`,
      )
      throw new HostError(
        'agent_error',
        t('session.agyLoadFallbackFailed', { agent: agentName, reason: mapped.message }),
        { ...(mapped.code ? { code: mapped.code } : {}) },
      )
    }
  }
}
