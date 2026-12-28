import { describe, expect, it } from 'vitest'
import {
  Diagnostics,
  MESSAGE_PREVIEW_CHARS,
  RELEASED_TRAFFIC_BYTES,
  serializeBoundedTraffic,
} from './diagnostics'

describe('serializeBoundedTraffic', () => {
  it('matches JSON.stringify exactly for small messages with special values', () => {
    const cases: unknown[] = [
      null,
      true,
      false,
      0,
      -0,
      42,
      3.14159,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      'hello "world"\n\t\\u0000',
      [1, undefined, () => {}, Symbol('s'), null, 'x'],
      {
        a: 1,
        b: undefined,
        c: () => {},
        d: 'ok',
        e: [true, { f: new Date('2026-01-01T00:00:00Z') }],
      },
      { boxed: [new Number(7), new String('hi'), new Boolean(false)] },
      { custom: { toJSON: () => ({ ok: true }) }, omitted: { toJSON: () => undefined } },
      Buffer.from([1, 2, 3, 255]),
    ]
    for (const value of cases) {
      const result = serializeBoundedTraffic(value, 1024)
      const expected = JSON.stringify(value) ?? 'null'
      expect(result.truncated).toBe(false)
      expect(result.stored).toBe(expected)
      expect(result.size).toBe(expected.length)
    }
    expect(serializeBoundedTraffic(undefined, 1024)).toEqual({
      stored: 'null',
      size: 4,
      truncated: false,
    })
  })

  it('redacts MCP server headers and env values for both small and truncated messages', () => {
    const small = {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/new',
      params: {
        mcpServers: [
          {
            name: 'kettu',
            headers: [{ name: 'Authorization', value: 'Bearer secret-token-1' }],
            env: [{ name: 'API_KEY', value: 'sk-secret-2' }],
          },
        ],
        config: {
          mcp_servers: {
            market: {
              http_headers: { 'X-Api-Key': 'secret-header-3' },
              env: { SECRET_ENV: 'secret-env-4' },
            },
          },
        },
      },
    }

    const smallOut = serializeBoundedTraffic(small, 4096)
    expect(smallOut.truncated).toBe(false)
    expect(smallOut.stored).not.toContain('secret-token-1')
    expect(smallOut.stored).not.toContain('sk-secret-2')
    expect(smallOut.stored).not.toContain('secret-header-3')
    expect(smallOut.stored).not.toContain('secret-env-4')
    expect(smallOut.stored).toContain('<redacted>')

    const large = {
      ...small,
      params: {
        ...small.params,
        payload: 'x'.repeat(2_000_000),
      },
    }
    const largeOut = serializeBoundedTraffic(large, 512)
    expect(largeOut.truncated).toBe(true)
    expect(largeOut.stored).not.toContain('secret-token-1')
    expect(largeOut.stored).not.toContain('sk-secret-2')
    expect(largeOut.stored).not.toContain('secret-header-3')
    expect(largeOut.stored).not.toContain('secret-env-4')
    const parsed = JSON.parse(largeOut.stored) as {
      truncated: boolean
      size: number
      preview: string
    }
    expect(parsed.truncated).toBe(true)
    expect(parsed.preview).toHaveLength(512)
    expect(parsed.preview).toContain('<redacted>')
    expect(parsed.size).toBeGreaterThan(2_000_000)
  })

  it('truncates multi-megabyte payloads with an exact preview prefix without full serialization', () => {
    const bigText = `prefix "line1"\nline2\t${'A'.repeat(3_000_000)}`
    const message = {
      jsonrpc: '2.0',
      id: 99,
      result: { content: [{ type: 'text', text: bigText }] },
    }
    const limit = 256
    const out = serializeBoundedTraffic(message, limit)
    expect(out.truncated).toBe(true)
    const parsed = JSON.parse(out.stored) as { truncated: boolean; size: number; preview: string }
    const expectedFull = JSON.stringify(message)
    expect(parsed.truncated).toBe(true)
    expect(parsed.preview).toBe(expectedFull.slice(0, limit))
    expect(parsed.size).toBe(expectedFull.length)
  })

  it('preserves UTF-16 surrogate pairs across the truncation boundary', () => {
    const emoji = '\u{1F680}'
    const message = { text: `${'a'.repeat(20)}${emoji}${'b'.repeat(500)}` }
    const expected = JSON.stringify(message)
    // Slice right between the high and low surrogate of the emoji inside the serialized JSON.
    const boundary = expected.indexOf(emoji) + 1
    const out = serializeBoundedTraffic(message, boundary)
    expect(out.truncated).toBe(true)
    const parsed = JSON.parse(out.stored) as { preview: string; size: number }
    expect(parsed.preview).toBe(expected.slice(0, boundary))
    expect(parsed.size).toBe(expected.length)
  })

  it('handles huge arrays and Buffers within bounded time and preview length', () => {
    const hugeArray = Array.from({ length: 100_000 }, (_, i) => i)
    const outArray = serializeBoundedTraffic({ items: hugeArray }, 128)
    expect(outArray.truncated).toBe(true)
    const parsedArray = JSON.parse(outArray.stored) as { preview: string; size: number }
    expect(parsedArray.preview).toHaveLength(128)
    expect(parsedArray.preview.startsWith('{"items":[0,1,2,3,')).toBe(true)
    expect(parsedArray.size).toBeGreaterThan(100_000)

    const hugeBuffer = Buffer.alloc(1_000_000, 65)
    const outBuf = serializeBoundedTraffic({ data: hugeBuffer }, 128)
    expect(outBuf.truncated).toBe(true)
    const parsedBuf = JSON.parse(outBuf.stored) as { preview: string; size: number }
    expect(parsedBuf.preview).toHaveLength(128)
    expect(parsedBuf.preview.startsWith('{"data":{"type":"Buffer","data":[65,65,')).toBe(true)
    expect(parsedBuf.size).toBeGreaterThan(1_000_000)
  })

  it('falls back to unserializable marker for circular references and BigInt', () => {
    const circular: Record<string, unknown> = { a: 1 }
    circular.self = circular
    expect(serializeBoundedTraffic(circular, 256)).toEqual({
      stored: '"<unserializable message>"',
      size: '"<unserializable message>"'.length,
      truncated: false,
    })

    expect(serializeBoundedTraffic({ n: 10n }, 256)).toEqual({
      stored: '"<unserializable message>"',
      size: '"<unserializable message>"'.length,
      truncated: false,
    })
  })
})

