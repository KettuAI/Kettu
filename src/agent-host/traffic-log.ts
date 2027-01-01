// An agent's recent messages, kept in memory for a problem report. The newest stay as text; what is
// older is compressed in blocks on zlib's own threads, apart from the messages' way through the
// host, so an agent that works all day holds a fraction of the text it wrote.

import { zstdCompress, zstdDecompressSync } from 'node:zlib'

/** This much of the newest text is never compressed. */
export const PLAIN_TRAFFIC_CHARS = 256 * 1024
/** The text one block takes at least: enough to compress well, little enough to do at once. */
export const TRAFFIC_BLOCK_CHARS = 128 * 1024
/** How long after there is a block's text too much it is compressed. */
export const TRAFFIC_PACK_MS = 1_000

export interface StoredTraffic {
  at: number
  direction: 'in' | 'out'
  method: string | null
  size: number
  // Kept as JSON text: far smaller than the object graph, and parsed only on export.
  json: string
}

/** Messages that left the plain text together. */
interface Block {
  messages: (Omit<StoredTraffic, 'json'> & { chars: number })[]
  /** How many of them, the oldest first, are dropped. */
  dropped: number
  /** Their JSON in one text, or that text compressed. */
  body: string | Uint8Array
}

/** Keeps the most recent messages, by count and by the length of their text before compression. */
export class TrafficLog {
  private readonly blocks: Block[] = []
  private readonly plain: StoredTraffic[] = []
  private plainChars = 0
  private count = 0
  private chars = 0
  private packing = false

  constructor(
    private readonly maxMessages: number,
    private readonly maxChars: number,
  ) {}

  push(message: StoredTraffic): void {
    const chars = message.json.length
    this.plain.push(message)
    this.plainChars += chars
    this.count++
    this.chars += chars
    while (this.count > this.maxMessages || this.chars > this.maxChars) this.dropOldest()
    if (this.packing || this.plainChars < PLAIN_TRAFFIC_CHARS + TRAFFIC_BLOCK_CHARS) return
    this.packing = true
    setTimeout(() => this.pack(), TRAFFIC_PACK_MS).unref()
  }

  toArray(): StoredTraffic[] {
    const older = this.blocks.flatMap(({ messages, dropped, body }) => {
      const text = typeof body === 'string' ? body : zstdDecompressSync(body).toString('utf8')
      let end = 0
      return messages
        .map(({ chars, ...message }) => ({ ...message, json: text.slice(end, (end += chars)) }))
        .slice(dropped)
    })
    return [...older, ...this.plain]
  }

  /** Drops the oldest messages until their text is at most `maxChars` long. */
  trimToSize(maxChars: number): void {
    while (this.chars > Math.max(0, maxChars)) this.dropOldest()
  }

  private dropOldest(): void {
    const block = this.blocks[0]
    let chars: number
    if (block) {
      chars = block.messages[block.dropped++]!.chars
      if (block.dropped === block.messages.length) this.blocks.shift()
    } else {
      chars = this.plain.shift()!.json.length
      this.plainChars -= chars
    }
    this.count--
    this.chars -= chars
  }

  /** Compresses what is older than the plain text, one block after the other. */
  private pack(): void {
    const block = this.takeBlock()
    if (!block) {
      this.packing = false
      return
    }
    this.blocks.push(block)
    zstdCompress(block.body, (error, packed) => {
      // Text that did not compress stays as it is. The copy lets zlib's larger buffer go.
      if (!error) block.body = new Uint8Array(packed)
      this.pack()
    })
  }

  private takeBlock(): Block | null {
    let chars = 0
    let taken = 0
    while (chars < TRAFFIC_BLOCK_CHARS && taken < this.plain.length) {
      const next = this.plain[taken]!.json.length
      if (this.plainChars - chars - next < PLAIN_TRAFFIC_CHARS) return null
      chars += next
      taken++
    }
    if (chars < TRAFFIC_BLOCK_CHARS) return null
    const messages = this.plain.splice(0, taken)
    this.plainChars -= chars
    return {
      messages: messages.map(({ json, ...message }) => ({ ...message, chars: json.length })),
      dropped: 0,
      body: messages.map(({ json }) => json).join(''),
    }
  }
}
