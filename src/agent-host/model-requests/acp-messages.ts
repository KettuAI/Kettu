// The JSON-RPC messages Kettu exchanged with each ACP session since the host started, for the
// Requests pane. ACP reports turns rather than the agent's requests to its model, and no record
// of the session outside the agent, so these stay in memory, bounded, and are never written out.

import {
  foldLongStrings,
  utf8Length,
  type ModelRequest,
  type RequestAction,
  type RequestActionKind,
  type RequestPart,
  type RequestTokens,
  type RequestTurn,
} from '@shared/model-requests'
import type { AgentId } from '@shared/thread'
import { cachedInInput, GOOSE_SESSION_UPDATE, gooseCallUsage } from '../acp/mapper'
import { t } from '../i18n'
import { arr, emptyTokens, num, obj, preview, str, summarizeActions } from './claude-transcript'
import { foldAll, type ModelRequestsReader } from './reader'

/** 单会话保留的最近消息上限（超出按最旧淘汰）。 */
export const SESSION_MESSAGES = 2_000
/** 单会话内存预算收敛至 2 MiB（最多保留 20 会话，总计不超过 40 MiB，避免原 400 MiB 常驻压力）。 */
export const SESSION_BYTES = 2 << 20
export const SESSIONS = 20
/** How many more sessions are kept in mind without their messages. */
const PARKED = 200
/** A message longer than this is kept with its long strings folded. */
const MESSAGE_CHARS = 256 * 1024

type Rec = Record<string, unknown>

/** What stays known of a turn after the messages it began with were dropped. */
interface TurnStart {
  /** The message that started it. */
  seq: number
  at: number
  prompt: string
  rpcId: string | null
  /** How many of its messages were dropped. */
  dropped: number
}

export interface StoredMessage {
  seq: number
  at: number
  direction: 'in' | 'out'
  method: string | null
  /** The turn it belongs to; null between turns. */
  turn: TurnStart | null
  /** Whether it ends that turn. */
  ends: boolean
  /** 原始 JSON 文本，按需惰性序列化。 */
  readonly text: string
}

/** 轻量估算 JSON 体积，采用零数组分配遍历避免流式热路径产生 GC 压力。 */
function estimateMessageBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4
  if (typeof value === 'string') return value.length + 2
  if (typeof value === 'number' || typeof value === 'boolean') return 8
  if (depth >= 6) return 64
  if (Array.isArray(value)) {
    let sum = 2
    const limit = Math.min(value.length, 64)
    for (let i = 0; i < limit; i++) sum += estimateMessageBytes(value[i], depth + 1) + 1
    if (value.length > limit) sum += (value.length - limit) * 32
    return sum
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>
    let sum = 2
    let count = 0
    for (const k in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, k)) continue
      sum += k.length + 4 + estimateMessageBytes(rec[k], depth + 1)
      if (++count >= 64) break
    }
    return sum
  }
  return 16
}

/** 将 `get text()` 置于原型链，确保 V8 走单态快速对象分配并延迟序列化。 */
class LazyStoredMessage implements StoredMessage {
  seq: number
  at: number
  direction: 'in' | 'out'
  method: string | null
  turn: TurnStart | null
  ends: boolean
  raw: Rec | null
  serialized: string | null
  estimatedBytes: number
  owner: SessionLog | null

  constructor(
    seq: number,
    at: number,
    direction: 'in' | 'out',
    method: string | null,
    turn: TurnStart | null,
    ends: boolean,
    raw: Rec | null,
    serialized: string | null,
    estimatedBytes: number,
    owner: SessionLog | null,
  ) {
    this.seq = seq
    this.at = at
    this.direction = direction
    this.method = method
    this.turn = turn
    this.ends = ends
    this.raw = raw
    this.serialized = serialized
    this.estimatedBytes = estimatedBytes
    this.owner = owner
  }

  get text(): string {
    if (this.serialized !== null) return this.serialized
    const raw = this.raw
    this.raw = null
    let text: string
    if (!raw) {
      text = '{}'
    } else {
      text = JSON.stringify(raw) ?? '{}'
      if (text.length > MESSAGE_CHARS) text = JSON.stringify(foldLongStrings(raw).value) ?? '{}'
    }
    this.serialized = text
    const nextBytes = text.length
    const owner = this.owner
    this.owner = null
    if (owner !== null) {
      owner.bytes += nextBytes - this.estimatedBytes
    }
    this.estimatedBytes = nextBytes
    return text
  }
}

