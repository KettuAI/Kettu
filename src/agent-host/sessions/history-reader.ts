// Reading the turns of a session for tools and handovers.

import { type AgentId, type ThreadEntry, threadEntries } from '@shared/thread'
import type { AgentRuntime } from '../agent-manager/deps'
import type { McpServer, SessionMemory, AgentConnection } from '../connection'
import { roleBlock } from '../roles/format'
import { type RenderedTurn, threadTurns, type HistoryPage, historyPage } from '../carried-context'
import type { SessionRecord } from '../storage'
import type { SessionWorkspace } from '../session-workspace'
import { type StoredThread, type StoredHistory, splitLinks, settled } from '../threads/model'
import { originOf, originText, type StoredOrigin } from '../threads/origins'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { hasReadableStoredThread, sanitizeEntries, isEmptyStoredThread } from './stored-entries'
import { kettuAhead } from './session-values'
import { addTurnTools } from './plugin-sessions'
import type { Suggestions } from './suggestions'
import type { BotMainConfig } from './bot-main-config'

/** What it needs of the session manager. */
export interface HistoryReaderHost {
  readonly deps: SessionManagerDeps
  readonly suggestions: Suggestions
  readonly botMainConfig: BotMainConfig
  readonly live: Map<string, Live>
  readonly now: () => number
  kettuServers(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    freshPrefix?: boolean,
  ): McpServer[]
  usesPlanTool(record: SessionRecord, runtime: AgentRuntime | null | undefined): boolean
  memoryFor(sessionId: string, record: SessionRecord, tools: boolean): Promise<SessionMemory | null>
  workspacePromptFor(
    record: Pick<SessionRecord, 'agentId' | 'projectPath' | 'folders' | 'worktree'>,
    runtime: AgentRuntime | null | undefined,
    workspace?: SessionWorkspace,
  ): string | null
  recordOf(sessionId: string): SessionRecord
  revive(sessionId: string): Promise<Live>
  leftOut(live: Live): number
  flushed(live: Live): Promise<void>
  ensureWhole(live: Live): Promise<void>
  isCurrent(record: SessionRecord, head: StoredThread['head']): boolean
  writtenOutside(record: SessionRecord): Promise<boolean>
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
}

/** Reads the turns of a session from memory or the store. */
export class HistoryReader {
  constructor(private readonly host: HistoryReaderHost) {}

  /**
   * What goes ahead of the prompt, before anything carried, for an agent that takes no
   * instructions of the session's own: Kettu's guide while the session reaches Kettu's server,
   * Kettu's memory while it is on, and the instructions of the role it started as. With the first
   * prompt its own session gets, and again after its context was compacted; the thread shows the
   * message as the user wrote it.
   */
  async aheadText(live: Live, connection: AgentConnection): Promise<string | null> {
    const { record } = live
    // Swarm Worker 直连私信保持轻量，不注入主会话的 Kettu 指南、记忆或角色前置块。
    if (record.origin === 'subagent') return null
    const own = connection.ownInstructions && !record.instructionsAhead
    if (own || record.memorySentTo === record.acpSessionId) return null
    // Its creation carried them in its system prompt, which it keeps through a compaction.
    if (record.systemPromptSentTo === record.acpSessionId) return null
    const runtime = this.host.deps.agents.runtime(record.agentId)
    const servers = this.host.kettuServers(live.id, record, runtime)
    const tools = servers.length > 0
    // What the session's own instructions would hold, the plan paragraph with the guide.
    const text = record.instructionsAhead
      ? servers.flatMap((server) => server.prompt ?? []).join('\n\n')
      : (this.host.deps.mcp?.guide(
          record.agentId,
          this.host.suggestions.suggestModeFor(record, runtime),
          this.host.usesPlanTool(record, runtime),
          record,
          live.id,
          runtime?.init.version,
        ) ?? '')
    const memory = (await this.host.memoryFor(live.id, record, tools))?.text ?? null
    const role = record.role ? roleBlock(record.role.title, record.role.instructions) : null
    const workspacePrompt = this.host.workspacePromptFor(record, runtime)
    const botContext = await this.host.botMainConfig.botMainContextFor(live.id, record)
    return kettuAhead(
      tools && this.host.deps.mcp && text ? text : null,
      memory,
      role,
      workspacePrompt,
      botContext,
    )
  }

  /** The agent that had the session before any takeover. */
  firstAgentOf(record: SessionRecord): AgentId {
    return record.earlier?.[0]?.agentId ?? record.agentId
  }

  /**
   * The session's turns as the history tool reads them, numbered over the whole thread;
   * `forFile` writes them for an exported file, and `tools` adds each turn's tool calls.
   */
  async historyTurns(sessionId: string, forFile = false, tools = false): Promise<RenderedTurn[]> {
    const { record, entries } = await this.historyEntries(sessionId)
    const turns = threadTurns(
      entries,
      this.firstAgentOf(record),
      (id) => this.host.deps.agents.name(id),
      undefined,
      undefined,
      forFile,
    )
    if (tools) addTurnTools(turns, entries)
    return turns
  }

