// Session-level Kimi Code native Goal controller:
// - Persists native goal snapshots on SessionRecord and broadcasts via SessionSummary.
// - Keeps inherited/imported legacy goals paused by default with `inherited: true`.
// - Synchronizes Pause / Resume / Cancel Goal actions with Kimi Code's ACP lifecycle and wire.jsonl.

import os from 'node:os'
import { harnessOf, type AgentId } from '@shared/agents'
import type { Platform } from '@shared/platform'
import {
  cloneSessionGoal,
  goalElapsedMs,
  type SessionGoal,
  type SessionGoalAction,
} from '@shared/session-goal'
import { appendKimiWireGoalRecord, findKimiWireFile, readKimiWireGoal } from '../acp/kimi-goal'
import { agentError } from '../agent-manager/errors'
import { HostError } from '../errors'
import type { Env } from '../find-command'
import type { MapperEffect } from '../session-updates'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import { sameSummaryValue } from './summary-diff'

const RESUME_GOAL_PROMPT =
  'Resume the current goal with UpdateGoal(status="active") and continue working toward it.'

export interface KimiGoalHost {
  records: Map<string, SessionRecord>
  live: Map<string, Live>
  platform: Platform
  env?: Env
  home?: string
  now: () => number
  recordOf: (sessionId: string) => SessionRecord
  workDirOf: (record: SessionRecord) => string
  saveIndex: (sessionId: string) => void
  writeIndexNow: () => void
  touch: (sessionId: string) => void
  syncIdleRelease: () => void
  cancel: (sessionId: string) => Promise<void>
  resumePrompt: (sessionId: string, text: string, portId?: string) => Promise<void>
  settleAutonomousTurn: (live: Live) => void
  log: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void
}

function isKimiAgent(agentId: AgentId): boolean {
  return harnessOf(agentId) === 'kimi'
}

function sameGoalIdentity(a: SessionGoal, b: SessionGoal): boolean {
  if (a.goalId && b.goalId) return a.goalId === b.goalId
  return a.objective === b.objective
}

/**
 * Reads any non-complete goal from a Kimi Code session's `wire.jsonl` during import and normalizes
 * it to `paused` with `inherited: true` so imported sessions never silently auto-continue.
 */
export async function readImportedKimiGoal(params: {
  acpSessionId: string
  cwd: string
  configDir?: string | null
  sourceFile?: string | null
  pauseOnDisk: boolean
  env?: Env
  home?: string
  platform: Platform
  now: number
}): Promise<SessionGoal | null> {
  const wirePath =
    params.sourceFile ??
    (await findKimiWireFile({
      acpSessionId: params.acpSessionId,
      cwd: params.cwd,
      configDir: params.configDir,
      env: params.env,
      home: params.home,
      platform: params.platform,
    }))
  if (!wirePath) return null
  const snapshot = await readKimiWireGoal(wirePath)
  const goal = snapshot?.goal
  if (!goal || goal.status === 'complete') return null
  const settledWall = goalElapsedMs(goal, params.now)
  if (params.pauseOnDisk && goal.status === 'active') {
    await appendKimiWireGoalRecord(wirePath, {
      type: 'goal.update',
      agentId: 'main',
      status: 'paused',
      reason: 'Paused on import',
      wallClockMs: settledWall,
      actor: 'runtime',
      time: params.now,
    }).catch(() => {})
  }
  return {
    ...cloneSessionGoal(goal),
    status: 'paused',
    inherited: true,
    wallClockMs: settledWall,
    wallClockResumedAt: null,
    terminalReason: goal.terminalReason ?? 'Paused on import',
    actor: goal.actor ?? 'runtime',
    updatedAt: params.now,
  }
}

export class KimiGoalController {
  private readonly inFlight = new Map<string, Promise<SessionGoal | null>>()

  constructor(private readonly host: KimiGoalHost) {}

  onAttach(live: Live): void {
    if (!isKimiAgent(live.record.agentId) || !live.record.acpSessionId) return
    void this.syncFromDisk(live)
  }

