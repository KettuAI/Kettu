import { describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import {
  acpModelRequests,
  AcpMessages,
  SESSION_BYTES,
  SESSION_MESSAGES,
  SESSIONS,
} from './acp-messages'

const AGENT: AgentId = 'fake-agent'

function smallMessage(sessionId: string, label: string) {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, label },
  }
}

/**
 * Produces a message whose initial estimate (~158 KiB, <= 256 KiB so lazily serialized) is much
 * larger than its actual JSON string (~10 KiB).
 */
function overestimatedMessage(sessionId: string, index: number) {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      index,
      nums: new Array<number>(5_000).fill(1),
    },
  }
}

/**
 * Produces a message whose payload sits past estimateMessageBytes' depth-6 cutoff, so its initial
 * estimate (~160 bytes) is far smaller than its actual JSON string (~200 KiB, <= 256 KiB).
 */
function underestimatedMessage(sessionId: string, index: number, payloadLength = 200_000) {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      index,
      a: {
        b: {
          c: {
            d: {
              e: {
                payload: 'x'.repeat(payloadLength),
              },
            },
          },
        },
      },
    },
  }
}

/**
 * Produces a message whose initial estimate (~200 KiB, <= 256 KiB) matches its string length
 * closely, without triggering eager folding.
 */
function sizedMessage(sessionId: string, index: number, payloadLength = 200_000) {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      index,
      payload: 'a'.repeat(payloadLength),
    },
  }
}

/**
 * Produces a message whose raw string stays under 256 KiB for estimateMessageBytes, but doubles
 * past 256 KiB when JSON-escaped so lazy serialization folds it down to ~120 bytes.
 */
function lazilyFoldedMessage(sessionId: string, index: number) {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      index,
      quotes: '"'.repeat(200_000),
    },
  }
}

function serializedBytes(store: AcpMessages, sessionId: string): number {
  return store.of(AGENT, sessionId).reduce((sum, msg) => sum + msg.text.length, 0)
}

