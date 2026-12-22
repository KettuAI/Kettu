import { describe, expect, it } from 'vitest'
import { resolveToolCallCardHeadState, type ToolCallChevronPlacement } from './tool-call-card'

const ALL_PLACEMENTS: readonly ToolCallChevronPlacement[] = ['before', 'after']

describe('resolveToolCallCardHeadState', () => {
  it('shows the chevron on cards with a body, which toggle inline', () => {
    for (const chevron of ALL_PLACEMENTS) {
      expect(
        resolveToolCallCardHeadState({ bodyless: false, hasActivate: false, chevron }),
      ).toEqual({ inert: false, chevronSlot: 'shown', expandable: true })
    }
  })

  it('hides the chevron of a card with nothing to open but keeps its place (#9090)', () => {
    for (const chevron of ALL_PLACEMENTS) {
      expect(resolveToolCallCardHeadState({ bodyless: true, hasActivate: false, chevron })).toEqual(
        { inert: true, chevronSlot: 'reserved', expandable: false },
      )
    }
  })

  it('keeps bodyless clickable cards interactive without a chevron', () => {
    expect(
      resolveToolCallCardHeadState({ bodyless: true, hasActivate: true, chevron: 'after' }),
    ).toEqual({ inert: false, chevronSlot: 'none', expandable: false })
  })

  it('keeps a lone memory step in place when its write is undone', () => {
    const written = resolveToolCallCardHeadState({
      bodyless: true,
      hasActivate: true,
      chevron: 'before',
    })
    const undone = resolveToolCallCardHeadState({
      bodyless: true,
      hasActivate: false,
      chevron: 'before',
    })
    expect(written).toEqual({ inert: false, chevronSlot: 'reserved', expandable: false })
    expect(undone).toEqual({ inert: true, chevronSlot: 'reserved', expandable: false })
  })
})
