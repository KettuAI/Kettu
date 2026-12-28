// The notch island's protocol: JSON Lines over the helper's standard input and output, main the
// only other end. Main sends the view it built and every word the helper shows; the helper sends
// back only what the user did, which main checks against what it sent before acting on it.

import type { LimitLevel } from '@shared/plan-limits'
import type { IslandDisplay, IslandStyle, ReduceMotion } from '@shared/settings'
import type { ToolKind } from '@shared/thread'

/** Raised whenever either side's messages change in a way the other must know. */
export const ISLAND_PROTOCOL = 4

/**
 * What a helper may say in its `ready` that it can do.
 * - `wholeText`: draws a request's whole text however long, and takes an answer that allows it only
 *   once all of the text was on screen.
 * - `display`: supports `display` preference updates and `windowDisplay` focus hints.
 */
export const WHOLE_TEXT_FEATURE = 'wholeText'
export const DISPLAY_FEATURE = 'display'

/** The longest line either side sends, in bytes of UTF-8, the newline excluded. */
export const MAX_LINE_BYTES = 1024 * 1024

/** The host a row's session runs on; null in a row for this computer. */
export interface IslandHost {
  id: string
  name: string
  offline: boolean
}

export type IslandStatus =
  'running' | 'waiting' | 'unread' | 'failed' | 'idle' | 'limited' | 'starting' | 'sign_in'

/** The menu bar panel's group a row is listed under; idle rows fold into one line. */
export type IslandGroup = 'needs_you' | 'running' | 'finished' | 'idle'

/** The nine dots' pattern for what a running turn does now, as the thread acts it out. */
export type IslandPhase =
  'think' | 'execute' | 'read' | 'search' | 'edit' | 'write' | 'fetch' | 'compact'

/** One session's row, as the island lists it. */
export interface IslandRow {
  /** What the helper names the row by when it is opened. */
  key: string
  sessionId: string
  host: IslandHost | null
  /** The session or the task it belongs to, by its title; null while that is not known. */
  parent: { kind: 'session' | 'task'; title: string | null } | null
  title: string
  project: string
  agent: { id: string; name: string; harness: string; color: string | null }
  model: string | null
  group: IslandGroup
  /** `running` turns into stuck once `toolSince` is older than the hello's `stuckAfterMs`. */
  status: IslandStatus
  /** When it entered its status, as far as Kettu knows; null when it does not. */
  since: number | null
  /** What it does or waits for, in one line. */
  line: string
  /** When the tool call it runs started; null while it runs none. */
  toolSince: number | null
  toolKind: ToolKind | null
  turnStartedAt: number | null
  /** Its plan: the steps done, all of them and the step it is on, from 1, as the plan chip says. */
  plan: { done: number; total: number; step: number; current: string | null } | null
  /** Its sub-agents running, and the line that says so; null for none. */
  subagents: { running: number; text: string } | null
  /** The used-up window that holds it back, and when that resets. */
  limit: { label: string; resetsAt: number | null } | null
  /** What its running turn does now; null between turns. */
  phase: IslandPhase | null
  /**
   * Its prompt cache once its turn ended: when it expires, how long before that the island marks
   * it as ending, and whether the lifetime is the provider's documented minimum. Null while a turn
   * runs, which keeps it warm, and when nothing says how long it lasts.
   */
  cache: { expiresAt: number; endingMs: number; estimate: boolean } | null
}

export type IslandRequestKind =
  'permission' | 'question' | 'plan' | 'origin' | 'app' | 'decision' | 'kettu'

export type IslandOptionStyle = 'deny' | 'allow_once' | 'allow_always' | 'normal' | 'recommended'

/** What waits for the user's answer; the kinds the island cannot answer carry no options. */
export interface IslandRequest {
  key: string
  /** The row of its session; null for a task's. */
  row: string | null
  /** The task that waits, by its title and the step's name; null for a session's request. */
  task: { title: string; step: string | null } | null
  kind: IslandRequestKind
  title: string
  /** A few lines: the command, the changed files, the question or the plan's start. */
  lines: string[]
  /**
   * Set when `lines` is all of the request's text, for a helper with `wholeText`: what an answer
   * that allows it gives back as `seen` once the user had all of it on screen.
   */
  whole?: string
  /** Whether `lines` is code, as a command is. */
  code: boolean
  options: { id: string; label: string; style: IslandOptionStyle }[]
  askedAt: number | null
}

/** An agent's mark: its harness's, with an added agent's color dot. */
export interface IslandMark {
  harness: string
  color: string | null
}

export type IslandNoticeKind = 'app_update' | 'agent_update' | 'limit'

