// The stored form of a session's thread: what is kept beside the entries, where turns start,
// and the content refs that large images are moved out of.

import type { SessionOutputs } from '@shared/agent-host'
import { collectDecisionBlobHashes } from '@shared/decision'
import { isSwarmMemberInfo, isSwarmSnapshot, type SwarmSnapshot } from '@shared/swarm'
import { parseSideChat, type StoredSideChat } from './side-chat'
import type { ContextBreakdown } from '@shared/context'
import type { LastRequest } from '@shared/model-requests'
import {
  SPEED_BASIS,
  type FirstTokenTotals,
  type OutputSpeed,
  type SpeedReading,
  type SpeedSample,
  type SpeedTotals,
} from '@shared/output-speed'
import type { TurnCacheStep, TurnCacheTotals } from '@shared/prompt-cache'
import {
  stripLegacyBotContextFromEntry,
  type AgentId,
  type ConfigOption,
  type SessionUsage,
  type SessionView,
  type SlashCommand,
  type SubagentInfo,
  type ThreadEntry,
} from '@shared/thread'

/** A page reaches back at least this many entries, then on to the start of their turn... */
export const PAGE_ENTRIES = 60
/** ...unless that turn is longer than this, which is then cut. */
export const PAGE_LIMIT = 500
/** Base64 media data longer than this is stored once per session as bytes of its own. */
export const INLINE_MEDIA_LIMIT = 32 * 1024
/** Content ref kinds whose large payloads are stored in the session's `blobs` table. */
export const CARRIED_MEDIA_KINDS: ReadonlySet<string> = new Set(['image', 'audio', 'video'])

/** How a read gives an image the store keeps apart: by its hash, or with its bytes. */
export type ImageMode = 'refs' | 'inline'

export interface ThreadHead {
  agentId: AgentId
  acpSessionId: string
}

/** The parts of a session's view that are shown before its agent connects. */
export type StoredSession = Pick<
  SessionView,
  'title' | 'config' | 'commands' | 'usage' | 'subagent'
> & {
  /** The last context breakdown read, so a closed session shows it without asking its agent. */
  context: ContextBreakdown | null
  /** The questions asked beside the session, never part of its conversation. */
  sideChat: StoredSideChat | null
  /** The latest output speed readings, preserved across session releases and restarts. */
  speed: OutputSpeed | null
  /** The latest completed main-thread request, preserved for cache hit rate and usage details. */
  lastRequest: LastRequest | null
  /** Cumulative prompt cache totals for the latest turn, preserved across restarts. */
  turnCache?: TurnCacheTotals | null
  /** 会话最新观测到的 Swarm 协同快照（仅存在时写入，保持历史旧会话完全兼容）。 */
  swarm?: SwarmSnapshot | null
}

export const EMPTY_SESSION: StoredSession = {
  title: null,
  config: [],
  commands: [],
  usage: null,
  subagent: null,
  context: null,
  sideChat: null,
  speed: null,
  lastRequest: null,
  turnCache: null,
}

export function storedSession(
  view: SessionView,
  fallbackLastRequest: LastRequest | null = null,
): StoredSession {
  const { title, config, commands, usage, subagent, sideChat } = view
  // Never persist an in-flight request (`output === null`); keep the previous completed one instead.
  const lastRequest =
    view.lastRequest === null || view.lastRequest === undefined
      ? null
      : view.lastRequest.output !== null
        ? view.lastRequest
        : fallbackLastRequest !== null && fallbackLastRequest.output !== null
          ? fallbackLastRequest
          : null
  return {
    title,
    // 挂起的切换仅在进程运行期有效，落盘时剥离以免重开会话出现残留提示。
    config: config.map((option) => {
      if (!option.pending) return option
      const copy = { ...option }
      delete copy.pending
      return copy
    }),
    commands,
    usage,
    subagent,
    context: view.context?.breakdown ?? null,
    sideChat:
      sideChat && (sideChat.entries.length > 0 || sideChat.answerAgent !== null)
        ? { answerAgent: sideChat.answerAgent, entries: sideChat.entries }
        : null,
    speed: view.speed ?? null,
    lastRequest,
    turnCache: view.turnCache ?? null,
    ...(view.swarm ? { swarm: view.swarm } : {}),
  }
}

