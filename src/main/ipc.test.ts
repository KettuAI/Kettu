import { EventEmitter } from 'node:events'
import type { IpcMainEvent, WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'

// Each sender's window, a fresh one for any sender not listed.
const windows = vi.hoisted(() => new WeakMap<object, object>())
const ipcHandlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
const ipcListeners = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  app: {},
  BrowserWindow: class {
    static fromWebContents(contents: object) {
      return windows.get(contents) ?? {}
    }
    static getAllWindows() {
      return []
    }
  },
  clipboard: {
    read: vi.fn(async () => []),
  },
  dialog: {},
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler)
    },
    on: (channel: string, listener: (...args: unknown[]) => unknown) => {
      ipcListeners.set(channel, listener)
    },
  },
  Menu: {
    buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })),
  },
  nativeTheme: {},
  Notification: class {},
  screen: {},
  shell: {},
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: true } }))
vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173')

const {
  absolutePath,
  canReloadWindow,
  chooseProgramDialogOptions,
  isTrusted,
  mayUse,
  notificationSoundPresetArg,
  optionalNotificationSoundScenarioArg,
  openSshConfigFile,
  registerTrayIpc,
  registerWindowReloadIpc,
  unsavedGuardNames,
  whenSettled,
} = await import('./ipc')
const { openSessionBrowserLink } = await import('./browser/ipc')
const {
  browserDevToolsMode,
  browserCertErrorId,
  browserDialogId,
  browserDialogPromptText,
  browserFindOptions,
  browserFindText,
  browserTabId,
  isValidBrowserSessionId,
} = await import('./browser/ipc-args')
const { isRevoked, watchSubframes } = await import('./subframes')
const { createDevToolsWindow, markOverlay, markPanel, reloadMainWindow } = await import('./window')
const { rendererLoadUrl } = await import('./renderer')

const ARTIFACT = 'kettu-artifact://0123456789abcdef0123456789/'
const GENUI = 'kettu-genui://0123456789abcdef0123456789abcdef/'

interface FakeFrame {
  parent: FakeFrame | null
  url: string
  origin?: string
  frames: FakeFrame[]
  framesInSubtree: FakeFrame[]
  frameTreeNodeId: number
  processId: number
  routingId: number
}

class FakeContents extends EventEmitter {
  id = 1
  mainFrame: FakeFrame = {
    parent: null,
    url: 'http://localhost:5173/',
    frames: [],
    framesInSubtree: [],
    frameTreeNodeId: 1,
    processId: 1,
    routingId: 1,
  }

  isDestroyed(): boolean {
    return false
  }

  addFrame(): FakeFrame {
    const frame = { ...this.mainFrame, parent: this.mainFrame, url: '', frames: [] }
    frame.frameTreeNodeId = frame.routingId = 2
    this.mainFrame.frames.push(frame)
    this.mainFrame.framesInSubtree = [this.mainFrame, frame]
    this.emit('frame-created', {}, { frame })
    return frame
  }

  commit(frame: FakeFrame, url: string): void {
    frame.url = url
    frame.origin = url.startsWith(ARTIFACT)
      ? ARTIFACT.slice(0, -1)
      : url.startsWith('kettu-genui://')
        ? 'null'
        : 'http://localhost:5173'
    this.emit('did-frame-navigate', {}, url, 200, 'OK', false, frame.processId, frame.routingId)
  }
}

function eventFrom(contents: FakeContents): IpcMainEvent {
  return { sender: contents, senderFrame: contents.mainFrame } as unknown as IpcMainEvent
}

function watch(contents: FakeContents, onRestored?: () => void): void {
  watchSubframes(contents as unknown as WebContents, {
    isOpenedArtifact: (origin) => origin === ARTIFACT.slice(0, -1),
    isOpenedIsolatedFrame: (url) => url === GENUI,
    onRevoked: () => {},
    onRestored,
  })
}

describe('isTrusted', () => {
  it("refuses the app's own page once a frame of it was refused, until it loads again", () => {
    const contents = new FakeContents()
    const restored = vi.fn()
    watch(contents, restored)
    expect(isTrusted(eventFrom(contents))).toBe(true)

    contents.commit(contents.addFrame(), 'about:srcdoc')
    expect(isTrusted(eventFrom(contents))).toBe(false)
    expect(isRevoked(contents as unknown as WebContents)).toBe(true)

    // A navigation that still has frames keeps the window revoked.
    contents.emit('did-navigate', {}, contents.mainFrame.url, -1, '')
    expect(isTrusted(eventFrom(contents))).toBe(false)
    expect(restored).not.toHaveBeenCalled()

    // While revoked, beforeunload cannot cancel a recovery reload.
    const preventRevoked = vi.fn()
    contents.emit('will-prevent-unload', { preventDefault: preventRevoked })
    expect(preventRevoked).toHaveBeenCalledTimes(1)

    contents.mainFrame.frames = []
    contents.emit('did-navigate', {}, contents.mainFrame.url, -1, '')
    expect(isTrusted(eventFrom(contents))).toBe(true)
    expect(isRevoked(contents as unknown as WebContents)).toBe(false)
    expect(restored).toHaveBeenCalledTimes(1)

    // Once restored, will-prevent-unload is left alone.
    const preventNormal = vi.fn()
    contents.emit('will-prevent-unload', { preventDefault: preventNormal })
    expect(preventNormal).not.toHaveBeenCalled()
  })

  it('keeps trusting a window that frames a main-opened isolated GenUI URL, and revokes unknown ones', () => {
    const contents = new FakeContents()
    watch(contents)
    contents.commit(contents.addFrame(), GENUI)
    expect(isTrusted(eventFrom(contents))).toBe(true)

    contents.commit(contents.addFrame(), 'kettu-genui://ffffffffffffffffffffffffffffffff/')
    expect(isTrusted(eventFrom(contents))).toBe(false)
  })
})