interface SessionLog {
  /** Slots before `head` are cleared as messages leave, not when the array compacts. */
  messages: (LazyStoredMessage | undefined)[]
  /** 环形/头指针，避免超过上限时每次 Array.shift() 触发 O(N) 搬移。 */
  head: number
  bytes: number
  /** The turn going on. */
  turn: TurnStart | null
  /** Whether a whole turn was dropped. */
  lostTurn: boolean
}

/** Whether a message ends the turn whose prompt had the id `rpcId`. */
function endsTurn(m: Rec, direction: 'in' | 'out', rpcId: string | null): boolean {
  if (direction !== 'in') return false
  if (m.method === undefined) {
    if (rpcId === null || String(m.id) !== rpcId) return false
    // ACP v2 acknowledges insertion with `{ messageId }` and no `stopReason`; the turn ends
    // later on the idle `state_update`. Pre-insertion errors and v1 responses end immediately.
    const res = obj(m.result)
    return !(!m.error && res && str(res.messageId) !== null && str(res.stopReason) === null)
  }
  if (m.method !== 'session/update') return false
  const update = obj(obj(m.params)?.update)
  return str(update?.sessionUpdate) === 'state_update' && str(update?.state) === 'idle'
}

export class AcpMessages {
  private readonly sessions = new Map<string, SessionLog>()
  // A request's session by its id, until its response arrives from the other side.
  private readonly pending = new Map<string, string>()
  // What stays known of the sessions whose messages were dropped to keep to `SESSIONS`.
  private readonly parked = new Map<string, Pick<SessionLog, 'turn' | 'lostTurn'>>()
  private seq = 0

  constructor(private readonly now: () => number = Date.now) {}

  add(agentId: AgentId, direction: 'in' | 'out', message: unknown): void {
    const m = obj(message)
    if (!m) return
    const method = str(m.method)
    const id = m.id === undefined || m.id === null ? null : String(m.id)
    let sessionId = str(obj(m.params)?.sessionId)
    if (!method && id !== null) {
      // A response answers a request that went the other way.
      const key = `${agentId}\n${direction === 'in' ? 'out' : 'in'}\n${id}`
      sessionId = this.pending.get(key) ?? str(obj(m.result)?.sessionId)
      this.pending.delete(key)
    } else if (method && id !== null && sessionId) {
      this.pending.set(`${agentId}\n${direction}\n${id}`, sessionId)
      if (this.pending.size > 10_000) this.pending.delete(this.pending.keys().next().value!)
    }
    if (!sessionId) return
    const estimated = estimateMessageBytes(m)
    // 超大单条消息立刻折叠释放大字符串引用，普通流式 chunk 延迟到读取时再序列化。
    let raw: Rec | null = m
    let serialized: string | null = null
    let byteLen = estimated
    if (estimated > MESSAGE_CHARS) {
      let text = JSON.stringify(m) ?? '{}'
      if (text.length > MESSAGE_CHARS) text = JSON.stringify(foldLongStrings(m).value) ?? '{}'
      serialized = text
      raw = null
      byteLen = text.length
    }
    const key = `${agentId}\n${sessionId}`
    const log = this.sessions.get(key) ?? this.opened(key)
    this.sessions.delete(key)
    this.sessions.set(key, log)
    const seq = ++this.seq
    const at = this.now()
    if (direction === 'out' && method === 'session/prompt') {
      const prompt = preview(withoutKettu(textOf(obj(m.params)?.prompt)))
      log.turn = { seq, at, prompt, rpcId: id, dropped: 0 }
    }
    const { turn } = log
    const ends = turn !== null && turn.seq !== seq && endsTurn(m, direction, turn.rpcId)
    if (ends) log.turn = null
    const entry = new LazyStoredMessage(
      seq,
      at,
      direction,
      method,
      turn,
      ends,
      raw,
      serialized,
      byteLen,
      serialized === null ? log : null,
    )
    log.messages.push(entry)
    log.bytes += byteLen
    while (
      log.messages.length - log.head > SESSION_MESSAGES ||
      (log.bytes > SESSION_BYTES && log.messages.length - log.head > 1)
    ) {
      const dropped = log.messages[log.head]!
      log.messages[log.head++] = undefined
      if (dropped.turn) {
        dropped.turn.dropped++
        if (log.messages[log.head]?.turn !== dropped.turn) log.lostTurn = true
      }
      dropped.owner = null
      log.bytes -= dropped.estimatedBytes
    }
    if (log.head >= 256 && log.head * 2 >= log.messages.length) {
      log.messages = log.messages.slice(log.head)
      log.head = 0
    }
    while (this.sessions.size > SESSIONS) {
      const oldestKey = this.sessions.keys().next().value!
      const oldestLog = this.sessions.get(oldestKey)
      this.sessions.delete(oldestKey)
      if (oldestLog) {
        const { turn } = oldestLog
        let { lostTurn } = oldestLog
        for (const message of oldestLog.messages) {
          if (!message?.turn) continue
          if (message.turn === turn) turn.dropped++
          else lostTurn = true
        }
        this.parked.set(oldestKey, { turn, lostTurn })
        if (this.parked.size > PARKED) this.parked.delete(this.parked.keys().next().value!)
        for (let i = oldestLog.head; i < oldestLog.messages.length; i++) {
          const msg = oldestLog.messages[i]
          if (msg) msg.owner = null
        }
        oldestLog.messages.length = 0
        oldestLog.head = 0
        oldestLog.bytes = 0
      }
    }
  }

