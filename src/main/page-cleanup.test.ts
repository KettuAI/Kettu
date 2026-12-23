import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { closePortWithPage, onPageGone, PageOwners } from './page-cleanup'

class FakePage extends EventEmitter {
  destroyed = false

  isDestroyed(): boolean {
    return this.destroyed
  }

  destroy(): void {
    this.destroyed = true
    this.emit('destroyed')
  }
}

class FakePort extends EventEmitter {
  readonly close = vi.fn(() => void this.emit('close'))
}

const TIMES = 50

describe('page cleanup', () => {
  it('keeps one listener on a page, however much is registered', () => {
    const page = new FakePage()
    const cleanup = vi.fn()
    const leaves = Array.from({ length: TIMES }, () => onPageGone(page, cleanup))
    expect(page.listenerCount('destroyed')).toBe(1)

    leaves[0]!()
    leaves[0]!()
    page.destroy()
    expect(cleanup).toHaveBeenCalledTimes(TIMES - 1)
    expect(page.listenerCount('destroyed')).toBe(0)
  })

  it('takes its listener off with the last cleanup and watches again for a new one', () => {
    const page = new FakePage()
    const cleanup = vi.fn()
    onPageGone(page, cleanup)()
    expect(page.listenerCount('destroyed')).toBe(0)

    onPageGone(page, cleanup)
    expect(page.listenerCount('destroyed')).toBe(1)
    page.destroy()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('cleans up at once for a page that is already gone', () => {
    const page = new FakePage()
    page.destroy()
    const cleanup = vi.fn()
    onPageGone(page, cleanup)
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('runs every cleanup even when one fails', () => {
    const page = new FakePage()
    const cleanup = vi.fn()
    onPageGone(page, () => {
      throw new Error('failed')
    })
    onPageGone(page, cleanup)
    expect(() => page.destroy()).toThrow('failed')
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('holds nothing for pairings that ended, and ends the open one with its page', () => {
    const page = new FakePage()
    const other = new FakePage()
    const end = vi.fn()
    const owners = new PageOwners<FakePage>(end)
    for (let id = 1; id <= TIMES; id++) {
      owners.add(id, page)
      expect(owners.owns(id, page)).toBe(true)
      expect(owners.owns(id, other)).toBe(false)
      expect(page.listenerCount('destroyed')).toBe(1)
      owners.release(id)
      expect(owners.owns(id, page)).toBe(false)
    }
    expect(page.listenerCount('destroyed')).toBe(0)

    owners.add(TIMES + 1, page)
    page.destroy()
    expect(end.mock.calls).toEqual([[TIMES + 1]])
    expect(owners.owns(TIMES + 1, page)).toBe(false)
  })

  it('ends a pairing whose page went away while it was starting', () => {
    const page = new FakePage()
    page.destroy()
    const end = vi.fn()
    const owners = new PageOwners<FakePage>(end)
    owners.add(1, page)
    expect(end.mock.calls).toEqual([[1]])
    expect(owners.owns(1, page)).toBe(false)
  })

  it('forgets a remote desktop port once it closes, and closes the open one with the page', () => {
    const page = new FakePage()
    for (let i = 0; i < TIMES; i++) {
      const port = new FakePort()
      closePortWithPage(page, port)
      expect(page.listenerCount('destroyed')).toBe(1)
      port.emit('close')
    }
    expect(page.listenerCount('destroyed')).toBe(0)

    const open = new FakePort()
    closePortWithPage(page, open)
    page.destroy()
    expect(open.close).toHaveBeenCalledTimes(1)
  })
})