describe('AcpMessages byte budget synchronization', () => {
  it('does not leak phantom bytes or truncate history to 1 entry after lazily serializing overestimated messages', () => {
    const store = new AcpMessages(() => 1_000)
    const sessionId = 'overestimated-no-phantom-leak'

    // Three rounds of viewing and evicting overestimated messages would leak > 5 MiB of phantom
    // bytes if SessionLog.bytes were not adjusted when LazyStoredMessage.text shrinks estimatedBytes.
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 13; i++) {
        store.add(AGENT, 'in', overestimatedMessage(sessionId, round * 100 + i))
      }
      for (const msg of store.of(AGENT, sessionId)) {
        expect(msg.text.length).toBeLessThan(12_000)
      }
      // Force eviction of those viewed entries using ~200 KiB messages.
      for (let i = 0; i < 12; i++) {
        store.add(AGENT, 'in', sizedMessage(sessionId, round * 100 + i, 200_000))
      }
    }

    // Subsequent small messages must be retained rather than truncating history to 1 entry.
    for (let i = 0; i < 20; i++) {
      store.add(AGENT, 'in', smallMessage(sessionId, `tail-${i}`))
    }

    const kept = store.of(AGENT, sessionId)
    expect(kept.length).toBeGreaterThanOrEqual(20)
    expect(serializedBytes(store, sessionId)).toBeLessThanOrEqual(SESSION_BYTES)
    expect(kept.slice(-20).map((m) => JSON.parse(m.text).params.label)).toEqual(
      Array.from({ length: 20 }, (_, i) => `tail-${i}`),
    )
  })

  it('reclaims freed budget immediately when overestimated messages are lazily serialized', () => {
    const store = new AcpMessages(() => 1_000)
    const sessionId = 'overestimated-reclaim-budget'

    // 13 overestimated entries start near ~2.06 MiB estimated, but serialize to ~130 KiB total.
    for (let i = 0; i < 13; i++) {
      store.add(AGENT, 'in', overestimatedMessage(sessionId, i))
    }
    const initial = store.of(AGENT, sessionId)
    expect(initial).toHaveLength(13)
    for (const msg of initial) void msg.text

    // Adding 10 * ~180 KiB (~1.8 MiB) fits within 2 MiB alongside the ~130 KiB serialized entries.
    for (let i = 0; i < 10; i++) {
      store.add(AGENT, 'in', sizedMessage(sessionId, i, 180_000))
    }

    const kept = store.of(AGENT, sessionId)
    expect(kept).toHaveLength(23)
    expect(serializedBytes(store, sessionId)).toBeLessThanOrEqual(SESSION_BYTES)
  })

  it('enforces the 2 MiB budget when underestimated messages grow during lazy serialization', () => {
    const store = new AcpMessages(() => 1_000)
    const sessionId = 'underestimated-enforces-budget'

    // 12 deeply nested entries (~200 KiB real each = ~2.4 MiB) initially estimate at ~2 KiB total.
    for (let i = 0; i < 12; i++) {
      store.add(AGENT, 'in', underestimatedMessage(sessionId, i, 200_000))
    }
    const beforeRead = store.of(AGENT, sessionId)
    expect(beforeRead).toHaveLength(12)

    // Lazy serialization updates SessionLog.bytes to the real ~2.4 MiB footprint.
    for (const msg of beforeRead) {
      expect(msg.text.length).toBeGreaterThan(200_000)
    }

    // The next add immediately evicts oldest messages to bring the session back within 2 MiB.
    store.add(AGENT, 'in', smallMessage(sessionId, 'trigger-eviction'))

    const afterAdd = store.of(AGENT, sessionId)
    expect(afterAdd.length).toBe(11)
    expect(serializedBytes(store, sessionId)).toBeLessThanOrEqual(SESSION_BYTES)
    expect(JSON.parse(afterAdd[0]!.text).params.index).toBe(2)
  })

  it('does not drift SessionLog.bytes negative after evicting lazily serialized underestimated messages', () => {
    const store = new AcpMessages(() => 1_000)
    const sessionId = 'underestimated-no-negative-drift'

    for (let i = 0; i < 12; i++) {
      store.add(AGENT, 'in', underestimatedMessage(sessionId, i, 200_000))
    }
    for (const msg of store.of(AGENT, sessionId)) void msg.text

    // Evict all 12 deeply nested messages via the message-count cap.
    for (let i = 0; i < SESSION_MESSAGES; i++) {
      store.add(AGENT, 'in', smallMessage(sessionId, `pad-${i}`))
    }

    // Adding 12 * ~200 KiB (~2.4 MiB) must still trigger SESSION_BYTES eviction, proving bytes did
    // not drift negative when the 12 underestimated entries were evicted.
    for (let i = 0; i < 12; i++) {
      store.add(AGENT, 'in', sizedMessage(sessionId, i, 200_000))
    }

    const kept = store.of(AGENT, sessionId)
    expect(serializedBytes(store, sessionId)).toBeLessThanOrEqual(SESSION_BYTES)
    expect(kept.length).toBeLessThanOrEqual(10)
    expect(JSON.parse(kept.at(-1)!.text).params.index).toBe(11)
  })

  it('synchronizes bytes when lazy serialization folds a message past MESSAGE_CHARS', () => {
    const store = new AcpMessages(() => 1_000)
    const sessionId = 'lazily-folded-sync'

    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 10; i++) {
        store.add(AGENT, 'in', lazilyFoldedMessage(sessionId, round * 100 + i))
      }
      for (const msg of store.of(AGENT, sessionId)) {
        expect(msg.text.length).toBeLessThan(1_000)
      }
      for (let i = 0; i < 12; i++) {
        store.add(AGENT, 'in', sizedMessage(sessionId, round * 100 + i, 200_000))
      }
    }

    for (let i = 0; i < 15; i++) {
      store.add(AGENT, 'in', smallMessage(sessionId, `after-fold-${i}`))
    }

    const kept = store.of(AGENT, sessionId)
    expect(kept.length).toBeGreaterThanOrEqual(15)
    expect(serializedBytes(store, sessionId)).toBeLessThanOrEqual(SESSION_BYTES)
  })

  it('ignores evicted messages when their text getter is accessed after eviction', () => {
    // Case A: evicted underestimated messages must not add phantom bytes back into the live log.
    const storeA = new AcpMessages(() => 1_000)
    const sessionA = 'evicted-underestimated-late-read'

    for (let i = 0; i < 12; i++) {
      storeA.add(AGENT, 'in', underestimatedMessage(sessionA, i, 200_000))
    }
    const evictedUnderestimated = [...storeA.of(AGENT, sessionA)]

    for (let i = 0; i < SESSION_MESSAGES; i++) {
      storeA.add(AGENT, 'in', smallMessage(sessionA, `fill-${i}`))
    }
    // Read .text only AFTER all 12 entries have already been evicted.
    for (const msg of evictedUnderestimated) {
      expect(msg.text.length).toBeGreaterThan(200_000)
    }

    for (let i = 0; i < 10; i++) {
      storeA.add(AGENT, 'in', smallMessage(sessionA, `after-${i}`))
    }
    expect(storeA.of(AGENT, sessionA)).toHaveLength(SESSION_MESSAGES)

    // Case B: evicted overestimated messages must not subtract bytes from the live log.
    const storeB = new AcpMessages(() => 1_000)
    const sessionB = 'evicted-overestimated-late-read'

    for (let i = 0; i < 13; i++) {
      storeB.add(AGENT, 'in', overestimatedMessage(sessionB, i))
    }
    const evictedOverestimated = [...storeB.of(AGENT, sessionB)]

    // Evict all 13 overestimated entries while still unserialized.
    for (let i = 0; i < 11; i++) {
      storeB.add(AGENT, 'in', sizedMessage(sessionB, i, 200_000))
    }
    for (const msg of evictedOverestimated) {
      expect(msg.text.length).toBeLessThan(12_000)
    }

    // Live budget must remain accurate so additional 200 KiB entries stay capped at SESSION_BYTES.
    for (let i = 11; i < 15; i++) {
      storeB.add(AGENT, 'in', sizedMessage(sessionB, i, 200_000))
    }
    expect(serializedBytes(storeB, sessionB)).toBeLessThanOrEqual(SESSION_BYTES)
    expect(storeB.of(AGENT, sessionB).length).toBeLessThanOrEqual(10)
  })

  it('treats repeated text reads as idempotent and detaches messages on session LRU eviction', () => {
    const store = new AcpMessages(() => 1_000)
    const sessionId = 'idempotent-and-lru'

    store.add(AGENT, 'in', underestimatedMessage(sessionId, 0, 200_000))
    const [entry] = store.of(AGENT, sessionId)
    const first = entry!.text
    const second = entry!.text
    expect(second).toBe(first)

    // Adding 10 more ~200 KiB messages (~2.2 MiB total with entry) should evict only the oldest
    // entry once, proving the second `.text` read did not double-count the delta.
    for (let i = 1; i <= 10; i++) {
      store.add(AGENT, 'in', sizedMessage(sessionId, i, 200_000))
    }
    const kept = store.of(AGENT, sessionId)
    expect(kept).toHaveLength(10)
    expect(serializedBytes(store, sessionId)).toBeLessThanOrEqual(SESSION_BYTES)

    // Retain an unserialized message from a session that gets evicted by the SESSIONS LRU cap.
    const lruStore = new AcpMessages(() => 1_000)
    lruStore.add(AGENT, 'in', underestimatedMessage('old-session', 0, 100_000))
    const [evictedSessionMsg] = lruStore.of(AGENT, 'old-session')
    for (let s = 0; s < SESSIONS; s++) {
      lruStore.add(AGENT, 'in', smallMessage(`active-${s}`, 'ping'))
    }
    expect(lruStore.of(AGENT, 'old-session')).toEqual([])
    expect(evictedSessionMsg!.text.length).toBeGreaterThan(100_000)
  })
})