describe('app:reload-window recovery boundary', () => {
  it('allows a revoked or pending main window to reload itself and restores trust on commit', () => {
    const contents = new FakeContents()
    const window = {
      id: 7,
      webContents: contents,
      isDestroyed: () => false,
    }
    windows.set(contents, window)
    const restored = vi.fn()
    watch(contents, restored)

    const reload = vi.fn((win: unknown) => {
      expect(win).toBe(window)
      contents.mainFrame.frames = []
      contents.emit('did-navigate', {}, contents.mainFrame.url, 200, 'OK')
    })
    registerWindowReloadIpc(reload)
    const listener = ipcListeners.get('app:reload-window')
    expect(listener).toBeTypeOf('function')

    // Revoke the window via an untrusted subframe; normal IPC is refused, reload still works.
    contents.commit(contents.addFrame(), 'about:srcdoc')
    expect(isTrusted(eventFrom(contents))).toBe(false)
    expect(canReloadWindow(eventFrom(contents))).toBe(true)

    listener!(eventFrom(contents))
    expect(reload).toHaveBeenCalledTimes(1)
    expect(isTrusted(eventFrom(contents))).toBe(true)
    expect(restored).toHaveBeenCalledTimes(1)

    // Also works immediately while a subframe is pending without waiting for commit timeout.
    contents.addFrame()
    listener!(eventFrom(contents))
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('rejects app:reload-window from subframes, non-index pages, panels, overlays, DevTools, destroyed windows, or extra args', () => {
    const reload = vi.fn()
    registerWindowReloadIpc(reload)
    const listener = ipcListeners.get('app:reload-window')!

    const mainContents = new FakeContents()
    const mainWindow = { id: 1, webContents: mainContents, isDestroyed: () => false }
    windows.set(mainContents, mainWindow)

    // Extra arguments are rejected.
    listener(eventFrom(mainContents), 'unexpected')
    expect(reload).not.toHaveBeenCalled()

    // Subframes cannot trigger window reload.
    const subframe = mainContents.addFrame()
    const subframeEvent = {
      sender: mainContents,
      senderFrame: subframe,
    } as unknown as IpcMainEvent
    expect(canReloadWindow(subframeEvent)).toBe(false)
    listener(subframeEvent)
    expect(reload).not.toHaveBeenCalled()

    // Null senderFrame is rejected.
    const nullFrameEvent = { sender: mainContents, senderFrame: null } as unknown as IpcMainEvent
    expect(canReloadWindow(nullFrameEvent)).toBe(false)
    listener(nullFrameEvent)
    expect(reload).not.toHaveBeenCalled()

    // Non-index URLs (remote or tray) are rejected.
    const remoteContents = new FakeContents()
    remoteContents.mainFrame.url = 'https://example.com/'
    windows.set(remoteContents, { id: 2, webContents: remoteContents, isDestroyed: () => false })
    expect(canReloadWindow(eventFrom(remoteContents))).toBe(false)
    listener(eventFrom(remoteContents))
    expect(reload).not.toHaveBeenCalled()

    // Tray panel is rejected even if URL looks like index.
    const panelContents = new FakeContents()
    const panelWindow = { id: 3, webContents: panelContents, isDestroyed: () => false }
    windows.set(panelContents, panelWindow)
    markPanel(panelWindow as never)
    expect(canReloadWindow(eventFrom(panelContents))).toBe(false)
    expect(mayUse(eventFrom(panelContents), 'app:reload-window')).toBe(false)
    listener(eventFrom(panelContents))
    expect(reload).not.toHaveBeenCalled()

    // Page overlay is rejected.
    const overlayContents = new FakeContents()
    windows.set(overlayContents, {
      id: 4,
      webContents: overlayContents,
      isDestroyed: () => false,
    })
    markOverlay(overlayContents as unknown as WebContents)
    expect(canReloadWindow(eventFrom(overlayContents))).toBe(false)
    expect(mayUse(eventFrom(overlayContents), 'app:reload-window')).toBe(false)
    listener(eventFrom(overlayContents))
    expect(reload).not.toHaveBeenCalled()

    // Popped-out DevTools window is rejected.
    const dtWindow = createDevToolsWindow('DevTools - Test')
    const dtContents = new FakeContents()
    windows.set(dtContents, dtWindow)
    expect(canReloadWindow(eventFrom(dtContents))).toBe(false)
    expect(mayUse(eventFrom(dtContents), 'app:reload-window')).toBe(false)
    listener(eventFrom(dtContents))
    expect(reload).not.toHaveBeenCalled()

    // Destroyed window or mismatched webContents is rejected.
    const destroyedContents = new FakeContents()
    windows.set(destroyedContents, {
      id: 5,
      webContents: destroyedContents,
      isDestroyed: () => true,
    })
    expect(canReloadWindow(eventFrom(destroyedContents))).toBe(false)
    listener(eventFrom(destroyedContents))
    expect(reload).not.toHaveBeenCalled()

    const mismatchedContents = new FakeContents()
    windows.set(mismatchedContents, {
      id: 6,
      webContents: mainContents,
      isDestroyed: () => false,
    })
    expect(canReloadWindow(eventFrom(mismatchedContents))).toBe(false)
    listener(eventFrom(mismatchedContents))
    expect(reload).not.toHaveBeenCalled()
  })

  it('reloadMainWindow hides views via callback, reloads index pages, falls back when crashed, and ignores panels', () => {
    const beforeReload = vi.fn()
    const reloadSpy = vi.fn()
    const loadUrlSpy = vi.fn(async () => {})
    const indexWindow = {
      isDestroyed: () => false,
      loadURL: loadUrlSpy,
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'http://localhost:5173/',
        isCrashed: () => false,
        reload: reloadSpy,
      },
    }
    expect(reloadMainWindow(indexWindow as never, beforeReload)).toBe(true)
    expect(beforeReload).toHaveBeenCalledWith(indexWindow)
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect(loadUrlSpy).not.toHaveBeenCalled()

    const crashedWindow = {
      isDestroyed: () => false,
      loadURL: loadUrlSpy,
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'http://localhost:5173/',
        isCrashed: () => true,
        reload: reloadSpy,
      },
    }
    expect(reloadMainWindow(crashedWindow as never, beforeReload)).toBe(true)
    expect(loadUrlSpy).toHaveBeenCalledWith('http://localhost:5173/#page-recovery')

    loadUrlSpy.mockClear()
    const offPageWindow = {
      isDestroyed: () => false,
      loadURL: loadUrlSpy,
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'about:blank',
        isCrashed: () => false,
        reload: reloadSpy,
      },
    }
    expect(reloadMainWindow(offPageWindow as never, beforeReload)).toBe(true)
    expect(loadUrlSpy).toHaveBeenCalledWith('http://localhost:5173')

    expect(rendererLoadUrl('http://localhost:5173', 'page-recovery')).toBe(
      'http://localhost:5173/#page-recovery',
    )
    expect(rendererLoadUrl('http://localhost:5173/#old', '#page-recovery')).toBe(
      'http://localhost:5173/#page-recovery',
    )
    expect(rendererLoadUrl('http://localhost:5173/?v=1', 'page-recovery')).toBe(
      'http://localhost:5173/?v=1#page-recovery',
    )

    const panelWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'http://localhost:5173/',
        reload: vi.fn(),
      },
    }
    markPanel(panelWindow as never)
    expect(reloadMainWindow(panelWindow as never)).toBe(false)
    expect(reloadMainWindow(null)).toBe(false)
  })
})

