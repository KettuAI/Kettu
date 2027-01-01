import { describe, expect, it } from 'vitest'
import type { SessionUsage, SessionView, TokenTotals } from '@shared/thread'
import type { Live } from './live'
import { countRequest, tokensAfterTurn } from './usage-values'

const totals = (total: number): TokenTotals => ({
  total,
  input: total,
  output: 0,
  thought: null,
  cacheRead: null,
  cacheWrite: null,
})
const usage = (tokens: TokenTotals | null): SessionUsage => ({
  used: 10,
  size: 100,
  cost: null,
  tokens,
})
const request = (at: number, input: number, output: number | null = 0, id?: number) => ({
  lastRequest: { id, at, input, cacheRead: null, cacheWrite: null, output, ms: null },
})

/** A session in a turn that started at 1,000; `apply` gives its total after these changes. */
function session(before: SessionUsage | null, agentId = 'claude-code') {
  const live = {
    record: { origin: 'user', agentId },
    replaying: false,
    turn: { startedAt: 1_000, ended: false },
    thread: { session: { usage: before } },
  } as unknown as Live
  const tokens = () => live.thread.session.usage?.tokens ?? null
  const apply = (...patches: Partial<SessionView>[]) => {
    for (const changes of patches) {
      const patch = countRequest(live, { op: 'session.update', changes })
      Object.assign(live.thread.session, patch.changes)
    }
    return tokens()?.total
  }
  /** The tokens this count would leave if the turn ended with it. */
  const after = (own: TokenTotals): TokenTotals => {
    const { untold } = live
    const left = tokensAfterTurn(live, live.turn!, own)!
    live.untold = untold
    return left
  }
  /** Ends the turn with this count, or before it came, and starts the next one. */
  const end = (own: number | null, stopped = own === null) => {
    live.turn!.cancelRequested = stopped
    const left = tokensAfterTurn(live, live.turn!, own === null ? null : totals(own))
    live.thread.session.usage = usage(left)
    live.turn = { startedAt: live.turn!.startedAt + 1_000, ended: false } as unknown as Live['turn']
    return left?.total
  }
  return { live, tokens, apply, after, end }
}

