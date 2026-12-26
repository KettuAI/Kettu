// Streaming line-by-line reader for Claude Code JSONL transcripts. Avoids loading the whole
// file into a single V8 string (which throws RangeError: Invalid string length past ~512 MiB)
// and drops bulky fields (tool results, tool inputs, base64 images, thinking blocks, snapshots)
// immediately on parse so large transcripts stay within a small heap footprint.

import { constants as bufferConstants } from 'node:buffer'
import { createReadStream } from 'node:fs'
import type { TranscriptRecord } from './rewind'

const NEWLINE = 0x0a
/** Default read chunk size (256 KiB). */
export const DEFAULT_TRANSCRIPT_CHUNK_BYTES = 256 * 1024
/**
 * Maximum byte length of a single JSONL line decoded into a string (256 MiB, well under V8's
 * MAX_STRING_LENGTH). An individual line larger than this is skipped instead of crashing with
 * RangeError: Invalid string length.
 */
export const DEFAULT_MAX_TRANSCRIPT_LINE_BYTES = Math.min(
  256 * 1024 * 1024,
  bufferConstants.MAX_STRING_LENGTH,
)

export interface ReadTranscriptOptions {
  /** Stream chunk size in bytes; injectable for tests. */
  highWaterMark?: number
  /** Maximum byte length of a single line before it is skipped; injectable for tests. */
  maxLineBytes?: number
  /** Optional observer called with each decoded line's byte length, for tests. */
  onDecodedLine?: (byteLength: number) => void
}

function compactForkedFrom(
  value: unknown,
): { sessionId?: string; messageUuid?: string; uuid?: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const from = value as { sessionId?: unknown; messageUuid?: unknown; uuid?: unknown }
  const out: { sessionId?: string; messageUuid?: string; uuid?: string } = {}
  if (typeof from.sessionId === 'string' && from.sessionId !== '') out.sessionId = from.sessionId
  if (typeof from.messageUuid === 'string' && from.messageUuid !== '') {
    out.messageUuid = from.messageUuid
  }
  if (typeof from.uuid === 'string' && from.uuid !== '') out.uuid = from.uuid
  return Object.keys(out).length > 0 ? out : undefined
}

function compactUserContent(content: unknown): unknown {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const out: Record<string, unknown>[] = []
  for (const block of content as Array<Record<string, unknown> | null | undefined>) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    } else if (block.type === 'tool_result') {
      out.push({ type: 'tool_result' })
    } else if (block.type === 'image') {
      out.push({ type: 'image' })
    } else if (block.type) {
      out.push({ type: block.type })
    }
  }
  return out
}

function compactAssistantContent(content: unknown): unknown {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const out: { type: 'text'; text: string }[] = []
  for (const block of content as Array<Record<string, unknown> | null | undefined>) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    }
  }
  return out
}

/**
 * Retains only the fields read by rewind/fork cut and ref-mapping logic, dropping bulky payloads
 * (tool_result outputs, tool_use inputs, base64 images, thinking blocks, snapshots). Returns null
 * for unchained non-conversational records that cannot affect any cut or mapping.
 */