describe('isTrusted for the page overlay', () => {
  it("refuses a page overlay's page, whatever URL it shows", () => {
    const contents = new FakeContents()
    watch(contents)
    contents.mainFrame.url = 'http://localhost:5173/overlay.html'
    expect(isTrusted(eventFrom(contents))).toBe(false)
    // history.pushState can give it the window page's URL; the contents still tells it apart.
    const moved = new FakeContents()
    watch(moved)
    markOverlay(moved as unknown as WebContents)
    expect(isTrusted(eventFrom(moved))).toBe(false)
  })
})

describe('mayUse', () => {
  it("takes every channel from the window's page and only its own from the panel's", () => {
    const contents = new FakeContents()
    expect(mayUse(eventFrom(contents), 'settings:update')).toBe(true)
    contents.mainFrame.url = 'http://localhost:5173/tray.html'
    for (const channel of [
      'settings:get',
      'themes:read-components',
      'remote:status',
      'island:status',
      'agent-host:connect',
      'agent-host:restart',
      'tray:open',
      'tray:switch',
      'tray:limits-due',
      'tray:host-agents',
    ]) {
      expect(mayUse(eventFrom(contents), channel)).toBe(true)
    }
    for (const channel of [
      'settings:update',
      'themes:read-css',
      'themes:install-marketplace',
      'shell:open-file',
      'editors:open-default',
      'terminal-host:connect',
      'host-sessions:connect',
      'hosts:status',
      'app:get-info',
      'remote:discovery-answer',
      'hosts:pair-discovered',
      'genui:open-frame',
      'genui:open-plugin-frame',
      'genui:close-frame',
      'island:retry',
      'island:displays',
    ]) {
      expect(mayUse(eventFrom(contents), channel)).toBe(false)
    }
  })

  it("takes no channel from computer use's overlay page", () => {
    const contents = new FakeContents()
    contents.mainFrame.url = 'http://localhost:5173/computer-overlay.html#label'
    for (const channel of [
      'settings:get',
      'agent-host:connect',
      'tray:open',
      'tray:host-agents',
      'app:get-info',
    ]) {
      expect(mayUse(eventFrom(contents), channel)).toBe(false)
    }
  })

  it("takes only its own channels from a window that shows another computer's screen", () => {
    const contents = new FakeContents()
    contents.mainFrame.url = 'http://localhost:5173/screen.html'
    for (const channel of [
      'settings:get',
      'themes:get',
      'themes:read-css',
      'remote-desktop:open-viewer',
      'remote-desktop:read-clipboard',
      'remote-desktop:write-clipboard',
      'screen-window:target',
      'screen-window:taken',
      'screen-window:failed',
      'screen-window:last-frame',
      'screen-window:give-back',
      'screen-window:close-own',
    ]) {
      expect(mayUse(eventFrom(contents), channel)).toBe(true)
    }
    for (const channel of [
      'settings:update',
      'agent-host:connect',
      'host-sessions:connect',
      'hosts:status',
      'shell:open-file',
      'terminal-host:connect',
      'remote-desktop:connect',
      'tray:open',
      'screen-windows:list',
      'screen-window:open',
      'screen-window:close',
    ]) {
      expect(mayUse(eventFrom(contents), channel)).toBe(false)
    }
  })

  it("takes only the panel's channels from its window, whatever URL its page shows", () => {
    const contents = new FakeContents()
    const window = {}
    windows.set(contents, window)
    markPanel(window as never)
    // history.pushState can give the panel's page the window page's URL.
    expect(mayUse(eventFrom(contents), 'tray:resize')).toBe(true)
    expect(mayUse(eventFrom(contents), 'tray:host-agents')).toBe(true)
    expect(mayUse(eventFrom(contents), 'host-sessions:connect')).toBe(false)
    expect(mayUse(eventFrom(contents), 'hosts:status')).toBe(false)
    expect(mayUse(eventFrom(contents), 'settings:update')).toBe(false)
  })
})

