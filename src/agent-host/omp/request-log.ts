// The model requests OMP writes to a session's own `.jsonl`: each assistant message with its
// tokens, its wait for the first token and how long the request took. Over ACP, OMP reports only
// a turn's total, which cannot time a turn that ran tools.

import { open } from 'node:fs/promises'
import type { Platform } from '@shared/platform'
import { timeRequest } from '@shared/output-speed'
import type { LoggedRequest, RequestLog } from '../acp/acp-metrics'
import { getEnv, type Env } from '../find-command'
import { findOmpSessionFile } from './session-restore'

/** The most one read takes in; of more, only the end counts. */
const READ_LIMIT = 8 * 1024 * 1024
const NEWLINE = 0x0a

interface Cursor {
  file: string
  /** The file's identity, which changes when OMP writes it anew. */
  ino: number
  /** The end of the last whole line read. */
  offset: number
  /** The turn being read and the entries taken in it, in case the file is written anew. */
  since: number
  seen: Set<string>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

/** A completed request from one line of the file, or null for anything else. */
function parseRequest(line: string): (LoggedRequest & { id: string; endedAt: number }) | null {
  if (!line.includes('"assistant"')) return null
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(entry) || entry.type !== 'message' || typeof entry.id !== 'string') return null
  const { message } = entry
  if (!isRecord(message) || message.role !== 'assistant' || !isRecord(message.usage)) return null
  if (message.stopReason === 'aborted' || message.stopReason === 'error') return null
  const endedAt = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN
  const { usage } = message
  const output = count(usage.output)
  const ms = count(message.duration)
  if (!Number.isFinite(endedAt) || !output || !ms) return null
  const thought =
    Array.isArray(message.content) &&
    message.content.some((block) => isRecord(block) && block.type === 'thinking')
  // `output` holds the thinking; once some was shown, what came before the first token is unknown.
  const hidden = thought ? null : count(usage.reasoningTokens)
  const sample = timeRequest(output, 0, count(message.ttft), ms, hidden)
  if (!sample) return null
  return {
    id: entry.id,
    endedAt,
    sample,
    request: {
      at: endedAt - ms,
      input: count(usage.input),
      cacheRead: count(usage.cacheRead),
      cacheWrite: count(usage.cacheWrite),
      output,
      ms,
    },
  }
}

export class OmpRequestLog implements RequestLog {
  private readonly cursors = new Map<string, Cursor>()

  constructor(private readonly options: { env: Env; home: string; platform: Platform }) {}

  /** The log for an agent's process, or null when its home folder is not known. */
  static of(env: Env, home: string | undefined, platform: Platform): OmpRequestLog | null {
    const own = home ?? getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform)
    return own ? new OmpRequestLog({ env, home: own, platform }) : null
  }

  async read(sessionId: string, cwd: string, since: number): Promise<LoggedRequest[] | null> {
    let cursor = this.cursors.get(sessionId)
    if (!cursor) {
      const located = await findOmpSessionFile({ sessionId, cwd, ...this.options })
      if (!located) return null
      cursor = { file: located.file, ino: -1, offset: 0, since, seen: new Set() }
      this.cursors.set(sessionId, cursor)
    }
    if (cursor.since !== since) {
      cursor.since = since
      cursor.seen.clear()
    }
    const lines = await this.newLines(cursor).catch(() => null)
    if (lines === null) {
      // Moved or gone: the next read looks for it again.
      this.cursors.delete(sessionId)
      return []
    }
    const found: LoggedRequest[] = []
    for (const line of lines) {
      const request = parseRequest(line)
      if (!request || request.endedAt < since || cursor.seen.has(request.id)) continue
      cursor.seen.add(request.id)
      found.push({ sample: request.sample, request: request.request })
    }
    return found
  }

  forget(sessionId: string): void {
    this.cursors.delete(sessionId)
  }

  /** The whole lines written since the last read; one still being written waits for the next. */
  private async newLines(cursor: Cursor): Promise<string[]> {
    const handle = await open(cursor.file, 'r')
    try {
      const { size, ino } = await handle.stat()
      if (ino !== cursor.ino || size < cursor.offset) {
        cursor.ino = ino
        cursor.offset = 0
      }
      const start = Math.max(cursor.offset, size - READ_LIMIT)
      if (start >= size) return []
      const buffer = Buffer.allocUnsafe(size - start)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
      const end = buffer.subarray(0, bytesRead).lastIndexOf(NEWLINE) + 1
      if (end === 0) return []
      cursor.offset = start + end
      return buffer.toString('utf8', 0, end).split('\n')
    } finally {
      await handle.close()
    }
  }
}
