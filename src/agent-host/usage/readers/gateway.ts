// Incremental cursor-based importer for local gateway daily JSONL files:
// `<userData>/gateway/requests-YYYY-MM-DD.jsonl`.

import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  GATEWAY_REQUESTS_FILE_EXT,
  GATEWAY_REQUESTS_FILE_PREFIX,
  type GatewayErrorKind,
  type GatewayRequestRecord,
  type GatewayRequestSource,
} from '@shared/gateway'
import { isProviderProtocol, type ProviderProtocol } from '@shared/providers'
import { eachLine, openLog, resumeOffset, tailHash, unchanged } from '../lines'
import type { FileCursor } from '../model'

const DAY_FILE = new RegExp(
  `^${GATEWAY_REQUESTS_FILE_PREFIX}\\d{4}-\\d{2}-\\d{2}${GATEWAY_REQUESTS_FILE_EXT.replace('.', '\\.')}$`,
)
const ERROR_KINDS = new Set<GatewayErrorKind>([
  'rate_limit',
  'balance',
  'auth',
  'timeout',
  'upstream',
  'cancelled',
])

export interface GatewayScanContext {
  readonly gatewayDir: string
  readonly signal: AbortSignal
  cursor(id: string): FileCursor | null
  commit(records: GatewayRequestRecord[], cursor: FileCursor): void
  log(level: 'info' | 'warn' | 'error', message: string): void
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function optionalNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null
}

function parseSource(raw: unknown): GatewayRequestSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.kind === 'session') {
    const agent = nonEmptyString(obj.agent)
    const session = nonEmptyString(obj.session)
    if (!agent || !session) return null
    return {
      kind: 'session',
      agent,
      session,
      project: nonEmptyString(obj.project) ?? '',
    }
  }
  if (obj.kind === 'key') {
    const key = nonEmptyString(obj.key)
    if (!key) return null
    return {
      kind: 'key',
      key,
    }
  }
  return null
}

/** Parses one JSONL line written by the local gateway; returns null for malformed lines. */
export function parseGatewayRecordLine(line: string): GatewayRequestRecord | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const id = nonEmptyString(obj.id)
  const start =
    typeof obj.start === 'number' && Number.isFinite(obj.start) && obj.start > 0
      ? Math.floor(obj.start)
      : null
  const source = parseSource(obj.source)
  const provider = nonEmptyString(obj.provider)
  const rawProtocol = nonEmptyString(obj.protocol)
  const protocol: ProviderProtocol | null =
    rawProtocol && isProviderProtocol(rawProtocol) ? rawProtocol : null
  const model = typeof obj.model === 'string' ? obj.model.trim() : ''
  if (!id || start === null || !source || !provider || !protocol) {
    return null
  }
  const errorKindRaw = nonEmptyString(obj.error_kind) as GatewayErrorKind | null
  const errorKind = errorKindRaw && ERROR_KINDS.has(errorKindRaw) ? errorKindRaw : null

  return {
    id,
    start,
    ttft_ms: optionalNonNegInt(obj.ttft_ms),
    total_ms: nonNegInt(obj.total_ms),
    source,
    provider,
    protocol,
    model,
    served_model: nonEmptyString(obj.served_model),
    status: nonNegInt(obj.status),
    error_kind: errorKind,
    error_text:
      typeof obj.error_text === 'string' && obj.error_text.length > 0 ? obj.error_text : null,
    response_id: nonEmptyString(obj.response_id),
    input: nonNegInt(obj.input),
    output: nonNegInt(obj.output),
    cache_read: nonNegInt(obj.cache_read),
    cache_write: nonNegInt(obj.cache_write),
    reasoning: nonNegInt(obj.reasoning),
    ...(typeof obj.stream === 'boolean' ? { stream: obj.stream } : {}),
    ...(obj.max_tokens !== undefined ? { max_tokens: optionalNonNegInt(obj.max_tokens) } : {}),
    ...(obj.stop_reason !== undefined ? { stop_reason: nonEmptyString(obj.stop_reason) } : {}),
  }
}

/** Scans `<gatewayDir>/requests-YYYY-MM-DD.jsonl` incrementally using the shared cursor table. */
export async function scanGatewayLogs(context: GatewayScanContext): Promise<boolean> {
  let entries
  try {
    entries = await readdir(context.gatewayDir, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }

  const files = entries
    .filter((entry) => !entry.isDirectory() && DAY_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort()

  for (const name of files) {
    context.signal.throwIfAborted()
    const filePath = path.join(context.gatewayDir, name)
    let info
    try {
      info = await stat(filePath, { bigint: true })
    } catch (error) {
      if (!isMissing(error)) {
        context.log('warn', `Could not check gateway log ${filePath}: ${(error as Error).message}`)
      }
      continue
    }
    if (!info.isFile()) continue

    const size = Number(info.size)
    const cursorId = `gateway:${name}`
    const cursor = context.cursor(cursorId)
    if (unchanged(cursor, size, info.mtimeNs)) continue

    try {
      const log = await openLog(filePath)
      const start = await resumeOffset(log.source, cursor)
      const records: GatewayRequestRecord[] = []
      const offset = await eachLine(
        log.source,
        start,
        (text) => {
          const parsed = parseGatewayRecordLine(text)
          if (parsed) records.push(parsed)
        },
        { signal: context.signal },
      )
      context.commit(records, {
        id: cursorId,
        agentId: 'gateway',
        size: log.size,
        mtimeNs: log.mtimeNs,
        offset,
        tail: await tailHash(log.source, offset),
        state: null,
      })
    } catch (error) {
      if (context.signal.aborted) throw error
      context.log('warn', `Could not read gateway log ${filePath}: ${(error as Error).message}`)
    }
  }

  return true
}
