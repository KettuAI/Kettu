import { describe, expect, it } from 'vitest'
import {
  addSpeedSample,
  agentTimedRequest,
  displaySpeed,
  timeRequest,
  type OutputSpeed,
} from './output-speed'

describe('output speed', () => {
  it('times a request from when it went out to its end, the wait for its first token included', () => {
    expect(timeRequest(600, 1_000, 4_000, 7_000)).toEqual({
      tokens: 600,
      ms: 6_000,
      approx: false,
      firstTokenMs: 3_000,
    })
    // Output that came whole is timed the same way, its first token at the end.
    expect(timeRequest(600, 1_000, 7_000, 7_000)).toMatchObject({ ms: 6_000, firstTokenMs: 6_000 })
    expect(timeRequest(600, 1_000, null, 7_000)).toMatchObject({ ms: 6_000, firstTokenMs: null })
    // Without a start it means nothing comparable.
    expect(timeRequest(600, null, 4_000, 7_000)).toBeNull()
    expect(timeRequest(600, 8_000, null, 7_000)).toBeNull()
  })

  it("counts the thinking before an agent's first token in the time its tokens took", () => {
    // 1,200 tokens, 300 of them thinking done in the 6 s before the first visible token.
    expect(agentTimedRequest(1_200, 6_000, 2_000)).toEqual({
      tokens: 1_200,
      ms: 8_000,
      approx: false,
      firstTokenMs: 6_000,
    })
    // The streaming alone would leave the thinking out.
    expect(agentTimedRequest(1_200, null, 2_000)).toBeNull()
    expect(agentTimedRequest(1_200, 6_000, null)).toBeNull()
  })

  it('averages a turn by time and starts a new one at a new turn start', () => {
    let speed = addSpeedSample(null, timeRequest(300, 0, 1_000, 3_000)!, 0)!
    speed = addSpeedSample(speed, timeRequest(900, 5_000, 6_000, 11_000)!, 0)!
    expect(speed.turn).toEqual({ since: 0, tokens: 1_200, ms: 9_000, requests: 2, approx: 0 })
    expect(speed.recent).toEqual([
      { rate: 100, approx: false, tokens: 300 },
      { rate: 150, approx: false, tokens: 900 },
    ])
    expect(displaySpeed(speed)).toMatchObject({ rate: 1_200 / 9, scope: 'turn', approx: false })

    speed = addSpeedSample(speed, timeRequest(200, 20_000, 21_000, 22_000)!, 20_000)!
    expect(speed.turn).toMatchObject({ since: 20_000, tokens: 200, requests: 1 })
    expect(speed.session).toMatchObject({ tokens: 1_400, ms: 11_000, requests: 3 })
  })

  it('leaves out requests too short to say anything', () => {
    expect(addSpeedSample(null, timeRequest(40, 0, 100, 3_000)!, 0)).toBeNull()
    expect(addSpeedSample(null, timeRequest(400, 0, 100, 400)!, 0)).toBeNull()
  })

  it('does not average new readings with speed kept under the earlier meaning', () => {
    const earlier: OutputSpeed = {
      last: { tokens: 1_000, ms: 1_000, approx: false, firstTokenMs: 5_000 },
      recent: [{ rate: 1_000, approx: false }],
      turn: { since: 0, tokens: 1_000, ms: 1_000, requests: 1, approx: 0 },
      session: { tokens: 1_000, ms: 1_000, requests: 1, approx: 0 },
    }
    const speed = addSpeedSample(earlier, timeRequest(500, 0, 2_000, 10_000)!, 0)!
    expect(speed).toEqual({
      basis: 'overall',
      last: { tokens: 500, ms: 10_000, approx: false, firstTokenMs: 2_000 },
      recent: [{ rate: 50, approx: false, tokens: 500 }],
      turn: { since: 0, tokens: 500, ms: 10_000, requests: 1, approx: 0 },
      session: { tokens: 500, ms: 10_000, requests: 1, approx: 0 },
    })
  })
})
