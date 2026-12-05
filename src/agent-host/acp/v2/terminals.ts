// Agent-owned display terminal state for ACP v2.
//
// In v2, terminals are display-only streams owned by the agent: `terminal_update` delivers patch
// metadata, authoritative output snapshots and exit status, while `terminal_output_chunk` appends
// independently base64-encoded bytes. Chunk boundaries may split UTF-8 code points, so each
// terminal keeps a streaming `TextDecoder`.

import type * as acp from '@agentclientprotocol/sdk/experimental/v2/unstable'
import type { TaskLogResult } from '@shared/agent-host'
import { sliceTextAsTaskLog, type TaskLogReadOptions } from '../agy-task-log'

/** Maximum decoded text retained per terminal so long-running commands stay bounded in memory. */
const TERMINAL_TEXT_LIMIT = 256 * 1024
/** Tail limit for `AgentConnection.taskOutput` (8 KiB). */
export const TASK_OUTPUT_BYTES = 8 * 1024

export interface V2TerminalState {
  readonly terminalId: string
  command: string | null
  cwd: string | null
  size: { cols: number; rows: number } | null
  exitStatus: { exitCode: number | null; signal: string | null } | null
  canCancel: boolean
  startedAt: number
  endedAt: number | null
  /** Decoded output text accumulated since the latest snapshot. */
  text: string
  /** True when earlier text was trimmed to stay under `TERMINAL_TEXT_LIMIT`. */
  truncated: boolean
  /** Tool call IDs referencing this terminal through a `terminal` ToolCallContent item. */
  readonly toolCallIds: Set<string>
  meta: Record<string, unknown> | null
  decoder: InstanceType<typeof TextDecoder>
}

/**
 * Applies ACP v2 key-level `_meta` patch semantics: omitted leaves stored metadata unchanged,
 * `null` clears it, `null` keys remove entries, and other values replace keys whole.
 */
export function patchMeta(
  current: Record<string, unknown> | null,
  patch: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (patch === undefined) return current
  if (patch === null) return null
  const next: Record<string, unknown> = current ? { ...current } : {}
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key]
    else next[key] = value
  }
  return Object.keys(next).length > 0 ? next : null
}

const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const ANSI_OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'g')
const ANSI_CSI = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'g')
const ANSI_SINGLE = new RegExp(`${ESC}[@-Z\\\\-_]`, 'g')

/** Strips ANSI CSI/OSC escape sequences and normalizes CRLF for sanitized transcript display. */
export function sanitizeTerminalText(raw: string): string {
  // Strip OSC (e.g. window title) and CSI (color/cursor) sequences, then normalize line endings.
  return raw
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_SINGLE, '')
    .replace(/\r\n?/g, '\n')
}

function decodeBase64(data: string): Uint8Array {
  return Uint8Array.from(Buffer.from(data, 'base64'))
}

export interface TerminalUpdateResult {
  state: V2TerminalState
  /** True when the authoritative output snapshot replaced existing text. */
  outputReplaced: boolean
}

export interface TerminalChunkResult {
  state: V2TerminalState
  /** Newly decoded, sanitized text appended by this chunk. */
  appended: string
}

/** Tracks ACP v2 agent-owned display terminals per session. */
export class V2TerminalTracker {
  private readonly sessions = new Map<string, Map<string, V2TerminalState>>()

  private sessionMap(sessionId: string): Map<string, V2TerminalState> {
    let map = this.sessions.get(sessionId)
    if (!map) {
      map = new Map()
      this.sessions.set(sessionId, map)
    }
    return map
  }

  private ensure(sessionId: string, terminalId: string, now: number): V2TerminalState {
    const map = this.sessionMap(sessionId)
    let state = map.get(terminalId)
    if (!state) {
      state = {
        terminalId,
        command: null,
        cwd: null,
        size: null,
        exitStatus: null,
        canCancel: false,
        startedAt: now,
        endedAt: null,
        text: '',
        truncated: false,
        toolCallIds: new Set(),
        meta: null,
        decoder: new TextDecoder('utf-8', { fatal: false }),
      }
      map.set(terminalId, state)
    }
    return state
  }

