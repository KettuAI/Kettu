import { describe, expect, it } from 'vitest'
import { ANNOTATE_BINDING, buildAnnotateInstallScript, parseBindingMessage } from './annotate'

class FakeElement {
  style: Record<string, string> = {}
  className = ''
  hidden = false
  textContent = ''
  children: FakeElement[] = []
  parent: FakeElement | null = null
  constructor(readonly tagName: string) {}
  setAttribute(): void {}
  attachShadow(): { append: (...nodes: FakeElement[]) => void } {
    return {
      append: (...nodes) => {
        for (const node of nodes) {
          node.parent = this
          this.children.push(node)
        }
      },
    }
  }
  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this
      this.children.push(node)
    }
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this)
    this.parent = null
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  setPointerCapture(): void {}
}

function createRegionOverlay() {
  const messages: Record<string, unknown>[] = []
  const windowListeners = new Map<string, Array<(event: unknown) => void>>()
  const viewportListeners = new Map<string, Array<() => void>>()
  const rafQueue: Array<() => void> = []
  const timers = new Map<number, () => void>()
  let nextTimer = 1
  const viewport = {
    offsetLeft: 0,
    offsetTop: 0,
    width: 640,
    height: 480,
    scale: 1,
    addEventListener(type: string, listener: () => void) {
      viewportListeners.set(type, [...(viewportListeners.get(type) ?? []), listener])
    },
    removeEventListener() {},
  }
  const fakeWindow = {
    visualViewport: viewport,
    addEventListener(type: string, listener: (event: unknown) => void) {
      windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener])
    },
    setTimeout(callback: () => void) {
      const id = nextTimer++
      timers.set(id, callback)
      return id
    },
  }
  const root = new FakeElement('html')
  const document = { documentElement: root, createElement: (tag: string) => new FakeElement(tag) }
  const fakeGlobal: Record<string, unknown> = {
    [ANNOTATE_BINDING]: (raw: string) => messages.push(JSON.parse(raw)),
  }
  const evaluate = new Function(
    'globalThis',
    'window',
    'document',
    'requestAnimationFrame',
    'clearTimeout',
    `return ${buildAnnotateInstallScript('tok-region', true)}`,
  )
  expect(
    evaluate(
      fakeGlobal,
      fakeWindow,
      document,
      (callback: () => void) => rafQueue.push(callback),
      (id: number) => timers.delete(id),
    ),
  ).toBe(true)
  const dispatchWindow = (type: string, event: Record<string, unknown>) => {
    for (const listener of windowListeners.get(type) ?? []) listener(event)
  }
  const pointer = (type: string, x: number, y: number, id = 1) => {
    const event = {
      isTrusted: true,
      button: 0,
      pointerId: id,
      clientX: x,
      clientY: y,
      preventDefault() {},
      stopImmediatePropagation() {},
    }
    dispatchWindow(type, event)
  }
  const flushRaf = () => {
    for (const callback of rafQueue.splice(0)) callback()
  }
  const changeViewport = (type: 'resize' | 'scroll') => {
    for (const listener of viewportListeners.get(type) ?? []) listener()
  }
  const scrollWindow = () => dispatchWindow('scroll', {})
  return { messages, pointer, flushRaf, changeViewport, scrollWindow, viewport }
}

describe('region annotation overlay', () => {
  it('cancels an unsent selection when the viewport changes and allows a fresh drag', () => {
    const overlay = createRegionOverlay()
    overlay.pointer('pointerdown', 100, 100)
    overlay.pointer('pointerup', 200, 200)
    overlay.viewport.scale = 2
    overlay.changeViewport('resize')
    overlay.flushRaf()
    overlay.flushRaf()
    expect(overlay.messages).toEqual([])

    overlay.pointer('pointerdown', 100, 100, 2)
    overlay.pointer('pointerup', 200, 200, 2)
    overlay.flushRaf()
    overlay.flushRaf()
    expect(overlay.messages).toHaveLength(1)
    expect(overlay.messages[0]).toMatchObject({ type: 'region', pageScale: 2 })
  })

  it('reports cancellation when the viewport changes after the selection was sent', () => {
    const overlay = createRegionOverlay()
    overlay.pointer('pointerdown', 100, 100)
    overlay.pointer('pointerup', 200, 200)
    overlay.flushRaf()
    overlay.flushRaf()
    const [{ request }] = overlay.messages
    overlay.viewport.scale = 2
    overlay.changeViewport('scroll')
    expect(overlay.messages[1]).toEqual({
      type: 'cancel-region',
      request,
      token: 'tok-region',
    })
  })

  it('cancels a queued region selection when the page scrolls', () => {
    const overlay = createRegionOverlay()
    overlay.pointer('pointerdown', 100, 100)
    overlay.pointer('pointerup', 200, 200)
    overlay.scrollWindow()
    overlay.flushRaf()
    overlay.flushRaf()
    expect(overlay.messages).toEqual([])

    overlay.pointer('pointerdown', 100, 100, 2)
    overlay.pointer('pointerup', 200, 200, 2)
    overlay.flushRaf()
    overlay.flushRaf()
    expect(overlay.messages).toHaveLength(1)
    expect(overlay.messages[0]).toMatchObject({ type: 'region', request: 2 })
  })
})

describe('parseBindingMessage', () => {
  it('accepts only a positive integer cancel-region request', () => {
    const token = 'tok'
    expect(
      parseBindingMessage(JSON.stringify({ token, type: 'cancel-region', request: 3 }), token),
    ).toEqual({ type: 'cancel-region', request: 3 })
    expect(
      parseBindingMessage(JSON.stringify({ token, type: 'cancel-region', request: 0 }), token),
    ).toBeNull()
    expect(
      parseBindingMessage(JSON.stringify({ token, type: 'cancel-region', request: 1.5 }), token),
    ).toBeNull()
  })
})
