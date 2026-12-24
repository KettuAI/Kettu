import { describe, expect, it } from 'vitest'
import { countCards, roomBeside, type SideCards } from './artifact-fit'

const CONTENT = 2400
const NONE: SideCards = { left: false, right: false }
const HISTORY: SideCards = { left: false, right: true }

/** A viewer with a page fitted in it: what is open, how wide it is and the zoom that gives. */
function viewer(open: SideCards, width = 1440) {
  let cards: SideCards | null = null
  let content = CONTENT
  const zoom = (last: SideCards | null): number => {
    cards = countCards(last, open)
    const sides = { left: width >= 960 ? 276 : 0, right: width >= 640 ? 332 : 0 }
    const room = roomBeside(cards, sides)
    return Math.round((100 * (width - room.left - room.right)) / content)
  }
  return {
    fit: () => zoom(null),
    show: (next: SideCards) => void (open = next),
    resize: (next: number) => {
      width = next
      return zoom(cards)
    },
    /** A new version: the same page, or one of another size, in the view as it is. */
    update: (size = content) => {
      content = size
      return zoom(cards)
    },
  }
}

const WIDTHS = [1440, 1430, 1300, 1180, 1300, 1440]

describe('the cards a fit counts', () => {
  it('leaves out a card opened after the fit, at every width and back', () => {
    const plain = viewer(NONE)
    const carded = viewer(NONE)
    expect(carded.fit()).toBe(plain.fit())
    carded.show(HISTORY)
    const zooms = WIDTHS.map(carded.resize)
    expect(zooms).toEqual(WIDTHS.map(plain.resize))
    expect(zooms).toEqual([60, 60, 54, 49, 54, 60])
  })

  it('keeps clear of a card open at the fit, at every width and back', () => {
    const view = viewer(HISTORY)
    expect(view.fit()).toBe(46)
    expect(WIDTHS.map(view.resize)).toEqual([46, 46, 40, 35, 40, 46])
  })

  it('goes on counting a card that closes, until the next fit', () => {
    const view = viewer(HISTORY)
    view.fit()
    view.show(NONE)
    expect(view.resize(1300)).toBe(40)
    expect(view.resize(1440)).toBe(46)
    expect(view.fit()).toBe(60)
    expect(view.resize(1300)).toBe(54)
  })

  it('counts a card opened later from the next fit on', () => {
    const view = viewer(NONE)
    view.fit()
    view.show(HISTORY)
    expect(view.resize(1430)).toBe(60)
    expect(view.fit()).toBe(46)
  })

  it('fits a new version the way the last fit did', () => {
    const view = viewer(NONE)
    view.fit()
    view.show(HISTORY)
    expect(view.update()).toBe(60)
    expect(view.update(3600)).toBe(40)
  })

  it('counts the left card once a view fitted without room for it has some', () => {
    const view = viewer({ left: null, right: false }, 900)
    expect(view.fit()).toBe(38)
    view.show({ left: true, right: false })
    expect(view.resize(1440)).toBe(49)
    view.show(NONE)
    expect(view.resize(1300)).toBe(43)
    expect(view.resize(1440)).toBe(49)
  })
})