describe('a turn longer than what is kept (#9946)', () => {
  function talk() {
    let now = 1_000
    const store = new AcpMessages(() => now++)
    const reader = acpModelRequests(store)
    const target = {
      agentId: AGENT,
      cwd: '/p',
      acpSessionId: 's',
      configDir: null,
      parentAcpSessionId: null,
    }
    const update = (update: Record<string, unknown>, sessionId = 's') =>
      store.add(AGENT, 'in', { method: 'session/update', params: { sessionId, update } })
    return {
      page: async () => (await reader.page(target, null))!,
      prompt: (id: number, text: string) =>
        store.add(AGENT, 'out', {
          id,
          method: 'session/prompt',
          params: { sessionId: 's', prompt: [{ type: 'text', text }] },
        }),
      answer: (id: number, result: Record<string, unknown>) =>
        store.add(AGENT, 'in', { id, result }),
      update,
      chunks: (count: number, more: Record<string, unknown> = {}) => {
        for (let i = 0; i < count; i++) {
          update({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'a' },
            ...more,
          })
        }
      },
    }
  }

  it('still shows, with its own start and prompt and how much of it is gone', async () => {
    const run = talk()
    run.prompt(1, 'Fix the build')
    run.chunks(SESSION_MESSAGES + 499)
    const page = await run.page()
    expect(page.turns).toMatchObject([
      {
        id: 'turn-1',
        prompt: 'Fix the build',
        startedAt: 1_000,
        requests: [{ status: 'running', endedAt: null, records: SESSION_MESSAGES, dropped: 500 }],
      },
    ])
    expect(page.latest).toBeUndefined()

    run.answer(1, { stopReason: 'end_turn', usage: { inputTokens: 70, outputTokens: 9 } })
    run.prompt(2, 'Thanks')
    const [long, next] = (await run.page()).turns
    expect(long).toMatchObject({
      id: 'turn-1',
      requests: [{ status: 'done', sentAt: 1_000, endedAt: 3_500, stop: 'end_turn' }],
    })
    expect(long!.requests[0]!.tokens).toMatchObject({ input: 70, output: 9 })
    expect(next).toMatchObject({ prompt: 'Thanks', requests: [{ status: 'running' }] })
    expect(next!.requests[0]!.dropped).toBeUndefined()
  })

  it('gives no tokens it would have to add up from messages that are gone', async () => {
    const run = talk()
    const counted = { _meta: { usage: { inputTokens: 5, outputTokens: 1 } } }
    run.prompt(1, 'Count')
    run.chunks(10, counted)
    expect((await run.page()).turns[0]!.requests[0]!.tokens.output).toBe(10)
    run.chunks(SESSION_MESSAGES, counted)
    expect((await run.page()).turns[0]!.requests[0]!.tokens).toMatchObject({
      input: null,
      output: null,
    })
  })

  it('ends one on the idle update of ACP v2, and says when whole turns are gone', async () => {
    const run = talk()
    run.prompt(1, 'First')
    run.answer(1, { stopReason: 'end_turn' })
    run.prompt(2, 'Second')
    run.answer(2, { messageId: 'm' })
    run.chunks(SESSION_MESSAGES)
    run.update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
    // Belongs to no turn, so it is in none.
    run.update({ sessionUpdate: 'available_commands_update', availableCommands: [] })
    const page = await run.page()
    expect(page.latest).toBe(true)
    expect(page.turns).toMatchObject([
      { prompt: 'Second', requests: [{ status: 'done', stop: 'end_turn', dropped: 4 }] },
    ])
  })

  it('goes on after other sessions pushed out all of its messages', async () => {
    const run = talk()
    run.prompt(1, 'Wait for it')
    for (let i = 0; i < SESSIONS; i++) run.update({ sessionUpdate: 'plan' }, `other-${i}`)
    expect((await run.page()).turns).toEqual([])
    run.chunks(1)
    expect((await run.page()).turns).toMatchObject([
      { prompt: 'Wait for it', startedAt: 1_000, requests: [{ records: 1, dropped: 1 }] },
    ])
  })
})