  private opened(key: string): SessionLog {
    const known = this.parked.get(key) ?? { turn: null, lostTurn: false }
    this.parked.delete(key)
    return { messages: [], head: 0, bytes: 0, ...known }
  }

  /** Whether whole turns of the session were dropped, so `of` holds only its latest. */
  lostTurn(agentId: AgentId, sessionId: string): boolean {
    return this.sessions.get(`${agentId}\n${sessionId}`)?.lostTurn ?? false
  }

  of(agentId: AgentId, sessionId: string): readonly StoredMessage[] {
    const log = this.sessions.get(`${agentId}\n${sessionId}`)
    if (!log) return []
    return (log.head === 0 ? log.messages : log.messages.slice(log.head)) as LazyStoredMessage[]
  }
}

const TOOL_KINDS: Record<string, RequestActionKind> = {
  read: 'read',
  edit: 'edit',
  delete: 'edit',
  move: 'edit',
  search: 'search',
  execute: 'run',
  think: 'thinking',
  fetch: 'web',
}

/** ACP's draft usage on a prompt's result, when the agent reports it. */
function acpTokens(usage: Rec | null): RequestTokens {
  if (!usage) return emptyTokens()
  const input = num(usage.inputTokens)
  const cacheRead = num(usage.cachedReadTokens)
  const cacheWrite = num(usage.cachedWriteTokens)
  const output = num(usage.outputTokens)
  const reasoning = num(usage.thoughtTokens)
  const held =
    input === null || output === null
      ? 0
      : cachedInInput({
          total: num(usage.totalTokens),
          input,
          output,
          thought: reasoning,
          cacheRead,
          cacheWrite,
        })
  return {
    input: input === null ? null : input - held,
    cacheRead,
    cacheWrite,
    cacheWrite1h: null,
    output,
    reasoning,
  }
}

function addTokens(sum: RequestTokens | null, t: RequestTokens): RequestTokens | null {
  if (t.input === null && t.output === null) return sum
  const add = (a: number | null, b: number | null) =>
    a === null && b === null ? null : (a ?? 0) + (b ?? 0)
  const base = sum ?? emptyTokens()
  return {
    input: add(base.input, t.input),
    cacheRead: add(base.cacheRead, t.cacheRead),
    cacheWrite: add(base.cacheWrite, t.cacheWrite),
    cacheWrite1h: null,
    output: add(base.output, t.output),
    reasoning: add(base.reasoning, t.reasoning),
  }
}

const textOf = (content: unknown): string =>
  arr(content)
    .map((block) => str(obj(block)?.text) ?? '')
    .join(' ')

