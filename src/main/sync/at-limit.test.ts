import { describe, expect, it } from 'vitest'
import { portableAtLimit, withPortableAtLimit } from './at-limit'

const own = { agent: 'claude-code~work' }
const shared = { agent: 'antigravity', model: 'gemini-4-neon' }

describe('at-limit rules in sync', () => {
  it('keeps steps and rules that name an agent of this device', () => {
    const current = {
      codex: { mode: 'swap', to: [own, shared] },
      'claude-code': { mode: 'swap', to: [own] },
      'claude-code~work': { mode: 'stop', to: [] },
    }
    const sent = portableAtLimit(current)
    expect(sent).toEqual({ codex: { mode: 'swap', to: [shared] } })

    // What this device sent comes back, with another device's rule beside it.
    const back = { ...sent, antigravity: { mode: 'stop', to: [] }, 'claude-code': null }
    expect(withPortableAtLimit(current, back)).toEqual({
      ...current,
      antigravity: { mode: 'stop', to: [] },
    })
  })

  it('takes a rule changed elsewhere, and sends the same again', () => {
    const current = { codex: { mode: 'swap', to: [own, shared] } }
    const changed = { codex: { mode: 'swap', to: [{ agent: 'claude-code' }] } }
    const next = withPortableAtLimit(current, changed)
    expect(next).toEqual({ codex: { mode: 'swap', to: [{ agent: 'claude-code' }, own] } })
    expect(portableAtLimit(next)).toEqual(changed)
    expect(withPortableAtLimit(current, { codex: null })).toEqual({ codex: null })
  })

  it('syncs autoNext and onFailure even when explicit steps are device-local', () => {
    const current = {
      codex: { mode: 'swap', to: [own], autoNext: true, onFailure: true },
    }
    const sent = portableAtLimit(current)
    expect(sent).toEqual({
      codex: { mode: 'swap', to: [], autoNext: true, onFailure: true },
    })
    expect(withPortableAtLimit(current, sent)).toEqual(current)
  })
})
