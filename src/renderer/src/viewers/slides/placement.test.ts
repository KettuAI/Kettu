import { describe, expect, it } from 'vitest'
import { parseDeck, type Deck } from '@shared/artifact-slides'
import { applyChanges, changesOf, placed, resized, snapped } from './placement'

const deck: Deck = {
  slides: [
    { layout: 'title', title: 'Cover' },
    {
      layout: 'bullets',
      title: 'Points',
      bullets: ['One'],
      elements: [{ type: 'text', x: 10, y: 10, w: 100, h: 40, text: 'Note' }],
    },
  ],
}

function written(next: Deck): Deck {
  const parsed = parseDeck(JSON.stringify(next))
  if (!('deck' in parsed)) throw new Error(parsed.problems.join(' '))
  return parsed.deck
}

describe('moving what is on a slide', () => {
  it('writes an element back where it was dropped, keeping its text', () => {
    const slide = deck.slides[1]!
    const picked = { kind: 'element', index: 0 } as const
    const box = { x: 300, y: 200, w: 160, h: 60 }
    const changes = changesOf(placed(slide, picked, box, {}), 1, picked, box)
    // A text typed meanwhile is a change of its own, which the move does not undo.
    const next = written(
      applyChanges(deck, [
        { path: ['slides', 1, 'elements', 0, 'text'], value: 'Typed' },
        ...changes,
      ]),
    )
    expect(next.slides[1]!.elements).toEqual([
      { type: 'text', x: 300, y: 200, w: 160, h: 60, text: 'Typed' },
    ])
    expect(next.slides[0]).toEqual(deck.slides[0])
  })

  it('pins every part of the layout the first time one moves', () => {
    const slide = deck.slides[1]!
    const parts = {
      title: { x: 77, y: 51, w: 1126, h: 115 },
      bullets: { x: 77, y: 186, w: 1126, h: 470 },
    }
    const picked = { kind: 'part', name: 'title' } as const
    const box = { x: 200, y: 300, w: 800, h: 115 }
    const changes = changesOf(placed(slide, picked, box, parts), 1, picked, box)
    expect(changes).toEqual([
      { path: ['slides', 1, 'boxes'], value: { title: box, bullets: parts.bullets } },
    ])
    const next = written(applyChanges(deck, changes))
    expect(next.slides[1]!.boxes).toEqual({ title: box, bullets: parts.bullets })
    // A part already pinned keeps the others where they were pinned, not where they show.
    const again = placed(next.slides[1]!, { kind: 'part', name: 'bullets' }, box, {
      title: { x: 0, y: 0, w: 1, h: 1 },
    })
    expect(again.boxes).toEqual({ title: box, bullets: box })
  })

  it('leaves out a change whose place a newer version no longer has', () => {
    const next = applyChanges(deck, [{ path: ['slides', 5, 'elements', 0, 'x'], value: 1 }])
    expect(next).toEqual(deck)
  })
})

describe('resizing and snapping', () => {
  const start = { x: 100, y: 100, w: 200, h: 100 }

  it('resizes from the handle dragged, never below the smallest box', () => {
    expect(resized(start, 'se', 50, 20, false)).toEqual({ x: 100, y: 100, w: 250, h: 120 })
    expect(resized(start, 'nw', 50, 20, false)).toEqual({ x: 150, y: 120, w: 150, h: 80 })
    expect(resized(start, 'w', 500, 0, false)).toEqual({ x: 292, y: 100, w: 8, h: 100 })
  })

  it('keeps the proportions from a corner with Shift', () => {
    const box = resized(start, 'se', 100, 0, true)
    expect(box.w / box.h).toBeCloseTo(2)
  })

  it('snaps an edge or center to the nearest guide within reach', () => {
    const { box, guides } = snapped({ x: 537, y: 10, w: 200, h: 50 }, { x: [640], y: [] }, 6)
    expect(box.x).toBe(540)
    expect(guides).toEqual({ x: 640, y: null })
    expect(snapped({ x: 520, y: 10, w: 200, h: 50 }, { x: [640], y: [] }, 6).guides.x).toBeNull()
  })
})