/** The user's own words of a prompt, without what Kettu adds ahead of them in its own tags. */
export function withoutKettu(text: string): string {
  return text.replace(/<(kettu-[\w-]+)>[\s\S]*?<\/\1>/g, ' ').trim()
}

interface Group {
  part: RequestPart & { count: number }
  text: string
}

/** The messages of one side of a turn, one line per kind, with how many there were. */
function grouped(messages: StoredMessage[]): RequestPart[] {
  const groups = new Map<string, Group>()
  for (const message of messages) {
    let m: Rec
    try {
      m = JSON.parse(message.text) as Rec
    } catch {
      continue
    }
    const params = obj(m.params)
    const update = obj(params?.update)
    const kind = str(update?.sessionUpdate) ?? message.method ?? (m.error ? 'error' : 'result')
    let text = ''
    if (kind === 'session/prompt') text = textOf(params?.prompt)
    else if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk')
      text = str(obj(update?.content)?.text) ?? ''
    else if (kind === 'agent_message' || kind === 'agent_thought') text = textOf(update?.content)
    else if (kind === 'tool_call' || kind === 'tool_call_update') text = str(update?.title) ?? ''
    else if (kind === 'state_update') {
      const state = str(update?.state) ?? ''
      const reason = str(update?.stopReason)
      text = reason ? `${state} (${reason})` : state
    } else if (kind === 'result') {
      text = str(obj(m.result)?.stopReason) ?? (str(obj(m.result)?.messageId) ? 'accepted' : '')
    } else if (kind === 'error') text = str(obj(m.error)?.message) ?? ''
    const group = groups.get(kind) ?? {
      part: { kind: 'other', label: kind, preview: '', bytes: 0, count: 0 },
      text: '',
    }
    group.part.count += 1
    group.part.bytes = (group.part.bytes ?? 0) + utf8Length(message.text)
    // Streamed chunks join into one text; titles and the rest are listed.
    const joined = kind.endsWith('_chunk') ? '' : group.text && text ? ' · ' : ''
    if (group.text.length < 400) group.text += joined + text
    group.part.preview = preview(group.text)
    if (kind === 'error') group.part.error = true
    groups.set(kind, group)
  }
  return [...groups.values()].map((g) => g.part)
}

/**
 * A session's turns: each `session/prompt` Kettu sent, up to the v1 answer or v2 idle
 * `state_update`. One whose first messages were dropped is still given, with how many they were.
 */
