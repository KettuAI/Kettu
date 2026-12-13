import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { SurfaceControls } from '@shared/control'
import { BrowserCdp } from './cdp'
import { electronCdpTarget } from './transport'

function makeMockWebContents(): {
  contents: WebContents
  debuggerEmitter: EventEmitter
  destroy: () => void
} {
  let destroyed = false
  const debuggerEmitter = new EventEmitter()
  const debuggerObj = {
    sendCommand: vi.fn(() => {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return Promise.resolve({})
    }),
    on: (event: string, fn: (...args: unknown[]) => void) => {
      if (destroyed) throw new TypeError('Object has been destroyed')
      debuggerEmitter.on(event, fn)
    },
    removeListener: (event: string, fn: (...args: unknown[]) => void) => {
      if (destroyed) throw new TypeError('Object has been destroyed')
      debuggerEmitter.removeListener(event, fn)
    },
  }

  const contents = {
    isDestroyed: () => destroyed,
    isCrashed: () => {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return false
    },
    getURL: () => {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return 'https://example.com/'
    },
    getTitle: () => {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return 'Example'
    },
    get debugger() {
      if (destroyed) throw new TypeError('Object has been destroyed')
      return debuggerObj
    },
  } as unknown as WebContents

  return {
    contents,
    debuggerEmitter,
    destroy: () => {
      destroyed = true
    },
  }
}

describe('electronCdpTarget and BrowserCdp.forget teardown safety', () => {
  it('does not throw when forgetting a tab whose WebContents is already destroyed', () => {
    const { contents, debuggerEmitter, destroy } = makeMockWebContents()
    const cdp = new BrowserCdp({
      tab: () => 'tab-1',
      tabContents: () => contents,
      load: () => Promise.resolve({ url: 'https://example.com/', title: 'Example' }),
      back: () => Promise.resolve({ url: 'https://example.com/', title: 'Example' }),
      reload: () => Promise.resolve({ url: 'https://example.com/', title: 'Example' }),
      tabs: () => Promise.resolve({ text: '', value: {} }),
      resize: (_id, size) => Promise.resolve(size),
      controls: new SurfaceControls({ changed: () => {} }),
      log: () => {},
    })

    cdp.watch('tab-1', contents)
    expect(debuggerEmitter.listenerCount('message')).toBe(1)

    // Simulate Electron firing WebContents 'destroyed' before BrowserCdp.forget runs.
    destroy()
    expect(() => cdp.forget('tab-1')).not.toThrow()
    // Repeated forget calls remain idempotent.
    expect(() => cdp.forget('tab-1')).not.toThrow()
  })

  it('guards electronCdpTarget getters, sendCommand, and onMessage after destruction', async () => {
    const { contents, debuggerEmitter, destroy } = makeMockWebContents()
    const target = electronCdpTarget(contents)
    const off = target.onMessage(() => {})
    expect(debuggerEmitter.listenerCount('message')).toBe(1)

    off()
    expect(debuggerEmitter.listenerCount('message')).toBe(0)

    destroy()
    expect(target.isDestroyed()).toBe(true)
    expect(target.isCrashed()).toBe(false)
    expect(target.getURL()).toBe('')
    expect(target.getTitle()).toBe('')
    await expect(target.sendCommand('Page.enable')).rejects.toThrow('Object has been destroyed')
    const postDestroyOff = target.onMessage(() => {})
    expect(() => postDestroyOff()).not.toThrow()
  })
})