describe("the running turn's requests in the session's tokens", () => {
  it('counts each request once, as it ends', () => {
    const { apply } = session(usage(totals(100)))
    expect(apply(request(1_000, 50, null, 1))).toBe(100)
    expect(apply(request(1_000, 50, 1, 1))).toBe(151)
    // A new count of the same request, then another that went out at the same time.
    expect(apply(request(1_000, 60, 4, 1))).toBe(164)
    expect(apply(request(1_000, 60, 4, 2))).toBe(228)
    // Without a number each is a request of its own, whatever they have in common.
    expect(apply(request(2_000, 7), request(2_000, 7))).toBe(242)
  })

  it('counts one that is reported again once, also when that comes in the next turn', () => {
    const { live, apply, after } = session(usage(totals(100)))
    expect(apply(request(1_000, 50, 1, 700))).toBe(151)
    expect(apply(request(1_500, 50, 1, 700), { usage: usage(totals(151)) })).toBe(151)
    live.thread.session.usage = usage(after(totals(60)))
    live.turn = { startedAt: 3_000, ended: false } as unknown as Live['turn']
    expect(apply(request(3_100, 50, 1, 700), { usage: usage(totals(160)) })).toBe(160)
    expect(after(totals(20)).total).toBe(180)
    expect(apply(request(3_200, 7, 1, 708))).toBe(168)
    expect(after(totals(20)).total).toBe(180)
  })

  it('goes on from a turn whose own count comes with the next one', () => {
    const { apply, after, end } = session(usage(totals(100)))
    expect(apply(request(1_000, 50))).toBe(150)
    expect(end(null)).toBe(150)
    // Until this turn makes a request, the session's tokens are what they are.
    expect(apply({ usage: usage(totals(140)) }, { usage: usage(totals(150)) })).toBe(150)
    expect(apply(request(2_000, 7))).toBe(157)
    expect(after(totals(60)).total).toBe(160)
    // Less than what is shown cannot hold both, as when the count was lost with its process.
    expect(after(totals(7)).total).toBe(157)
    expect(after(totals(9)).total).toBe(159)
    // What is cleared is over for both.
    expect(apply({ usage: null })).toBeUndefined()
    expect(apply(request(2_100, 3))).toBe(3)
    expect(after(totals(4)).total).toBe(4)
  })

  // Each turn: its requests, the count it ends with, what the session has then, and whether it was
  // stopped with that count. One without a count was stopped before it came.
  type Turns = [requests: number[], own: number | null, total: number, stopped?: true][]
  const STOPPED: Turns[number] = [[110], null, 110]
  it.each<[string, Turns]>([
    [
      'its own, a little less than the requests',
      [
        [[110], 109, 109],
        [[220], 220, 329],
      ],
    ],
    ['a stopped turn and its own', [STOPPED, [[220], 330, 330], [[440], 440, 770]]],
    ['only its own, the other lost', [STOPPED, [[220], 220, 330], [[440], 440, 770]]],
    ['the second of two, the first lost', [STOPPED, [[220], null, 330], [[440], 660, 770]]],
    ['nothing', [STOPPED, [[220], 0, 330], [[440], 770, 770]]],
    ['its first part', [STOPPED, [[220, 330], 330, 660, true], [[440], 770, 1_100]]],
    ['only a stopped turn', [STOPPED, [[90], 110, 200, true], [[440], 530, 640]]],
    ['its first part, the other lost', [STOPPED, [[20, 30], 20, 160, true], [[440], 470, 600]]],
    ['its first part, the rest lost', [STOPPED, [[220, 90], 330, 420, true], [[440], 440, 860]]],
  ])('finds out what a count of Claude Code holds: %s', (_, turns) => {
    const { live, apply, end } = session(null)
    for (const [requests, own, total, stopped] of turns) {
      for (const input of requests) apply(request(live.turn!.startedAt, input))
      expect(end(own, stopped)).toBe(total)
    }
  })

  it('leaves what the agent does not count as it was once the turn has ended', () => {
    // These report no cache for the turn, but zero for each request.
    const { tokens, apply, after } = session(usage(totals(100)))
    apply({
      lastRequest: { at: 1_000, input: 5, cacheRead: 0, cacheWrite: 0, output: 1, ms: null },
    })
    expect(tokens()).toEqual({ ...totals(106), input: 105, output: 1, cacheRead: 0, cacheWrite: 0 })
    expect(after(totals(6))).toEqual(totals(106))
    const first = session(null)
    first.apply({
      lastRequest: { at: 1_000, input: 5, cacheRead: 0, cacheWrite: 0, output: 1, ms: 1 },
    })
    expect(first.after(totals(6))).toEqual(totals(6))
  })

  it('takes no counts that are none', () => {
    const { apply } = session(usage(totals(100)))
    expect(apply(request(1_000, Number.NaN), request(1_000, 5, Number.NaN))).toBe(100)
    expect(apply(request(1_000, -5), request(1_000, 5, -1))).toBe(100)
    expect(apply(request(1_000, Infinity), request(1_000, 5, Infinity))).toBe(100)
    expect(apply(request(1_000, '5' as unknown as number))).toBe(100)
    // Nor do they take away what is counted.
    expect(apply(request(1_000, 5))).toBe(105)
    expect(apply({ ...request(1_000, Number.NaN), usage: usage(totals(100)) })).toBe(105)
  })

  it('counts a request once it names counts, whatever came before', () => {
    const { apply } = session(usage(totals(100)))
    expect(apply(request(1_000, Number.NaN, 0, 1), request(1_000, 50, 0, 1))).toBe(150)
    expect(apply(request(1_100, 7, -1, 2), request(1_100, 7, 0, 2))).toBe(157)
    // One of the turn before that comes late changes nothing, nor does a new count of it.
    expect(apply(request(900, 30, 0, 3), request(900, 40, 0, 3))).toBe(157)
    expect(apply(request(1_100, 9, 0, 2))).toBe(159)
  })

  it('starts over once the tokens are cleared', () => {
    const { live, apply, after } = session(usage(totals(100)))
    expect(apply(request(1_000, 50))).toBe(150)
    expect(apply({ usage: null })).toBeUndefined()
    expect(live.turn!.counted).toBeUndefined()
    // Nothing is counted, so what the connection says next stands.
    expect(apply({ usage: usage(totals(30)) })).toBe(30)
    expect(apply(request(2_000, 7))).toBe(37)
    expect(after(totals(9)).total).toBe(39)
  })

  it('adds up every kind of token', () => {
    const { tokens, apply } = session(usage({ ...totals(100), cacheRead: 10 }))
    const counts = { at: 1_000, input: 1, cacheRead: 40, cacheWrite: 5, output: 3, ms: null }
    apply({ lastRequest: { ...counts, id: 1 } }, { lastRequest: { ...counts, id: 1, input: 2 } })
    const sum = { total: 150, input: 102, output: 3, thought: null, cacheRead: 50, cacheWrite: 5 }
    expect(tokens()).toEqual(sum)
  })

  it("keeps the count when a connection's usage brings the tokens from before the request", () => {
    // As Codex sends them: both made from the same view, the request first.
    const known = session(usage(totals(100)))
    expect(known.apply(request(1_000, 50), { usage: usage(totals(100)) })).toBe(150)
    expect(known.apply(request(2_000, 7), { usage: usage(totals(150)) })).toBe(157)
    expect(known.apply({ usage: usage(null), ...request(3_000, 3) })).toBe(160)
    expect(known.live.thread.session.usage).toMatchObject({ used: 10, size: 100 })
    // So does a new count of the same request, whichever count the usage was made from.
    const again = session(usage(totals(100)))
    expect(again.apply(request(1_000, 0, 10, 1))).toBe(110)
    expect(again.apply(request(1_000, 5_000, 10, 1), { usage: usage(totals(110)) })).toBe(5_110)
    expect(again.apply({ usage: usage(totals(100)) })).toBe(5_110)
    expect(again.after(totals(5_010)).total).toBe(5_110)
  })

  it('counts from the first request on, before the session has a usage', () => {
    const first = session(null)
    expect(first.apply(request(1_000, 50))).toBe(50)
    expect(first.apply({ usage: usage(null) })).toBe(50)
    expect(first.after(totals(60)).total).toBe(60)
  })

  it('leaves the rest alone', () => {
    const { live, apply } = session(usage(totals(100)))
    // One from before the turn, a replay and a turn that is over.
    expect(apply(request(999, 50))).toBe(100)
    live.replaying = true
    expect(apply(request(2_000, 50))).toBe(100)
    live.replaying = false
    // A usage that is cleared stays so.
    expect(apply({ ...request(2_000, 50), usage: null })).toBeUndefined()
    live.thread.session.usage = usage(totals(100))
    // The host reads a subagent's tokens itself.
    live.record.origin = 'subagent'
    expect(apply(request(2_000, 50))).toBe(100)
    live.record.origin = 'user'
    live.turn!.ended = true
    expect(apply(request(2_000, 50))).toBe(100)
  })

  it("gives way to the agent's own count, unless that is zero", () => {
    const { live, apply, after } = session(usage(totals(100)), 'codex')
    expect(after(totals(30)).total).toBe(130)
    apply(request(1_000, 50), request(2_000, 7))
    expect(after(totals(60)).total).toBe(160)
    expect(after(totals(40)).total).toBe(140)
    expect(after(totals(0)).total).toBe(157)
    // Other changes of the usage meanwhile keep the count.
    const cache = { lastRequestAt: 2_000, ttl: null }
    expect(apply({ usage: { ...live.thread.session.usage!, cache } })).toBe(157)
    expect(after(totals(60)).total).toBe(160)
  })
})