/** One line under the sessions about Kettu itself: its update, the agents' updates, a plan limit. */
export interface IslandNotice {
  key: string
  kind: IslandNoticeKind
  /** The agents' marks it leads with; empty for Kettu's own, which leads with the fox. */
  marks: IslandMark[]
  title: string
  /** Grey words after the title. */
  detail: string | null
  /** A plan limit window's ring: how full, whether used up, its tone level, and the words beside it. */
  meter: { percent: number; reached: boolean; text: string; level?: LimitLevel } | null
  /** Grey words at the end, such as when the window resets, or a subtle secondary pool hint. */
  trailing: string | null
  /** Optional tone for `trailing`; defaults to muted time text when omitted. */
  trailingTone?: 'muted' | 'warn'
  /** A button that acts in place, by its words; null when a click opens Kettu instead. */
  button: string | null
  /** The words that say a click opens Kettu. */
  link: string | null
}

export interface IslandSummary {
  running: number
  /** Sessions and tasks that wait for the user. */
  waiting: number
  failed: number
  /** The sessions used since midnight, which the resting island counts once no cache is warm. */
  today: number
}

export interface IslandView {
  rows: IslandRow[]
  requests: IslandRequest[]
  notices: IslandNotice[]
  summary: IslandSummary
}

export type ColorMode = 'light' | 'dark'

export type PopKind =
  | 'permission'
  | 'turn-ended'
  | 'error'
  | 'routine-ended'
  | 'routine-paused'
  | 'limit-near'
  | 'limit-reached'
  | 'limit-reset'
  | 'update'
  | 'update-manual'

export type AnswerResult =
  { result: 'answered' } | { result: 'elsewhere' } | { result: 'failed'; message: string }

export type MainToIsland =
  | {
      type: 'hello'
      protocol: number
      version: string
      locale: string
      strings: Record<string, string>
      colorMode: ColorMode
      /** Cutout style preference; omitted on older main processes (helper defaults to `'auto'`). */
      style?: IslandStyle
      /** Target display preference; omitted on older main processes (helper defaults to `follow`). */
      display?: IslandDisplay
      /** Reduced-motion preference; omitted on older main processes (helper defaults to `'system'`). */
      reduceMotion?: ReduceMotion
      stuckAfterMs: number
    }
  | ({ type: 'view'; seq: number } & IslandView)
  | {
      type: 'change'
      seq: number
      rows: IslandRow[]
      removedRows: string[]
      /** The rows' keys in the order to show them, when it changed. */
      order?: string[]
      requests: IslandRequest[]
      removedRequests: string[]
      requestOrder?: string[]
      /** Every notice, when any changed. */
      notices?: IslandNotice[]
      summary?: IslandSummary
    }
  | {
      type: 'pop'
      row: string | null
      kind: PopKind
      title: string
      body: string
      /** Says the state in place of the kind's own word; an older helper ignores it. */
      label?: string
      /** Whose mark leads a pop with no row; null or absent for Kettu's fox. */
      mark?: IslandMark | null
      /** A plan limit window's displayed percentage (used or left), for its ring. */
      percent?: number | null
      /** What a click on a pop with no row does, sent back as a notice. */
      action?: string | null
    }
  | ({ type: 'answered'; id: string } & AnswerResult)
  | { type: 'strings'; locale: string; strings: Record<string, string> }
  | { type: 'appearance'; colorMode: ColorMode; reduceMotion?: ReduceMotion }
  | { type: 'style'; style: IslandStyle }
  | { type: 'display'; display: IslandDisplay }
  | { type: 'windowDisplay'; displayId: number }
  | { type: 'quit' }

export type IslandToMain =
  | { type: 'ready'; protocol: number; version: string; features?: string[] }
  | { type: 'answer'; id: string; request: string; option: string; seen?: string }
  /** A row's session, or Kettu itself without one. */
  | { type: 'open'; row: string | null }
  /** What a request belongs to, to answer it in Kettu: its session or its task. */
  | { type: 'openRequest'; request: string }
  /** A notice or a pop's action: its button, or its row. */
  | { type: 'notice'; notice: string }
  | { type: 'newSession' }
  | { type: 'expanded' }
  | { type: 'collapsed' }
  | { type: 'resync' }

export const MAX_ID_CHARS = 2_048
const MAX_VERSION_CHARS = 64
const MAX_FEATURES = 32

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_CHARS
}

function idFailure(field: string, value: unknown): string {
  if (typeof value !== 'string') return `${field} is not a string`
  if (value.length === 0) return `${field} is empty`
  return `${field} length ${value.length} exceeds ${MAX_ID_CHARS}`
}

export type ParseIslandLineResult =
  { ok: true; message: IslandToMain } | { ok: false; reason: string; answerId?: string }

/**
 * Parses one line from the helper with a human-readable rejection reason and, when an invalid
 * `answer` carries a usable `id`, surfaces that id so the bridge can release the helper's pending
 * state instead of leaving buttons locked forever.
 */