describe('Diagnostics.traffic', () => {
  it('stores truncated envelope for large messages and mirrors bounded output', () => {
    const mirrored: string[] = []
    let clock = 1000
    const diagnostics = new Diagnostics({
      mirrorTraffic: true,
      write: (line) => mirrored.push(line),
      now: () => clock++,
    })

    const huge = {
      jsonrpc: '2.0',
      id: 7,
      method: 'tool/result',
      result: { text: 'z'.repeat(MESSAGE_PREVIEW_CHARS + 50_000) },
    }
    diagnostics.traffic('claude-code', 'in', huge)

    const records = diagnostics.agentRecords('claude-code').traffic
    expect(records).toHaveLength(1)
    expect(records[0]!.method).toBe('tool/result')
    expect(records[0]!.size).toBeGreaterThan(MESSAGE_PREVIEW_CHARS)
    expect(records[0]!.message).toMatchObject({
      truncated: true,
      size: records[0]!.size,
    })
    expect((records[0]!.message as { preview: string }).preview).toHaveLength(MESSAGE_PREVIEW_CHARS)
    expect(mirrored).toHaveLength(1)
    expect(mirrored[0]!.startsWith('[acp claude-code] <- {"truncated":true,')).toBe(true)
  })

  it('coalesces adjacent streaming text deltas when mirrorTraffic is off', () => {
    let clock = 5000
    const diagnostics = new Diagnostics({ now: () => (clock += 10) })
    const chunk = (text: string) => ({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { text } } },
    })

    diagnostics.traffic('codex', 'in', chunk('hel'))
    diagnostics.traffic('codex', 'in', chunk('lo'))
    const records = diagnostics.agentRecords('codex').traffic
    expect(records).toHaveLength(1)
    expect(records[0]!.message).toMatchObject({
      coalesced: true,
      kind: 'session/update/agent_message_chunk',
      count: 2,
      chars: 5,
    })
  })

  it('trims traffic to trailing 200 KiB when an agent process is released while keeping stderr and events', () => {
    let clock = 10_000
    const diagnostics = new Diagnostics({ now: () => (clock += 10) })
    const payload = 'x'.repeat(25_000)

    // Write ~600 KiB of traffic while the agent is running (well below 8 MiB running cap).
    for (let i = 0; i < 24; i++) {
      diagnostics.traffic('claude-code', 'in', {
        jsonrpc: '2.0',
        method: 'session/update',
        seq: i,
        payload,
      })
    }
    diagnostics.stderr('claude-code', 'stderr tail line\n')
    diagnostics.event('claude-code', 'exit', 'code 0')

    const before = diagnostics.agentRecords('claude-code')
    expect(before.traffic).toHaveLength(24)

    diagnostics.releaseAgent('claude-code')

    const after = diagnostics.agentRecords('claude-code')
    const retainedBytes = after.traffic.reduce(
      (sum, record) => sum + JSON.stringify(record.message).length,
      0,
    )
    expect(after.traffic.length).toBeGreaterThan(0)
    expect(after.traffic.length).toBeLessThan(before.traffic.length)
    expect(retainedBytes).toBeLessThanOrEqual(RELEASED_TRAFFIC_BYTES)
    // Kept records are the newest trailing messages.
    expect((after.traffic[after.traffic.length - 1]!.message as { seq: number }).seq).toBe(23)
    expect(after.stderr).toContain('stderr tail line')
    expect(after.events.some((e) => e.event === 'exit')).toBe(true)
  })
})
