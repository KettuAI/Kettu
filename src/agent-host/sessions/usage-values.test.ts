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
const request = (at: number, input: number, output: number | null = 0) => ({
  lastRequest: { at, input, cacheRead: null, cacheWrite: null, output, ms: null },
})

/** A session in a turn that started at 1,000; `apply` gives its total after the changes. */
function session(before: SessionUsage | null) {
  const live = {
    replaying: false,
    turn: { startedAt: 1_000, ended: false },
    thread: { session: { usage: before } },
  } as unknown as Live
  const apply = (...patches: Partial<SessionView>[]) => {
    for (const changes of patches) {
      const patch = countRequest(live, { op: 'session.update', changes })
      Object.assign(live.thread.session, patch.changes)
    }
    return live.thread.session.usage?.tokens?.total
  }
  return { live, apply }
}

describe("the running turn's requests in the session's tokens", () => {
  it('counts each request once, as it ends', () => {
    const { live, apply } = session(usage(totals(100)))
    expect(apply(request(1_000, 50, null))).toBe(100)
    expect(apply(request(1_000, 50))).toBe(150)
    expect(apply(request(1_000, 60))).toBe(160)
    expect(apply(request(2_000, 7))).toBe(167)
    // Two that an agent reports at once can share the time.
    expect(apply(request(2_000, 5, 3))).toBe(175)
    // What the turn's own count is added to as it ends.
    expect(live.turn?.counted?.base).toEqual(totals(100))
  })

  it("keeps the count when a connection's usage brings the tokens from before the request", () => {
    // As Codex sends them: both made from the same view, the request first.
    const known = session(usage(totals(100)))
    expect(known.apply(request(1_000, 50), { usage: usage(totals(100)) })).toBe(150)
    expect(known.apply(request(2_000, 7), { usage: usage(totals(150)) })).toBe(157)
    const first = session(null)
    expect(first.apply(request(1_000, 50), { usage: usage(null) })).toBe(50)
  })

  it('goes by the tokens of the session when a request comes with a usage', () => {
    const { live, apply } = session(usage(totals(100)))
    expect(apply({ usage: usage(null), ...request(1_000, 50) })).toBe(150)
    expect(apply({ usage: usage(totals(100)), ...request(2_000, 7) })).toBe(157)
    expect(live.turn?.counted?.base).toEqual(totals(100))
  })

  it('leaves out a request from before the turn, a replay, and a turn that is over', () => {
    const { live, apply } = session(usage(totals(100)))
    expect(apply(request(999, 50))).toBe(100)
    live.replaying = true
    expect(apply(request(2_000, 50))).toBe(100)
    live.replaying = false
    live.turn!.ended = true
    expect(apply(request(2_000, 50))).toBe(100)
  })

  it("gives way to the agent's own count, unless that is zero", () => {
    const { live, apply } = session(usage(totals(100)))
    expect(tokensAfterTurn(live.turn!, totals(100), totals(30)).total).toBe(130)
    apply(request(1_000, 50), request(2_000, 7))
    const shown = live.thread.session.usage!.tokens
    expect(tokensAfterTurn(live.turn!, shown, totals(60)).total).toBe(160)
    expect(tokensAfterTurn(live.turn!, shown, totals(0)).total).toBe(157)
  })
})