export function compactTranscriptRecord(raw: Record<string, unknown>): TranscriptRecord | null {
  const type = typeof raw.type === 'string' ? raw.type : undefined
  const uuid = typeof raw.uuid === 'string' ? raw.uuid : undefined
  const forkedFrom = compactForkedFrom(raw.forkedFrom)

  if (type !== 'user' && type !== 'assistant' && type !== 'system') {
    if (uuid === undefined && forkedFrom === undefined) return null
    const slim: TranscriptRecord = {}
    if (type !== undefined) slim.type = type
    if (typeof raw.subtype === 'string') slim.subtype = raw.subtype
    if (uuid !== undefined) slim.uuid = uuid
    if (typeof raw.parentUuid === 'string' || raw.parentUuid === null) {
      slim.parentUuid = raw.parentUuid
    }
    if (typeof raw.logicalParentUuid === 'string') slim.logicalParentUuid = raw.logicalParentUuid
    if (forkedFrom !== undefined) slim.forkedFrom = forkedFrom
    return slim
  }

  if (type === 'system') {
    if (uuid === undefined && forkedFrom === undefined) return null
    const slim: TranscriptRecord = { type: 'system' }
    if (typeof raw.subtype === 'string') slim.subtype = raw.subtype
    if (uuid !== undefined) slim.uuid = uuid
    if (typeof raw.parentUuid === 'string' || raw.parentUuid === null) {
      slim.parentUuid = raw.parentUuid
    }
    if (typeof raw.logicalParentUuid === 'string') slim.logicalParentUuid = raw.logicalParentUuid
    if (forkedFrom !== undefined) slim.forkedFrom = forkedFrom
    return slim
  }

  const slim: TranscriptRecord = { type }
  if (typeof raw.subtype === 'string') slim.subtype = raw.subtype
  if (uuid !== undefined) slim.uuid = uuid
  if (typeof raw.parentUuid === 'string' || raw.parentUuid === null) {
    slim.parentUuid = raw.parentUuid
  }
  if (typeof raw.logicalParentUuid === 'string') slim.logicalParentUuid = raw.logicalParentUuid
  if (typeof raw.parentToolUseId === 'string' && raw.parentToolUseId !== '') {
    slim.parentToolUseId = raw.parentToolUseId
  }
  if (typeof raw.parent_tool_use_id === 'string' && raw.parent_tool_use_id !== '') {
    slim.parent_tool_use_id = raw.parent_tool_use_id
  }
  if (typeof raw.agentId === 'string' && raw.agentId !== '') slim.agentId = raw.agentId
  if (typeof raw.agent_id === 'string' && raw.agent_id !== '') slim.agent_id = raw.agent_id
  if (raw.isSidechain === true) slim.isSidechain = true
  if (raw.isMeta === true) slim.isMeta = true
  if (raw.isCompactSummary === true) slim.isCompactSummary = true
  if (raw.isApiErrorMessage === true) slim.isApiErrorMessage = true
  if (forkedFrom !== undefined) slim.forkedFrom = forkedFrom

  const rawMessage =
    typeof raw.message === 'object' && raw.message !== null
      ? (raw.message as { id?: unknown; model?: unknown; content?: unknown })
      : undefined
  const rawContent = rawMessage?.content ?? raw.content

  if (type === 'assistant') {
    const content = compactAssistantContent(rawContent)
    const msg: { id?: string; model?: string; content?: unknown } = {}
    if (typeof rawMessage?.id === 'string' && rawMessage.id !== '') msg.id = rawMessage.id
    if (rawMessage?.model === '<synthetic>') msg.model = '<synthetic>'
    if (content !== undefined) msg.content = content
    if (Object.keys(msg).length > 0) slim.message = msg
    return slim
  }

  const content = compactUserContent(rawContent)
  if (content !== undefined) {
    if (rawMessage) slim.message = { content }
    else slim.content = content
  }
  return slim
}

/**
 * Streams a Claude Code JSONL transcript file line by line, decoding raw byte slices split on
 * `0x0a` (`\n`) so multi-byte UTF-8 sequences split across chunks decode cleanly and CRLF, blank
 * lines, malformed lines, and a trailing line without `\n` match `transcriptRecords()`.
 */
export async function readTranscriptRecords(
  file: string,
  options: ReadTranscriptOptions = {},
): Promise<TranscriptRecord[]> {
  const highWaterMark = Math.max(1, options.highWaterMark ?? DEFAULT_TRANSCRIPT_CHUNK_BYTES)
  const maxLineBytes = Math.max(1, options.maxLineBytes ?? DEFAULT_MAX_TRANSCRIPT_LINE_BYTES)
  const records: TranscriptRecord[] = []

  const handleLine = (buf: Buffer): void => {
    if (buf.length === 0) return
    options.onDecodedLine?.(buf.length)
    const text = buf.toString('utf8')
    if (!text.trim()) return
    try {
      const value: unknown = JSON.parse(text)
      if (typeof value === 'object' && value !== null) {
        const slim = compactTranscriptRecord(value as Record<string, unknown>)
        if (slim) records.push(slim)
      }
    } catch {
      // A line cut off while it was written.
    }
  }

  const stream = createReadStream(file, { highWaterMark })
  let carryParts: Buffer[] = []
  let carryLen = 0
  let skippingOversized = false

  try {
    for await (const rawChunk of stream) {
      const chunk = rawChunk as Buffer
      let from = 0
      for (;;) {
        const newline = chunk.indexOf(NEWLINE, from)
        if (newline < 0) {
          if (!skippingOversized && from < chunk.length) {
            // Copy small trailing slices so completed chunks are not pinned in memory.
            const piece = from === 0 ? chunk : Buffer.from(chunk.subarray(from))
            if (carryLen + piece.length > maxLineBytes) {
              skippingOversized = true
              carryParts = []
              carryLen = 0
            } else {
              carryParts.push(piece)
              carryLen += piece.length
            }
          }
          break
        }
        if (skippingOversized) {
          skippingOversized = false
          carryParts = []
          carryLen = 0
        } else {
          const piece = chunk.subarray(from, newline)
          const totalLen = carryLen + piece.length
          if (totalLen > 0 && totalLen <= maxLineBytes) {
            if (carryParts.length > 0) {
              if (piece.length > 0) carryParts.push(piece)
              handleLine(Buffer.concat(carryParts, totalLen))
            } else {
              handleLine(piece)
            }
          }
          carryParts = []
          carryLen = 0
        }
        from = newline + 1
      }
    }
    if (!skippingOversized && carryLen > 0 && carryLen <= maxLineBytes) {
      handleLine(carryParts.length === 1 ? carryParts[0]! : Buffer.concat(carryParts, carryLen))
    }
  } finally {
    stream.destroy()
  }

  return records
}
