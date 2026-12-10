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
  browserDevToolsMode,
  browserFindOptions,
  browserFindText,
  browserTabId,
  isTrusted,
  isValidBrowserSessionId,
  mayUse,
  notificationSoundPresetArg,
  openSessionBrowserLink,
  registerTrayIpc,
  whenSettled,
} = await import('./ipc')
const { watchSubframes } = await import('./subframes')
const { createDevToolsWindow, markOverlay, markPanel } = await import('./window')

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

function watch(contents: FakeContents): void {
  watchSubframes(contents as unknown as WebContents, {
    isOpenedArtifact: (origin) => origin === ARTIFACT.slice(0, -1),
    isOpenedIsolatedFrame: (url) => url === GENUI,
    onRevoked: () => {},
  })
}

describe('isTrusted', () => {
  it("refuses the app's own page once a frame of it was refused, until it loads again", () => {
    const contents = new FakeContents()
    watch(contents)
    expect(isTrusted(eventFrom(contents))).toBe(true)

    contents.commit(contents.addFrame(), 'about:srcdoc')
    expect(isTrusted(eventFrom(contents))).toBe(false)

    contents.mainFrame.frames = []
    contents.emit('did-navigate', {}, contents.mainFrame.url, -1, '')
    expect(isTrusted(eventFrom(contents))).toBe(true)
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
      'shell:open-file',
      'terminal-host:connect',
      'host-sessions:connect',
      'hosts:status',
      'app:get-info',
      'remote:discovery-answer',
      'hosts:pair-discovered',
      'genui:open-frame',
      'genui:close-frame',
      'island:retry',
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
    expect(mayUse(eventFrom(contents), 'window:color-mode')).toBe(false)
    expect(mayUse(eventFrom(contents), 'app:quit-shortcut')).toBe(false)
  })

  it('window:color-mode 与 app:quit-shortcut 仅允许主窗口发送，拒绝托盘面板与覆盖层页面', () => {
    const mainContents = new FakeContents()
    expect(mayUse(eventFrom(mainContents), 'window:color-mode')).toBe(true)
    expect(mayUse(eventFrom(mainContents), 'app:quit-shortcut')).toBe(true)

    const panelContents = new FakeContents()
    const panelWindow = {}
    windows.set(panelContents, panelWindow)
    markPanel(panelWindow as unknown as Electron.BrowserWindow)
    expect(mayUse(eventFrom(panelContents), 'window:color-mode')).toBe(false)
    expect(mayUse(eventFrom(panelContents), 'app:quit-shortcut')).toBe(false)

    const overlayContents = new FakeContents()
    markOverlay(overlayContents as unknown as WebContents)
    expect(mayUse(eventFrom(overlayContents), 'window:color-mode')).toBe(false)
    expect(mayUse(eventFrom(overlayContents), 'app:quit-shortcut')).toBe(false)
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
})
