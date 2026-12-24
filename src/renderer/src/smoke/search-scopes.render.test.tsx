import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandMenu } from '@renderer/components/affect/command-menu'

MotionGlobalConfig.skipAnimations = true

const IDS = ['all', 'sessions', 'bots', 'tasks', 'conversations', 'settings']
const TAB = 100
const TIGHT_TAB = 80

// The test's page lays nothing out: every tab is as wide as this says, in a row as wide as `room`.
let room = 0
let extra: Record<string, number> = {}
let scrolled = 0
let resized: (() => void)[] = []

const rowOf = (el: Element) => el.closest('[role="tablist"]')!
const widthOf = (tab: Element) =>
  (rowOf(tab).hasAttribute('data-tight') ? TIGHT_TAB : TAB) +
  (extra[IDS[[...rowOf(tab).children].indexOf(tab)]!] ?? 0)
const total = (row: Element) => [...row.children].reduce((sum, tab) => sum + widthOf(tab), 0)
const leftOf = (tab: Element) => {
  const before = [...rowOf(tab).children]
  return before.slice(0, before.indexOf(tab)).reduce((sum, el) => sum + widthOf(el), 0)
}

beforeEach(() => {
  room = 1000
  extra = {}
  scrolled = 0
  resized = []
  vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(
    class {
      constructor(callback: ResizeObserverCallback) {
        resized.push(() => callback([], this))
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  const isRow = (el: Element) => el.getAttribute('role') === 'tablist'
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: Element,
  ) {
    return isRow(this) ? room : 0
  })
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
    return isRow(this) ? Math.max(room, total(this)) : 0
  })
  vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(function (this: Element) {
    return isRow(this) ? scrolled : 0
  })
  vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation(function (
    this: Element,
    to: number,
  ) {
    if (isRow(this)) scrolled = Math.max(0, Math.min(to, this.scrollWidth - room))
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (isRow(this)) return new DOMRect(0, 0, room, 26)
    if (this.getAttribute('role') !== 'tab') return new DOMRect()
    return new DOMRect(leftOf(this) - scrolled, 0, widthOf(this), 26)
  })
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
    if (this.getAttribute('role') !== 'tab') return
    const left = leftOf(this)
    const row = rowOf(this)
    if (left < scrolled) row.scrollLeft = left
    else if (left + widthOf(this) > scrolled + room) row.scrollLeft = left + widthOf(this) - room
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const menu = (scope: string, end = true) => (
  <CommandMenu
    groups={[]}
    filter={false}
    ask={false}
    scopes={IDS.map((id) => ({ id, label: id, count: 1234 }))}
    scope={scope}
    scopesEnd={end ? <button type="button">Include archived</button> : undefined}
  />
)
const row = () => document.querySelector<HTMLElement>('[role="tablist"]')!
const marks = () =>
  ['data-tight', 'data-fade-left', 'data-fade-right'].filter((name) => row().hasAttribute(name))
const resize = () => act(() => resized.forEach((callback) => callback()))
const inView = (id: string) => {
  const box = row().children[IDS.indexOf(id)]!.getBoundingClientRect()
  return box.left >= 0 && box.right <= room
}

describe('the scopes row of search', () => {
  it('keeps its usual spacing while the tabs fit', () => {
    room = 600
    render(menu('all'))
    expect(marks()).toEqual([])
  })

  it('closes the gaps before it scrolls, and opens them again with more room', () => {
    room = 500
    render(menu('all'))
    expect(marks()).toEqual(['data-tight'])
    resize()
    expect(marks()).toEqual(['data-tight'])
    room = 600
    resize()
    expect(marks()).toEqual([])
  })

  it('fades each side that hides tabs', () => {
    room = 300
    render(menu('all'))
    expect(marks()).toEqual(['data-tight', 'data-fade-right'])
    row().scrollLeft = 60
    fireEvent.scroll(row())
    expect(marks()).toEqual(['data-tight', 'data-fade-left', 'data-fade-right'])
    row().scrollLeft = 1000
    fireEvent.scroll(row())
    expect(marks()).toEqual(['data-tight', 'data-fade-left'])
  })

  it('keeps the selected tab in view as the scope, the counts and the window change', () => {
    room = 300
    const view = render(menu('all'))
    view.rerender(menu('conversations'))
    expect(inView('conversations')).toBe(true)
    extra = { sessions: 30, bots: 30 }
    resize()
    expect(inView('conversations')).toBe(true)
    room = 200
    resize()
    expect(inView('conversations')).toBe(true)
  })

  it('leaves the row where the user scrolled it until another scope is chosen', () => {
    room = 300
    const view = render(menu('all'))
    row().scrollLeft = 150
    fireEvent.scroll(row())
    resize()
    expect(scrolled).toBe(150)
    view.rerender(menu('sessions'))
    expect(inView('sessions')).toBe(true)
  })

  it('stays the same row when a scope has no archived filter', () => {
    room = 300
    const view = render(menu('conversations'))
    const before = row()
    view.rerender(menu('settings', false))
    expect(row()).toBe(before)
    expect(inView('settings')).toBe(true)
  })

  it('scrolls with a plain mouse wheel, only when tabs are hidden', () => {
    room = 300
    render(menu('all'))
    expect(fireEvent.wheel(row(), { deltaY: 40 })).toBe(false)
    expect(scrolled).toBe(40)
    cleanup()
    room = 600
    scrolled = 0
    render(menu('all'))
    expect(fireEvent.wheel(row(), { deltaY: 40 })).toBe(true)
  })
})