describe('registerTrayIpc', () => {
  it('serves tray:host-agents only to the panel own webContents', async () => {
    const panelContents = new FakeContents()
    panelContents.mainFrame.url = 'http://localhost:5173/tray.html'
    const panelWindow = {}
    windows.set(panelContents, panelWindow)
    markPanel(panelWindow as never)

    const otherContents = new FakeContents()
    const snapshot = vi.fn(() => [{ hostId: 'host-a', agents: [] }])
    const panel = {
      owns: (sender: WebContents) => sender === (panelContents as unknown as WebContents),
      open: vi.fn(),
      quit: vi.fn(),
      hide: vi.fn(),
      resize: vi.fn(),
    }

    registerTrayIpc(panel as never, { snapshot } as never)
    const handler = ipcHandlers.get('tray:host-agents')
    expect(handler).toBeTypeOf('function')

    await expect(handler!(eventFrom(panelContents))).resolves.toEqual([
      { hostId: 'host-a', agents: [] },
    ])
    expect(snapshot).toHaveBeenCalledTimes(1)

    await expect(handler!(eventFrom(otherContents))).rejects.toThrow(/Rejected "tray:host-agents"/)
    expect(snapshot).toHaveBeenCalledTimes(1)
  })

  it("checks a switch's and the limit reads' arguments and takes them from the panel alone", async () => {
    const panelContents = new FakeContents()
    panelContents.mainFrame.url = 'http://localhost:5173/tray.html'
    const panelWindow = {}
    windows.set(panelContents, panelWindow)
    markPanel(panelWindow as never)
    const otherContents = new FakeContents()
    const panel = {
      owns: (sender: WebContents) => sender === (panelContents as unknown as WebContents),
      switchTile: vi.fn(),
      limitsDue: vi.fn((keys: string[]) => keys.slice(0, 1)),
    }
    registerTrayIpc(panel as never, { snapshot: vi.fn() } as never)
    const toggle = ipcHandlers.get('tray:switch')!
    const due = ipcHandlers.get('tray:limits-due')!

    await expect(toggle(eventFrom(panelContents), 'island', 'retry')).resolves.toBeUndefined()
    expect(panel.switchTile).toHaveBeenCalledWith('island', 'retry')
    await expect(toggle(eventFrom(panelContents), 'updates', 'on')).rejects.toThrow()
    await expect(toggle(eventFrom(panelContents), 'remote', 'toggle')).rejects.toThrow()
    await expect(toggle(eventFrom(otherContents), 'remote', 'on')).rejects.toThrow(/Rejected/)
    expect(panel.switchTile).toHaveBeenCalledTimes(1)

    await expect(due(eventFrom(panelContents), ['a', 'b', 'a'])).resolves.toEqual(['a'])
    expect(panel.limitsDue).toHaveBeenCalledWith(['a', 'b'])
    await expect(due(eventFrom(panelContents), 'a')).rejects.toThrow()
    await expect(due(eventFrom(panelContents), [1])).rejects.toThrow()
    await expect(due(eventFrom(otherContents), ['a'])).rejects.toThrow(/Rejected/)
    expect(panel.limitsDue).toHaveBeenCalledTimes(1)
  })
})

describe('whenSettled', () => {
  it('runs at once, with whether the sender is trusted, while no frame is pending', () => {
    const contents = new FakeContents()
    watch(contents)
    expect(whenSettled(eventFrom(contents), (trusted) => trusted)).toBe(true)
  })

  it("holds a call while a frame is pending and runs it once the frame is an artifact's", async () => {
    const contents = new FakeContents()
    watch(contents)
    const frame = contents.addFrame()
    let answer: boolean | null = null
    const call = whenSettled(eventFrom(contents), (trusted) => (answer = trusted))
    await Promise.resolve()
    expect(answer).toBeNull()
    contents.commit(frame, ARTIFACT)
    await call
    expect(answer).toBe(true)
  })

  it('refuses a held call once the frame turns out to be something else', async () => {
    const contents = new FakeContents()
    watch(contents)
    const frame = contents.addFrame()
    const call = whenSettled(eventFrom(contents), (trusted) => trusted)
    contents.commit(frame, 'http://localhost:5173/')
    expect(await call).toBe(false)
  })

  it('runs held calls and messages in the order they came', async () => {
    const contents = new FakeContents()
    watch(contents)
    const frame = contents.addFrame()
    const order: string[] = []
    const call = whenSettled(eventFrom(contents), async () => {
      order.push('call')
      await Promise.resolve()
      order.push('call answered')
    })
    void whenSettled(eventFrom(contents), () => order.push('message'))
    contents.commit(frame, ARTIFACT)
    await call
    expect(order).toEqual(['call', 'message', 'call answered'])
  })
})