  get(sessionId: string, terminalId: string): V2TerminalState | undefined {
    return this.sessions.get(sessionId)?.get(terminalId)
  }

  /** Associates a tool call with a terminal so output updates can mirror to its entry. */
  linkToolCall(
    sessionId: string,
    terminalId: string,
    toolCallId: string,
    now: number,
  ): V2TerminalState {
    const state = this.ensure(sessionId, terminalId, now)
    state.toolCallIds.add(toolCallId)
    return state
  }

  /** Applies a `terminal_update` upsert with three-state patch semantics. */
  applyUpdate(sessionId: string, update: acp.TerminalUpdate, now: number): TerminalUpdateResult {
    const state = this.ensure(sessionId, update.terminalId, now)
    if (update.command !== undefined) state.command = update.command
    if (update.cwd !== undefined) state.cwd = update.cwd
    if (update.size !== undefined) {
      state.size = update.size ? { cols: update.size.cols, rows: update.size.rows } : null
    }
    if (update.exitStatus !== undefined) {
      if (update.exitStatus === null) {
        state.exitStatus = null
        state.endedAt = null
      } else {
        state.exitStatus = {
          exitCode: update.exitStatus.exitCode ?? null,
          signal: update.exitStatus.signal ?? null,
        }
        state.endedAt ??= now
      }
    }
    if (update.capabilities !== undefined) {
      state.canCancel = update.capabilities?.cancel != null
    }
    state.meta = patchMeta(state.meta, update._meta)

    let outputReplaced = false
    if (update.output !== undefined) {
      outputReplaced = true
      state.decoder = new TextDecoder('utf-8', { fatal: false })
      if (update.output === null) {
        state.text = ''
        state.truncated = false
      } else {
        const bytes = decodeBase64(update.output.data)
        const decoded = sanitizeTerminalText(state.decoder.decode(bytes, { stream: true }))
        this.setText(state, decoded)
      }
    }
    return { state, outputReplaced }
  }

  /** Decodes and appends an independent base64 `terminal_output_chunk`. */
  applyChunk(sessionId: string, chunk: acp.TerminalOutputChunk, now: number): TerminalChunkResult {
    const state = this.ensure(sessionId, chunk.terminalId, now)
    const bytes = decodeBase64(chunk.data)
    const appended = sanitizeTerminalText(state.decoder.decode(bytes, { stream: true }))
    if (appended !== '') {
      this.setText(state, state.text + appended)
    }
    return { state, appended }
  }

  /** Reads the trailing output (at most `TASK_OUTPUT_BYTES`) for a background terminal task. */
  readTail(sessionId: string, terminalId: string): { output: string; truncated: boolean } | null {
    const state = this.get(sessionId, terminalId)
    if (!state) return null
    const buf = Buffer.from(state.text, 'utf8')
    if (buf.length <= TASK_OUTPUT_BYTES) {
      return { output: state.text, truncated: state.truncated }
    }
    const tail = buf.subarray(buf.length - TASK_OUTPUT_BYTES).toString('utf8')
    return { output: tail, truncated: true }
  }

  /** 按字节偏移分段读取 ACP v2 终端缓冲区的完整运行日志。 */
  readLogSlice(
    sessionId: string,
    terminalId: string,
    options?: TaskLogReadOptions,
  ): TaskLogResult | null {
    const state = this.get(sessionId, terminalId)
    if (!state) return null
    return sliceTextAsTaskLog(state.text, options, { truncatedPrefix: state.truncated })
  }

  /** Renders the current terminal state as a markdown fenced code block for tool cards. */
  formatMarkdown(state: V2TerminalState): string {
    const body = state.text.replace(/\n$/, '')
    if (body === '') return ''
    return `\`\`\`\n${body}\n\`\`\``
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  clearAll(): void {
    this.sessions.clear()
  }

  private setText(state: V2TerminalState, text: string): void {
    if (text.length > TERMINAL_TEXT_LIMIT) {
      state.text = text.slice(text.length - TERMINAL_TEXT_LIMIT)
      state.truncated = true
    } else {
      state.text = text
    }
  }
}
