// Coordinates AgentInboxStore with PortHub, SessionManager, BotManager, and RoutinesManager:
// per-port `finished: true` filtering for Inbox-only auto messages, bidirectional read-state sync
// without feedback loops, sender muting, and sender removal/restoration.

import {
  AGENT_INBOX_ARCHIVED_LABEL,
  defaultAgentInboxAnswerLabel,
  formatAgentInboxFollowUpPrompt,
  shouldNotifySessionOnInboxAnswer,
  type AgentInboxAnswer,
  type AgentInboxArtifact,
  type AgentInboxFact,
  type AgentInboxFinished,
  type AgentInboxItem,
  type AgentInboxLink,
  type AgentInboxSender,
} from '@shared/agent-inbox'
import type { HostParams } from '@shared/agent-host'
import type { AutoArchiveSummaryPayload } from '@shared/session-auto-archive'
import type { FromDevice, FromKettuEvent } from '@shared/thread'
import { HostError } from '../errors'
import type { InboxSessionMeta } from '../inbox/auto-report'
import type { AgentInboxChangedEvent, AgentInboxChangedMeta, AgentInboxStore } from '../inbox/store'
import type { PostInboxRequest, PostInboxResult } from '../inbox/tools'
import type { PortHub } from '../rpc'
import type { StoredBlob } from '../threads/model'

export interface AutoArchiveSummaryInput {
  title: string
  context: string
  notDone?: string
  facts?: AgentInboxFact[]
  artifacts?: AgentInboxArtifact[]
  link?: AgentInboxLink
  suggestions?: string[]
  finished?: AgentInboxFinished
}

export interface HostInboxSessions {
  has(sessionId: string): boolean
  inboxSessionMeta(sessionId: string): InboxSessionMeta | null
  beginAutoArchiveBotWork(sessionId: string, recheck?: boolean): () => void
  buildAutoArchiveFinished?(
    sessionId: string,
    fallbackDurationMs?: number,
  ): Promise<AgentInboxFinished | undefined>
  noteTurnPostedFailedInbox?(sessionId: string): void
  storeSessionBlobs(sessionId: string, blobs: readonly StoredBlob[]): boolean
  deliverInboxAnswer(
    sessionId: string,
    prompt: string,
    event: FromKettuEvent,
    portId?: string,
    device?: FromDevice,
    options?: { unarchive?: boolean },
  ): Promise<boolean>
  isMarkedUnread(sessionId: string): boolean
  markUnread(sessionId: string, unread: boolean, byUser?: boolean): void
  senderOf(sessionId: string): AgentInboxSender | null
  touchSenderSessions(sender: AgentInboxSender): void
}

export interface HostInboxControllerDeps {
  store: AgentInboxStore
  hub: () => Pick<PortHub, 'broadcast' | 'send'>
  sessions: () => HostInboxSessions
  bots: () => { clearUnread(botId: string): void }
  routines: () => { markSeen(routineId: string, sessionId?: string): Promise<void> }
}

export class HostInboxController {
  /** Ports that requested `agentInbox.list({ finished: true })` and accept Inbox-only auto items. */
  private readonly finishedPorts = new Set<string>()
  /** Re-entry guard so bidirectional read-state sync never loops or duplicates events. */
  private syncingReadState = false

  constructor(private readonly deps: HostInboxControllerDeps) {}

  portClosed(portId: string): void {
    this.finishedPorts.delete(portId)
  }

  onStoreChanged(event: AgentInboxChangedEvent, meta?: AgentInboxChangedMeta): void {
    const hub = this.deps.hub()
    if (meta?.hiddenFromLegacy === true) {
      // Legacy clients without `finished: true` receive neither list entries nor events for
      // items added for Inbox (auto completion reports and session/bot auto failures).
      if (this.finishedPorts.size > 0) hub.send(this.finishedPorts, event)
      return
    }
    hub.broadcast(event)
  }

  list(params: HostParams<'agentInbox.list'>, portId: string) {
    if (params.finished === true) this.finishedPorts.add(portId)
    return { ...this.deps.store.read(params), now: Date.now() }
  }

  isSenderMuted(sender: AgentInboxSender): boolean {
    return this.deps.store.isMuted(sender)
  }

  isSessionMuted(sessionId: string): boolean {
    const sender = this.deps.sessions().senderOf(sessionId)
    return sender !== null && this.deps.store.isMuted(sender)
  }

