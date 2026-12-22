import { EventEmitter } from 'node:events'
import type { WebContents, WebFrameMain } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactBlockedEvent, ArtifactStoppedEvent, ForwardedKey } from '@shared/ipc'
import {
  forwardedKey,
  guardArtifactFrames,
  mayNavigate,
  mayOpenWindow,
  requestingArtifact,
} from './guards'

const HOST = '0123456789abcdef0123456789'
const ORIGIN = `kettu-artifact://${HOST}`

interface FakeFrame {
  parent: FakeFrame | null
  origin: string
  frames: FakeFrame[]
  frameTreeNodeId: number
  processId: number
  routingId: number
  detached: boolean
}

function frame(parent: FakeFrame | null, origin: string, id: number): FakeFrame {
  return {
    parent,
    origin,
    frames: [],
    frameTreeNodeId: id,
    processId: 1,
    routingId: id,
    detached: false,
  }
}

const main = frame(null, 'file://', 1)
const page = frame(main, ORIGIN, 2)
const inner = frame(page, 'null', 3)
const asFrame = (f: FakeFrame) => f as unknown as WebFrameMain

describe('requestingArtifact', () => {
  it("names the artifact of the frame that asks, or of its nearest artifact's frame", () => {
    expect(requestingArtifact({ frame: asFrame(page) })).toBe(HOST)
    expect(requestingArtifact({ frame: asFrame(inner) })).toBe(HOST)
  })

  it("names a shared worker's artifact by its initiator, since it has no frame", () => {
    expect(requestingArtifact({ initiatorOrigin: ORIGIN, frame: null })).toBe(HOST)
  })

  it("is null for the app's own requests, its frame's first navigation included", () => {
    expect(requestingArtifact({ initiatorOrigin: 'file://', frame: asFrame(main) })).toBeNull()
    const fresh = frame(main, 'file://', 4)
    expect(requestingArtifact({ initiatorOrigin: 'file://', frame: asFrame(fresh) })).toBeNull()
    expect(requestingArtifact({})).toBeNull()
  })

  it('is null for a frame whose document went away', () => {
    const gone = {
      get origin(): string {
        throw new Error('Render frame was disposed')
      },
    }
    expect(requestingArtifact({ frame: gone as unknown as WebFrameMain })).toBeNull()
  })
})

describe('mayNavigate', () => {
  it('keeps a frame on its own origin', () => {
    expect(mayNavigate(HOST, `${ORIGIN}/?v=2`, true)).toBe(true)
    expect(mayNavigate(HOST, 'https://example.com/', true)).toBe(false)
    expect(mayNavigate(HOST, 'kettu-artifact://ffffffffffffffffffffffffff/', false)).toBe(false)
    expect(mayNavigate(HOST, 'data:text/html,x', false)).toBe(false)
  })

  it("lets only the page's own frames take an empty document", () => {
    expect(mayNavigate(HOST, 'about:blank', false)).toBe(true)
    expect(mayNavigate(HOST, 'about:srcdoc', false)).toBe(true)
    expect(mayNavigate(HOST, 'about:blank', true)).toBe(false)
  })
})

class FakeContents extends EventEmitter {
  mainFrame = frame(null, 'file://', 1)
  focusedFrame: FakeFrame | null = this.mainFrame

  isDestroyed(): boolean {
    return false
  }
}

function guarded(platform: NodeJS.Platform = 'win32') {
  const contents = new FakeContents()
  const blocked: ArtifactBlockedEvent[] = []
  const stopped: ArtifactStoppedEvent[] = []
  const keys: ForwardedKey[] = []
  guardArtifactFrames(contents as unknown as WebContents, {
    platform,
    blocked: (event) => blocked.push(event),
    stopped: (event) => stopped.push(event),
    failed: () => {},
    navigated: () => {},
    shortcut: (key) => keys.push(key),
  })
  const child = frame(contents.mainFrame, ORIGIN, 2)
  contents.mainFrame.frames.push(child)
  return { contents, child, blocked, stopped, keys }
}

function navigate(contents: FakeContents, at: FakeFrame, url: string) {
  const preventDefault = vi.fn()
  const details = { url, isMainFrame: at.parent === null, isSameDocument: false, frame: at }
  contents.emit('did-start-navigation', details)
  contents.emit('will-frame-navigate', { ...details, preventDefault })
  return preventDefault
}

afterEach(() => {
  vi.useRealTimers()
})