export function parseIslandLineResult(line: string): ParseIslandLineResult {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return { ok: false, reason: 'invalid JSON' }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'message is not an object' }
  }
  const message = value as Record<string, unknown>
  switch (message.type) {
    case 'ready': {
      const { protocol, version } = message
      if (typeof protocol !== 'number' || !Number.isSafeInteger(protocol)) {
        return { ok: false, reason: 'ready.protocol must be a safe integer' }
      }
      if (typeof version !== 'string' || version.length > MAX_VERSION_CHARS) {
        return {
          ok: false,
          reason: `ready.version must be a string up to ${MAX_VERSION_CHARS} chars`,
        }
      }
      const { features } = message
      // Nothing that is not a list of names says that the helper can do more.
      const named =
        Array.isArray(features) && features.length <= MAX_FEATURES && features.every(isId)
      return {
        ok: true,
        message: { type: 'ready', protocol, version, ...(named ? { features } : {}) },
      }
    }
    case 'answer': {
      const { id, request, option, seen } = message
      const answerId = isId(id) ? id : undefined
      if (!isId(id)) {
        return { ok: false, reason: `answer.${idFailure('id', id)}` }
      }
      if (!isId(request)) {
        return { ok: false, reason: `answer.${idFailure('request', request)}`, answerId }
      }
      if (!isId(option)) {
        return { ok: false, reason: `answer.${idFailure('option', option)}`, answerId }
      }
      return {
        ok: true,
        message: { type: 'answer', id, request, option, ...(isId(seen) ? { seen } : {}) },
      }
    }
    case 'open': {
      const { row } = message
      if (row !== null && row !== undefined && !isId(row)) {
        return { ok: false, reason: `open.${idFailure('row', row)}` }
      }
      return { ok: true, message: { type: 'open', row: row ?? null } }
    }
    case 'openRequest': {
      const { request } = message
      if (!isId(request)) {
        return { ok: false, reason: `openRequest.${idFailure('request', request)}` }
      }
      return { ok: true, message: { type: 'openRequest', request } }
    }
    case 'notice': {
      const { notice } = message
      if (!isId(notice)) {
        return { ok: false, reason: `notice.${idFailure('notice', notice)}` }
      }
      return { ok: true, message: { type: 'notice', notice } }
    }
    case 'newSession':
      return { ok: true, message: { type: 'newSession' } }
    case 'expanded':
      return { ok: true, message: { type: 'expanded' } }
    case 'collapsed':
      return { ok: true, message: { type: 'collapsed' } }
    case 'resync':
      return { ok: true, message: { type: 'resync' } }
    default:
      return {
        ok: false,
        reason:
          typeof message.type === 'string'
            ? `unknown message type "${message.type.slice(0, 32)}"`
            : 'missing or invalid message type',
      }
  }
}

/**
 * One line from the helper as a message, or null for one main does not take: not JSON, not an
 * object, an unknown type, or a field of the wrong kind or size. Whether a request or a row it
 * names exists is the bridge's to check.
 */
export function parseIslandLine(line: string): IslandToMain | null {
  const parsed = parseIslandLineResult(line)
  return parsed.ok ? parsed.message : null
}

/** A message as the line main writes, newline included; null when it would be too long. */
export function islandLine(message: MainToIsland): string | null {
  const json = JSON.stringify(message)
  // UTF-8 takes at most 3 bytes per UTF-16 unit, so most lines need no exact count.
  if (json.length * 3 > MAX_LINE_BYTES && new TextEncoder().encode(json).length > MAX_LINE_BYTES) {
    return null
  }
  return `${json}\n`
}

/**
 * Splits the helper's output into lines. A line longer than `MAX_LINE_BYTES` is dropped whole,
 * up to its newline, and reported once, so a helper that never ends a line cannot fill memory.
 */
export class LineReader {
  private parts: Uint8Array[] = []
  private size = 0
  private dropping = false
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })

  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onBad: (reason: 'too_long' | 'not_utf8') => void,
  ) {}

  push(chunk: Uint8Array): void {
    let start = 0
    for (;;) {
      const end = chunk.indexOf(0x0a, start)
      if (end === -1) {
        this.keep(chunk.subarray(start))
        return
      }
      this.keep(chunk.subarray(start, end))
      this.finish()
      start = end + 1
    }
  }

  private keep(bytes: Uint8Array): void {
    if (this.dropping || bytes.length === 0) return
    this.size += bytes.length
    if (this.size > MAX_LINE_BYTES) {
      this.parts = []
      this.size = 0
      this.dropping = true
      this.onBad('too_long')
      return
    }
    this.parts.push(bytes.slice())
  }

  private finish(): void {
    if (this.dropping) {
      this.dropping = false
      return
    }
    const bytes = new Uint8Array(this.size)
    let at = 0
    for (const part of this.parts) {
      bytes.set(part, at)
      at += part.length
    }
    this.parts = []
    this.size = 0
    let line: string
    try {
      line = this.decoder.decode(bytes)
    } catch {
      this.onBad('not_utf8')
      return
    }
    if (line.trim()) this.onLine(line.endsWith('\r') ? line.slice(0, -1) : line)
  }
}
