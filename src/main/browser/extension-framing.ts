// 4-byte LE Native Messaging stream codec + 768 KiB chunk splitter/reassembler shared by
// ExtensionServer on the desktop host side.

export const NATIVE_MAX_FRAME_BYTES = 1024 * 1024
export const EXTENSION_CHUNK_LIMIT_BYTES = 768 * 1024
export const EXTENSION_CHUNK_SLICE_CHARS = 700 * 1024
export const EXTENSION_MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024
export const EXTENSION_CHUNK_TTL_MS = 30_000

export interface ExtensionChunkEnvelope {
  type: 'chunk'
  id: string
  seq: number
  total: number
  data: string
}

export function isExtensionChunkEnvelope(value: unknown): value is ExtensionChunkEnvelope {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return (
    rec.type === 'chunk' &&
    typeof rec.id === 'string' &&
    typeof rec.seq === 'number' &&
    typeof rec.total === 'number' &&
    typeof rec.data === 'string'
  )
}

let chunkCounter = 0

/** Splits a JSON message into <= 768 KiB frames for Chrome Native Messaging's 1 MiB ceiling. */
export function encodeExtensionFrames<T extends object>(
  message: T,
  options?: { limitBytes?: number; sliceChars?: number },
): Array<T | ExtensionChunkEnvelope> {
  const limitBytes = options?.limitBytes ?? EXTENSION_CHUNK_LIMIT_BYTES
  const sliceChars = options?.sliceChars ?? EXTENSION_CHUNK_SLICE_CHARS
  const bytes = Buffer.from(JSON.stringify(message), 'utf8')
  if (bytes.byteLength <= limitBytes) return [message]

  const b64 = bytes.toString('base64')
  const id = `h${++chunkCounter}-${Date.now().toString(36)}`
  const total = Math.ceil(b64.length / sliceChars)
  const frames: ExtensionChunkEnvelope[] = []
  for (let seq = 0; seq < total; seq++) {
    frames.push({
      type: 'chunk',
      id,
      seq,
      total,
      data: b64.slice(seq * sliceChars, (seq + 1) * sliceChars),
    })
  }
  return frames
}

/** Packs one UTF-8 JSON object into a Chrome Native Messaging 4-byte LE length-prefixed buffer. */
export function packNativeFrame(message: object): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  if (body.byteLength > NATIVE_MAX_FRAME_BYTES) {
    throw new Error(`Native Messaging frame exceeds 1 MiB (${body.byteLength} bytes)`)
  }
  const out = Buffer.allocUnsafe(4 + body.byteLength)
  out.writeUInt32LE(body.byteLength, 0)
  body.copy(out, 4)
  return out
}

/** Incrementally decodes 4-byte LE length-prefixed JSON frames from a TCP/Unix socket stream. */
export class NativeFrameDecoder {
  private buf: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    const out: unknown[] = []
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0)
      if (len > NATIVE_MAX_FRAME_BYTES) {
        this.buf = Buffer.alloc(0)
        throw new Error(`Incoming Native Messaging frame exceeds 1 MiB (${len} bytes)`)
      }
      if (this.buf.length < 4 + len) break
      const payload = this.buf.subarray(4, 4 + len)
      this.buf = this.buf.subarray(4 + len)
      if (len === 0) continue
      out.push(JSON.parse(payload.toString('utf8')))
    }
    return out
  }
}

interface PendingChunk {
  total: number
  parts: (string | undefined)[]
  received: number
  bytes: number
  updatedAt: number
}

export class ExtensionChunkReassembler {
  private readonly pending = new Map<string, PendingChunk>()
  private readonly maxBytes: number
  private readonly ttlMs: number

  constructor(options?: { maxBytes?: number; ttlMs?: number }) {
    this.maxBytes = options?.maxBytes ?? EXTENSION_MAX_REASSEMBLED_BYTES
    this.ttlMs = options?.ttlMs ?? EXTENSION_CHUNK_TTL_MS
  }

  push(raw: unknown, now = Date.now()): unknown | null {
    this.prune(now)
    if (!isExtensionChunkEnvelope(raw)) return raw

    const { id, seq, total, data } = raw
    if (
      !Number.isInteger(total) ||
      total < 1 ||
      total > 2048 ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= total
    ) {
      return null
    }

    let entry = this.pending.get(id)
    if (!entry) {
      entry = {
        total,
        parts: new Array<string | undefined>(total),
        received: 0,
        bytes: 0,
        updatedAt: now,
      }
      this.pending.set(id, entry)
    } else if (entry.total !== total) {
      this.pending.delete(id)
      return null
    }

    if (entry.parts[seq] === undefined) {
      entry.bytes += data.length
      if (entry.bytes > this.maxBytes * 1.4) {
        this.pending.delete(id)
        return null
      }
      entry.parts[seq] = data
      entry.received += 1
      entry.updatedAt = now
    }

    if (entry.received < entry.total) return null
    this.pending.delete(id)

    try {
      const bytes = Buffer.from(entry.parts.join(''), 'base64')
      if (bytes.byteLength > this.maxBytes) return null
      return JSON.parse(bytes.toString('utf8'))
    } catch {
      return null
    }
  }

  clear(): void {
    this.pending.clear()
  }

  private prune(now: number): void {
    for (const [id, entry] of this.pending) {
      if (now - entry.updatedAt > this.ttlMs) {
        this.pending.delete(id)
      }
    }
  }
}
