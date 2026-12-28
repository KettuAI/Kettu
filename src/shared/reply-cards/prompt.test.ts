import { describe, expect, it } from 'vitest'
import { replyCardsPrompt } from './prompt'
import { BUILT_IN_REPLY_CARD_KINDS } from './types'

const CORE_PROMPTED = ['chart', 'stats', 'usage', 'compare', 'choice', 'ask', 'form', 'app']
const MOVED_OUT = [
  'files',
  'checks',
  'points',
  'facts',
  'links',
  'steps',
  'code',
  'todo',
  'timeline',
  'draft',
  'gallery',
]

describe('replyCardsPrompt', () => {
  it('returns empty string when mode is off', () => {
    expect(replyCardsPrompt('off')).toBe('')
  })

  it.each(['auto', 'ask'] as const)(
    'includes only the core 8 built-in cards in %s mode and excludes moved cards',
    (mode) => {
      const prompt = replyCardsPrompt(mode)
      for (const kind of CORE_PROMPTED) {
        expect(prompt).toContain(`ui ${kind}`)
      }
      for (const kind of MOVED_OUT) {
        expect(prompt).not.toContain(`ui ${kind}`)
      }
      expect(prompt).toContain('Default to plain Markdown')
      expect(prompt).not.toContain('Use one without being asked')
    },
  )

  it('guards against replacing native turn diffs and duplicating results in auto mode', () => {
    const prompt = replyCardsPrompt('auto')
    expect(prompt).toContain('Never use a card for files edited in this turn')
    expect(prompt).toContain('Show each result once')
    expect(prompt).toContain('At most one card in a reply')
  })

  it('lists installed Marketplace cards alongside the core built-in cards', () => {
    const prompt = replyCardsPrompt('auto', [
      {
        name: 'kettu-labs/timeline',
        when: "tells what happened when, or a day's schedule",
        columns: ['Time', 'What', 'Detail', 'State'],
      },
      {
        name: 'kettu-labs/checks',
        when: 'reports tests, checks or a review',
        columns: ['Name', 'State', 'Detail'],
      },
    ])
    expect(prompt).toContain('ui kettu-labs/timeline (Time | What | Detail | State)')
    expect(prompt).toContain('ui kettu-labs/checks (Name | State | Detail)')
  })

  it('keeps the 9 core built-in kinds aligned with the 8 prompted cards plus table fallback', () => {
    expect(new Set(BUILT_IN_REPLY_CARD_KINDS)).toEqual(new Set([...CORE_PROMPTED, 'table']))
  })
})
