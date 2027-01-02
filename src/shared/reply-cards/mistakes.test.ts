import { describe, expect, it } from 'vitest'
import { CARD_SAMPLES } from '../../../tools/fake-agent/card-samples'
import { fallsBackToTable, replyCardMistakes } from './mistakes'
import { parseReplyCard } from './parse'

describe('reply-cards mistakes (#11955)', () => {
  it('accepts every valid card sample without false positives', () => {
    const knownRefs = new Set(['kettu-labs/gantt'])
    for (const [kind, sample] of Object.entries(CARD_SAMPLES)) {
      expect(replyCardMistakes(sample, { knownRefs }), kind).toEqual([])
    }
  })

  it('flags unknown card types, missing tables, and missing required columns', () => {
    const unknown = '```ui kanban\n| Task | State |\n|---|---|\n| Ship | done |\n```'
    expect(replyCardMistakes(unknown)).toEqual([
      '`ui kanban` is not a known card type and fell back to its table; use only the card types listed in your instructions.',
    ])

    const noTable = '```ui stats\ntitle: Latency\nJust prose without any table rows.\n```'
    expect(replyCardMistakes(noTable)[0]).toContain('`ui stats` had no readable Markdown table')

    const textChart =
      '```ui chart\ntitle: Pages\n| Page | Note |\n|---|---|\n| Search | faster |\n```'
    expect(replyCardMistakes(textChart)).toEqual([
      '`ui chart` had no numeric values after the first column and fell back to its table.',
    ])
    expect(
      fallsBackToTable(parseReplyCard('chart', '| Page | Note |\n|---|---|\n| A | ok |', true)),
    ).toBe(true)

    const oneColCompare = '```ui compare\n| Dimension | OnlyOne |\n|---|---|\n| Cost | low |\n```'
    expect(replyCardMistakes(oneColCompare)[0]).toContain('`ui compare` needs at least two option')

    const missingMarket = '```ui acme/missing\n| A | B |\n|---|---|\n| 1 | 2 |\n```'
    expect(replyCardMistakes(missingMarket, { knownRefs: new Set() })[0]).toContain(
      '`ui acme/missing` is not installed',
    )

    const unclosed = '```ui kanban\n| A | B |\n|---|---|\n| 1 | 2 |'
    expect(replyCardMistakes(unclosed)).toEqual([])
  })
})
