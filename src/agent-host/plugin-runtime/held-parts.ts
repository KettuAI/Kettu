// What an answer of Kettu's tools is too large to carry itself, such as a screenshot: it waits here
// for the plugin to read it in parts, since one value that crosses to a script is at most 1 MB.

import { randomUUID } from 'node:crypto'

export interface HeldPart {
  id: string
  kind: 'image' | 'audio' | 'text' | 'data'
  mimeType: string
  /** Bytes for an image or audio, characters for a text or data. */
  size: number
}

export interface ReadPart {
  /** Base64 for an image or audio; a text as it is, and data as the text of its JSON. */
  data: string
  encoding: 'base64' | 'text'
  size: number
  /** The offset of what follows; null at the end. */
  next: number | null
}

/** A multiple of three, so the base64 of the parts of an image joins to that of the whole. */
export const PART_BYTES = 600_000
/** So that a text's JSON stays below 1 MB whatever it holds. */
export const PART_CHARS = 150_000
export const PART_KEEP_MS = 10 * 60_000
/** What all the parts of one plugin may hold; the oldest go first. */
export const PARTS_BYTES = 64 * 1024 * 1024

interface Kept extends HeldPart {
  body: Buffer | string
  at: number
}

export class HeldParts {
  private readonly plugins = new Map<string, Map<string, Kept>>()

  constructor(private readonly now: () => number = Date.now) {}

  keep(
    pluginId: string,
    kind: HeldPart['kind'],
    mimeType: string,
    body: Buffer | string,
  ): HeldPart {
    let kept = this.plugins.get(pluginId)
    if (!kept) this.plugins.set(pluginId, (kept = new Map()))
    const part: HeldPart = { id: randomUUID(), kind, mimeType, size: body.length }
    kept.set(part.id, { ...part, body, at: this.now() })
    this.trim(kept)
    return part
  }

  read(pluginId: string, id: string, offset: number, length?: number): ReadPart {
    const kept = this.plugins.get(pluginId)
    if (kept) this.trim(kept)
    const part = kept?.get(id)
    if (!part) {
      throw new Error(
        `There is no part "${id}": read a part within ${PART_KEEP_MS / 60_000} minutes of the ` +
          'call that gave it',
      )
    }
    const text = typeof part.body === 'string'
    const most = text ? PART_CHARS : PART_BYTES
    if (!text && (offset % 3 !== 0 || (length ?? 0) % 3 !== 0)) {
      throw new Error('offset and length must be multiples of 3 for an image or audio')
    }
    if (length !== undefined && length > most) {
      throw new Error(`length must be at most ${most} for this part`)
    }
    const end = Math.min(part.size, offset + (length ?? most))
    const data =
      typeof part.body === 'string'
        ? part.body.slice(offset, end)
        : part.body.subarray(offset, end).toString('base64')
    return {
      data,
      encoding: text ? 'text' : 'base64',
      size: part.size,
      next: end < part.size ? end : null,
    }
  }

  clear(pluginId: string): void {
    this.plugins.delete(pluginId)
  }

  private trim(kept: Map<string, Kept>): void {
    const since = this.now() - PART_KEEP_MS
    let total = 0
    for (const part of kept.values()) total += part.size
    for (const [id, part] of kept) {
      if (part.at > since && total <= PARTS_BYTES) break
      if (kept.size === 1 && part.at > since) break
      kept.delete(id)
      total -= part.size
    }
  }
}