  onGoalEffect(live: Live, effect: Extract<MapperEffect, { kind: 'goal' }>): void {
    const record = live.record
    const prev = record.goal ?? null
    if (effect.goal === null) {
      if (prev === null) return
      delete record.goal
      this.commit(record.id)
      return
    }

    let next = cloneSessionGoal(effect.goal)
    const fromWire = effect.source === 'wire'
    const isUnseenLegacyGoal = fromWire && prev === null && !live.turn && next.status !== 'complete'

    if (isUnseenLegacyGoal) {
      next = {
        ...next,
        status: 'paused',
        inherited: true,
        wallClockMs: goalElapsedMs(next, this.host.now()),
        wallClockResumedAt: null,
        terminalReason: next.terminalReason ?? 'Paused on resume',
      }
    } else if (
      prev?.inherited === true &&
      sameGoalIdentity(prev, next) &&
      (next.status === 'paused' || next.status === 'blocked')
    ) {
      next.inherited = true
      next.status = 'paused'
      next.wallClockResumedAt = null
    } else if (next.status === 'active') {
      delete next.inherited
    }

    if (prev && sameSummaryValue(prev, next)) return
    record.goal = next
    this.commit(record.id)
  }

  performAction(
    sessionId: string,
    action: SessionGoalAction,
    portId?: string,
  ): Promise<SessionGoal | null> {
    const previous = this.inFlight.get(sessionId) ?? Promise.resolve(null)
    const next = previous.catch(() => null).then(() => this.runAction(sessionId, action, portId))
    this.inFlight.set(sessionId, next)
    void next.finally(() => {
      if (this.inFlight.get(sessionId) === next) this.inFlight.delete(sessionId)
    })
    return next
  }

  private async runAction(
    sessionId: string,
    action: SessionGoalAction,
    portId?: string,
  ): Promise<SessionGoal | null> {
    const record = this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const current = record.goal ?? null

    if (action === 'pause') {
      return this.pauseGoal(record, live, current)
    }
    if (action === 'cancel') {
      return this.cancelGoal(record, live)
    }
    return this.resumeGoal(record, current, portId)
  }

  private async pauseGoal(
    record: SessionRecord,
    live: Live | undefined,
    current: SessionGoal | null,
  ): Promise<SessionGoal | null> {
    if (!current) return null
    const now = this.host.now()
    const settledWall = goalElapsedMs(current, now)
    const hasUserTurn = Boolean(live?.turn && !live.turn.ended && !live.turn.byAgent)
    const hasAutonomousTurn = Boolean(live?.agentTurn || (live?.turn?.byAgent && !live.turn.ended))

    if (hasUserTurn) {
      // Kimi Code's settleAbnormalTurn automatically pauses the goal with actor="user" on cancel.
      await this.host.cancel(record.id)
    } else if (live?.connection && record.acpSessionId && isKimiAgent(record.agentId)) {
      await this.mutateClosedWireAndResume(record, live, {
        type: 'goal.update',
        agentId: 'main',
        status: 'paused',
        reason: 'Paused by user',
        wallClockMs: settledWall,
        actor: 'user',
        time: now,
      })
      if (hasAutonomousTurn) this.host.settleAutonomousTurn(live)
    } else if (record.acpSessionId && isKimiAgent(record.agentId)) {
      const wirePath = await this.wirePathFor(record)
      if (wirePath) {
        await appendKimiWireGoalRecord(wirePath, {
          type: 'goal.update',
          agentId: 'main',
          status: 'paused',
          reason: 'Paused by user',
          wallClockMs: settledWall,
          actor: 'user',
          time: now,
        }).catch((error: unknown) => {
          this.host.log('warn', `Failed to append Kimi goal pause record: ${String(error)}`, {
            sessionId: record.id,
          })
        })
      }
    }

    const updated: SessionGoal = {
      ...cloneSessionGoal(current),
      status: 'paused',
      wallClockMs: settledWall,
      wallClockResumedAt: null,
      terminalReason: hasUserTurn ? 'Paused after interruption' : 'Paused by user',
      actor: 'user',
      updatedAt: now,
    }
    delete updated.inherited
    record.goal = updated
    this.commit(record.id, true)
    return updated
  }

