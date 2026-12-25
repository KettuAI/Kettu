import { describe, expect, it } from 'vitest'
import {
  CONFIRM_WAITS_MS,
  LOCAL_CONFIRM_WAITS_MS,
  confirmSend,
  fingerprint,
  isPendingSend,
  mayHaveArrived,
  nextSend,
} from './pending-send'

const failure = (code: string) => Object.assign(new Error(code), { code })

describe('nextSend', () => {
  let made = 0
  const newId = () => `id-${++made}`
  const sent = { scope: 's1', message: fingerprint('hello'), options: fingerprint(['opus']) }

  it('keeps the id of an unchanged message and takes a new one for any change', () => {
    const before = nextSend(null, sent, newId)
    expect(nextSend(before, { ...sent }, newId)).toBe(before)
    for (const change of [
      { scope: 's2' },
      { message: fingerprint('hello!') },
      { options: fingerprint(['sonnet']) },
    ]) {
      expect(nextSend(before, { ...sent, ...change }, newId).requestId).not.toBe(before.requestId)
    }
  })

  it('reads back what was stored and refuses the rest', () => {
    const pending = nextSend(null, sent, newId)
    expect(isPendingSend(JSON.parse(JSON.stringify(pending)))).toBe(true)
    expect(isPendingSend({ ...pending, unsure: true, unconfirmed: true })).toBe(true)
    for (const bad of [
      null,
      'x',
      { ...pending, requestId: ' ' },
      { ...pending, unsure: 'yes' },
      { ...pending, unconfirmed: false },
    ]) {
      expect(isPendingSend(bad)).toBe(false)
    }
  })
})

describe('mayHaveArrived', () => {
  it('holds for a lost answer and not for a refusal', () => {
    for (const code of ['timeout', 'host_offline', 'host_restarted', 'unavailable']) {
      expect(mayHaveArrived(failure(code))).toBe(true)
    }
    expect(mayHaveArrived(failure('invalid_params'))).toBe(false)
    expect(mayHaveArrived(new Error('no code'))).toBe(false)
  })
})

describe('confirmSend', () => {
  const run = (answers: (boolean | Error)[], current = () => true) => {
    let asked = 0
    const result = confirmSend({
      ask: async () => {
        const answer = answers[Math.min(asked++, answers.length - 1)]!
        if (answer instanceof Error) throw answer
        return { sent: answer }
      },
      current,
      wait: async () => {},
    })
    return result.then((arrived) => ({ arrived, asked }))
  }

  it('asks on until the message arrived, over failures too', async () => {
    expect(await run([false, failure('host_offline'), true])).toEqual({ arrived: true, asked: 3 })
  })

  it('stops at a host too old to tell, when nobody waits, and after half an hour', async () => {
    expect(await run([failure('unknown_method')])).toEqual({ arrived: false, asked: 1 })
    expect(await run([true], () => false)).toEqual({ arrived: false, asked: 0 })
    expect(await run([false])).toEqual({ arrived: false, asked: CONFIRM_WAITS_MS.length })
  })

  it('uses a custom bounded wait schedule when provided (#11278)', async () => {
    let asked = 0
    const arrived = await confirmSend({
      ask: async () => {
        asked += 1
        return { sent: false }
      },
      current: () => true,
      wait: async () => {},
      waits: LOCAL_CONFIRM_WAITS_MS,
    })
    expect(arrived).toBe(false)
    expect(asked).toBe(LOCAL_CONFIRM_WAITS_MS.length)
  })
})
