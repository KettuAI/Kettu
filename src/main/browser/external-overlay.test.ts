// Chrome 144+ 原生直连覆盖层脚本单测：验证全屏锁屏护盾、原地拦截气泡、通行门放行、点击接管解锁与心跳看门狗自毁。

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EXTERNAL_CONTROL_BINDING,
  EXTERNAL_HEARTBEAT_TTL_MS,
  EXTERNAL_OVERLAY_HOST_ID,
  buildExternalHeartbeatScript,
  buildExternalOverlayScript,
  buildExternalSetInjectingScript,
} from './external-overlay'

interface FakeEvent {
  type: string
  target: unknown
  key?: string
  repeat?: boolean
  clientX?: number
  clientY?: number
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
  stopImmediatePropagation(): void
}

function makeEvent(
  type: string,
  target: unknown,
  extra: Partial<Pick<FakeEvent, 'key' | 'repeat' | 'clientX' | 'clientY'>> = {},
): FakeEvent {
  const ev: FakeEvent = {
    type,
    target,
    ...extra,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      ev.defaultPrevented = true
    },
    stopPropagation() {
      ev.propagationStopped = true
    },
    stopImmediatePropagation() {
      ev.propagationStopped = true
    },
  }
  return ev
}

class FakeElement {
  id = ''
  className = ''
  tagName: string
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeElement[] = []
  parent: FakeElement | null = null
  listeners = new Map<string, Array<(ev: FakeEvent) => void>>()
  shadow: FakeElement | null = null
  blurred = false
  type = ''
  onclick: ((ev: FakeEvent) => void) | null = null
  private _text = ''

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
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

  set innerHTML(markup: string) {
    // 解析覆盖层固定静态结构以支持 querySelector 测试。
    this.children = []
    if (markup.includes('k-light')) {
      const light = new FakeElement('div')
      light.className = 'k-light'
      const shield = new FakeElement('div')
      shield.className = 'k-shield'
      const bubble = new FakeElement('div')
      bubble.className = 'k-bubble'
      const dock = new FakeElement('div')
      dock.className = 'k-pill-dock'
      const pill = new FakeElement('div')
      pill.className = 'k-pill'
      const text = new FakeElement('span')
      text.className = 'k-text'
      const btn = new FakeElement('button')
      btn.className = 'k-btn'
      pill.append(text, btn)
      dock.append(pill)
      this.append(light, shield, bubble, dock)
    }
  }

