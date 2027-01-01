// Cards for a drafted report and for proposed memories.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import {
  MEMORY_PROPOSALS_WAITING,
  type MemoryDecision,
  type MemoryScope,
  type MemorySource,
} from '@shared/memory'
import type {
  Patch,
  FromDevice,
  ProblemReportEntry,
  ProblemReportOutcome,
  MemoryWriteEntry,
} from '@shared/thread'
import { agentEntryBefore, type ArtifactWrite, writePatch } from '../artifacts/entries'
import { notFound, HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { type ReportDraft, REPORTS_PER_DAY } from '../report-tool'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps, MemoryWritten, MemoryProposal } from './deps'

/** What it needs of the session manager. */
export interface ReportCardsHost {
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  refreshRelease(from: Live): void
  stopped(): boolean
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  recordOf(sessionId: string): SessionRecord
  revive(sessionId: string): Promise<Live>
  botIdOfSession(sessionId: string): string | null
}

/** Shows the report and memory cards and takes their answers. */
export class ReportCards {
  /** Memory proposals and writes being answered or taken back, by session and entry, with who. */
  private readonly memoryAnswers = new Map<string, FromDevice | null>()

  constructor(private readonly host: ReportCardsHost) {}

  /**
   * A problem report the agent drafted waits in its thread for the user to send. It does not mark
   * the session as waiting: the agent carries on, and nothing is sent until the user answers.
   */
  reportDrafted(sessionId: string, draft: ReportDraft): 'added' | 'none' | 'open' | 'daily' {
    const live = this.host.live.get(sessionId)
    if (!live) return 'none'
    const now = Date.now()
    const midnight = new Date(now).setHours(0, 0, 0, 0)
    let today = 0
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'problem_report') continue
      if (entry.outcome === null) return 'open'
      if (entry.at >= midnight) today++
    }
    if (today >= REPORTS_PER_DAY) return 'daily'
    const entry: ProblemReportEntry = {
      kind: 'problem_report',
      id: this.host.nextId(live),
      ...draft,
      at: now,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    // 待发送的草稿卡纳入会话保活并立刻落盘，防止切去总览/启动工作流期间被释放丢卡。
    this.host.refreshRelease(live)
    if (!this.host.stopped() && !live.closing) this.host.checkpoint(live)
    return 'added'
  }

  /** What became of a drafted problem report, from the window or device that answered it first. */
  async answerReport(
    sessionId: string,
    entryId: string,
    outcome: ProblemReportOutcome,
    device?: FromDevice,
  ): Promise<void> {
    this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'problem_report') throw notFound(t('session.waiting.report.gone'))
    if (entry.outcome !== null) {
      throw new HostError('not_found', t('session.waiting.report.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    const changes = { outcome, ...(device ? { device } : {}) }
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    this.host.refreshRelease(live)
    if (!this.host.stopped() && !live.closing) this.host.checkpoint(live)
  }

  /** A write to the artifacts service by the session, or by a subagent of it, goes in its thread. */
  artifactWritten(sessionId: string, write: ArtifactWrite): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    this.host.emit(live, [writePatch(live.thread, write, () => this.host.nextId(live, 'a'))])
  }

  /** A project memory write the session's agent made goes in its thread, with its Undo. */
  memoryWritten(sessionId: string, write: MemoryWritten): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    const entry: MemoryWriteEntry = {
      kind: 'memory',
      id: this.host.nextId(live),
      layer: write.layer,
      action: write.action,
      memoryId: write.memoryId,
      title: write.title,
      status: 'written',
      undo: write.undo,
      draft: null,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
  }

  /**
   * A global memory write the agent proposed waits in its thread for the user, unless the session
   * is not in memory or enough proposals wait already. It does not mark the session as waiting:
   * the agent carries on meanwhile.
   */
  memoryProposed(
    sessionId: string,
    proposal: MemoryProposal,
    added?: (entryId: string) => void,
  ): 'added' | 'closed' | 'full' {
    const live = this.host.live.get(sessionId)
    if (!live) return 'closed'
    let waiting = 0
    for (const item of Object.values(live.thread.byId)) {
      if (item.kind === 'memory' && item.status === 'proposed') waiting++
    }
    if (waiting >= MEMORY_PROPOSALS_WAITING) return 'full'
    const entry: MemoryWriteEntry = {
      kind: 'memory',
      id: this.host.nextId(live),
      layer: proposal.layer ?? 'global',
      action: proposal.action,
      memoryId: proposal.memoryId,
      title: proposal.title,
      status: 'proposed',
      undo: null,
      draft: proposal.draft,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    added?.(entry.id)
    return 'added'
  }

  /**
   * The answer to a proposed global or external-bot memory write, from the window or device that
   * answered first: `remember` writes it in the proposed layer as the session's agent's.
   */
  async answerMemory(
    sessionId: string,
    entryId: string,
    decision: MemoryDecision,
    device?: FromDevice,
  ): Promise<void> {
    const memory = this.host.deps.memory
    this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (
      !memory ||
      entry?.kind !== 'memory' ||
      (entry.layer !== 'global' && entry.layer !== 'bot')
    ) {
      throw notFound(t('session.waiting.memoryProposal.gone'))
    }
    const key = `${sessionId}\n${entryId}`
    const answering = this.memoryAnswers.get(key)
    if (entry.status !== 'proposed' || answering !== undefined) {
      throw new HostError('not_found', t('session.waiting.memoryProposal.answered'), {
        reason: ALREADY_ANSWERED,
        device: answering !== undefined ? answering : (entry.device ?? null),
      })
    }
    const from = device ? { device } : {}
    if (decision === 'skip') {
      this.host.emit(live, [
        { op: 'entry.update', id: entryId, changes: { status: 'declined', ...from } },
      ])
      return
    }
    this.memoryAnswers.set(key, device ?? null)
    try {
      let scope: MemoryScope
      if (entry.layer === 'bot') {
        const botId = this.host.botIdOfSession(sessionId)
        if (!botId) throw notFound(t('session.waiting.memoryProposal.gone'))
        scope = { layer: 'bot', botId }
      } else {
        scope = { layer: 'global' }
      }
      const by: MemorySource = { agentId: live.record.agentId, sessionId }
      let memoryId = entry.memoryId
      if (entry.action === 'forget') {
        if (memoryId === null) throw invalidParams(t('session.waiting.memoryProposal.noForget'))
        await memory.remove(scope, memoryId, by)
      } else {
        if (entry.draft === null) throw invalidParams(t('session.waiting.memoryProposal.noDraft'))
        const id = entry.action === 'update' ? memoryId : null
        memoryId = (await memory.save(scope, id, entry.draft, by)).entry.id
      }
      const changes = { status: 'accepted' as const, memoryId, ...from }
      this.host.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    } finally {
      this.memoryAnswers.delete(key)
    }
  }

  /** Takes an agent's project memory write back, while the entry is as that write left it. */
  async undoMemory(sessionId: string, entryId: string): Promise<void> {
    const memory = this.host.deps.memory
    this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (!memory || entry?.kind !== 'memory' || entry.status !== 'written' || entry.undo === null) {
      throw notFound(t('session.waiting.memoryUndo.gone'))
    }
    const key = `${sessionId}\n${entryId}`
    if (this.memoryAnswers.has(key)) throw notFound(t('session.waiting.memoryUndo.busy'))
    this.memoryAnswers.set(key, null)
    let result: 'undone' | 'changed' | 'gone'
    try {
      result = await memory.undo(entry.undo)
    } finally {
      this.memoryAnswers.delete(key)
    }
    if (result === 'undone') {
      this.host.emit(live, [
        { op: 'entry.update', id: entryId, changes: { status: 'undone', undo: null } },
      ])
      return
    }
    if (result === 'changed') {
      throw new HostError('conflict', t('session.waiting.memoryUndo.changed'), {
        reason: 'memory_changed',
      })
    }
    // Its record is gone for good, so the thread offers Undo no more.
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { undo: null } }])
    throw new HostError('not_found', t('session.waiting.memoryUndo.undone'), {
      reason: 'memory_gone',
    })
  }
}