  mute(sender: AgentInboxSender, muted: boolean): { muted: AgentInboxSender[] } {
    const list = this.deps.store.mute(sender, muted)
    this.deps.sessions().touchSenderSessions(sender)
    if (muted) {
      if (sender.kind === 'bot') this.deps.bots().clearUnread(sender.id)
      if (sender.kind === 'routine')
        void this.deps
          .routines()
          .markSeen(sender.id)
          .catch(() => {})
    }
    return { muted: list }
  }

  removeSender(sender: AgentInboxSender): { removedIds: string[]; undoUntil: number } {
    return this.deps.store.removeSender(sender)
  }

  restoreSender(sender: AgentInboxSender): { items: AgentInboxItem[] } {
    return this.deps.store.restoreSender(sender)
  }

  markRead(id: string, unread = false): { item: AgentInboxItem } {
    const item = this.deps.store.markRead(id, unread)
    const sessions = this.deps.sessions()
    if (!this.syncingReadState && sessions.has(item.sessionId)) {
      this.syncingReadState = true
      try {
        sessions.markUnread(item.sessionId, unread, true)
      } catch {
        // Ignore subagent / archived / gone sessions.
      } finally {
        this.syncingReadState = false
      }
    }
    return { item }
  }

  markAllRead(): { count: number } {
    const sessionIds = this.deps.store.unreadSessionIds()
    const count = this.deps.store.markAllRead()
    if (sessionIds.length > 0 && !this.syncingReadState) {
      const sessions = this.deps.sessions()
      this.syncingReadState = true
      try {
        for (const sessionId of sessionIds) {
          if (!sessions.has(sessionId)) continue
          try {
            sessions.markUnread(sessionId, false, true)
          } catch {
            // Ignore subagent / archived / gone sessions.
          }
        }
      } finally {
        this.syncingReadState = false
      }
    }
    return { count }
  }

  onSessionSeen(sessionId: string): void {
    if (this.syncingReadState) return
    const sessions = this.deps.sessions()
    // Keep manual unread marks intact when a window merely regains focus without opening the session.
    if (sessions.has(sessionId) && sessions.isMarkedUnread(sessionId)) return
    this.syncingReadState = true
    try {
      this.deps.store.markReadForSession(sessionId, false)
    } finally {
      this.syncingReadState = false
    }
  }

  onSessionMarkUnread(sessionId: string, unread: boolean): void {
    if (this.syncingReadState) return
    this.syncingReadState = true
    try {
      this.deps.store.markReadForSession(sessionId, unread)
    } finally {
      this.syncingReadState = false
    }
  }

  postFromTool(sessionId: string, req: PostInboxRequest): PostInboxResult | null {
    const sessions = this.deps.sessions()
    const meta = sessions.inboxSessionMeta(sessionId)
    if (!meta) return null
    if (req.blobs.length > 0) {
      sessions.storeSessionBlobs(sessionId, req.blobs)
    }
    if (req.kind === 'failed') {
      sessions.noteTurnPostedFailedInbox?.(sessionId)
    }
    const created = this.deps.store.add({
      ...meta,
      kind: req.kind,
      renderKind: req.renderKind,
      title: req.title,
      ...(req.context !== undefined ? { context: req.context } : {}),
      ...(req.intro !== undefined ? { intro: req.intro } : {}),
      ...(req.items ? { items: req.items } : {}),
      ...(req.options ? { options: req.options } : {}),
      ...(req.facts ? { facts: req.facts } : {}),
      ...(req.suggestions ? { suggestions: req.suggestions } : {}),
      ...(req.link ? { link: req.link } : {}),
      ...(req.artifacts ? { artifacts: req.artifacts } : {}),
      unread: true,
    })
    return { id: created.id, title: created.title, status: 'open' }
  }

  async postAutoArchiveSummary(
    sessionId: string,
    req: AutoArchiveSummaryInput,
    options?: { botWork?: boolean },
  ): Promise<AgentInboxItem> {
    const sessions = this.deps.sessions()
    const meta = sessions.inboxSessionMeta(sessionId)
    if (!meta) {
      throw new HostError('not_found', `Session "${sessionId}" is not available for Inbox summary.`)
    }
    return this.deps.store.upsertAutoArchiveSummary(
      {
        ...meta,
        // Keep each Bot work summary as its own session-scoped row (displaying the Bot avatar via
        // `botId` and work title via `taskTitle`) instead of collapsing into the Bot's main chat.
        ...(options?.botWork ? { sender: { kind: 'session', id: sessionId } } : {}),
        kind: 'report',
        renderKind: 'report',
        title: req.title,
        context: req.context,
        ...(req.notDone !== undefined ? { notDone: req.notDone } : {}),
        ...(req.facts && req.facts.length > 0 ? { facts: req.facts } : {}),
        ...(req.artifacts && req.artifacts.length > 0 ? { artifacts: req.artifacts } : {}),
        ...(req.link ? { link: req.link } : {}),
        ...(req.suggestions && req.suggestions.length > 0 ? { suggestions: req.suggestions } : {}),
        ...(req.finished ? { finished: req.finished } : {}),
        autoArchiveSummary: true,
        sessionArchived: false,
        unread: true,
      },
      options?.botWork ? { reuseOpenSessionItem: true } : undefined,
    )
  }

