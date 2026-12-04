import { createElement, type RefObject } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Listener = (event: unknown) => void

class FakeNode {
  private listeners = new Map<string, Set<Listener>>()
  readonly children: FakeNode[] = []

  addEventListener(type: string, fn: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>()
    set.add(fn)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn)
  }

  dispatch(type: string, event: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }

  contains(target: unknown): boolean {
    if (target === this) return true
    return this.children.some((child) => child.contains(target))
  }
}

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
  }
}

const originalWindow = globalThis.window
const originalDocument = globalThis.document
const originalLocalStorage = globalThis.localStorage

describe('useSidebarPeek passive overlay and outside-click dismissal', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.resetModules()
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'document', {
      value: originalDocument,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    })
  })

  async function mountPeek() {
    vi.resetModules()
    const winNode = new FakeNode()
    const side = new FakeNode()
    const corner = new FakeNode()
    const outside = new FakeNode()
    const frameRoot = {
      querySelector(selector: string) {
        if (selector === '.ui-as-app > .ui-as-side') return side
        if (selector === '.ui-as-corner__tools') return corner
        return null
      },
    }

    const mediaListeners = new Set<Listener>()
    const attrs = new Map<string, string>()
    const doc = {
      querySelector: vi.fn(() => null),
      documentElement: {
        setAttribute: (k: string, v: string) => void attrs.set(k, v),
        removeAttribute: (k: string) => void attrs.delete(k),
        hasAttribute: (k: string) => attrs.has(k),
      },
    }

    Object.defineProperty(globalThis, 'localStorage', {
      value: memoryStorage(),
      configurable: true,
    })
    Object.defineProperty(globalThis, 'document', {
      value: doc,
      configurable: true,
    })
    Object.defineProperty(globalThis, 'window', {
      value: {
        kettu: {
          platform: 'darwin',
          client: 'desktop',
          systemLocale: 'en',
          browser: { selectTab: vi.fn() },
        },
        addEventListener: (type: string, fn: Listener) => winNode.addEventListener(type, fn),
        removeEventListener: (type: string, fn: Listener) => winNode.removeEventListener(type, fn),
        matchMedia: () => ({
          matches: false,
          addEventListener: (_: string, fn: Listener) => mediaListeners.add(fn),
          removeEventListener: (_: string, fn: Listener) => mediaListeners.delete(fn),
        }),
      },
      configurable: true,
    })

    // Capture the layout effect so we can run and clean it up in a node Vitest environment.
    let effectCleanup: (() => void) | undefined
    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react')
      return {
        ...actual,
        useLayoutEffect: (fn: () => void | (() => void)) => {
          const cleanup = fn()
          if (typeof cleanup === 'function') effectCleanup = cleanup
        },
      }
    })

    const overlays = await import('@renderer/stores/overlays')
    const settings = await import('@renderer/stores/settings')
    const view = await import('@renderer/stores/view')
    const peek = await import('./sidebar-peek')

    settings.useSettingsStore.setState((s) => ({
      ...s,
      loaded: true,
      settings: {
        ...s.settings,
        appearance: { ...s.settings.appearance, sidebarHover: true, reduceMotion: 'always' },
      },
    }))
    view.useViewStore.setState({ sidebarCollapsed: true, sidebarPeek: null })

    function Harness() {
      peek.useSidebarPeek({ current: frameRoot } as unknown as RefObject<HTMLElement | null>)
      return null
    }
    renderToStaticMarkup(createElement(Harness))

    return {
      overlays,
      view,
      peek,
      winNode,
      side,
      corner,
      outside,
      cleanup: () => effectCleanup?.(),
    }
  }

  it('closes a peeking sidebar on pointerleave even while a passive toast overlay is open', async () => {
    const env = await mountPeek()
    try {
      env.peek.pointAtToggle()
      vi.advanceTimersByTime(150)
      expect(env.view.useViewStore.getState().sidebarPeek).toBe('open')

      // A passive completion toast registers for BrowserPane checks but must not hold sidebar peek.
      env.overlays.useOverlayStore.getState().set('toast-layer', true, { passive: true })

      env.side.dispatch('pointerleave', { pointerType: 'mouse' })
      vi.advanceTimersByTime(350)
      expect(env.view.useViewStore.getState().sidebarPeek).toBeNull()
    } finally {
      env.cleanup()
    }
  })

  it('still holds a peeking sidebar open while an interactive menu or hover card is open', async () => {
    const env = await mountPeek()
    try {
      env.peek.pointAtToggle()
      vi.advanceTimersByTime(150)
      expect(env.view.useViewStore.getState().sidebarPeek).toBe('open')

      env.overlays.useOverlayStore.getState().set('row-menu', true, { dismissible: true })
      env.side.dispatch('pointerleave', { pointerType: 'mouse' })
      vi.advanceTimersByTime(600)
      expect(env.view.useViewStore.getState().sidebarPeek).toBe('open')

      // Closing the interactive overlay allows the sidebar to settle closed.
      env.overlays.useOverlayStore.getState().set('row-menu', false)
      vi.advanceTimersByTime(350)
      expect(env.view.useViewStore.getState().sidebarPeek).toBeNull()
    } finally {
      env.cleanup()
    }
  })

  it('closes a peeking sidebar immediately on outside pointerdown while passive toasts are open, without blocking interactive overlays', async () => {
    const env = await mountPeek()
    try {
      env.peek.pointAtToggle()
      vi.advanceTimersByTime(150)
      expect(env.view.useViewStore.getState().sidebarPeek).toBe('open')

      // Clicking inside the sidebar keeps it open.
      env.winNode.dispatch('pointerdown', { target: env.side })
      expect(env.view.useViewStore.getState().sidebarPeek).toBe('open')

      // With an interactive overlay open, outside pointerdown leaves the sidebar until it closes.
      env.overlays.useOverlayStore.getState().set('session-card', true)
      env.winNode.dispatch('pointerdown', { target: env.outside })
      expect(env.view.useViewStore.getState().sidebarPeek).toBe('open')

      // With only a passive toast open, outside pointerdown closes peek immediately.
      env.overlays.useOverlayStore.getState().set('session-card', false)
      env.overlays.useOverlayStore.getState().set('toast-layer', true, { passive: true })
      env.winNode.dispatch('pointerdown', { target: env.outside })
      expect(env.view.useViewStore.getState().sidebarPeek).toBeNull()
    } finally {
      env.cleanup()
    }
  })
})
