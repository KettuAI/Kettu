// The sessions a plugin may know of, and what the session manager tells the plugins that listen as
// a session changes. A Bot's private work, and everything under it, is shown under its Bot alone,
// so no plugin hears of it; neither of a session prepared for a message that was not sent yet.

import type { SessionFindMatch, SessionSummary } from '@shared/agent-host'
import type { BotWorkVisibility } from '@shared/bots'
import type { LastRequest } from '@shared/model-requests'
import { effectiveModeOf } from '@shared/permission-modes'
import { foldBulk, queryWords } from '@shared/search-fold'
import type { ConfigOption, Patch, ThreadEntry, ToolEntry, TurnUsage } from '@shared/thread'
import { threadEntries } from '@shared/thread'
import type { AgentManager } from '../agents'
import { contentText, type RenderedTurn } from '../carried-context'
import { pathKey } from '../paths'
import { agentAccountKey } from '../plugin-runtime/usage-api'
import { snippetOf } from '../search/snippet'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'
import { cachedModeIdOf, storedModeOfRecord } from './native-caller'
import { pluginPlan, type PluginPlan } from './plan-progress'
import type { StoredReads } from './stored-reads'

export interface PluginSessionsHost {
  readonly deps: SessionManagerDeps
  readonly records: ReadonlyMap<string, SessionRecord>
  readonly live: ReadonlyMap<string, Live>
  summary(sessionId: string): SessionSummary
  isArchived(record: SessionRecord): boolean
  botWorkVisibilityOf(record: SessionRecord): BotWorkVisibility
  /** What the user and the agent wrote with every word of `query`, without tools and thoughts. */
  findMessages(
    sessionId: string,
    query: string,
  ): Promise<{ matches: SessionFindMatch[]; capped: boolean }>
  historyEntries(
    sessionId: string,
  ): Promise<{ record: SessionRecord; entries: readonly ThreadEntry[] }>
  /** A session's stored entries of one kind; null when none can be read. */
  readKind: StoredReads['readKind']
}

export interface PluginSessionFilter {
  origins: ReadonlySet<SessionSummary['origin']>
  archived: boolean
  parentId?: string
  /** Sessions of one of these folders alone. */
  folders?: readonly string[]
}

export interface PluginSearchMatch {
  /** The number of the turn the message is in, as `sessions.read` counts them. */
  turn: number
  role: 'user' | 'assistant'
  /** The text around the first word found. */
  excerpt: string
  /** How often the words occur in the message. */
  count: number
}

export interface PluginSearchResult {
  /** The latest message first. */
  matches: PluginSearchMatch[]
  /** Older messages match too. */
  more: boolean
}

/** What a turn took, in numbers alone. */
export interface PluginTurnUsage {
  /** The model that took the most of it; null when the agent does not say. */
  model: string | null
  accountKey: string
  /** Null when the agent does not tell its requests apart. */
  requestCount: number | null
  /** The most input tokens one request had, cached ones included; null as above. */
  peakContextTokens: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Null: agents do not say it as a turn ends, only their logs do. */
  cacheWrite1hTokens: number | null
  estUsd: number | null
}

export function notePeakContext(turn: Turn, request: LastRequest): void {
  const tokens = (request.input ?? 0) + (request.cacheRead ?? 0) + (request.cacheWrite ?? 0)
  const check = turn.cacheCheck
  if (tokens > (check.peakContextTokens ?? 0)) check.peakContextTokens = tokens
}

/** The numbers of a turn that ends; null when its agent reports none. */
export function turnUsageOf(
  live: Live,
  turn: Turn,
  usage: TurnUsage | null,
  agents: Pick<AgentManager, 'cachedUsageLimits'>,
): PluginTurnUsage | null {
  if (!usage || usage.models.length === 0) return null
  const sum = (of: (model: TurnUsage['models'][number]) => number | undefined): number =>
    usage.models.reduce((total, model) => total + (of(model) ?? 0), 0)
  const size = (model: TurnUsage['models'][number]): number =>
    model.input + model.output + (model.reasoning ?? 0) + model.cacheRead + model.cacheWrite
  const main = usage.models.reduce((most, model) => (size(model) > size(most) ? model : most))
  const { turnCache, turnStartedAt } = live.thread.session
  const requests = Math.max(
    turn.cacheCheck.requestCount,
    turnCache && turnCache.since === (turnStartedAt ?? null) ? turnCache.requests : 0,
  )
  const { agentId } = live.record
  return {
    model: main.model || null,
    accountKey: agentAccountKey(agentId, (id) => agents.cachedUsageLimits(id)),
    requestCount: requests || null,
    peakContextTokens: turn.cacheCheck.peakContextTokens ?? null,
    inputTokens: sum((model) => model.input),
    outputTokens: sum((model) => model.output),
    reasoningTokens: sum((model) => model.reasoning),
    cacheReadTokens: sum((model) => model.cacheRead),
    cacheWriteTokens: sum((model) => model.cacheWrite),
    cacheWrite1hTokens: null,
    estUsd: usage.costUsd,
  }
}