  /** Writes a Bot work auto-archive summary durably first, then runs `doArchive`; never archives on write failure. */
  async archiveWithBotWorkSummary(
    sessionId: string,
    summary: AutoArchiveSummaryPayload,
    doArchive: (inboxItemId: string) => Promise<void>,
  ): Promise<void> {
    const leave = this.deps.sessions().beginAutoArchiveBotWork(sessionId)
    try {
      await this.writeBotWorkSummary(sessionId, summary, doArchive)
    } finally {
      leave()
    }
  }

  private async writeBotWorkSummary(
    sessionId: string,
    summary: AutoArchiveSummaryPayload,
    doArchive: (inboxItemId: string) => Promise<void>,
  ): Promise<void> {
    const finished = await this.deps
      .sessions()
      .buildAutoArchiveFinished?.(sessionId, summary.durationMs)
    this.deps.sessions().beginAutoArchiveBotWork(sessionId, true)
    const posted = await this.postAutoArchiveSummary(
      sessionId,
      {
        title: summary.title,
        context: summary.context,
        ...(summary.notDone !== undefined ? { notDone: summary.notDone } : {}),
        ...(summary.facts ? { facts: summary.facts } : {}),
        ...(summary.link ? { link: summary.link } : {}),
        ...(summary.suggestions ? { suggestions: summary.suggestions } : {}),
        ...(finished ? { finished } : {}),
      },
      { botWork: true },
    )
    this.deps.sessions().beginAutoArchiveBotWork(sessionId, true)
    await doArchive(posted.id)
  }

  async answer(
    params: { id: string; answer: AgentInboxAnswer; label?: string },
    portId?: string,
    device?: FromDevice,
  ): Promise<{ item: AgentInboxItem }> {
    const open = this.deps.store.requireAnswerable(params.id, params.answer)
    const notify = shouldNotifySessionOnInboxAnswer(open, params.answer)
    const resolvedLabel = params.label?.trim() || defaultAgentInboxAnswerLabel(open, params.answer)
    const outcome = notify
      ? 'Sent follow-up to session'
      : params.answer === 'archive'
        ? AGENT_INBOX_ARCHIVED_LABEL
        : open.kind === 'default_chosen' && params.answer !== 'decline'
          ? 'Kept the default'
          : params.answer === 'decline'
            ? 'Declined'
            : AGENT_INBOX_ARCHIVED_LABEL
    let item = this.deps.store.markAnswered(params.id, params.answer, {
      label: resolvedLabel,
      outcome,
    })
    if (notify) {
      const text = typeof params.answer === 'object' ? params.answer.text?.trim() : undefined
      const prompt = formatAgentInboxFollowUpPrompt(open, params.answer, resolvedLabel)
      const event: FromKettuEvent = {
        kind: 'inbox_answer',
        inboxId: open.id,
        inboxKind: open.kind,
        title: open.title,
        label: resolvedLabel,
        ...(text ? { note: text } : {}),
      }
      // Answers carrying user text, a chosen option, or per-item decisions must reach the session;
      // plain Done / approve still settles when the session is already gone.
      const requireDelivery = typeof params.answer === 'object'
      let delivered = false
      try {
        delivered = await this.deps
          .sessions()
          .deliverInboxAnswer(open.sessionId, prompt, event, portId, device, {
            unarchive: requireDelivery,
          })
      } catch (error) {
        if (requireDelivery) {
          this.deps.store.restoreSnapshot(open)
          throw error
        }
      }
      if (!delivered && requireDelivery) {
        this.deps.store.restoreSnapshot(open)
        throw new HostError(
          'unavailable',
          'Could not deliver your answer because the session is no longer available.',
        )
      }
      item = this.deps.store.get(params.id) ?? item
    }
    return { item }
  }
}
