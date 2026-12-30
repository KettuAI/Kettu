import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiffProps } from '@renderer/features/session/markdown'
import { DiffMount } from '@renderer/features/session/markdown/diff-mount'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { showFind, useFindStore } from '@renderer/stores/find'

let box: { top: number; bottom: number }
let viewport: HTMLDivElement
let content: HTMLDivElement
let observers: FakeObserver[]

class FakeObserver {
  observe = vi.fn<(target: Element) => void>()
  disconnect = vi.fn()
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit,
  ) {
    observers.push(this)
  }
  intersect(isIntersecting: boolean) {
    const target = this.observe.mock.calls[0]![0] as Element
    act(() => {
      this.callback(
        [{ target, isIntersecting } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      )
    })
  }
}

const props: DiffProps = { path: 'file.ts', oldText: 'old\n', newText: 'new\nline\n' }

function mount(diff: Partial<DiffProps> = {}) {
  return render(
    <LinkSessionContext value="session">
      <DiffMount {...props} {...diff}>
        <div data-mounted-diff="" />
      </DiffMount>
    </LinkSessionContext>,
    { container: content },
  )
}

beforeEach(() => {
  box = { top: 2000, bottom: 2100 }
  observers = []
  useFindStore.setState({ shown: {}, asked: {}, revealed: {} })
  vi.spyOn(globalThis, 'IntersectionObserver').mockImplementation(
    FakeObserver as unknown as typeof IntersectionObserver,
  )
  viewport = document.createElement('div')
  viewport.dataset['slot'] = 'message-scroller-viewport'
  content = document.createElement('div')
  viewport.append(content)
  document.body.append(viewport)
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const bounds = this === viewport ? { top: 100, bottom: 900 } : box
    return { ...bounds, height: bounds.bottom - bounds.top } as DOMRect
  })
})

afterEach(() => {
  cleanup()
  viewport.remove()
  vi.restoreAllMocks()
  useFindStore.setState({ shown: {}, asked: {}, revealed: {} })
})

describe('thread Diff mounting (#14466)', () => {
  it.each([
    { top: 300, bottom: 400 },
    { top: 1600, bottom: 1700 },
    { top: -700, bottom: -600 },
  ])('mounts synchronously at %j without waiting for an intersection', (bounds) => {
    box = bounds
    const { container } = mount()
    expect(container.querySelector('[data-mounted-diff]')).not.toBeNull()
    expect(container.querySelector('[data-diff-placeholder]')).toBeNull()
    expect(observers).toHaveLength(0)
  })

  it.each([
    { top: 1601, bottom: 1701 },
    { top: -701, bottom: -601 },
  ])('defers beyond 700px at %j until the observer reports proximity', (bounds) => {
    box = bounds
    const { container } = mount()
    const placeholder = container.querySelector<HTMLElement>('[data-diff-placeholder]')!
    expect(placeholder).not.toBeNull()
    expect(placeholder.style.height).toBe('calc(3 * var(--code-line-height))')
    expect(container.querySelector('[data-mounted-diff]')).toBeNull()
    expect(observers).toHaveLength(1)
    const observer = observers[0]!
    expect(observer.options).toEqual({ root: viewport, rootMargin: '700px 0px' })
    expect(observer.observe).toHaveBeenCalledWith(placeholder)
    observer.intersect(false)
    expect(container.querySelector('[data-mounted-diff]')).toBeNull()
    observer.intersect(true)
    expect(container.querySelector('[data-mounted-diff]')).not.toBeNull()
    expect(container.querySelector('[data-diff-placeholder]')).toBeNull()
    expect(observer.disconnect).toHaveBeenCalled()
  })

  it('estimates all hunks rather than the intervening file contents', () => {
    const { container } = mount({
      hunks: [
        { oldStart: 1, newStart: 1, oldText: 'a\n', newText: 'b\n' },
        { oldStart: 500, newStart: 500, oldText: 'c', newText: 'd' },
      ],
    })
    expect(container.querySelector<HTMLElement>('[data-diff-placeholder]')!.style.height).toBe(
      'calc(4 * var(--code-line-height))',
    )
  })

  it('mounts deferred diffs when this session has active find and keeps them mounted', () => {
    const { container } = mount()
    act(() => showFind('other-session', { matches: [], currentId: null }))
    expect(container.querySelector('[data-mounted-diff]')).toBeNull()
    act(() => showFind('session', { matches: [], currentId: null }))
    expect(container.querySelector('[data-mounted-diff]')).not.toBeNull()
    expect(observers[0]!.disconnect).toHaveBeenCalled()
    act(() => showFind('session', null))
    expect(container.querySelector('[data-mounted-diff]')).not.toBeNull()
  })

  it('mounts immediately when find is already active', () => {
    showFind('session', { matches: [], currentId: null })
    const { container } = mount()
    expect(container.querySelector('[data-mounted-diff]')).not.toBeNull()
    expect(observers).toHaveLength(0)
  })

  it('disconnects a deferred observer on unmount', () => {
    const { unmount } = mount()
    unmount()
    expect(observers[0]!.disconnect).toHaveBeenCalled()
  })

  it('keeps non-thread consumers eager', () => {
    viewport.removeAttribute('data-slot')
    const { container } = mount()
    expect(container.querySelector('[data-mounted-diff]')).not.toBeNull()
    expect(observers).toHaveLength(0)
  })

  it('falls back to eager mounting without IntersectionObserver', () => {
    vi.spyOn(globalThis, 'IntersectionObserver', 'get').mockReturnValue(
      undefined as unknown as typeof IntersectionObserver,
    )
    const { container } = mount()
    expect(container.querySelector('[data-mounted-diff]')).not.toBeNull()
  })
})
