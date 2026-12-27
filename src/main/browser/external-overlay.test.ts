// Unit tests for the direct CDP isolated-world overlay script:
// verifies trusted overlay conflict reporting without directly removing peer DOM nodes.

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildExternalOverlayScript,
  EXTENSION_OVERLAY_HOST_ID,
  EXTERNAL_CONTROL_BINDING,
  EXTERNAL_OVERLAY_HOST_ID,
} from './external-overlay'

class FakeElement {
  id = ''
  className = ''
  tagName: string
  dataset: Record<string, string> = {}
  style: Record<string, string> & { setProperty?: (name: string, val: string) => void } = {}
  attrs = new Map<string, string>()
  children: FakeElement[] = []
  parent: FakeElement | null = null
  shadow: FakeElement | null = null
  onclick: ((ev: unknown) => void) | null = null
  type = ''
  private _text = ''

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
    this.style.setProperty = (name: string, val: string) => {
      this.style[name] = val
    }
  }

  get isConnected(): boolean {
    return this.parent !== null || this.tagName === 'HTML'
  }

  get textContent(): string {
    return this._text
  }

  set textContent(v: string) {
    this._text = v
    if (v === '') this.children = []
  }

  set innerHTML(_v: string) {
    // Populate the minimal shadow DOM elements queried by buildExternalOverlayScript.
    const light = new FakeElement('div')
    light.className = 'k-light'
    const shield = new FakeElement('div')
    shield.className = 'k-shield'
    const bubble = new FakeElement('div')
    bubble.className = 'k-bubble'
    const pill = new FakeElement('div')
    pill.className = 'k-pill'
    const text = new FakeElement('span')
    text.className = 'k-text'
    const btn = new FakeElement('button')
    btn.className = 'k-btn'
    pill.append(text, btn)
    this.children = []
    this.append(light, shield, bubble, pill)
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null
  }

  attachShadow(): FakeElement {
    this.shadow = new FakeElement('#shadow-root')
    return this.shadow
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this
      this.children.push(node)
    }
  }

  appendChild(node: FakeElement): FakeElement {
    node.parent = this
    this.children.push(node)
    return node
  }

  remove(): void {
    if (!this.parent) return
    this.parent.children = this.parent.children.filter((c) => c !== this)
    this.parent = null
  }

  addEventListener(): void {}

  querySelector(selector: string): FakeElement | null {
    const cls = selector.startsWith('.') ? selector.slice(1) : selector
    const walk = (node: FakeElement): FakeElement | null => {
      if (node.className === cls) return node
      for (const child of node.children) {
        const hit = walk(child)
        if (hit) return hit
      }
      return null
    }
    return walk(this)
  }
}

function createFakeDirectOverlayEnv() {
  const html = new FakeElement('html')
  const body = new FakeElement('body')
  html.append(body)

  const messages: Record<string, unknown>[] = []
  const docListeners = new Map<string, Array<() => void>>()
  const doc = {
    documentElement: html,
    body,
    activeElement: body as FakeElement | null,
    visibilityState: undefined as string | undefined,
    addEventListener: (event: string, listener: () => void) => {
      const list = docListeners.get(event) ?? []
      list.push(listener)
      docListeners.set(event, list)
    },
    dispatchEvent: (event: string) => {
      for (const listener of docListeners.get(event) ?? []) listener()
    },
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => {
      const node = new FakeElement('#text')
      node.textContent = text
      return node
    },
    getElementById: (id: string) => {
      const walk = (node: FakeElement): FakeElement | null => {
        if (node.id === id) return node
        for (const child of node.children) {
          const hit = walk(child)
          if (hit) return hit
        }
        return null
      }
      return walk(html)
    },
  }

  const fakeGlobal: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: () => {},
    [EXTERNAL_CONTROL_BINDING]: (raw: string) => {
      messages.push(JSON.parse(raw) as Record<string, unknown>)
    },
  }

  const evalScript = (code: string) => {
    const fn = new Function('globalThis', 'window', 'document', 'navigator', code)
    return fn(fakeGlobal, fakeGlobal, doc, { language: 'en-US' })
  }

  return { html, doc, messages, evalScript }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('buildExternalOverlayScript peer conflict reporting (#6325)', () => {
  it('reports an existing extension overlay host via the trusted binding without removing it from page DOM', () => {
    vi.useFakeTimers()
    const env = createFakeDirectOverlayEnv()

    const extHost = new FakeElement('div')
    extHost.id = EXTENSION_OVERLAY_HOST_ID
    env.html.append(extHost)

    env.evalScript(
      buildExternalOverlayScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )

    // Direct overlay mounts its own host and leaves the peer DOM node untouched for main-process arbitration.
    expect(env.doc.getElementById(EXTERNAL_OVERLAY_HOST_ID)).not.toBeNull()
    expect(env.doc.getElementById(EXTENSION_OVERLAY_HOST_ID)).toBe(extHost)
    expect(extHost.isConnected).toBe(true)

    expect(env.messages).toEqual([
      { type: 'overlay-conflict', conflictingHostId: EXTENSION_OVERLAY_HOST_ID },
    ])

    // Immediate repeated updates for the same DOM element are throttled.
    env.evalScript(
      buildExternalOverlayScript({
        kind: 'you',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )
    expect(env.messages).toHaveLength(1)

    // Transitioning to idle tears down only the direct host, does not report a conflict, and resets dedupe state.
    env.evalScript(buildExternalOverlayScript({ kind: 'idle', agentName: '' }))
    expect(env.doc.getElementById(EXTERNAL_OVERLAY_HOST_ID)).toBeNull()
    expect(extHost.isConnected).toBe(true)
    expect(env.messages).toHaveLength(1)

    // Re-mounting into agent state while the peer host still exists emits a fresh conflict report.
    env.evalScript(
      buildExternalOverlayScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )
    expect(env.messages).toHaveLength(2)
    expect(env.messages[1]).toEqual({
      type: 'overlay-conflict',
      conflictingHostId: EXTENSION_OVERLAY_HOST_ID,
    })
  })

  it('emits no conflict message when no extension overlay host is present', () => {
    vi.useFakeTimers()
    const env = createFakeDirectOverlayEnv()

    env.evalScript(
      buildExternalOverlayScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )

    expect(env.doc.getElementById(EXTERNAL_OVERLAY_HOST_ID)).not.toBeNull()
    expect(env.messages).toEqual([])
  })

  it('reports tab-visible once when a background direct tab becomes visible via visibilitychange (#12950)', () => {
    vi.useFakeTimers()
    const env = createFakeDirectOverlayEnv()
    env.doc.visibilityState = 'hidden'

    env.evalScript(
      buildExternalOverlayScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )
    expect(env.messages).toEqual([])

    // Even after transitioning to idle, bringing the tab to foreground reports tab-visible once.
    env.evalScript(buildExternalOverlayScript({ kind: 'idle', agentName: '' }))
    env.doc.visibilityState = 'visible'
    env.doc.dispatchEvent('visibilitychange')
    env.doc.dispatchEvent('visibilitychange')
    expect(env.messages).toEqual([{ type: 'tab-visible' }])
  })
})