describe('guardArtifactFrames', () => {
  it('cancels a navigation off its origin and tells the page about an http(s) one', () => {
    const { contents, child, blocked } = guarded()
    expect(navigate(contents, child, `${ORIGIN}/?v=2`)).not.toHaveBeenCalled()
    expect(navigate(contents, child, 'https://example.com/a')).toHaveBeenCalled()
    expect(
      navigate(contents, child, 'kettu-artifact://ffffffffffffffffffffffffff/'),
    ).toHaveBeenCalled()
    expect(navigate(contents, child, 'data:text/html,x')).toHaveBeenCalled()
    const own = frame(child, 'null', 6)
    expect(navigate(contents, own, 'http://example.com/b')).toHaveBeenCalled()
    expect(navigate(contents, own, 'about:blank')).not.toHaveBeenCalled()
    expect(blocked).toEqual([
      { origin: ORIGIN, url: 'https://example.com/a', reload: true },
      { origin: ORIGIN, url: 'http://example.com/b', reload: false },
    ])
  })

  it("leaves the app's own frames and its frame's first navigation alone", () => {
    const { contents } = guarded()
    const fresh = frame(contents.mainFrame, 'file://', 5)
    expect(navigate(contents, fresh, `${ORIGIN}/`)).not.toHaveBeenCalled()
    expect(navigate(contents, contents.mainFrame, 'https://example.com/')).not.toHaveBeenCalled()
  })

  it('tells the page when the process of a frame it shows stops', () => {
    vi.useFakeTimers()
    const { contents, child, stopped } = guarded()
    contents.emit('did-frame-navigate', {}, `${ORIGIN}/`, 200, 'OK', false, 1, 2)
    vi.advanceTimersByTime(1_000)
    expect(stopped).toEqual([])
    child.detached = true
    vi.advanceTimersByTime(1_000)
    expect(stopped).toEqual([{ origin: ORIGIN }])
    vi.advanceTimersByTime(5_000)
    expect(stopped).toHaveLength(1)
  })

  it('says nothing for a frame the page removed', () => {
    vi.useFakeTimers()
    const { contents, stopped } = guarded()
    contents.emit('did-frame-navigate', {}, `${ORIGIN}/`, 200, 'OK', false, 1, 2)
    contents.mainFrame.frames = []
    vi.advanceTimersByTime(2_000)
    expect(stopped).toEqual([])
  })
})

describe('mayOpenWindow', () => {
  it('opens nothing while a page has focus, and never an artifact', () => {
    const contents = new FakeContents()
    const web = contents as unknown as WebContents
    expect(mayOpenWindow(web, 'https://github.com/')).toBe(true)
    expect(mayOpenWindow(web, `${ORIGIN}/`)).toBe(false)
    contents.focusedFrame = frame(contents.mainFrame, ORIGIN, 2)
    expect(mayOpenWindow(web, 'https://github.com/')).toBe(false)
  })
})