/** Gives each turn its tool calls; `turns` are what `threadTurns` made of the same entries. */
export function addTurnTools(
  turns: readonly RenderedTurn[],
  entries: readonly ThreadEntry[],
): void {
  let turn = -1
  let tools: ToolEntry[] = []
  for (const entry of entries) {
    if (entry.kind === 'user' && !entry.steered) {
      tools = []
      turn++
      if (turns[turn]) turns[turn]!.tools = tools
    } else if (entry.kind === 'tool') {
      tools.push(entry)
    }
  }
}

export class PluginSessions {
  /** The sessions about to change that were not told of since the start, as they were. */
  private readonly before = new Map<string, SessionSummary>()

  constructor(private readonly host: PluginSessionsHost) {}

  private recordOf(sessionId: string): SessionRecord | undefined {
    return this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
  }

  private shown(record: SessionRecord): boolean {
    let current = record
    const seen = new Set<string>()
    for (;;) {
      if (this.host.live.get(current.id)?.prepared || current.side) return false
      if (current.origin === 'bot_work' && this.host.botWorkVisibilityOf(current) !== 'project') {
        return false
      }
      if (current.parentId === null) return true
      seen.add(current.id)
      const parent = this.recordOf(current.parentId)
      // Whose a subagent is cannot be told once its parent is gone; a session of its own stands alone.
      if (!parent) return current.origin !== 'subagent'
      if (seen.has(parent.id)) return false
      current = parent
    }
  }

  /** Whether plugins may know of the session. */
  knows(sessionId: string): boolean {
    const record = this.recordOf(sessionId)
    return record !== undefined && this.shown(record)
  }

