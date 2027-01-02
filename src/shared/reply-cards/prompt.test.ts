import { describe, expect, it } from 'vitest'
import { hasReplyCardsPrompt, leadingGuideReplyCards, replyCardsPrompt } from './prompt'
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

  it('keeps reports of finished work and duplicated results out of cards in auto mode', () => {
    const prompt = replyCardsPrompt('auto')
    expect(prompt).toContain('Never wrap up work with a card')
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

  it('detects current and legacy reply-cards prompt paragraphs without matching off or plain text', () => {
    expect(hasReplyCardsPrompt(replyCardsPrompt('auto'))).toBe(true)
    expect(hasReplyCardsPrompt(replyCardsPrompt('ask'))).toBe(true)
    expect(
      hasReplyCardsPrompt(
        'Draw cards right in your reply: a fenced `ui` block is shown as one. First its settings, one per line, then its data as a Markdown table.',
      ),
    ).toBe(true)
    expect(
      hasReplyCardsPrompt(
        'Default to plain Markdown. Most replies need zero cards. Only draw a fenced `ui` card (settings one per line, then a Markdown table) when visual.',
      ),
    ).toBe(true)
    expect(hasReplyCardsPrompt(replyCardsPrompt('off'))).toBe(false)
    expect(hasReplyCardsPrompt('You are working in Kettu. Use tools carefully.')).toBe(false)
    expect(
      leadingGuideReplyCards(
        `<kettu-guide>\nTools.\n\n${replyCardsPrompt('auto')}\n</kettu-guide>`,
      ),
    ).toBe(true)
    expect(
      leadingGuideReplyCards(
        `<diagram-note>\nDiagrams.\n\n${replyCardsPrompt('ask')}\n</diagram-note>`,
      ),
    ).toBe(true)
    expect(
      leadingGuideReplyCards(
        `<kettu-guide>\nTools.\n</kettu-guide>\n\n<kettu-memory>\n${replyCardsPrompt('auto')}\n</kettu-memory>`,
      ),
    ).toBe(false)
    expect(leadingGuideReplyCards('<kettu-memory>only memory</kettu-memory>')).toBeNull()
  })
})