describe('browserTabId', () => {
  it('takes the ids main names its tabs', () => {
    expect(browserTabId('t1')).toBe('t1')
    expect(browserTabId('t123456')).toBe('t123456')
  })

  it.each([undefined, null, 1, '', 't', 'x1', 't1 ', 't-1', '../t1', 't1\0', 't'.padEnd(20, '1')])(
    'refuses %j',
    (value) => {
      expect(() => browserTabId(value)).toThrow()
    },
  )
})

describe('browser find and DevTools IPC validation', () => {
  it('validates browserFindText length and rejects NUL bytes or non-strings', () => {
    expect(browserFindText('')).toBe('')
    expect(browserFindText('hello world')).toBe('hello world')
    expect(browserFindText('a'.repeat(1_000))).toHaveLength(1_000)

    for (const bad of [null, undefined, 42, {}, 'a'.repeat(1_001), 'bad\0query']) {
      expect(() => browserFindText(bad)).toThrow()
    }
  })

  it('validates browserFindOptions booleans and strips unknown keys', () => {
    expect(browserFindOptions(undefined)).toBeUndefined()
    expect(browserFindOptions({})).toEqual({})
    expect(
      browserFindOptions({ forward: false, findNext: true, matchCase: true, extra: 1 }),
    ).toEqual({
      forward: false,
      findNext: true,
      matchCase: true,
    })

    for (const bad of [
      null,
      [],
      'true',
      { forward: 'yes' },
      { findNext: 1 },
      { matchCase: null },
    ]) {
      expect(() => browserFindOptions(bad)).toThrow()
    }
  })

  it('validates browserDevToolsMode against the closed/docked/detached allowlist', () => {
    expect(browserDevToolsMode('closed')).toBe('closed')
    expect(browserDevToolsMode('docked')).toBe('docked')
    expect(browserDevToolsMode('detached')).toBe('detached')

    for (const bad of [undefined, null, '', 'bottom', 'undocked', 1]) {
      expect(() => browserDevToolsMode(bad)).toThrow()
    }
  })

  it('refuses IPC channels from popped-out DevTools windows', () => {
    const dtWindow = createDevToolsWindow('DevTools - Test')
    const contents = new FakeContents()
    windows.set(contents, dtWindow)
    expect(mayUse(eventFrom(contents), 'settings:get')).toBe(false)
    expect(mayUse(eventFrom(contents), 'browser:set-devtools')).toBe(false)
    expect(mayUse(eventFrom(contents), 'browser:freeze-devtools')).toBe(false)
    expect(mayUse(eventFrom(contents), 'browser:thaw-devtools')).toBe(false)
    expect(mayUse(eventFrom(contents), 'browser:accept-cert-error')).toBe(false)
    expect(mayUse(eventFrom(contents), 'browser:revoke-cert-exception')).toBe(false)
    expect(mayUse(eventFrom(contents), 'window:color-mode')).toBe(false)
    expect(mayUse(eventFrom(contents), 'app:quit-shortcut')).toBe(false)
    expect(mayUse(eventFrom(contents), 'app:set-unsaved-guards')).toBe(false)
    expect(mayUse(eventFrom(contents), 'app:set-pending-flush')).toBe(false)
    expect(mayUse(eventFrom(contents), 'app:flush-before-quit-done')).toBe(false)
    expect(mayUse(eventFrom(contents), 'app:set-git-menu')).toBe(false)
  })

  it('window:color-mode 与 app:quit-shortcut 仅允许主窗口发送，拒绝托盘面板与覆盖层页面', () => {
    const mainContents = new FakeContents()
    expect(mayUse(eventFrom(mainContents), 'window:color-mode')).toBe(true)
    expect(mayUse(eventFrom(mainContents), 'app:quit-shortcut')).toBe(true)
    expect(mayUse(eventFrom(mainContents), 'app:set-unsaved-guards')).toBe(true)
    expect(mayUse(eventFrom(mainContents), 'app:set-pending-flush')).toBe(true)
    expect(mayUse(eventFrom(mainContents), 'app:flush-before-quit-done')).toBe(true)
    expect(mayUse(eventFrom(mainContents), 'app:set-git-menu')).toBe(true)

    const panelContents = new FakeContents()
    const panelWindow = {}
    windows.set(panelContents, panelWindow)
    markPanel(panelWindow as unknown as Electron.BrowserWindow)
    expect(mayUse(eventFrom(panelContents), 'window:color-mode')).toBe(false)
    expect(mayUse(eventFrom(panelContents), 'app:quit-shortcut')).toBe(false)
    expect(mayUse(eventFrom(panelContents), 'app:set-unsaved-guards')).toBe(false)
    expect(mayUse(eventFrom(panelContents), 'app:set-pending-flush')).toBe(false)
    expect(mayUse(eventFrom(panelContents), 'app:flush-before-quit-done')).toBe(false)
    expect(mayUse(eventFrom(panelContents), 'app:set-git-menu')).toBe(false)

    const overlayContents = new FakeContents()
    markOverlay(overlayContents as unknown as WebContents)
    expect(mayUse(eventFrom(overlayContents), 'window:color-mode')).toBe(false)
    expect(mayUse(eventFrom(overlayContents), 'app:quit-shortcut')).toBe(false)
    expect(mayUse(eventFrom(overlayContents), 'app:set-unsaved-guards')).toBe(false)
    expect(mayUse(eventFrom(overlayContents), 'app:set-pending-flush')).toBe(false)
    expect(mayUse(eventFrom(overlayContents), 'app:flush-before-quit-done')).toBe(false)
    expect(mayUse(eventFrom(overlayContents), 'app:set-git-menu')).toBe(false)
  })

  it('validates unsavedGuardNames payloads and rejects malformed or oversized arrays', () => {
    expect(unsavedGuardNames([])).toEqual([])
    expect(unsavedGuardNames(['Code Reviewer', 'Release notes'])).toEqual([
      'Code Reviewer',
      'Release notes',
    ])
    expect(unsavedGuardNames(['a'.repeat(500)])).toEqual(['a'.repeat(500)])

    for (const bad of [
      undefined,
      null,
      'Code Reviewer',
      {},
      [123],
      [null],
      ['ok', 42],
      ['a'.repeat(501)],
      Array.from({ length: 101 }, (_, i) => `item-${i}`),
    ]) {
      expect(unsavedGuardNames(bad)).toBeNull()
    }
  })
})