  private async cancelGoal(record: SessionRecord, live: Live | undefined): Promise<null> {
    const now = this.host.now()
    const hasUserTurn = Boolean(live?.turn && !live.turn.ended && !live.turn.byAgent)
    const hasAutonomousTurn = Boolean(live?.agentTurn || (live?.turn?.byAgent && !live.turn.ended))

    if (hasUserTurn) {
      await this.host.cancel(record.id).catch(() => {})
    }
    if (live?.connection && record.acpSessionId && isKimiAgent(record.agentId)) {
      await this.mutateClosedWireAndResume(record, live, {
        type: 'goal.clear',
        agentId: 'main',
        time: now,
      })
      if (hasAutonomousTurn) this.host.settleAutonomousTurn(live)
    } else if (record.acpSessionId && isKimiAgent(record.agentId)) {
      const wirePath = await this.wirePathFor(record)
      if (wirePath) {
        await appendKimiWireGoalRecord(wirePath, {
          type: 'goal.clear',
          agentId: 'main',
          time: now,
        }).catch((error: unknown) => {
          this.host.log('warn', `Failed to append Kimi goal clear record: ${String(error)}`, {
            sessionId: record.id,
          })
        })
      }
    }

    delete record.goal
    this.commit(record.id, true)
    return null
  }

  private async resumeGoal(
    record: SessionRecord,
    current: SessionGoal | null,
    portId?: string,
  ): Promise<SessionGoal | null> {
    if (!current) {
      throw new HostError('invalid_params', 'This session has no goal to resume.')
    }
    if (current.status === 'complete') {
      throw new HostError('invalid_params', 'Completed goals cannot be resumed.')
    }
    const now = this.host.now()
    const previous = cloneSessionGoal(current)
    const next: SessionGoal = {
      ...cloneSessionGoal(current),
      status: 'active',
      terminalReason: null,
      actor: 'user',
      wallClockResumedAt: now,
      updatedAt: now,
    }
    delete next.inherited
    record.goal = next
    this.commit(record.id, true)
    try {
      await this.host.resumePrompt(record.id, RESUME_GOAL_PROMPT, portId)
    } catch (error) {
      record.goal = previous
      this.commit(record.id, true)
      throw error
    }
    return record.goal ?? next
  }

  private async mutateClosedWireAndResume(
    record: SessionRecord,
    live: Live,
    wireRecord: Record<string, unknown>,
  ): Promise<void> {
    const connection = live.connection
    const acpId = record.acpSessionId
    if (!connection || !acpId) return
    const cwd = this.host.workDirOf(record)
    try {
      await connection.closeSession(acpId)
    } catch (error) {
      this.host.log('warn', `Failed to close Kimi session before goal update: ${String(error)}`, {
        sessionId: record.id,
      })
    }
    const wirePath = await this.wirePathFor(record)
    if (wirePath) {
      await appendKimiWireGoalRecord(wirePath, wireRecord).catch((error: unknown) => {
        this.host.log('warn', `Failed to write Kimi wire goal record: ${String(error)}`, {
          sessionId: record.id,
        })
      })
    }
    try {
      connection.reopen(acpId)
      connection.register(acpId, live.target)
      try {
        await connection.resumeSession(acpId, cwd)
      } catch {
        await connection.loadSession(acpId, cwd)
      }
    } catch (error) {
      throw agentError(error)
    }
  }

  private async syncFromDisk(live: Live): Promise<void> {
    const record = live.record
    const wirePath = await this.wirePathFor(record)
    if (!wirePath) return
    const snapshot = await readKimiWireGoal(wirePath)
    if (!snapshot) return
    if (this.host.live.get(record.id) !== live) return
    this.onGoalEffect(live, { kind: 'goal', goal: snapshot.goal, source: 'wire' })
  }

  private wirePathFor(record: SessionRecord): Promise<string | null> {
    return findKimiWireFile({
      acpSessionId: record.acpSessionId,
      cwd: this.host.workDirOf(record),
      configDir: record.configDir ?? record.importInfo?.sourceConfigDir ?? null,
      env: this.host.env ?? process.env,
      home: this.host.home ?? os.homedir(),
      platform: this.host.platform,
    })
  }

  private commit(sessionId: string, flushNow = false): void {
    this.host.saveIndex(sessionId)
    if (flushNow) this.host.writeIndexNow()
    this.host.touch(sessionId)
    this.host.syncIdleRelease()
  }
}
