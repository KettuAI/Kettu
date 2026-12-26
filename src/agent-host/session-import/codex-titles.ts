// What a Codex session is called: the name it has in Codex, else its first prompt.

import path from 'node:path'
import type { Platform } from '@shared/platform'
import { isContextualUserText } from '../codex/context-usage'
import { isReservedCodexTitle } from '../codex/mapper'
import { zstdSource } from '../usage/lines'
import {
  extractBlockText,
  isRecord,
  MAX_INDEX_JSON_BYTES,
  nonEmptyString,
  openRegularFileReadOnly,
  readBoundedHeadTail,
  sanitizeSnippet,
  tailLines,
} from './bounded-io'
import { isCompressedRollout } from './codex-rollouts'

/** How far into a rollout its first prompt is looked for. */
export const MAX_FIRST_PROMPT_BYTES = 2 * 1024 * 1024
const CHUNK_BYTES = 256 * 1024
const NEWLINE = 0x0a

const PROJECT_DOC = /^# AGENTS\.md instructions\b/i
// The IDE extension puts what is open or attached ahead of the prompt, under these headings.
const IDE_CONTEXT = /^# (?:Context from my IDE setup|Files mentioned by the user)\b/i
const IDE_REQUEST = /^## My request for Codex:?[ \t]*$/im
const IMAGE_TAG = /^<\/?image\b[^>]*>$/i

function promptOfText(text: string): string {
  const trimmed = text.trim()
  if (isContextualUserText(trimmed) || PROJECT_DOC.test(trimmed) || IMAGE_TAG.test(trimmed)) {
    return ''
  }
  if (!IDE_CONTEXT.test(trimmed)) return trimmed
  const request = IDE_REQUEST.exec(trimmed)
  return request ? trimmed.slice(request.index + request[0].length).trim() : ''
}

/** The prompt a rollout's line has, without what Codex adds to it; null for any other line. */
export function codexPromptOfLine(line: string): string | null {
  let rec: unknown
  try {
    rec = JSON.parse(line)
  } catch {
    return null
  }
  const payload = isRecord(rec) && isRecord(rec.payload) ? rec.payload : null
  if (!isRecord(rec) || !payload) return null
  let texts: string[] = []
  if (rec.type === 'event_msg' && payload.type === 'user_message') {
    texts = [nonEmptyString(payload.message) ?? '']
  } else if (
    rec.type === 'response_item' &&
    payload.type === 'message' &&
    payload.role === 'user'
  ) {
    // Instructions, the environment and the prompt can be blocks of one message.
    texts = Array.isArray(payload.content)
      ? payload.content.map((block) => extractBlockText([block]))
      : [extractBlockText(payload.content)]
  }
  const prompt = texts.map(promptOfText).filter(Boolean).join('\n')
  return sanitizeSnippet(prompt) ? prompt : null
}

async function* rolloutChunks(file: string): AsyncIterable<Buffer> {
  const opened = await openRegularFileReadOnly(file)
  if (!opened) return
  if (isCompressedRollout(file)) {
    await opened.handle.close().catch(() => {})
    yield* zstdSource(file).chunks(0)
    return
  }
  const { handle } = opened
  try {
    for (let position = 0; ;) {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0) return
      position += bytesRead
      yield chunk.subarray(0, bytesRead)
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** The first prompt within the first `maxBytes` of a rollout, reading no further than it. */
export async function readCodexFirstPrompt(
  file: string,
  maxBytes = MAX_FIRST_PROMPT_BYTES,
): Promise<string | null> {
  try {
    // The parts of a line that is longer than a chunk, joined once its end is read.
    let parts: Buffer[] = []
    let left = maxBytes
    for await (const read of rolloutChunks(file)) {
      const chunk = read.subarray(0, left)
      left -= chunk.length
      let start = 0
      for (;;) {
        const end = chunk.indexOf(NEWLINE, start)
        if (end < 0) break
        const line = Buffer.concat([...parts, chunk.subarray(start, end)]).toString('utf8')
        const prompt = codexPromptOfLine(line)
        if (prompt !== null) return prompt
        parts = []
        start = end + 1
      }
      if (left === 0) return null
      parts.push(chunk.subarray(start))
    }
    return codexPromptOfLine(Buffer.concat(parts).toString('utf8'))
  } catch {
    return null
  }
}

/** The names sessions have in Codex, by session id. A renamed one is listed again further down. */
export async function readCodexThreadNames(
  configDir: string,
  platform: Platform,
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  const p = platform === 'win32' ? path.win32 : path.posix
  const index = p.join(configDir, 'session_index.jsonl')
  const slice = await readBoundedHeadTail(index, 0, MAX_INDEX_JSON_BYTES)
  if (!slice) return names
  // Nothing is cut off at the start when the whole index fits.
  for (const line of tailLines({ ...slice, whole: slice.size <= MAX_INDEX_JSON_BYTES })) {
    let rec: unknown
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(rec)) continue
    const id = nonEmptyString(rec.id)
    const name = nonEmptyString(rec.thread_name)
    if (id && name && !isReservedCodexTitle(name)) names.set(id, name)
  }
  return names
}