describe('notificationSoundPresetArg', () => {
  it('accepts built-in notification sound presets and rejects arbitrary values', () => {
    for (const preset of ['none', 'glass', 'pop', 'tink', 'chime', 'basso'] as const) {
      expect(notificationSoundPresetArg(preset)).toBe(preset)
    }
    for (const bad of [undefined, null, '', 'Glass', '../glass.wav', 'beep', 42, {}]) {
      expect(() => notificationSoundPresetArg(bad)).toThrow()
    }
  })
})

describe('optionalNotificationSoundScenarioArg', () => {
  it('accepts null/undefined and valid scenarios, rejecting arbitrary values', () => {
    expect(optionalNotificationSoundScenarioArg(null)).toBeUndefined()
    expect(optionalNotificationSoundScenarioArg(undefined)).toBeUndefined()
    for (const scenario of ['approval', 'turnEnded', 'bot', 'subtask', 'error'] as const) {
      expect(optionalNotificationSoundScenarioArg(scenario)).toBe(scenario)
    }
    for (const bad of ['', 'Approval', '../approval', 'other', 42, {}]) {
      expect(() => optionalNotificationSoundScenarioArg(bad)).toThrow()
    }
  })
})

describe('isValidBrowserSessionId', () => {
  it('accepts persisted session ids up to 256 chars and draft keys up to 4096 chars (#4907)', () => {
    expect(isValidBrowserSessionId('s_01abc')).toBe(true)
    expect(isValidBrowserSessionId('a'.repeat(256))).toBe(true)
    expect(isValidBrowserSessionId('a'.repeat(257))).toBe(false)

    const longDraft = `new-session:/${'segment/'.repeat(50)}repo`
    expect(longDraft.length).toBeGreaterThan(256)
    expect(isValidBrowserSessionId(longDraft)).toBe(true)
    expect(isValidBrowserSessionId(`new-session:${'x'.repeat(4_084)}`)).toBe(true)
    expect(isValidBrowserSessionId(`new-session:${'x'.repeat(4_085)}`)).toBe(false)

    for (const bad of ['', null, undefined, 123, 'new-session:/bad\0path', 's\0id']) {
      expect(isValidBrowserSessionId(bad)).toBe(false)
    }
  })
})

