import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Ring } from './ring'
import {
  PLAIN_TRAFFIC_CHARS,
  TRAFFIC_BLOCK_CHARS,
  TRAFFIC_PACK_MS,
  TrafficLog,
  type StoredTraffic,
} from './traffic-log'

const MAX_MESSAGES = 400
const MAX_CHARS = 2 * 1024 * 1024
const WORDS = [
  'tool_call',
  'src/app.ts',
  '\u4fee\u590d\u4e86\u95ee\u9898',
  '\u{1F680}',
  '\\n',
  '"x"',
]

let seed = 0
function random(below: number): number {
  seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff
  return seed % below
}

function message(at: number, text: string): StoredTraffic {
  const json = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { text } })
  return {
    at,
    direction: random(2) === 0 ? 'in' : 'out',
    method: random(3) === 0 ? null : 'session/update',
    size: json.length,
    json,
  }
}

function words(chars: number): string {
  let text = ''
  while (text.length < chars) text += `${WORDS[random(WORDS.length)]!} ${random(1_000_000)} `
  return text
}

/** The log's older text: compressed, or still text until it is. */
function blocks(log: TrafficLog): (string | Uint8Array)[] {
  const { blocks } = log as unknown as { blocks: { body: string | Uint8Array }[] }
  return blocks.map(({ body }) => body)
}

async function packed(log: TrafficLog): Promise<void> {
  vi.advanceTimersByTime(TRAFFIC_PACK_MS)
  while (blocks(log).some((body) => typeof body === 'string')) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

beforeEach(() => {
  seed = 7
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('TrafficLog', () => {
  it('holds the same messages as a plain ring, whatever is compressed by then', async () => {
    const log = new TrafficLog(MAX_MESSAGES, MAX_CHARS)
    const ring = new Ring<StoredTraffic>(MAX_MESSAGES, MAX_CHARS)
    const seen = { packed: 0, text: 0, chars: 0 }
    for (let at = 0; at < 3_000; at++) {
      // Stretches of small messages reach the count, those of long ones the characters.
      const long = Math.floor(at / 500) % 2 === 1
      const next = message(at, words(random(!long ? 400 : at % 50 === 0 ? 300_000 : 20_000)))
      log.push(next)
      ring.push(next, next.json.length)
      if (at % 10 === 0) vi.advanceTimersByTime(TRAFFIC_PACK_MS)
      if (at % 200 === 0) await packed(log)
      if (at % 41 !== 0) continue
      expect(log.toArray()).toEqual(ring.toArray())
      const text = blocks(log).filter((body) => typeof body === 'string').length
      seen.text = Math.max(seen.text, text)
      seen.packed = Math.max(seen.packed, blocks(log).length - text)
      seen.chars = Math.max(seen.chars, ring.size)
    }
    expect(seen.packed).toBeGreaterThan(5)
    expect(seen.text).toBeGreaterThan(0)
    expect(seen.chars).toBeGreaterThan(MAX_CHARS * 0.9)
  })

  it('reads compressed messages back to the letter, and drops the oldest first', async () => {
    const log = new TrafficLog(MAX_MESSAGES, MAX_CHARS)
    const sent: StoredTraffic[] = []
    for (let chars = 0; chars < PLAIN_TRAFFIC_CHARS + 4 * TRAFFIC_BLOCK_CHARS; chars += 20_000) {
      // Half a character, as where a long message was cut.
      sent.push(message(sent.length, `\ud83d${words(20_000)}\ud83d`))
      log.push(sent.at(-1)!)
    }
    await packed(log)
    expect(blocks(log)).toHaveLength(3)
    expect(log.toArray()).toEqual(sent)

    for (const limit of [600_000, 450_000, 200_000, 0]) {
      log.trimToSize(limit)
      const kept = log.toArray()
      const chars = kept.reduce((sum, { json }) => sum + json.length, 0)
      expect(kept).toEqual(sent.slice(sent.length - kept.length))
      expect(chars).toBeLessThanOrEqual(limit)
      expect(chars).toBeGreaterThan(limit - 25_000)
    }
  })
})
