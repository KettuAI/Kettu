// Keeps the agent, model and level of a Bot's work requests as their sessions have them now, also
// for work whose session was switched before requests followed it.

import { harnessOf, isFullAccessMode, type AgentId } from '@shared/agents'
import {
  grantLevelOfScope,
  grantLevelRank,
  minGrantLevel,
  requestedModeGrantLevel,
  scopeLevelOf,
} from '@shared/bot-grants'
import { readBotWorker, type BotWorker } from '@shared/bot-worker'
import type { BotGrantLevel, BotRequest, BotWorkSessionState } from '@shared/bots'
import { isUnrankedWidestMode } from '../started-mode'

/** A session's worker with when its last turn ended, null while one runs and before the first. */
export type SeenWorker = BotWorker & { lastTurnEndedAt?: number | null }

/** Most requests on other computers one read asks about. */
const MAX_ASKED = 30
/** How long a read waits for other computers; what they answer later is still noted. */
const ASK_WAIT_MS = 3_000

/** The level a request was given, held to the mode it asked for. */
export function workPermissionCeiling(request: BotRequest): BotGrantLevel {
  const base: BotGrantLevel = request.level ?? grantLevelOfScope(request.scope.level)
  const modeLevel = requestedModeGrantLevel(request.agentId, request.requestedMode)
  if (modeLevel !== null) return minGrantLevel(base, modeLevel)
  const mode = request.requestedMode?.trim()
  return mode && !isFullAccessMode(mode) && base === 'full' ? 'commands' : base
}

/** The level work needs for `mode`; null when Kettu cannot tell how far the mode goes. */
export function levelForMode(agentId: AgentId, mode: string): BotGrantLevel | null {
  return isUnrankedWidestMode(mode, agentId) ? 'full' : requestedModeGrantLevel(agentId, mode)
}

/**
 * Elevates a read-only (or narrower) work request's recorded permission ceiling in
 * place to match an explicitly switched target mode under an existing `full` Bot grant.
 * Never narrows an existing ceiling; returns true when any permission field changed.
 */
export function elevateWorkPermission(
  request: BotRequest,
  params: { agentId: AgentId; mode: string; maxLevel?: BotGrantLevel },
): boolean {
  const maxLevel: BotGrantLevel = params.maxLevel ?? 'full'
  const askedLevel = levelForMode(params.agentId, params.mode)
  if (askedLevel === null) return false
  const nextLevel = minGrantLevel(askedLevel, maxLevel)
  const currentCeiling = workPermissionCeiling(request)
  if (grantLevelRank(nextLevel) <= grantLevelRank(currentCeiling)) return false
  const nextScopeLevel = scopeLevelOf(nextLevel === 'full' ? 'commands' : nextLevel)
  request.level = nextLevel
  request.scope = { ...request.scope, level: nextScopeLevel }
  if (nextLevel === 'full') {
    delete request.requestedMode
  } else {
    request.requestedMode = params.mode
  }
  return true
}

/** Puts what runs the session now into the request; false when it already says so. */
export function noteWorker(request: BotRequest, seen: SeenWorker): boolean {
  const worker = readBotWorker(seen)
  if (!worker) return false
  const switched = worker.agentId !== request.agentId
  if (switched) {
    if (harnessOf(worker.agentId) !== harnessOf(request.agentId)) {
      // A mode and a speed are the old agent's own. What the mode held the work to stays its level.
      const mode = request.requestedMode
      if (mode && !isUnrankedWidestMode(mode, request.agentId)) {
        request.level = workPermissionCeiling(request)
      }
      delete request.requestedMode
      delete request.serviceTier
    }
    request.agentId = worker.agentId
    request.model = worker.model ?? null
    if (worker.effort) request.effort = worker.effort
    else delete request.effort
    return true
  }
  // Until its first turn ends, a session may still show its agent's defaults rather than what the
  // work asked for, so only what the request leaves open is filled in.
  const settled = typeof seen.lastTurnEndedAt === 'number'
  const model = worker.model && (settled || request.model === null) ? worker.model : request.model
  const sameModel = model === request.model
  let effort = request.effort ?? null
  if (worker.effort && (settled || effort === null)) effort = worker.effort
  else if (settled && !sameModel) effort = null
  if (sameModel && effort === (request.effort ?? null)) return false
  request.model = model
  if (effort !== null) request.effort = effort
  else delete request.effort
  return true
}

/** What it needs of the Bot manager. */
export interface RequestWorkersHost {
  readonly requests: ReadonlyMap<string, BotRequest>
  /** The state of a local session; null when it is gone. */
  localState(sessionId: string): BotWorkSessionState | null
  /** A request's session on another computer; 'gone' without one, null when that did not answer. */
  remoteState(request: BotRequest): Promise<BotWorkSessionState | 'gone' | null>
  /** Saves and shows the requests that changed. */
  changed(requests: readonly BotRequest[]): void
}

export class RequestWorkers {
  /** Requests looked at since the start; session updates keep them right from then on. */
  private readonly checked = new Set<string>()

  constructor(private readonly host: RequestWorkersHost) {}

  /** A session's update: every request it ran shows what runs it now. */
  seen(hostId: string | null, sessionId: string, worker: SeenWorker): void {
    if (worker.agentId === undefined) return
    const changed: BotRequest[] = []
    for (const request of this.host.requests.values()) {
      if (request.sessionId !== sessionId || request.targetHostId !== hostId) continue
      if (noteWorker(request, worker)) changed.push(request)
    }
    if (changed.length > 0) this.host.changed(changed)
  }

  /** Brings the requests of local sessions up to date that were not looked at since the start. */
  catchUp(botId?: string): void {
    const changed: BotRequest[] = []
    for (const request of this.host.requests.values()) {
      if (botId !== undefined && request.botId !== botId) continue
      if (request.targetHostId !== null || !request.sessionId || this.checked.has(request.id)) {
        continue
      }
      const state = this.host.localState(request.sessionId)
      if (!state) continue
      this.checked.add(request.id)
      if (noteWorker(request, state)) changed.push(request)
    }
    if (changed.length > 0) this.host.changed(changed)
  }

  /** As `catchUp`, for requests on other computers, as far as those answer in time; null without. */
  catchUpRemote(requests: readonly BotRequest[]): Promise<void> | null {
    const asked = requests
      .slice(0, MAX_ASKED)
      .filter((r) => r.targetHostId !== null && r.sessionId && !this.checked.has(r.id))
    return asked.length > 0 ? this.askRemote(asked) : null
  }

  private async askRemote(asked: readonly BotRequest[]): Promise<void> {
    const answers = Promise.all(
      asked.map(async (request) => {
        const { sessionId } = request
        const state = await this.host.remoteState(request).catch(() => null)
        if (!state || request.sessionId !== sessionId) return
        this.checked.add(request.id)
        if (state === 'gone' || this.host.requests.get(request.id) !== request) return
        if (noteWorker(request, state)) {
          this.host.changed([request])
        }
      }),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ASK_WAIT_MS)
    })
    await Promise.race([answers, late])
    clearTimeout(timer)
  }

  /** A request read only to be shown, with what runs its local session now. */
  shown(request: BotRequest): BotRequest {
    if (request.targetHostId !== null || !request.sessionId) return request
    if (this.host.requests.get(request.id) === request && this.checked.has(request.id)) {
      return request
    }
    const state = this.host.localState(request.sessionId)
    if (!state) return request
    const copy = { ...request }
    return noteWorker(copy, state) ? copy : request
  }
}