  get offsetWidth(): number {
    return 120
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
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

  addEventListener(type: string, fn: (ev: FakeEvent) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  dispatch(ev: FakeEvent): void {
    if (ev.type === 'click' && this.onclick) {
      this.onclick(ev)
    }
    for (const fn of this.listeners.get(ev.type) ?? []) {
      fn(ev)
      if (ev.propagationStopped) break
    }
  }

  getBoundingClientRect(): { width: number; height: number } {
    return { width: 240, height: 48 }
  }

  blur(): void {
    this.blurred = true
  }

  querySelector(selector: string): FakeElement | null {
    const cls = selector.startsWith('.') ? selector.slice(1) : selector
    if (this.className.split(' ').includes(cls)) return this
    for (const c of this.children) {
      const hit = c.querySelector(selector)
      if (hit) return hit
    }
    return null
  }
}

function createFakeEnv() {
  const html = new FakeElement('html')
  const body = new FakeElement('body')
  html.append(body)
  const pageInput = new FakeElement('input')
  body.append(pageInput)

  const winListeners = new Map<string, Array<(ev: FakeEvent) => void>>()
  const messages: Array<{ type: string }> = []

  const doc = {
    documentElement: html,
    body,
    activeElement: pageInput as FakeElement | null,
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => {
      const el = new FakeElement('#text')
      el.textContent = text
      return el
    },
    getElementById: (id: string) => {
      const walk = (node: FakeElement): FakeElement | null => {
        if (node.id === id) return node
        for (const c of node.children) {
          const hit = walk(c)
          if (hit) return hit
        }
        return null
      }
      return walk(html)
    },
  }

  const win: Record<string, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(type: string, fn: (ev: FakeEvent) => void) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    dispatch(ev: FakeEvent) {
      for (const fn of winListeners.get(ev.type) ?? []) {
        fn(ev)
        if (ev.propagationStopped) break
      }
    },
    [EXTERNAL_CONTROL_BINDING]: (raw: string) => {
      messages.push(JSON.parse(raw) as { type: string })
    },
  }

  const evalScript = (code: string) => {
    const fn = new Function('globalThis', 'window', 'document', 'navigator', code)
    return fn(win, win, doc, { language: 'zh-CN' })
  }

  return { win, doc, pageInput, messages, evalScript }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('external-overlay 严格锁屏互斥', () => {
  it('agent 态启用全屏护盾、剥离焦点、拦下点击与键盘并弹出接管气泡，点击接管立即解锁', () => {
    vi.useFakeTimers()
    const env = createFakeEnv()

    env.evalScript(
      buildExternalOverlayScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'zh-CN',
      }),
    )

    expect(env.pageInput.blurred).toBe(true)
    const host = env.doc.getElementById(EXTERNAL_OVERLAY_HOST_ID)!
    expect(host.dataset.kettuOverlay).toBe('1')

    const shield = host.shadow!.querySelector('.k-shield')!
    const bubble = host.shadow!.querySelector('.k-bubble')!
    const pill = host.shadow!.querySelector('.k-pill')!
    expect(shield.getAttribute('data-active')).toBe('true')
    expect(shield.getAttribute('data-pass')).toBe('false')

    // 点击被护盾拦下，原地弹出气泡，不自动发送 take-over
    const ptr = makeEvent('pointerdown', shield, { clientX: 280, clientY: 200 })
    shield.dispatch(ptr)
    expect(ptr.defaultPrevented).toBe(true)
    expect(ptr.propagationStopped).toBe(true)
    expect(bubble.getAttribute('data-visible')).toBe('true')
    expect(pill.getAttribute('data-nudge')).toBe('true')
    expect(env.messages).toEqual([])

    // 键盘输入被窗口捕获期拦下
    const key = makeEvent('keydown', env.pageInput, { key: 'x' })
    ;(env.win.dispatch as (ev: FakeEvent) => void)(key)
    expect(key.defaultPrevented).toBe(true)

    // 点击气泡中的「接管」按钮：立即撤掉护盾并通知桌面端
    const takeBtn = bubble.querySelector('.k-btn--fox')!
    takeBtn.dispatch(makeEvent('click', takeBtn))
    expect(env.messages).toEqual([{ type: 'take-over' }])
    expect(shield.getAttribute('data-active')).toBe('false')

    // 解锁后键盘输入恢复正常
    const keyAfter = makeEvent('keydown', env.pageInput, { key: 'y' })
    ;(env.win.dispatch as (ev: FakeEvent) => void)(keyAfter)
    expect(keyAfter.defaultPrevented).toBe(false)
  })

  it('通行门支持嵌套计数放行，心跳超期自动自毁避免锁死页面', () => {
    vi.useFakeTimers()
    const env = createFakeEnv()

    env.evalScript(
      buildExternalOverlayScript({
        kind: 'agent',
        agentName: 'Claude Code',
        locale: 'en',
      }),
    )
    const host = env.doc.getElementById(EXTERNAL_OVERLAY_HOST_ID)!
    const shield = host.shadow!.querySelector('.k-shield')!

    env.evalScript(buildExternalSetInjectingScript(true))
    expect(shield.getAttribute('data-pass')).toBe('true')
    env.evalScript(buildExternalSetInjectingScript(false))
    expect(shield.getAttribute('data-pass')).toBe('false')

    // 心跳续约期间护盾保持存在
    vi.advanceTimersByTime(3_000)
    env.evalScript(buildExternalHeartbeatScript())
    vi.advanceTimersByTime(3_000)
    expect(env.doc.getElementById(EXTERNAL_OVERLAY_HOST_ID)).not.toBeNull()

    // 断连失去心跳后超时自毁
    vi.advanceTimersByTime(EXTERNAL_HEARTBEAT_TTL_MS + 1_500)
    expect(env.doc.getElementById(EXTERNAL_OVERLAY_HOST_ID)).toBeNull()
  })
})
