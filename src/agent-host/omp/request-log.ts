// The model requests OMP writes to a session's own `.jsonl`: each assistant message with its
// tokens, its wait for the first token and how long the request took. Over ACP, OMP reports only
// a turn's total, which cannot time a turn that ran tools.

import type { Platform } from '@shared/platform'
import { timeRequest } from '@shared/output-speed'
import type { LoggedRequest, RequestLog } from '../acp/acp-metrics'
import { getEnv, type Env } from '../find-command'
import { nonNegNum } from '../pi/usage'
import { LineCursor } from '../usage/line-cursor'
import { ompTimes, ompTokens } from './session-log'
import { findOmpSessionFile } from './session-restore'

/** The most one read takes in; of more, only the end counts. */
const READ_LIMIT = 8 * 1024 * 1024

interface Cursor {
  lines: LineCursor
  /** The turn being read and the entries taken in it, in case the file is written anew. */
  since: number
  seen: Set<string>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A completed request from one line of the file, or null for anything else. */
function parseRequest(line: string): (LoggedRequest & { id: string; endedAt: number }) | null {
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return null
  }
  if (!isRecord(entry) || entry.type !== 'message' || typeof entry.id !== 'string') return null
  const { message } = entry
  if (!isRecord(message) || message.role !== 'assistant') return null
  if (message.stopReason === 'aborted' || message.stopReason === 'error') return null
  const { sentAt, endedAt, ms } = ompTimes(entry, message)
  const { input, cacheRead, cacheWrite, output, reasoning } = ompTokens(message.usage)
  if (sentAt === null || endedAt === null || !output || !ms) return null
  const thought =
    Array.isArray(message.content) &&
    message.content.some((block) => isRecord(block) && block.type === 'thinking')
  // `output` holds the thinking; once some was shown, what came before the first token is unknown.
  const sample = timeRequest(output, 0, nonNegNum(message.ttft), ms, thought ? null : reasoning)
  if (!sample) return null
  return {
    id: entry.id,
    endedAt,
    sample,
    request: { at: sentAt, input, cacheRead, cacheWrite, output, ms },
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
      cursor = { lines: new LineCursor(located.file), since, seen: new Set() }
      this.cursors.set(sessionId, cursor)
    }
    if (cursor.since !== since) {
      cursor.since = since
      cursor.seen.clear()
    }
    const { seen } = cursor
    const found: LoggedRequest[] = []
    const take = (line: string): void => {
      const request = parseRequest(line)
      if (!request || request.endedAt < since || seen.has(request.id)) return
      seen.add(request.id)
      found.push({ sample: request.sample, request: request.request })
    }
    try {
      await cursor.lines.read(take, { contains: ['"assistant"'], limit: READ_LIMIT })
    } catch {
      // Moved or gone: the next read looks for it again.
      this.cursors.delete(sessionId)
      return []
    }
    return found
  }

  forget(sessionId: string): void {
    this.cursors.delete(sessionId)
  }
}