  /** The sessions of the project at `folder`, the latest changed first, also ones `knows` refuses. */
  within(folder: string): { id: string }[] {
    const { platform } = this.host.deps
    const key = pathKey(folder, platform)
    return [...new Set([...this.host.records.keys(), ...this.host.live.keys()])]
      .flatMap((id) => this.recordOf(id) ?? [])
      .filter((record) => pathKey(record.projectPath, platform) === key)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** The folders sessions work in, each once, without the ones made for a session alone. */
  folders(): string[] {
    const folders = new Set<string>()
    for (const record of this.host.records.values()) {
      if (!record.scratch) folders.add(record.projectOwner ?? record.projectPath)
    }
    return [...folders]
  }

  /** The session as its row shows it; null for one plugins do not know of. */
  get(sessionId: string): SessionSummary | null {
    const record = this.recordOf(sessionId)
    return record && this.shown(record) ? this.host.summary(sessionId) : null
  }

  /** The sessions of the filter, the latest changed first; only theirs are worked out. */
  list(filter: PluginSessionFilter): SessionSummary[] {
    const { platform } = this.host.deps
    const folders = filter.folders && new Set(filter.folders.map((path) => pathKey(path, platform)))
    const out: SessionSummary[] = []
    for (const id of new Set([...this.host.records.keys(), ...this.host.live.keys()])) {
      const record = this.recordOf(id)
      if (!record || !filter.origins.has(record.origin)) continue
      if (filter.parentId !== undefined && record.parentId !== filter.parentId) continue
      if (!filter.archived && this.host.isArchived(record)) continue
      if (
        folders &&
        !folders.has(pathKey(record.projectPath, platform)) &&
        !(record.projectOwner && folders.has(pathKey(record.projectOwner, platform)))
      ) {
        continue
      }
      if (this.shown(record)) out.push(this.host.summary(id))
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** The permission mode the session is in, by its agent's own id for it; null without one. */
  mode(sessionId: string): string | null {
    const record = this.recordOf(sessionId)
    if (!record) return null
    const config: readonly ConfigOption[] =
      this.host.live.get(sessionId)?.thread.session.config ?? []
    const now = effectiveModeOf(record.agentId, config)
    if (now) return now.value
    const cachedModeId = cachedModeIdOf(record.agentId, this.host.deps.options)
    return storedModeOfRecord(record, cachedModeId) ?? null
  }

  /** The plan of the latest turn; null without one. A stored thread is never read whole for it. */
  async plan(sessionId: string): Promise<PluginPlan | null> {
    const live = this.host.live.get(sessionId)
    // A replay fills memory turn by turn; until it ends, the store has the thread as it was.
    if (live && !live.replaying) return pluginPlan(threadEntries(live.thread))
    const record = this.recordOf(sessionId)
    const plans = record && (await this.host.readKind(record, 'plan'))
    const users = record && plans?.entries.length && (await this.host.readKind(record, 'user'))
    const now = this.host.live.get(sessionId)
    // It came into memory, whole, while the store was read.
    if (now && !now.replaying) return this.plan(sessionId)
    if (!users) return null
    const stored = [...plans.entries, ...users.entries].sort((a, b) => a.pos - b.pos)
    // The store holds what an edit took out of the thread until the edit's cut is written.
    const cut = stored.findIndex(({ entry }) => entry.id === record.rewound?.entryId)
    return pluginPlan(stored.slice(0, cut < 0 ? undefined : cut).map(({ entry }) => entry))
  }

  /** The messages of a session that hold every word, each with the turn it is in. */
  async search(sessionId: string, query: string, limit: number): Promise<PluginSearchResult> {
    const { matches, capped } = await this.host.findMessages(sessionId, query)
    if (matches.length === 0) return { matches: [], more: false }
    const wanted = new Map(matches.map((match) => [match.entryId, match]))
    const { entries } = await this.host.historyEntries(sessionId)
    const word = queryWords(query)[0]!
    const found: { turn: number; role: PluginSearchMatch['role']; text: string; count: number }[] =
      []
    let turn = 0
    for (const entry of entries) {
      if (entry.kind === 'user' && !entry.steered) turn++
      const match = wanted.get(entry.id)
      if (!match || turn === 0) continue
      const text =
        entry.kind === 'user'
          ? contentText(entry.content)
          : entry.kind === 'agent'
            ? entry.markdown
            : null
      if (text === null) continue
      found.push({
        turn,
        role: entry.kind === 'user' ? 'user' : 'assistant',
        text,
        count: match.occurrences ?? 1,
      })
    }
    // Cut only now, so what is left out above never takes the place of a message.
    const latest = found.slice(-limit).reverse()
    return {
      matches: latest.map(({ text, ...match }) => ({
        ...match,
        excerpt: snippetOf(text, foldBulk(text), word),
      })),
      more: capped || found.length > limit,
    }
  }

  /** A session entered the list of sessions. */
  added(live: Live): void {
    const watch = this.host.deps.plugins?.watch
    if (!watch?.wants('session.created') || live.replaying || !this.shown(live.record)) return
    watch.created(this.host.summary(live.id))
  }

  /** Keeps how a session is before it changes, when nothing else holds that. */
  keep(sessionId: string, known: boolean): void {
    if (known || !this.host.deps.plugins?.watch?.wantsChanges()) return
    if (this.recordOf(sessionId)) this.before.set(sessionId, this.host.summary(sessionId))
  }

  /** The session's summary changed; `prev` is the last one told, when there is one. */
  changed(prev: SessionSummary | undefined, next: SessionSummary): void {
    const watch = this.host.deps.plugins?.watch
    if (!watch?.wantsChanges()) return
    const before = prev ?? this.before.get(next.id)
    this.before.delete(next.id)
    // One not in the index yet is told of first as it enters it.
    const record = this.host.records.get(next.id)
    if (before && record && this.shown(record)) watch.changed(before, next)
  }

  /** The thread took a patch: what it adds to a reply or a tool's output goes to who reads along. */
  patched(live: Live, patch: Patch): void {
    const watch = this.host.deps.plugins?.watch
    if (!watch?.wants('session.output') || live.replaying) return
    if (!this.host.records.has(live.id) || !this.shown(live.record)) return
    watch.output({ id: live.id, origin: live.record.origin }, patch, live.thread)
  }

  /** The session was deleted. */
  removed(sessionId: string): void {
    this.before.delete(sessionId)
    this.host.deps.plugins?.watch?.removed(sessionId)
  }
}