describe('forwardedKey', () => {
  it('forwards the area capture shortcut on macOS alone, and only once it is set', () => {
    const key = keyInput({ key: '¢', code: 'Digit4', alt: true, meta: true })
    expect(forwardedKey(key, 'darwin', {}, 'Mod+Alt+4')).toMatchObject({ code: 'Digit4' })
    expect(forwardedKey(key, 'darwin', {}, '')).toBeNull()
    expect(
      forwardedKey(
        keyInput({ code: 'Digit4', alt: true, control: true }),
        'linux',
        {},
        'Mod+Alt+4',
      ),
    ).toBeNull()
  })

  const keyInput = (overrides: Partial<Electron.Input>): Electron.Input => ({
    type: 'keyDown',
    key: 'P',
    code: 'KeyP',
    isAutoRepeat: false,
    isComposing: false,
    shift: false,
    control: false,
    alt: false,
    meta: false,
    location: 0,
    modifiers: [],
    ...overrides,
  })

  it('在 Windows/Linux 转发 Ctrl+Shift+P 置顶快捷键，macOS 交由原生菜单接管', () => {
    const winKey = keyInput({ control: true, shift: true })
    expect(forwardedKey(winKey, 'win32')).toMatchObject({
      key: 'P',
      code: 'KeyP',
      ctrlKey: true,
      shiftKey: true,
    })
    expect(forwardedKey(winKey, 'linux')).toMatchObject({
      key: 'P',
      code: 'KeyP',
      ctrlKey: true,
      shiftKey: true,
    })
    // 普通 Ctrl+P 不作为置顶快捷键转发，避免抢占子页面打印或编辑器行为。
    expect(forwardedKey(keyInput({ key: 'p', control: true, shift: false }), 'win32')).toBeNull()
    // macOS 上 Shift+Cmd+P 由系统菜单直接处理，无需通过 app:shortcut 转发。
    expect(forwardedKey(keyInput({ meta: true, shift: true }), 'darwin')).toBeNull()
  })

  it('forwards Ctrl+Shift+N on Windows/Linux and leaves Cmd+Shift+N to the macOS menu', () => {
    const winKey = keyInput({ key: 'N', code: 'KeyN', control: true, shift: true })
    expect(forwardedKey(winKey, 'win32')).toMatchObject({
      key: 'N',
      code: 'KeyN',
      ctrlKey: true,
      shiftKey: true,
    })
    expect(forwardedKey(winKey, 'linux')).toMatchObject({
      key: 'N',
      code: 'KeyN',
      ctrlKey: true,
      shiftKey: true,
    })
    // Plain Ctrl+N still forwards for New session on Windows/Linux.
    expect(
      forwardedKey(keyInput({ key: 'n', code: 'KeyN', control: true, shift: false }), 'win32'),
    ).toMatchObject({
      key: 'n',
      ctrlKey: true,
      shiftKey: false,
    })
    // On macOS, Cmd+Shift+N is handled by the native File menu accelerator.
    expect(
      forwardedKey(keyInput({ key: 'N', code: 'KeyN', meta: true, shift: true }), 'darwin'),
    ).toBeNull()
  })

  it('forwards Ctrl+Shift+B on Windows/Linux and delegates default Cmd+Shift+B to the macOS View menu (#6440)', () => {
    const winKey = keyInput({ key: 'B', code: 'KeyB', control: true, shift: true })
    expect(forwardedKey(winKey, 'win32')).toMatchObject({
      key: 'B',
      code: 'KeyB',
      ctrlKey: true,
      shiftKey: true,
    })
    expect(forwardedKey(winKey, 'linux')).toMatchObject({
      key: 'B',
      code: 'KeyB',
      ctrlKey: true,
      shiftKey: true,
    })
    // Default Cmd+Shift+B on macOS is handled by the native View menu accelerator.
    expect(
      forwardedKey(keyInput({ key: 'B', code: 'KeyB', meta: true, shift: true }), 'darwin'),
    ).toBeNull()
    // Once overridden on macOS, the page handles the custom binding and Artifact frames forward it.
    expect(
      forwardedKey(keyInput({ key: 'B', code: 'KeyB', meta: true, alt: true }), 'darwin', {
        toggleSidePanel: 'Mod+Alt+B',
      }),
    ).toMatchObject({ code: 'KeyB', metaKey: true, altKey: true })
  })

  it('forwards overridden custom shortcuts dynamically across platforms', () => {
    const overrides = {
      newSession: 'Mod+Shift+E',
      searchSessions: 'Alt+Shift+K',
    }
    // macOS 上自定义后的菜单项由渲染进程接管，Artifact 帧需转发新按键并放行旧按键。
    expect(
      forwardedKey(
        keyInput({ key: 'E', code: 'KeyE', meta: true, shift: true }),
        'darwin',
        overrides,
      ),
    ).toMatchObject({ code: 'KeyE', metaKey: true, shiftKey: true })
    expect(
      forwardedKey(keyInput({ key: 'n', code: 'KeyN', meta: true }), 'darwin', overrides),
    ).toBeNull()

    // Windows 上自定义后的搜索快捷键同样应转发，旧的 Ctrl+N 不再被 newSession 转发。
    expect(
      forwardedKey(
        keyInput({ key: 'K', code: 'KeyK', alt: true, shift: true }),
        'win32',
        overrides,
      ),
    ).toMatchObject({ code: 'KeyK', altKey: true, shiftKey: true })
    expect(
      forwardedKey(keyInput({ key: 'n', code: 'KeyN', control: true }), 'win32', overrides),
    ).toBeNull()
  })

  it('forwards Ctrl+Q on Windows/Linux (with repeat flag) and leaves Cmd+Q to macOS menu', () => {
    const winQuit = keyInput({ key: 'q', code: 'KeyQ', control: true })
    expect(forwardedKey(winQuit, 'win32')).toMatchObject({
      key: 'q',
      code: 'KeyQ',
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
    })
    expect(forwardedKey(winQuit, 'linux')).toMatchObject({
      key: 'q',
      code: 'KeyQ',
      ctrlKey: true,
    })
    // 长按连发需携带 repeat，防止渲染进程误判为第二次按下直接退出。
    expect(
      forwardedKey(
        keyInput({ key: 'q', code: 'KeyQ', control: true, isAutoRepeat: true }),
        'win32',
      ),
    ).toMatchObject({
      code: 'KeyQ',
      ctrlKey: true,
      repeat: true,
    })
    // Ctrl+Shift+Q、Ctrl+Alt+Q（德语键盘 AltGr+Q = @）与 macOS Cmd+Q 均不应转发。
    expect(
      forwardedKey(keyInput({ key: 'Q', code: 'KeyQ', control: true, shift: true }), 'win32'),
    ).toBeNull()
    expect(
      forwardedKey(keyInput({ key: '@', code: 'KeyQ', control: true, alt: true }), 'win32'),
    ).toBeNull()
    expect(forwardedKey(keyInput({ key: 'q', code: 'KeyQ', meta: true }), 'darwin')).toBeNull()
  })
})