export function acpTurns(messages: readonly StoredMessage[]): RequestTurn[] {
  const turns: RequestTurn[] = []
  type Open = { start: TurnStart; messages: StoredMessage[] }
  let current = null as Open | null
  const finish = (end: StoredMessage | null) => {
    if (!current) return
    const { start, messages: own } = current
    const turn: RequestTurn = {
      id: `turn-${start.seq}`,
      index: null,
      prompt: start.prompt,
      startedAt: start.at,
      requests: [],
    }
    const sent = own.filter((m) => m.direction === 'out')
    const received = own.filter((m) => m.direction === 'in')
    const seen: { kind: RequestActionKind; label: string; tool?: string }[] = []
    const seenToolCalls = new Set<string>()
    let result: Rec | null = null
    let idleUpdate: Rec | null = null
    let failed: string | null = null
    // The tokens of each model call, for an agent that reports them on a chunk of its own.
    let chunked: RequestTokens | null = null
    // goose's model calls, from its own notifications, each message once.
    let called: RequestTokens | null = null
    const calledIds = new Set<string>()
    for (const message of received) {
      let m: Rec
      try {
        m = JSON.parse(message.text) as Rec
      } catch {
        continue
      }
      const update = obj(obj(m.params)?.update)
      const kind = str(update?.sessionUpdate)
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        const toolCallId = str(update?.toolCallId)
        if (kind === 'tool_call' || (toolCallId !== null && !seenToolCalls.has(toolCallId))) {
          if (toolCallId !== null) seenToolCalls.add(toolCallId)
          const toolKind = str(update?.kind) ?? 'other'
          seen.push({
            kind: TOOL_KINDS[toolKind] ?? 'tool',
            label: str(update?.title) ?? toolKind,
            tool: str(update?.title) ?? toolKind,
          })
        }
      } else if (
        (kind === 'agent_thought_chunk' || kind === 'agent_thought') &&
        !seen.some((s) => s.kind === 'thinking')
      ) {
        seen.push({ kind: 'thinking', label: 'Thinking' })
      } else if (
        (kind === 'agent_message_chunk' || kind === 'agent_message') &&
        !seen.some((s) => s.kind === 'reply')
      ) {
        seen.push({ kind: 'reply', label: 'Reply' })
      }
      const usage =
        kind === 'agent_message_chunk' || kind === 'agent_message'
          ? obj(obj(update?._meta)?.usage)
          : null
      if (usage) chunked = addTokens(chunked, acpTokens(usage))
      const call = message.method === GOOSE_SESSION_UPDATE ? gooseCallUsage(m.params) : null
      if (call && (call.messageId === null || !calledIds.has(call.messageId))) {
        if (call.messageId !== null) calledIds.add(call.messageId)
        called = addTokens(called, acpTokens({ ...call.usage }))
      }
      if (message === end) {
        if (kind === 'state_update' && str(update?.state) === 'idle') {
          idleUpdate = update
          if (str(update?.stopReason) === 'error') {
            failed = str(obj(update?.error)?.message) ?? 'error'
          }
        } else {
          result = obj(m.result)
          failed = str(obj(m.error)?.message)
        }
      }
    }
    const actions: RequestAction[] = summarizeActions(seen)
    const first = own[0]!
    const last = own.at(-1)!
    const stop = str(idleUpdate?.stopReason) ?? str(result?.stopReason)
    const finalUsage = obj(idleUpdate?.usage) ?? obj(result?.usage)
    const request: ModelRequest = {
      id: turn.id,
      turnId: turn.id,
      sentAt: turn.startedAt,
      endedAt: end ? end.at : null,
      model: null,
      params: [],
      requestId: null,
      stop,
      // Calls added up fall short once the messages of some were dropped.
      tokens:
        start.dropped > 0
          ? acpTokens(called ? null : finalUsage)
          : (called ?? (finalUsage ? acpTokens(finalUsage) : (chunked ?? emptyTokens()))),
      actions,
      sent: grouped(sent),
      received: grouped(received),
      kept: null,
      added: null,
      status: failed ? 'failed' : end ? 'done' : 'running',
      error: failed,
      records: own.length,
      raw: `${first.seq}-${last.seq + 1}`,
      ...(start.dropped > 0 ? { dropped: start.dropped } : {}),
    }
    turn.requests.push(request)
    turns.push(turn)
    current = null
  }
  for (const message of messages) {
    const { turn: start } = message
    if (start !== current?.start) finish(null)
    if (!start) continue
    current ??= { start, messages: [] }
    current.messages.push(message)
    if (message.ends) finish(message)
  }
  finish(null)
  return turns
}

/** The Requests pane's reading of ACP sessions, from the messages kept in memory. */
export function acpModelRequests(store: AcpMessages): ModelRequestsReader {
  return {
    async page(target) {
      return {
        source: 'acp',
        turns: acpTurns(store.of(target.agentId, target.acpSessionId)),
        before: null,
        // Messages dropped to stay within the bounds take the turns they end with them.
        whole: true,
        ...(store.lostTurn(target.agentId, target.acpSessionId) ? { latest: true } : {}),
      }
    },
    async summary(target) {
      const turns = acpTurns(store.of(target.agentId, target.acpSessionId))
      const tokens = turns
        .map((t) => t.requests[0]!.tokens)
        .reduce<RequestTokens | null>(addTokens, null)
      return {
        source: 'acp',
        requests: turns.length,
        costUsd: null,
        tokens,
        system: null,
        turns: null,
      }
    },
    async raw(target, raw, full) {
      const match = /^(\d+)-(\d+)$/.exec(raw)
      if (!match) throw new Error('Not a turn of this session')
      const [from, to] = [Number(match[1]), Number(match[2])]
      const messages = store
        .of(target.agentId, target.acpSessionId)
        .filter((m) => m.seq >= from && m.seq < to)
      if (messages.length === 0) throw new Error(t('modelRequest.messagesGone'))
      return foldAll(
        messages.map((m) => JSON.parse(m.text) as unknown),
        full,
      )
    },
  }
}