describe('openSessionBrowserLink', () => {
  it('routes built-in, connected external, offline external fallback, read-only, and invalid URLs (#4976)', async () => {
    const builtinOpen = vi.fn()
    const externalOpen = vi.fn(async () => true)
    const systemOpen = vi.fn(async () => {})

    // Built-in engine delegates to BrowserViews.openLink.
    await expect(
      openSessionBrowserLink('s1', 'https://example.com/a', {
        browserViews: { isReadOnly: () => false, openLink: builtinOpen },
        externalBrowser: { engineOf: () => 'builtin', openLink: externalOpen },
        openExternal: systemOpen,
      }),
    ).resolves.toBe('builtin')
    expect(builtinOpen).toHaveBeenCalledWith('s1', 'https://example.com/a')
    expect(externalOpen).not.toHaveBeenCalled()
    expect(systemOpen).not.toHaveBeenCalled()

    builtinOpen.mockClear()

    // Connected Desktop extension or Chrome direct opens in the external browser.
    await expect(
      openSessionBrowserLink('s2', 'https://example.com/b', {
        browserViews: { isReadOnly: () => false, openLink: builtinOpen },
        externalBrowser: { engineOf: () => 'extension', openLink: externalOpen },
        openExternal: systemOpen,
      }),
    ).resolves.toBe('external')
    expect(externalOpen).toHaveBeenCalledWith('s2', 'https://example.com/b')
    expect(builtinOpen).not.toHaveBeenCalled()
    expect(systemOpen).not.toHaveBeenCalled()

    externalOpen.mockReset().mockResolvedValue(false)

    // Offline external browser cleanly falls back to the system browser instead of a hidden built-in view.
    await expect(
      openSessionBrowserLink('s3', 'http://localhost:5173', {
        browserViews: { isReadOnly: () => false, openLink: builtinOpen },
        externalBrowser: { engineOf: () => 'autoconnect', openLink: externalOpen },
        openExternal: systemOpen,
      }),
    ).resolves.toBe('system')
    expect(externalOpen).toHaveBeenCalledWith('s3', 'http://localhost:5173/')
    expect(systemOpen).toHaveBeenCalledWith('http://localhost:5173/')
    expect(builtinOpen).not.toHaveBeenCalled()

    externalOpen.mockClear()
    systemOpen.mockClear()

    // Read-only Bot work sessions ignore browser:open-link without touching built-in or external drivers.
    await expect(
      openSessionBrowserLink('bot-ro', 'https://example.com', {
        browserViews: { isReadOnly: () => true, openLink: builtinOpen },
        externalBrowser: { engineOf: () => 'extension', openLink: externalOpen },
        openExternal: systemOpen,
      }),
    ).resolves.toBe('ignored')
    expect(builtinOpen).not.toHaveBeenCalled()
    expect(externalOpen).not.toHaveBeenCalled()
    expect(systemOpen).not.toHaveBeenCalled()

    // Non-http(s) URLs are rejected before touching any driver or shell.openExternal.
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings']) {
      await expect(
        openSessionBrowserLink('s4', bad, {
          browserViews: { isReadOnly: () => false, openLink: builtinOpen },
          externalBrowser: { engineOf: () => 'extension', openLink: externalOpen },
          openExternal: systemOpen,
        }),
      ).rejects.toThrow(/http or https/)
    }
    expect(externalOpen).not.toHaveBeenCalled()
    expect(systemOpen).not.toHaveBeenCalled()
  })

  it('resolves only regular files strictly inside a local Bot workspace for Save As', async () => {
    const { mkdir, mkdtemp, realpath, rm, symlink, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { resolveLocalBotWorkspaceFile } = await import('./bot-export')

    const userData = await mkdtemp(join(tmpdir(), 'kettu-bot-save-'))
    const botId = 'bot-aabbcc112233'
    const workspace = join(userData, 'bots', botId, 'workspace')
    const outside = join(userData, 'outside')
    try {
      await mkdir(join(workspace, 'notes', 'sub'), { recursive: true })
      await mkdir(outside, { recursive: true })
      const target = join(workspace, 'notes', 'sub', 'diagram.png')
      await writeFile(target, Buffer.from([1, 2, 3, 4]))
      const secret = join(outside, 'secret.txt')
      await writeFile(secret, 'secret', 'utf8')
      await symlink(secret, join(workspace, 'escape.txt'))

      const resolved = await resolveLocalBotWorkspaceFile(userData, botId, 'notes/sub/diagram.png')
      expect(resolved).toEqual({
        targetReal: await realpath(target),
        fileName: 'diagram.png',
      })

      await expect(
        resolveLocalBotWorkspaceFile(userData, '../evil', 'notes/sub/diagram.png'),
      ).rejects.toThrow(/botId/i)
      await expect(resolveLocalBotWorkspaceFile(userData, botId, '../bot.json')).rejects.toThrow(
        /\.\./,
      )
      await expect(resolveLocalBotWorkspaceFile(userData, botId, '/etc/passwd')).rejects.toThrow(
        /relative/i,
      )
      await expect(resolveLocalBotWorkspaceFile(userData, botId, 'notes/sub')).rejects.toThrow(
        /not a file/i,
      )
      await expect(resolveLocalBotWorkspaceFile(userData, botId, 'escape.txt')).rejects.toThrow(
        /symlink/i,
      )
    } finally {
      await rm(userData, { recursive: true, force: true })
    }
  })

  it('normalizes Windows URL-style drive paths in absolutePath for Show in Explorer while keeping POSIX untouched', () => {
    expect(absolutePath('/C:/Users/Administrator/.gemini/rules/AGENTS.md', 'win32')).toBe(
      'C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md',
    )
    expect(absolutePath('/c%3A/Users/Administrator/My%20Docs/notes.md', 'win32')).toBe(
      'C:\\Users\\Administrator\\My Docs\\notes.md',
    )
    expect(absolutePath('/C:/literal/posix.md', 'darwin')).toBe('/C:/literal/posix.md')
    expect(absolutePath('/C:/literal/linux.md', 'linux')).toBe('/C:/literal/linux.md')
    expect(() => absolutePath('/C:/Users/Administrator/bad%00.md', 'win32')).toThrow(/NUL/i)
    expect(() => absolutePath('relative\\file.md', 'win32')).toThrow(/absolute/i)
  })
})