/** Whether a `session.update` changes what is stored of the session. */
export function changesStored(changes: Partial<SessionView>): boolean {
  return (
    'title' in changes ||
    'config' in changes ||
    'commands' in changes ||
    'usage' in changes ||
    'subagent' in changes ||
    'swarm' in changes ||
    'sideChat' in changes ||
    'speed' in changes ||
    'turnCache' in changes ||
    // An in-flight request (`output === null`) is not persisted until it finishes.
    ('lastRequest' in changes && changes.lastRequest?.output !== null) ||
    // A read that starts or fails keeps the breakdown it had.
    ('context' in changes && !changes.context?.loading && !changes.context?.error)
  )
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isOption = (value: unknown): value is ConfigOption =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.name === 'string' &&
  (value.type === 'select' || value.type === 'boolean') &&
  (typeof value.value === 'string' || typeof value.value === 'boolean')

const isCommand = (value: unknown): value is SlashCommand =>
  isRecord(value) &&
  typeof value.name === 'string' &&
  typeof value.description === 'string' &&
  (value.kind === undefined || value.kind === 'command' || value.kind === 'skill')

const isBreakdown = (value: unknown): value is ContextBreakdown =>
  isRecord(value) &&
  (value.model === null || typeof value.model === 'string') &&
  typeof value.used === 'number' &&
  typeof value.size === 'number' &&
  typeof value.observedAt === 'number' &&
  Array.isArray(value.categories) &&
  value.categories.every(
    (c) => isRecord(c) && typeof c.name === 'string' && typeof c.tokens === 'number',
  ) &&
  Array.isArray(value.lists) &&
  value.lists.every(
    (l) =>
      isRecord(l) &&
      typeof l.name === 'string' &&
      Array.isArray(l.items) &&
      l.items.every(
        (i) => isRecord(i) && typeof i.name === 'string' && typeof i.tokens === 'string',
      ),
  )

const isFiniteNonNeg = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isFinitePos = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

const isNullableFiniteNonNeg = (value: unknown): value is number | null =>
  value === null || isFiniteNonNeg(value)

const isSpeedSample = (value: unknown): value is SpeedSample =>
  isRecord(value) &&
  isFinitePos(value.tokens) &&
  isFinitePos(value.ms) &&
  typeof value.approx === 'boolean' &&
  isNullableFiniteNonNeg(value.firstTokenMs) &&
  (value.streamedTokens === undefined || isFinitePos(value.streamedTokens))

const isSpeedReading = (value: unknown): value is SpeedReading =>
  isRecord(value) &&
  isFiniteNonNeg(value.rate) &&
  typeof value.approx === 'boolean' &&
  (value.tokens === undefined || isFiniteNonNeg(value.tokens))

const isSpeedTotals = (value: unknown): value is SpeedTotals =>
  isRecord(value) &&
  isFiniteNonNeg(value.tokens) &&
  isFinitePos(value.ms) &&
  isFinitePos(value.requests) &&
  Number.isSafeInteger(value.requests) &&
  isFiniteNonNeg(value.approx) &&
  Number.isSafeInteger(value.approx)

const isFirstTokenTotals = (value: unknown): value is FirstTokenTotals =>
  isRecord(value) &&
  isFiniteNonNeg(value.ms) &&
  isFinitePos(value.requests) &&
  Number.isSafeInteger(value.requests)

const isTurnSpeedTotals = (value: unknown): value is OutputSpeed['turn'] =>
  isRecord(value) &&
  (value.since === null || (typeof value.since === 'number' && Number.isFinite(value.since))) &&
  isSpeedTotals(value)

// Speed kept under an earlier meaning is dropped on load rather than shown beside new readings.
const isOutputSpeed = (value: unknown): value is OutputSpeed =>
  isRecord(value) &&
  value.basis === SPEED_BASIS &&
  isSpeedSample(value.last) &&
  Array.isArray(value.recent) &&
  value.recent.length > 0 &&
  value.recent.every(isSpeedReading) &&
  isTurnSpeedTotals(value.turn) &&
  isSpeedTotals(value.session) &&
  (value.firstToken === undefined || isFirstTokenTotals(value.firstToken))

const isCompletedLastRequest = (value: unknown): value is LastRequest =>
  isRecord(value) &&
  isFiniteNonNeg(value.at) &&
  isNullableFiniteNonNeg(value.input) &&
  isNullableFiniteNonNeg(value.cacheRead) &&
  isNullableFiniteNonNeg(value.cacheWrite) &&
  isFiniteNonNeg(value.output) &&
  isNullableFiniteNonNeg(value.ms)

const isTurnCacheStep = (value: unknown): value is TurnCacheStep =>
  isRecord(value) &&
  isFiniteNonNeg(value.at) &&
  isFiniteNonNeg(value.input) &&
  isFiniteNonNeg(value.cacheRead) &&
  isNullableFiniteNonNeg(value.cacheWrite)

const isTurnCacheTotals = (value: unknown): value is TurnCacheTotals =>
  isRecord(value) &&
  (value.since === null || (typeof value.since === 'number' && Number.isFinite(value.since))) &&
  isFiniteNonNeg(value.at) &&
  isFiniteNonNeg(value.input) &&
  isFiniteNonNeg(value.cacheRead) &&
  isNullableFiniteNonNeg(value.cacheWrite) &&
  isFinitePos(value.requests) &&
  Number.isSafeInteger(value.requests) &&
  (value.lastStep === undefined || isTurnCacheStep(value.lastStep))

export function parseStoredSession(value: unknown): StoredSession | null {
  if (
    !isRecord(value) ||
    !(value.title === null || typeof value.title === 'string') ||
    !Array.isArray(value.config) ||
    !value.config.every(isOption) ||
    !Array.isArray(value.commands) ||
    !value.commands.every(isCommand) ||
    !(value.usage === null || isRecord(value.usage)) ||
    !(value.subagent === null || isRecord(value.subagent))
  ) {
    return null
  }
  let subagent = value.subagent as SubagentInfo | null
  if (subagent && 'swarmMember' in subagent) {
    const rawMember = (subagent as { swarmMember?: unknown }).swarmMember
    if (rawMember !== undefined && rawMember !== null && !isSwarmMemberInfo(rawMember)) {
      const cleaned = { ...subagent }
      delete cleaned.swarmMember
      subagent = cleaned
    }
  }
  const swarm = isSwarmSnapshot(value.swarm) ? value.swarm : undefined
  return {
    title: value.title,
    config: value.config,
    commands: value.commands,
    usage: value.usage as SessionUsage | null,
    subagent,
    // Absent from sessions stored before it was kept; only a cache, so a damaged one is dropped.
    context: isBreakdown(value.context) ? value.context : null,
    // Absent from sessions stored before side questions; damaged entries are dropped one by one.
    sideChat: parseSideChat(value.sideChat),
    // Absent from sessions stored before metrics were kept; damaged or in-flight ones are dropped.
    speed: isOutputSpeed(value.speed) ? value.speed : null,
    lastRequest: isCompletedLastRequest(value.lastRequest) ? value.lastRequest : null,
    turnCache: isTurnCacheTotals(value.turnCache) ? value.turnCache : null,
    ...(swarm ? { swarm } : {}),
  }
}

export interface PositionedEntry {
  /** Arrival order in the thread, from 0; the cursor pages are read by. */
  pos: number
  entry: ThreadEntry
}

export interface ThreadWrite {
  head: ThreadHead
  /** Kept as it was when absent. */
  session?: StoredSession
  /** New and changed entries. A changed one must keep its position; a new one takes `pos`. */
  entries: PositionedEntry[]
  /** Drops everything stored for the session first, as after a replay from the agent. */
  replace?: boolean
  /** An edit from a message: the entries from this position on leave the thread first. */
  cut?: number
  /**
   * The entries an edit set aside, written whole; empty once they come back or go for good, when
   * the bytes only they named go too.
   */
  setAside?: PositionedEntry[]
  /** The bytes of attachments the entries name by hash: a sent image or pasted text. */
  blobs?: StoredBlob[]
  /** Extra session blob hashes kept across `replace` and `setAside` writes (e.g. inbox previews). */
  keepBlobs?: string[]
  /** Requests a passive WAL checkpoint right after commit so main DB stays synced before search indexing. */
  checkpoint?: boolean
  /** Refuses the write with `conflict` when a non-empty thread is already stored for this session. */
  expectEmpty?: boolean
}

/** When a thread last changed before a write, null without one, and after it. */
export interface WriteMarks {
  before: number | null
  after: number
}

export interface StoredBlob {
  hash: string
  mime: string
  data: Uint8Array
}

export interface ThreadPage {
  head: ThreadHead
  session: StoredSession
  entries: ThreadEntry[]
  /** The position of the first entry, or the bound the page was read below when it is empty. */
  from: number
  /** The cursor for the page before this one, or null when the page starts the thread. */
  older: number | null
  /** The latest plan when it lies before the page, for the plan in the top bar. */
  plan: Extract<ThreadEntry, { kind: 'plan' }> | null
  /** 标记本页条目已在 reader worker 内完成工具摘要裁剪，宿主线程可直接免重复遍历。 */
  digested?: true
}

export interface PageWindowOptions {
  from?: number
  entryId?: string
  alignTurn?: boolean
}

export interface ThreadPageWindow extends ThreadPage {
  /** The cursor for the next unloaded entry below the request's `before` bound, or null when reached. */
  newer: number | null
}

export interface StoredEntry {
  head: ThreadHead
  entry: ThreadEntry
}

export interface OutlineRow {
  pos: number
  entryId: string
  /** As `outlineText` reads it. */
  text: string
  title: string | null
  /** When the message was sent, if it was stored with a time. */
  at?: number
  /** True when steered into a running turn rather than starting a turn of its own. */
  steered?: true
}

export interface StoredOutline {
  head: ThreadHead
  session: StoredSession
  entries: OutlineRow[]
}

export interface StoredOutputs {
  head: ThreadHead
  outputs: SessionOutputs
}

export interface StoredThread {
  costCleared?: boolean
  head: ThreadHead
  session: StoredSession
  entries: PositionedEntry[]
  /** What an edit from a message set aside, until the next send. */
  setAside: PositionedEntry[]
}

/**
 * A thread read from where its recent turns start. Before that it holds only what is small: the
 * agent, thought and tool entries there stay in the store, known by id and position.
 */
export interface StoredWindow extends StoredThread {
  /** The position from which every entry is read; 0 when the whole thread is. */
  from: number
  /** The entries before `from` left out, as `[id, pos]`. */
  left: [string, number][]
}

/** Memory holds at least this many recent turns whole, besides PAGE_LIMIT entries. */
export const WINDOW_TURNS = 3
/** The kinds of entry a thread keeps out of memory before its recent turns. */
export const LEFT_KINDS: readonly ThreadEntry['kind'][] = ['agent', 'thought', 'tool']

/** Some of a session's turns, read without the rest of its thread. */
export interface StoredHistory {
  head: ThreadHead
  /** How many turns the session has. */
  total: number
  /** The number of the first turn read, counting from 1. */
  first: number
  /** The agent that had the session when the first turn read began; null for its first agent. */
  agentId: AgentId | null
  entries: PositionedEntry[]
}

/**
 * An entry as it stands with no agent attached to finish it: nothing streams, an unfinished tool
 * call or compaction was cut off, and a permission request has no one to answer it.
 */
/**
 * 将条目收敛为会话离线/恢复后的终态表示。
 * `waits` is the folder card the session still asks with, which outlives its time in memory.
 * 传入 `now` 时，已过期的未决 `bot_target_access` 卡片会按 `expired` 结算，其余未决卡片按 `ended` 结算。
 */
export function settled(entry: ThreadEntry, now?: number, waits?: string): ThreadEntry {
  switch (entry.kind) {
    case 'user': {
      const clean = stripLegacyBotContextFromEntry(entry)
      if (clean.quickReply?.pendingRead || clean.quickReply?.pendingReply) {
        return {
          ...clean,
          quickReply: clean.quickReply.text ? { text: clean.quickReply.text } : null,
        }
      }
      return clean
    }
    case 'agent':
    case 'thought':
      return entry.streaming ? { ...entry, streaming: false } : entry
    case 'compaction':
      return entry.status === 'in_progress' ? { ...entry, status: 'cancelled' } : entry
    case 'browser_origin':
    case 'device_access':
    case 'surface_access':
      // A request still waiting went unanswered: its page is gone with the session.
      return entry.decision === null ? { ...entry, decision: 'timeout' } : entry
    case 'computer_app':
      // A request still waiting went unanswered: the call that asked ended with the session.
      return entry.decision === null ? { ...entry, decision: 'timeout' } : entry
    case 'project_mcp':
      // One the host holds no question for went unanswered: the session's next start asks again.
      return entry.decision === null && entry.id !== waits
        ? { ...entry, decision: 'timeout' }
        : entry
    case 'project_hooks':
      // A card still waiting went unanswered: the session's next start asks again.
      return entry.decision === null ? { ...entry, decision: 'timeout' } : entry
    case 'computer_setup':
      // A setup still waiting went unfinished: the call that asked ended with the session.
      return entry.outcome === null ? { ...entry, outcome: 'timeout' } : entry
    case 'file_access':
      // A blocking file access request still waiting ended with the session.
      return entry.source === 'tool' && entry.outcome === null
        ? { ...entry, outcome: 'declined' }
        : entry
    case 'control_ask':
      // A step still waiting ended with the turn that asked for it.
      return entry.outcome === null ? { ...entry, outcome: 'ended' } : entry
    case 'market_publish':
      // A card still waiting ended with the turn that asked; one on its way never heard back.
      if (entry.outcome === null) return { ...entry, outcome: { kind: 'ended' } }
      return entry.outcome.kind === 'publishing' ||
        entry.outcome.kind === 'unlisting' ||
        entry.outcome.kind === 'deleting'
        ? { ...entry, outcome: { kind: 'interrupted' } }
        : entry
    case 'settings_change':
      // A card still waiting ended with the turn that asked, and changed nothing.
      return entry.outcome === null ? { ...entry, outcome: { kind: 'ended' } } : entry
    case 'routine_change':
    case 'mcp_change':
    case 'extension_change':
      // A card still waiting ended with the turn that asked, and did nothing.
      return entry.outcome === null ? { ...entry, outcome: { kind: 'ended' } } : entry
    case 'bot_change':
      // Unanswered Bot confirmation cards end with the turn without applying changes.
      return entry.outcome === null ? { ...entry, outcome: { kind: 'ended' } } : entry
    case 'bot_target_access':
      // 未决的 Bot 目标授权卡片在离线/重启恢复后结算为终态（已过超时窗口记 expired，否则记 ended）。
      return entry.outcome === null
        ? {
            ...entry,
            outcome: {
              decision: now !== undefined && now >= entry.expiresAt ? 'expired' : 'ended',
            },
          }
        : entry
    case 'bot_ssh_access':
      return entry.outcome === null ? { ...entry, outcome: { decision: 'ended' } } : entry
    case 'bot_work_request':
      return entry.permission === null
        ? entry
        : { ...entry, permission: null, permissionResult: 'withdrawn' as const }
    case 'genui':
      // Blocking GenUI cards waiting on a turn dismiss on disconnect; passive cards stay active.
      return entry.status === 'waiting' ? { ...entry, status: 'dismissed' } : entry
    case 'decision':
      // Only a blocking decision bound to a running turn expires on disconnect; non-blocking cards
      // stay waiting across idle releases and restarts until answered or withdrawn.
      return entry.status === 'waiting' && entry.blocking
        ? { ...entry, status: 'expired' as const, blocking: false }
        : entry
    case 'ssh_access':
      return entry.outcome === null ? { ...entry, outcome: { kind: 'ended' } } : entry
    case 'ssh_exec':
      return entry.outcome === null
        ? { ...entry, phase: 'settled', outcome: { kind: 'ended' } }
        : entry
    case 'tool': {
      const open = entry.status === 'pending' || entry.status === 'in_progress'
      const drawing = entry.drawing?.state === 'drawing' ? entry.drawing : null
      if (!open && entry.permission === null && !drawing) return entry
      return {
        ...entry,
        ...(drawing ? { drawing: { ...drawing, state: 'left' as const } } : {}),
        ...(open ? { status: 'cancelled' as const } : {}),
        ...(entry.permission ? { permission: null, permissionResult: 'withdrawn' as const } : {}),
        ...(entry.permission && (entry.permission.questions || entry.question !== undefined)
          ? { questionEnd: 'interrupted' as const }
          : {}),
      }
    }
    default:
      return entry
  }
}

/**
 * Tool entries stored with the artifact link of #156 become the tool entry without it and, for a
 * write, an artifact entry right after it; null when there is none.
 */
export function splitLinks(entries: readonly ThreadEntry[]): ThreadEntry[] | null {
  let out: ThreadEntry[] | null = null
  entries.forEach((entry, i) => {
    const link = entry.kind === 'tool' ? (entry as { artifact?: unknown }).artifact : undefined
    if (link === undefined) {
      out?.push(entry)
      return
    }
    out ??= entries.slice(0, i)
    const tool = { ...entry }
    delete (tool as { artifact?: unknown }).artifact
    out.push(tool)
    if (isRecord(link) && typeof link.id === 'string' && typeof link.title === 'string') {
      const { action, version } = link
      if (
        action === 'create' ||
        action === 'update' ||
        action === 'restore' ||
        action === 'delete'
      ) {
        out.push({
          kind: 'artifact',
          id: `a:${entry.id}`,
          artifactId: link.id,
          title: link.title,
          action,
          version: typeof version === 'number' && action !== 'delete' ? version : null,
          writes: 1,
          after: entry.id,
        })
      }
    }
  })
  return out
}

/** Whether `entry` starts a turn: a prompt of its own, or whatever follows the end of one. */
export function opensTurn(entry: ThreadEntry, previous: { kind: string } | null): boolean {
  if (entry.kind === 'user') return entry.steered !== true
  return previous?.kind === 'turn_end'
}

/**
 * The turn of an entry at `pos`, named by the position of the entry that opened it, so a page
 * that starts at a turn is one range of positions. `previous` is the entry stored just before.
 */
export function turnOf(
  entry: ThreadEntry,
  pos: number,
  previous: { kind: string; turn: number } | null,
): number {
  return previous === null || opensTurn(entry, previous) ? pos : previous.turn
}

/**
 * The index the page ending before index `end` of a thread in memory starts at, by the rules the
 * database pages by: back at least PAGE_ENTRIES entries to the start of their turn, at most
 * PAGE_LIMIT entries in all.
 */
export function pageStart(
  order: readonly string[],
  byId: Readonly<Record<string, ThreadEntry>>,
  end: number,
): number {
  let start = Math.max(0, end - PAGE_ENTRIES)
  while (start > 0 && !opensTurn(byId[order[start]!]!, byId[order[start - 1]!]!)) start--
  return Math.max(start, end - PAGE_LIMIT)
}

type Json = Record<string, unknown>

function mapList(list: unknown, map: (item: Json) => Json): unknown {
  if (!Array.isArray(list)) return list
  let changed = false
  const out = list.map((item: unknown) => {
    if (!isRecord(item)) return item
    const next = map(item)
    if (next !== item) changed = true
    return next
  })
  return changed ? out : list
}

const mapContent = (map: (ref: Json) => Json) => (item: Json) => {
  if (item.type !== 'ref' || !isRecord(item.ref)) return item
  const ref = map(item.ref)
  return ref === item.ref ? item : { ...item, ref }
}

/**
 * The hashes of the bytes the entries name in the thread store: their sent attachments', and the
 * images, sounds and clips they hold as references.
 */
export function storedBlobs(entries: readonly ThreadEntry[]): Set<string> {
  const hashes = new Set<string>()
  for (const entry of entries) {
    if (entry.kind === 'decision') {
      for (const hash of collectDecisionBlobHashes(entry)) hashes.add(hash)
      continue
    }
    const content =
      entry.kind === 'user' || entry.kind === 'session_message' ? entry.content : undefined
    for (const item of content ?? []) {
      if (item.type === 'ref' && item.ref.kind === 'attachment' && item.ref.attachment.blob) {
        hashes.add(item.ref.attachment.blob)
      }
    }
  }
  for (const hash of mediaBlobs(entries)) hashes.add(hash)
  return hashes
}

/** The hashes of the images, sounds and clips the entries hold as references to the thread store. */
export function mediaBlobs(entries: readonly ThreadEntry[]): Set<string> {
  const hashes = new Set<string>()
  for (const entry of entries) {
    mapRefs(entry as unknown as Json, (ref) => {
      if (
        CARRIED_MEDIA_KINDS.has(String(ref.kind)) &&
        typeof ref.blob === 'string' &&
        ref.blob !== ''
      ) {
        hashes.add(ref.blob)
      }
      return ref
    })
  }
  return hashes
}

/** The hashes of the images the entries hold as references to the thread store. */
export function imageBlobs(entries: readonly ThreadEntry[]): Set<string> {
  const hashes = new Set<string>()
  for (const entry of entries) {
    mapRefs(entry as unknown as Json, (ref) => {
      if (ref.kind === 'image' && typeof ref.blob === 'string') hashes.add(ref.blob)
      return ref
    })
  }
  return hashes
}

/**
 * The entry with the bytes of each image it holds as a reference, as base64 by hash, for a client
 * that reads only bytes; an image whose bytes are gone becomes one that cannot show.
 */
export function withImageBytes(
  entry: ThreadEntry,
  bytes: ReadonlyMap<string, string | null>,
): ThreadEntry {
  return mapRefs(entry as unknown as Json, (ref) => {
    if (ref.kind !== 'image' || typeof ref.blob !== 'string') return ref
    const data = bytes.get(ref.blob)
    return data
      ? { kind: 'image', mimeType: ref.mimeType, data }
      : { kind: 'unsupported', label: String(ref.mimeType) }
  }) as unknown as ThreadEntry
}

/**
 * Passes every content ref of an entry through `map`: the content of prompts, session messages
 * and tool calls, and an agent message's attachments. Parts `map` leaves alone are shared.
 */
export function mapRefs(entry: Json, map: (ref: Json) => Json): Json {
  if (entry.kind === 'decision') {
    const list = mapList(entry.fallbackImages, (item) => {
      if (!isRecord(item.image)) return item
      const next = map(item.image)
      return next === item.image ? item : { ...item, image: next }
    })
    return list === entry.fallbackImages ? entry : { ...entry, fallbackImages: list }
  }
  const key =
    entry.kind === 'agent'
      ? 'attachments'
      : entry.kind === 'user' || entry.kind === 'session_message' || entry.kind === 'tool'
        ? 'content'
        : null
  if (key === null) return entry
  const list =
    key === 'attachments' ? mapList(entry[key], map) : mapList(entry[key], mapContent(map))
  return list === entry[key] ? entry : { ...entry, [key]: list }
}
