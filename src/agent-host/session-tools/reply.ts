// A reply cut to what a tool call may carry.

import { LAST_REPLY_BYTES } from './limits'

export interface ReplySlice {
  text: string
  offset: number
  end: number
  nextOffset: number | null
  totalLength: number
}

export function sliceReply(reply: string, offset = 0, limit?: number): ReplySlice {
  const totalLength = reply.length
  if (offset >= totalLength) {
    return { text: '', offset, end: totalLength, nextOffset: null, totalLength }
  }
  const rest = reply.slice(offset)
  let maxEnd: number
  if (limit !== undefined) {
    if (rest.length <= limit) {
      return { text: rest, offset, end: totalLength, nextOffset: null, totalLength }
    }
    let chars = 0
    for (const char of rest) {
      if (chars > 0 && chars + char.length > limit) break
      chars += char.length
      if (chars >= limit) break
    }
    maxEnd = chars
  } else {
    if (Buffer.byteLength(rest, 'utf8') <= LAST_REPLY_BYTES) {
      return { text: rest, offset, end: totalLength, nextOffset: null, totalLength }
    }
    let bytes = 0
    let chars = 0
    for (const char of rest) {
      const size = Buffer.byteLength(char, 'utf8')
      if (chars > 0 && bytes + size > LAST_REPLY_BYTES) break
      bytes += size
      chars += char.length
    }
    maxEnd = chars
  }
  const newline = rest.lastIndexOf('\n', maxEnd - 1)
  const cutAt = newline >= Math.floor(maxEnd / 2) ? newline + 1 : maxEnd
  const text = rest.slice(0, cutAt)
  const end = offset + text.length
  return {
    text,
    offset,
    end,
    nextOffset: end < totalLength ? end : null,
    totalLength,
  }
}

/** The latest reply cut to 8 KB at a line, so one long answer cannot fill a tool result. */
export function cutReply(reply: string): string {
  return sliceReply(reply, 0).text
}