  /** Every entry of the session, read without reviving it where the thread store has them. */
  async historyEntries(
    sessionId: string,
  ): Promise<{ record: SessionRecord; entries: readonly ThreadEntry[] }> {
    if (!this.host.live.has(sessionId)) {
      const record = this.host.recordOf(sessionId)
      const entries = await this.storedHistory(record)
      if (entries) return { record, entries }
    }
    const live = await this.host.revive(sessionId)
    if (this.host.leftOut(live) > 0) {
      await this.host.flushed(live)
      const entries = await this.storedHistory(live.record)
      if (entries) return { record: live.record, entries }
      await this.host.ensureWhole(live)
    }
    return { record: live.record, entries: threadEntries(live.thread) }
  }

  /**
   * `limit` turns of a session ending before turn `before`, with how many it has. A stopped
   * session's are read from the thread store alone, never its whole thread.
   */
  async historyTurnPage(
    sessionId: string,
    before: number | undefined,
    limit: number,
    tools = false,
  ): Promise<HistoryPage> {
    const live = this.host.live.get(sessionId)
    if (!live || this.host.leftOut(live) > 0) {
      if (live) await this.host.flushed(live)
      const page = await this.storedHistoryPage(this.host.recordOf(sessionId), before, limit, tools)
      if (page) return page
    }
    const all = await this.historyTurns(sessionId, false, tools)
    return { turns: historyPage(all, before, limit), total: all.length }
  }

  /** As `storedHistory`, for a page of turns; null when only the whole thread can tell. */
  private async storedHistoryPage(
    record: SessionRecord,
    before: number | undefined,
    limit: number,
    tools: boolean,
  ): Promise<HistoryPage | null> {
    const store = this.host.deps.threads
    if (!store || !hasReadableStoredThread(record)) return null
    let stored: StoredHistory | null
    try {
      stored = await store.history(
        record.id,
        before ?? null,
        limit,
        record.rewound?.entryId ?? null,
      )
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read the history of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (
      !stored ||
      stored.total === 0 ||
      !this.host.isCurrent(record, stored.head) ||
      (await this.host.writtenOutside(record))
    ) {
      return null
    }
    const now = this.host.now()
    const raw = sanitizeEntries(stored.entries.map((item) => item.entry))
    const entries = (splitLinks(raw) ?? raw).map((entry) => settled(entry, now))
    const agentId = stored.agentId ?? this.firstAgentOf(record)
    const offset = stored.first - 1
    const turns = threadTurns(entries, agentId, (id) => this.host.deps.agents.name(id))
    if (tools) addTurnTools(turns, entries)
    for (const turn of turns) turn.number += offset
    return { turns, total: stored.total }
  }

  /**
   * A stopped session's entries as a revive would show them, read without reviving it, so reading
   * a long session's history never keeps its whole thread in memory. Null when only a revive can
   * tell: nothing is stored, or a program outside Kettu wrote to the session since.
   */
  private async storedHistory(record: SessionRecord): Promise<ThreadEntry[] | null> {
    const stored = await this.host.readThread(record)
    if (
      !stored ||
      isEmptyStoredThread(
        record,
        stored.entries.map((item) => item.entry),
        0,
        null,
        stored.setAside.length,
      ) ||
      (await this.host.writtenOutside(record))
    ) {
      return null
    }
    let entries = stored.entries.map((item) => item.entry)
    const rewound = record.rewound
    const cutAt = rewound ? entries.findIndex((entry) => entry.id === rewound.entryId) : -1
    if (cutAt >= 0) entries = entries.slice(0, cutAt)
    entries = splitLinks(entries) ?? entries
    const now = this.host.now()
    return entries.map((entry) => settled(entry, now))
  }

  /**
   * Keeps who sent a message that is not the user's own from this computer, in the thread store
   * beside the thread, since the agent's history never says and a rebuild would lose it.
   */
  keepOrigin(live: Live, entry: ThreadEntry): void {
    const origin = originOf(entry)
    const store = this.host.deps.threads
    if (!origin || !store || entry.kind !== 'user') return
    store
      .putOrigin(live.id, { text: originText(entry.content), origin })
      .catch((error: unknown) => {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not keep who sent a message of session ${live.id}: ${(error as Error).message}`,
        )
      })
  }

  /** The origins kept for a session's messages, for a thread about to be rebuilt; none on failure. */
  async keptOrigins(sessionId: string): Promise<StoredOrigin[]> {
    try {
      return (await this.host.deps.threads?.origins(sessionId)) ?? []
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read who sent the messages of session ${sessionId}: ${(error as Error).message}`,
      )
      return []
    }
  }
}