describe('openSshConfigFile', () => {
  it('routes ssh-vault:open-config through openLocalFile and refuses executables, .app bundles, symlinks to executables, and UNC paths without showItemInFolder fallback', async () => {
    const { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } =
      await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const dir = await mkdtemp(join(tmpdir(), 'kettu-ssh-open-cfg-'))
    try {
      const configFile = join(dir, 'config')
      const execScript = join(dir, 'run.sh')
      const execBitFile = join(dir, 'config-exec')
      const appBundle = join(dir, 'Calculator.app')
      const symlinkToExec = join(dir, 'config-link')
      await writeFile(configFile, 'Host demo\n  HostName 127.0.0.1\n', {
        encoding: 'utf8',
        mode: 0o644,
      })
      await writeFile(execScript, '#!/bin/sh\necho pwn\n', { encoding: 'utf8', mode: 0o755 })
      await writeFile(execBitFile, 'Host x\n', { encoding: 'utf8', mode: 0o755 })
      await chmod(execScript, 0o755)
      await chmod(execBitFile, 0o755)
      await mkdir(appBundle)
      await symlink(execScript, symlinkToExec)

      const openPath = vi.fn(async () => '')
      const showItemInFolder = vi.fn()

      // Valid non-executable config opens via openLocalFile -> openPath.
      await openSshConfigFile({ configFileFor: async () => configFile }, 'srv-ok', {
        openPath,
        showItemInFolder,
      })
      expect(openPath).toHaveBeenCalledTimes(1)
      expect(openPath).toHaveBeenCalledWith(await realpath(configFile))
      expect(showItemInFolder).not.toHaveBeenCalled()

      // Only when openLocalFile security checks pass and the OS has no default app does
      // showItemInFolder reveal the verified file.
      openPath.mockResolvedValueOnce('No application set')
      await openSshConfigFile({ configFileFor: async () => configFile }, 'srv-ok', {
        openPath,
        showItemInFolder,
      })
      expect(showItemInFolder).toHaveBeenCalledTimes(1)
      expect(showItemInFolder).toHaveBeenCalledWith(await realpath(configFile))

      openPath.mockClear()
      showItemInFolder.mockClear()

      // Security rejections from openLocalFile or configFileFor must never invoke openPath
      // or fall back to showItemInFolder.
      const blockedTargets = [
        execScript,
        ...(process.platform === 'win32' ? [] : [execBitFile]),
        appBundle,
        symlinkToExec,
        '\\\\attacker\\share\\payload.exe',
      ]
      for (const bad of blockedTargets) {
        await expect(
          openSshConfigFile({ configFileFor: async () => bad }, 'srv-bad', {
            openPath,
            showItemInFolder,
          }),
        ).rejects.toThrow()
      }
      await expect(
        openSshConfigFile(
          {
            configFileFor: async () => {
              throw new Error('Refused to open untrusted SSH config file.')
            },
          },
          'srv-poison',
          { openPath, showItemInFolder },
        ),
      ).rejects.toThrow(/untrusted SSH config/i)

      expect(openPath).not.toHaveBeenCalled()
      expect(showItemInFolder).not.toHaveBeenCalled()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('browser dialog IPC validation (#7241)', () => {
  it('validates positive integer dialog ids and bounded optional prompt text', () => {
    expect(browserDialogId(1)).toBe(1)
    expect(browserDialogId(42)).toBe(42)
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined]) {
      expect(() => browserDialogId(bad)).toThrow(/positive integer/i)
    }

    expect(browserDialogPromptText(null)).toBeUndefined()
    expect(browserDialogPromptText(undefined)).toBeUndefined()
    expect(browserDialogPromptText('')).toBe('')
    expect(browserDialogPromptText('hello')).toBe('hello')
    expect(browserDialogPromptText('a'.repeat(10_000))).toBe('a'.repeat(10_000))
    for (const bad of [123, true, {}, [], 'a'.repeat(10_001)]) {
      expect(() => browserDialogPromptText(bad)).toThrow(/browser dialog prompt/i)
    }

    expect(browserCertErrorId(1)).toBe(1)
    expect(browserCertErrorId(99)).toBe(99)
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined]) {
      expect(() => browserCertErrorId(bad)).toThrow(/positive integer/i)
    }
  })
})

describe('chooseProgramDialogOptions (#7495)', () => {
  it('allows .cjs/.js/.mjs and an All Files fallback on Windows for agent programs', () => {
    const agentOpts = chooseProgramDialogOptions('Choose Agent Program', 'win32', {
      allowNodeScripts: true,
    })
    expect(agentOpts.properties).toEqual(['openFile', 'dontAddToRecent'])
    expect(agentOpts.filters).toHaveLength(2)
    expect(agentOpts.filters?.[0]?.extensions).toEqual([
      'exe',
      'cmd',
      'bat',
      'com',
      'cjs',
      'js',
      'mjs',
    ])
    expect(agentOpts.filters?.[1]?.extensions).toEqual(['*'])
  })

  it('keeps shell picker filters restricted to native Windows program extensions', () => {
    const shellOpts = chooseProgramDialogOptions('Choose Shell', 'win32')
    expect(shellOpts.filters).toHaveLength(1)
    expect(shellOpts.filters?.[0]?.extensions).toEqual(['exe', 'cmd', 'bat', 'com'])
  })

  it('omits extension filters on macOS and Linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      const opts = chooseProgramDialogOptions('Choose Agent Program', platform, {
        allowNodeScripts: true,
      })
      expect(opts.filters).toBeUndefined()
      expect(opts.properties).toEqual(['openFile', 'dontAddToRecent'])
    }
  })
})

describe('restart IPC boundaries', () => {
  it('allows tray:restart only from the tray panel and keeps app:restart restricted to main windows', () => {
    const panelContents = new FakeContents()
    panelContents.mainFrame.url = 'http://localhost:5173/tray.html'
    const panelWindow = {}
    windows.set(panelContents, panelWindow)
    markPanel(panelWindow as unknown as Electron.BrowserWindow)

    const otherContents = new FakeContents()
    otherContents.id = 2

    expect(mayUse(eventFrom(panelContents), 'tray:restart')).toBe(true)
    expect(mayUse(eventFrom(panelContents), 'app:restart')).toBe(false)
    expect(mayUse(eventFrom(otherContents), 'app:restart')).toBe(true)

    const restart = vi.fn()
    registerTrayIpc(
      {
        owns: (sender: unknown) => sender === panelContents,
        open: vi.fn(),
        restart,
        quit: vi.fn(),
        hide: vi.fn(),
        resize: vi.fn(),
        switchTile: vi.fn(),
        saveWidgets: vi.fn(),
        limitsDue: vi.fn(() => []),
      } as unknown as Parameters<typeof registerTrayIpc>[0],
      { snapshot: vi.fn(() => []) } as unknown as Parameters<typeof registerTrayIpc>[1],
    )

    const trayRestartListener = ipcListeners.get('tray:restart')
    expect(trayRestartListener).toBeTypeOf('function')
    trayRestartListener?.(eventFrom(otherContents))
    expect(restart).not.toHaveBeenCalled()
    trayRestartListener?.(eventFrom(panelContents))
    expect(restart).toHaveBeenCalledTimes(1)
  })
})
