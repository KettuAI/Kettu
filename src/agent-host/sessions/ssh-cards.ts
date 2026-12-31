// Cards about SSH: a Bot's servers, access leases, commands and rollouts.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import type { BotSshGrantLevel } from '@shared/bots'
import type {
  BotSshAnswer,
  SshAccessAnswer,
  SshExecAnswer,
  SshRolloutAnswer,
  BotSshAskDraft,
  SshAccessAskDraft,
  SshExecAskDraft,
  SshAlertDraft,
} from '../ssh/tools'
import { SSH_APPROVAL_WAIT_MS, type SshLeaseDurationMinutes } from '@shared/ssh-vault'
import type {
  Patch,
  SessionView,
  BotSshAccessEntry,
  BotSshAccessDecision,
  FromDevice,
  BotSshAccessOutcome,
  ThreadEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { notFound, HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionEntryMap } from './entry-map'
import type { SessionManagerDeps } from './deps'

/** What it needs of the session manager. */
export interface SshCardsHost {
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  readonly botSshWaits: SessionEntryMap<(answer: BotSshAnswer) => void>
  readonly now: () => number
  readonly sshAccessWaits: Map<string, (answer: SshAccessAnswer) => void>
  readonly sshExecWaits: Map<string, (answer: SshExecAnswer) => void>
  readonly sshRolloutWaits: Map<string, (answer: SshRolloutAnswer) => void>
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  touch(sessionId: string): void
  updateBadge(): void
  titleOf(live: Live): string
  recordOf(sessionId: string): SessionRecord
  stopWaiting(live: Live): void
  refreshSessionRelease(sessionId: string): void
}

/** Cards that ask the user before an agent uses SSH. */
export class SshCards {
  constructor(private readonly host: SshCardsHost) {}

  /**
   * A Bot's ask for an SSH server it has no grant for, or to run commands where it may only read.
   * It waits `waitMs`, past the turn that asked.
   */
  botSshAccessAsked(
    sessionId: string,
    draft: BotSshAskDraft,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotSshAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: BotSshAccessEntry = {
      kind: 'bot_ssh_access',
      id: this.host.nextId(live),
      ...draft,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`bot-ssh:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    const body = t('attention.botSshAccess', { bot: draft.botName, server: draft.alias })
    this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
      id: entry.id,
    })
    const answer = new Promise<BotSshAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleBotSshAccess(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.botSshWaits.set(sessionId, entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /**
   * The user's Deny, Just this once or Add to grants on a Bot's SSH ask. A granted server is a full
   * grant, so the level older clients still send is ignored.
   */
  answerBotSshAccess(
    sessionId: string,
    entryId: string,
    decision: BotSshAccessDecision,
    _level?: BotSshGrantLevel,
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'bot_ssh_access') {
      throw notFound(t('session.waiting.botTarget.gone'))
    }
    if (entry.outcome !== null || !this.host.botSshWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.botTarget.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'decline') {
      this.settleBotSshAccess(sessionId, entryId, { decision: 'decline' }, device)
      return
    }
    this.settleBotSshAccess(sessionId, entryId, { decision, level: 'exec' }, device)
  }

  settleBotSshAccess(
    sessionId: string,
    entryId: string,
    outcome: BotSshAccessOutcome,
    device?: FromDevice,
  ): void {
    const resolve = this.host.botSshWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`bot-ssh:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'bot_ssh_access' && entry.outcome === null) {
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { outcome, ...(device ? { device } : {}) },
          },
        ])
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.({ ...outcome, ...(device ? { device } : {}) })
  }

  /** Ends the SSH cards still waiting for the user, in every session, or `only` one of them. */
  endSshAsks(only?: { sessionId: string; entryId: string }): void {
    for (const live of [...this.host.live.values()]) {
      if (only && only.sessionId !== live.id) continue
      for (const [origin, entryId] of [...live.origins]) {
        if (only && only.entryId !== entryId) continue
        if (origin.startsWith('ssh-access:')) {
          this.settleSshAccessWait(live.id, entryId, { decision: 'ended' })
        } else if (origin.startsWith('ssh-exec:')) {
          this.settleSshExecWait(live.id, entryId, { decision: 'ended' })
        } else if (origin.startsWith('ssh-rollout:')) {
          this.settleSshRolloutWait(live.id, entryId, { decision: 'ended' })
        } else if (origin.startsWith('bot-ssh:')) {
          this.settleBotSshAccess(live.id, entryId, { decision: 'ended' })
        }
      }
    }
  }

  sshWaitKey(sessionId: string, entryId: string): string {
    return `${sessionId}:${entryId}`
  }

  /** Prompts Card 1: session-scoped Managed SSH access lease request. */
  sshAccessAsked(
    sessionId: string,
    draft: SshAccessAskDraft,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): { entryId: string; answer: Promise<SshAccessAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_access' }> = {
      kind: 'ssh_access',
      id: this.host.nextId(live),
      ...draft,
      expiresAt: this.host.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`ssh-access:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    const body = t('attention.sshAccess', { count: draft.targets.length })
    this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
      id: entry.id,
    })
    const waitKey = this.sshWaitKey(sessionId, entry.id)
    const answer = new Promise<SshAccessAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshAccessWait(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.sshAccessWaits.set(waitKey, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  answerSshAccess(
    sessionId: string,
    entryId: string,
    decision: 'allow' | 'allow_readonly' | 'deny',
    durationMinutes?: SshLeaseDurationMinutes,
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_access') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    const waitKey = this.sshWaitKey(sessionId, entryId)
    if (entry.outcome !== null || !this.host.sshAccessWaits.has(waitKey)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (entry.expiresAt !== null && this.host.now() >= entry.expiresAt) {
      this.settleSshAccessWait(sessionId, entryId, { decision: 'expired' })
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'deny') {
      this.settleSshAccessWait(sessionId, entryId, { decision: 'deny', device })
      return
    }
    this.settleSshAccessWait(sessionId, entryId, {
      decision,
      durationMinutes: durationMinutes ?? entry.defaultDurationMinutes,
      device,
    })
  }

  sshAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: Extract<ThreadEntry, { kind: 'ssh_access' }>['outcome'],
    device?: FromDevice,
  ): void {
    const live = this.host.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_access') return
    live.origins.delete(`ssh-access:${entryId}`)
    live.lateCards.delete(entryId)
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: { outcome, ...(device ? { device } : {}) },
      },
    ])
    this.host.stopWaiting(live)
    this.host.touch(live.id)
    this.host.updateBadge()
  }

  /** An SSH card's outcome reached the session, or never will: its work may be done now. */
  sshOutcomeSettled(sessionId: string): void {
    this.host.touch(sessionId)
    this.host.refreshSessionRelease(sessionId)
  }

  sshLeaseRevoked(sessionId: string, leaseId: string, closedConnections: number): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (
        entry?.kind === 'ssh_access' &&
        entry.outcome?.kind === 'granted' &&
        entry.outcome.leaseId === leaseId
      ) {
        this.host.emit(live, [
          {
            op: 'entry.update',
            id,
            changes: {
              outcome: {
                ...entry.outcome,
                revoked: true,
                closedConnections,
              },
            },
          },
        ])
      }
    }
  }

  /** Prompts Card 2: Managed SSH command execution approval. */
  sshExecAsked(
    sessionId: string,
    draft: SshExecAskDraft,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): { entryId: string; answer: Promise<SshExecAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_exec' }> = {
      kind: 'ssh_exec',
      id: this.host.nextId(live),
      ...draft,
      expiresAt: this.host.now() + waitMs,
      phase: 'pending_exec',
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`ssh-exec:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    // Keep lock-screen push body redacted (counts + tier only, never the raw command).
    const body = draft.hasProduction
      ? t('attention.sshExecProd', { count: draft.targets.length })
      : t('attention.sshExec', { count: draft.targets.length })
    this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
      id: entry.id,
    })
    const waitKey = this.sshWaitKey(sessionId, entry.id)
    const answer = new Promise<SshExecAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshExecWait(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.sshExecWaits.set(waitKey, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  sshExecDirect(sessionId: string, draft: SshExecAskDraft): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_exec' }> = {
      kind: 'ssh_exec',
      id: this.host.nextId(live),
      ...draft,
      expiresAt: null,
      phase: 'rolling',
      progress: { completed: 0, total: draft.targets.length },
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  sshExecUpdated(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<
        Extract<ThreadEntry, { kind: 'ssh_exec' }>,
        'phase' | 'canaryResult' | 'progress' | 'expiresAt' | 'outcome' | 'device'
      >
    >,
  ): void {
    const live = this.host.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_exec') return
    if (changes.phase === 'settled') {
      live.origins.delete(`ssh-exec:${entryId}`)
      live.origins.delete(`ssh-rollout:${entryId}`)
      live.lateCards.delete(entryId)
    }
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    if (changes.phase === 'settled') {
      this.host.stopWaiting(live)
      this.host.updateBadge()
    }
    this.host.touch(live.id)
  }

  answerSshExec(
    sessionId: string,
    entryId: string,
    decision: 'run' | 'deny',
    canary?: boolean,
    canaryAlias?: string,
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_exec') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    const waitKey = this.sshWaitKey(sessionId, entryId)
    if (entry.phase !== 'pending_exec' || !this.host.sshExecWaits.has(waitKey)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (entry.expiresAt !== null && this.host.now() >= entry.expiresAt) {
      this.settleSshExecWait(sessionId, entryId, { decision: 'expired' })
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'deny') {
      this.settleSshExecWait(sessionId, entryId, { decision: 'deny', device })
      return
    }
    this.settleSshExecWait(sessionId, entryId, {
      decision: 'run',
      canary: canary ?? entry.defaultCanary,
      canaryAlias: canaryAlias ?? entry.canaryTargetAlias,
      device,
    })
  }

  /** Prompts Card 3: Canary result confirmation before continuing rollout. */
  sshRolloutAsked(
    sessionId: string,
    entryId: string,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): Promise<SshRolloutAnswer> {
    const live = this.host.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_exec') {
      return Promise.resolve({ decision: 'ended' })
    }
    live.origins.set(`ssh-rollout:${entryId}`, entryId)
    live.lateCards.delete(entryId)
    this.host.emit(live, [
      { op: 'entry.update', id: entryId, changes: { expiresAt: this.host.now() + waitMs } },
    ])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    const body = t('attention.sshCanary')
    this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
      id: entryId,
    })
    const waitKey = this.sshWaitKey(sessionId, entryId)
    return new Promise<SshRolloutAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshRolloutWait(sessionId, entryId, { decision: 'expired' }),
        waitMs,
      )
      this.host.sshRolloutWaits.set(waitKey, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
  }

  answerSshRollout(
    sessionId: string,
    entryId: string,
    decision: 'continue' | 'stop',
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_exec') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    const waitKey = this.sshWaitKey(sessionId, entryId)
    if (entry.phase !== 'pending_rollout' || !this.host.sshRolloutWaits.has(waitKey)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (entry.expiresAt !== null && this.host.now() >= entry.expiresAt) {
      this.settleSshRolloutWait(sessionId, entryId, { decision: 'expired' })
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSshRolloutWait(sessionId, entryId, { decision, device })
  }

  /** Records Card 4: hard security block for host key mismatch or unverified host. */
  sshAlertRecorded(sessionId: string, draft: SshAlertDraft): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    const entry: Extract<ThreadEntry, { kind: 'ssh_alert' }> = {
      kind: 'ssh_alert',
      id: this.host.nextId(live),
      ...draft,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.touch(live.id)
  }

  settleSshAccessWait(sessionId: string, entryId: string, answer: SshAccessAnswer): void {
    const waitKey = this.sshWaitKey(sessionId, entryId)
    const resolve = this.host.sshAccessWaits.get(waitKey)
    this.host.sshAccessWaits.delete(waitKey)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-access:${entryId}`)
      live.lateCards.delete(entryId)
      if (!resolve && (answer.decision === 'expired' || answer.decision === 'ended')) {
        const entry = live.thread.byId[entryId]
        if (entry?.kind === 'ssh_access' && entry.outcome === null) {
          this.host.emit(live, [
            { op: 'entry.update', id: entryId, changes: { outcome: { kind: answer.decision } } },
          ])
        }
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }

  settleSshExecWait(sessionId: string, entryId: string, answer: SshExecAnswer): void {
    const waitKey = this.sshWaitKey(sessionId, entryId)
    const resolve = this.host.sshExecWaits.get(waitKey)
    this.host.sshExecWaits.delete(waitKey)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-exec:${entryId}`)
      live.lateCards.delete(entryId)
      if (!resolve && (answer.decision === 'expired' || answer.decision === 'ended')) {
        const entry = live.thread.byId[entryId]
        if (
          entry?.kind === 'ssh_exec' &&
          entry.phase === 'pending_exec' &&
          entry.outcome === null
        ) {
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { phase: 'settled', outcome: { kind: answer.decision } },
            },
          ])
        }
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }

  settleSshRolloutWait(sessionId: string, entryId: string, answer: SshRolloutAnswer): void {
    const waitKey = this.sshWaitKey(sessionId, entryId)
    const resolve = this.host.sshRolloutWaits.get(waitKey)
    this.host.sshRolloutWaits.delete(waitKey)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-rollout:${entryId}`)
      live.lateCards.delete(entryId)
      if (!resolve && (answer.decision === 'expired' || answer.decision === 'ended')) {
        const entry = live.thread.byId[entryId]
        if (
          entry?.kind === 'ssh_exec' &&
          entry.phase === 'pending_rollout' &&
          entry.outcome === null
        ) {
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { phase: 'settled', outcome: { kind: answer.decision } },
            },
          ])
        }
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }
}
