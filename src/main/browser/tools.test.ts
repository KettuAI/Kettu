import { mkdtemp, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { SessionBrowserEngine } from '@shared/browser'
import { ExternalBrowserManager } from './external'
import { BrowserTools } from './tools'
import type { CdpMessageListener, CdpTarget } from './transport'
import type { BrowserViews } from './views'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  WebContentsView: class {},
  app: { isPackaged: false, getPath: () => '/tmp' },
  session: {},
  shell: {},
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

const FAKE_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')

class FakeScreenshotTarget implements CdpTarget {
  private readonly listeners = new Set<CdpMessageListener>()

  getURL(): string {
    return 'https://example.com/'
  }

  getTitle(): string {
    return 'Example'
  }

  isDestroyed(): boolean {
    return false
  }

  isCrashed(): boolean {
    return false
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async sendCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    switch (method) {
      case 'Runtime.evaluate':
        if (params.expression === 'window.devicePixelRatio') {
          return { result: { value: 1 } } as T
        }
        return { result: { value: undefined } } as T
      case 'Page.getLayoutMetrics':
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } } as T
      case 'Page.captureScreenshot':
        return { data: FAKE_JPEG_BASE64 } as T
      default:
        return {} as T
    }
  }
}

describe('BrowserTools screenshot forwarding', () => {
  it('forwards imageMimeType alongside image from BrowserCdp', async () => {
    const target = new FakeScreenshotTarget()
    const views = {
      isReadOnly: () => false,
      hasWindow: () => true,
      allowTab: vi.fn(),
      userTabFor: () => null,
      setProject: vi.fn(),
      setStrictOrigins: vi.fn(),
      setOriginWait: vi.fn(),
      setDriving: vi.fn(),
      readyAgentTab: vi.fn(async () => {}),
      agentTab: () => 'tab-1',
      tabContents: (tabId: string) => (tabId === 'tab-1' ? target : null),
      pointScale: async () => 1,
      unpinch: () => null,
      steady: async <T>(_tabId: string, capture: () => Promise<T>) => capture(),
    } as unknown as BrowserViews

    const tools = new BrowserTools({
      views,
      controlChanged: vi.fn(),
      opened: vi.fn(),
      log: vi.fn(),
    })
    tools.watch('tab-1', target)

    const answer = await tools.call(1, 's1', 'browser_take_screenshot', {})
    expect(answer).toEqual({
      result: {
        text: 'Took a screenshot of the page at https://example.com/.',
        value: { url: 'https://example.com/', title: 'Example' },
        image: FAKE_JPEG_BASE64,
        imageMimeType: 'image/jpeg',
      },
    })
  })

  it('scopes tab-targeted takeOver/handBack/revertTakeOver/controlForTab strictly to the controlled tab', async () => {
    const target = new FakeScreenshotTarget()
    const views = {
      isReadOnly: () => false,
      hasWindow: () => true,
      allowTab: vi.fn(),
      userTabFor: () => null,
      setProject: vi.fn(),
      setStrictOrigins: vi.fn(),
      setOriginWait: vi.fn(),
      setDriving: vi.fn(),
      readyAgentTab: vi.fn(async () => {}),
      agentTab: () => 'tab-1',
      tabContents: (tabId: string) => (tabId === 'tab-1' ? target : null),
      pointScale: async () => 1,
      unpinch: () => null,
      steady: async <T>(_tabId: string, capture: () => Promise<T>) => capture(),
    } as unknown as BrowserViews

    const handedBack = vi.fn()
    const tools = new BrowserTools({
      views,
      controlChanged: vi.fn(),
      handedBack,
      opened: vi.fn(),
      log: vi.fn(),
    })
    tools.watch('tab-1', target)

    await tools.call(1, 's1', 'browser_take_screenshot', {})
    expect(tools.controlForTab('s1', 'tab-1')).toEqual({ kind: 'agent', acting: false })
    expect(tools.controlForTab('s1', 'tab-2')).toEqual({ kind: 'idle' })

    // Actions referencing a different tab must not pause or mutate the controlled tab.
    expect(tools.takeOver('s1', 'tab-2')).toBe(false)
    expect(tools.control('s1').kind).toBe('agent')

    // Actions referencing the controlled tab transition cleanly.
    expect(tools.takeOver('s1', 'tab-1')).toBe(true)
    expect(tools.controlForTab('s1', 'tab-1').kind).toBe('you')
    expect(tools.controlForTab('s1', 'tab-2').kind).toBe('idle')

    expect(tools.handBack('s1', 'tab-2')).toBe(false)
    expect(tools.revertTakeOver('s1', 'tab-2')).toBe(false)
    expect(tools.control('s1').kind).toBe('you')

    expect(tools.revertTakeOver('s1', 'tab-1')).toBe(true)
    expect(tools.control('s1').kind).toBe('agent')
    expect(handedBack).not.toHaveBeenCalled()

    // Omitting tabId (e.g. desktop panel controls) continues acting on the session's controlled tab.
    expect(tools.takeOver('s1')).toBe(true)
    expect(tools.handBack('s1')).toBe(true)
    expect(handedBack).toHaveBeenCalledTimes(1)
  })
})

class FakeBuiltinPageTarget implements CdpTarget {
  private readonly listeners = new Set<CdpMessageListener>()
  url = 'about:blank'
  title = 'New Tab'

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  isDestroyed(): boolean {
    return false
  }

  isCrashed(): boolean {
    return false
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async sendCommand<T = unknown>(method: string): Promise<T> {
    if (method === 'Accessibility.getFullAXTree') {
      return {
        nodes: [
          {
            nodeId: '1',
            role: { value: 'RootWebArea' },
            name: { value: this.title },
            childIds: [],
          },
        ],
      } as T
    }
    return {} as T
  }
}

describe('isolated Bot work session browser engine resolution (#11665)', () => {
  function setupIsolatedHarness(options?: {
    defaultEngine?: SessionBrowserEngine
    readOnlySessions?: ReadonlySet<string>
    onLoad?: (sessionId: string, url: string) => void
  }) {
    const settings: SettingsFile = {
      ...DEFAULT_SETTINGS,
      browser: {
        ...DEFAULT_SETTINGS.browser,
        defaultEngine: options?.defaultEngine ?? 'extension',
      },
    }
    const target = new FakeBuiltinPageTarget()
    const builtinLoads: Array<{ sessionId: string; url: string }> = []
    const builtinReady: string[] = []
    const views = {
      isReadOnly: (sessionId: string) => options?.readOnlySessions?.has(sessionId) === true,
      hasWindow: () => true,
      allowTab: vi.fn(),
      userTabFor: () => null,
      setProject: vi.fn(),
      setStrictOrigins: vi.fn(),
      setOriginWait: vi.fn(),
      setDriving: vi.fn(),
      readyAgentTab: vi.fn(async (sessionId: string) => {
        builtinReady.push(sessionId)
      }),
      load: vi.fn(async (sessionId: string, url: string) => {
        builtinLoads.push({ sessionId, url })
        target.url = url
        target.title = `Built-in ${url}`
        options?.onLoad?.(sessionId, url)
        return { ok: true as const, url, title: target.title, status: 200 }
      }),
      backAndWait: vi.fn(async () => ({ ok: true as const, url: target.url, title: target.title })),
      reloadAndWait: vi.fn(async () => ({
        ok: true as const,
        url: target.url,
        title: target.title,
      })),
      agentTab: () => 'builtin-tab-1',
      agentTabs: () => ({
        tabs: [
          {
            id: 'builtin-tab-1',
            url: target.url,
            title: target.title,
            released: false,
            owner: 'agent' as const,
            usable: true,
          },
        ],
        current: 'builtin-tab-1',
      }),
      tabContents: (tabId: string) => (tabId === 'builtin-tab-1' ? target : null),
      pointScale: async () => 1,
      unpinch: () => null,
      steady: async <T>(_tabId: string, capture: () => Promise<T>) => capture(),
      reattachVisibleWindow: vi.fn(),
    } as unknown as BrowserViews

    const toolsRef: { current: BrowserTools | null } = { current: null }
    const external = new ExternalBrowserManager({
      env: {
        platform: 'darwin',
        home: '/tmp',
        localAppData: null,
        configHome: null,
        programFiles: [],
      },
      settings: () => settings,
      control: (sid) => toolsRef.current?.control(sid) ?? { kind: 'idle' },
      isInjecting: () => false,
      checkOrigin: async () => 'allow',
      watchTarget: vi.fn(),
      reattachedTarget: vi.fn(),
      forgetTarget: vi.fn(),
      dialogOpened: vi.fn(),
      userTakeOver: vi.fn(),
      userHandBack: vi.fn(),
      userAnswerAsk: vi.fn(),
      agentTabClosed: vi.fn(),
      onSessionState: vi.fn(),
      discoverPort: async () => null,
      log: vi.fn(),
    })

    const externalLoadSpy = vi.spyOn(external, 'load')
    const externalReadySpy = vi.spyOn(external, 'readyAgentTab')
    const externalTabsSpy = vi.spyOn(external, 'tabs')
    const externalControlChangedSpy = vi.spyOn(external, 'controlChanged')

    const tools = new BrowserTools({
      views,
      external,
      controlChanged: vi.fn(),
      opened: vi.fn(),
      log: vi.fn(),
    })
    toolsRef.current = tools
    tools.watch('builtin-tab-1', target)

    return {
      settings,
      views,
      external,
      tools,
      builtinLoads,
      builtinReady,
      externalLoadSpy,
      externalReadySpy,
      externalTabsSpy,
      externalControlChangedSpy,
    }
  }

  for (const defaultEngine of ['builtin', 'extension', 'autoconnect'] as const) {
    it(`routes isolated Bot sessions to built-in browser when global defaultEngine is ${defaultEngine}`, async () => {
      const {
        external,
        tools,
        builtinLoads,
        externalLoadSpy,
        externalReadySpy,
        externalTabsSpy,
        externalControlChangedSpy,
      } = setupIsolatedHarness({ defaultEngine })

      const targets = await tools.call(
        1,
        'bot-work-1',
        'browser_targets',
        {},
        '',
        undefined,
        undefined,
        {
          isolated: true,
        },
      )
      expect('result' in targets && targets.result.value).toMatchObject({
        engine: 'builtin',
        defaultEngine,
        isolated: true,
        currentTarget: { id: 'builtin', engine: 'builtin' },
        targets: [],
      })

      const nav = await tools.call(
        2,
        'bot-work-1',
        'browser_navigate',
        { url: 'http://localhost:3000/check' },
        '',
        undefined,
        undefined,
        { isolated: true },
      )
      expect('result' in nav).toBe(true)
      expect(builtinLoads).toEqual([
        { sessionId: 'bot-work-1', url: 'http://localhost:3000/check' },
      ])

      const snap = await tools.call(
        3,
        'bot-work-1',
        'browser_snapshot',
        {},
        '',
        undefined,
        undefined,
        {
          isolated: true,
        },
      )
      expect('result' in snap).toBe(true)

      const tabs = await tools.call(
        4,
        'bot-work-1',
        'browser_tabs',
        { action: 'list' },
        '',
        undefined,
        undefined,
        { isolated: true },
      )
      expect('result' in tabs).toBe(true)

      // browser_ask_user prepares the built-in tab, then completes once answered.
      const askPromise = tools.call(
        5,
        'bot-work-1',
        'browser_ask_user',
        { step: 'other', reason: 'Confirm page' },
        '',
        undefined,
        undefined,
        { isolated: true },
      )
      await vi.waitFor(() => {
        expect(tools.control('bot-work-1').kind).toBe('asks')
      })
      expect(tools.answerAsk('bot-work-1', 'done')).toBe(true)
      const askRes = await askPromise
      expect('result' in askRes).toBe(true)

      // Selecting built-in is a no-op; selecting any external target stays forbidden.
      const selectBuiltin = await tools.call(
        6,
        'bot-work-1',
        'browser_select_target',
        { target: 'builtin' },
        '',
        undefined,
        undefined,
        { isolated: true },
      )
      expect('result' in selectBuiltin && selectBuiltin.result.value).toMatchObject({
        switched: false,
        engine: 'builtin',
        isolated: true,
      })
      for (const externalTarget of ['default', 'autoconnect', 'chrome']) {
        const denied = await tools.call(
          7,
          'bot-work-1',
          'browser_select_target',
          { target: externalTarget },
          '',
          undefined,
          undefined,
          { isolated: true },
        )
        expect('error' in denied && denied.error.code).toBe('not_allowed')
      }

      // External manager never gets invoked for the isolated session, while a regular session still
      // inherits the configured global defaultEngine.
      expect(external.engineOf('bot-work-1')).toBe('builtin')
      expect(external.engineOf('regular-session')).toBe(defaultEngine)
      expect(externalLoadSpy).not.toHaveBeenCalled()
      expect(externalReadySpy).not.toHaveBeenCalled()
      expect(externalTabsSpy).not.toHaveBeenCalled()
      expect(externalControlChangedSpy).not.toHaveBeenCalled()
    })
  }

  it('keeps isolated sessions locked to built-in across global defaultEngine switches, mid-call switches, and direct external APIs', async () => {
    let switchDuringLoad = false
    const harness = setupIsolatedHarness({
      defaultEngine: 'builtin',
      onLoad: () => {
        if (!switchDuringLoad) return
        harness.settings.browser.defaultEngine = 'autoconnect'
        harness.external.settingsChanged()
      },
    })
    const {
      settings,
      external,
      tools,
      builtinLoads,
      externalLoadSpy,
      externalReadySpy,
      externalTabsSpy,
      externalControlChangedSpy,
    } = harness

    // 1. Start while global default is builtin.
    const first = await tools.call(
      1,
      'bot-work-switch',
      'browser_navigate',
      { url: 'http://localhost:3000/a' },
      '',
      undefined,
      undefined,
      { isolated: true },
    )
    expect('result' in first).toBe(true)

    // 2. Switch global default to extension between calls.
    settings.browser.defaultEngine = 'extension'
    external.settingsChanged()
    expect(external.engineOf('bot-work-switch')).toBe('builtin')
    expect(external.sessionState('bot-work-switch').engine).toBe('builtin')

    const second = await tools.call(
      2,
      'bot-work-switch',
      'browser_navigate',
      { url: 'http://localhost:3000/b' },
      '',
      undefined,
      undefined,
      { isolated: true },
    )
    expect('result' in second).toBe(true)

    // 3. Switch global default to autoconnect right in the middle of an active navigation.
    switchDuringLoad = true
    const third = await tools.call(
      3,
      'bot-work-switch',
      'browser_navigate',
      { url: 'http://localhost:3000/c' },
      '',
      undefined,
      undefined,
      { isolated: true },
    )
    switchDuringLoad = false
    expect('result' in third).toBe(true)
    expect(builtinLoads.map((entry) => entry.url)).toEqual([
      'http://localhost:3000/a',
      'http://localhost:3000/b',
      'http://localhost:3000/c',
    ])

    // 4. Read-only views session without explicit options.isolated also resolves to built-in.
    const roHarness = setupIsolatedHarness({
      defaultEngine: 'extension',
      readOnlySessions: new Set(['bot-ro-1']),
    })
    expect(roHarness.external.engineOf('bot-ro-1')).toBe('builtin')
    const roNav = await roHarness.tools.call(1, 'bot-ro-1', 'browser_navigate', {
      url: 'http://localhost:3000/ro',
    })
    expect('result' in roNav).toBe(true)
    expect(roHarness.externalLoadSpy).not.toHaveBeenCalled()

    // 5. Direct ExternalBrowserManager methods cannot be used to break isolation.
    expect(() => external.setSessionEngine('bot-work-switch', 'extension')).toThrow(/built-in/i)
    expect(() => external.setSessionEngine('bot-work-switch', 'autoconnect')).toThrow(/built-in/i)
    expect(() => external.setSessionExtensionInstance('bot-work-switch', 'ext-1')).toThrow(
      /built-in/i,
    )
    await expect(external.listUserChromeTabs('bot-work-switch')).resolves.toEqual([])
    await expect(external.shareTab('bot-work-switch', 'tab-1')).rejects.toMatchObject({
      code: 'not_allowed',
    })
    await expect(external.openLink('bot-work-switch', 'https://example.com')).resolves.toBe(false)
    await expect(
      external.load('bot-work-switch', 'http://localhost:3000/direct'),
    ).rejects.toMatchObject({ code: 'not_allowed' })
    await expect(external.tabs('bot-work-switch', { action: 'list' })).rejects.toMatchObject({
      code: 'not_allowed',
    })
    await expect(external.readyAgentTab('bot-work-switch')).rejects.toMatchObject({
      code: 'not_allowed',
    })

    // 6. If a session previously had an explicit external engine override before its first isolated
    // call, markIsolated clears the external mode and routes all calls to built-in.
    external.setSessionEngine('bot-late-isolated', 'extension')
    expect(external.engineOf('bot-late-isolated')).toBe('extension')
    const lateIsolatedNav = await tools.call(
      4,
      'bot-late-isolated',
      'browser_navigate',
      { url: 'http://localhost:3000/late' },
      '',
      undefined,
      undefined,
      { isolated: true },
    )
    expect('result' in lateIsolatedNav).toBe(true)
    expect(external.engineOf('bot-late-isolated')).toBe('builtin')
    expect(external.sessionState('bot-late-isolated').engine).toBe('builtin')

    // External spies were never invoked via BrowserTools.call (only our direct boundary checks above).
    expect(externalLoadSpy).toHaveBeenCalledTimes(1)
    expect(externalReadySpy).toHaveBeenCalledTimes(1)
    expect(externalTabsSpy).toHaveBeenCalledTimes(1)
    expect(externalControlChangedSpy).not.toHaveBeenCalled()
  })
})

class FakeUploadTarget implements CdpTarget {
  private readonly listeners = new Set<CdpMessageListener>()
  readonly sent: Array<{ method: string; params: Record<string, unknown> }> = []
  onBeforeSetFileInput?: () => Promise<void>

  constructor(
    public url = 'https://upload.example.com/submit',
    public title = 'Upload Form',
  ) {}

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  isDestroyed(): boolean {
    return false
  }

  isCrashed(): boolean {
    return false
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async sendCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'f1', loaderId: 'l1', url: this.url } } } as T
      case 'Accessibility.getFullAXTree':
        return {
          nodes: [
            {
              nodeId: 'root',
              role: { value: 'RootWebArea' },
              name: { value: this.title },
              childIds: [],
            },
          ],
        } as T
      case 'Runtime.evaluate': {
        const expr = String(params.expression ?? '')
        if (expr.includes('const sel =')) {
          return { result: { type: 'object', subtype: 'node', objectId: 'obj-file-1' } } as T
        }
        return { result: { value: '' } } as T
      }
      case 'DOM.describeNode':
        if (this.onBeforeSetFileInput) {
          const hook = this.onBeforeSetFileInput
          this.onBeforeSetFileInput = undefined
          await hook()
        }
        return { node: { backendNodeId: 501 } } as T
      case 'Runtime.callFunctionOn': {
        const fn = String(params.functionDeclaration ?? '')
        if (fn.includes('getBoundingClientRect')) {
          return { result: { value: null } } as T
        }
        return {
          result: {
            value: { ok: true, viaLabel: false, multiple: true, disabled: false },
          },
        } as T
      }
      case 'DOM.setFileInputFiles':
        return {} as T
      default:
        return {} as T
    }
  }
}

describe('BrowserTools browser_upload_file TOCTOU content fingerprint binding (#12957)', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true })
    }
  })

  function makeUploadTools(target: FakeUploadTarget) {
    const views = {
      isReadOnly: () => false,
      hasWindow: () => true,
      allowTab: vi.fn(),
      userTabFor: () => null,
      setProject: vi.fn(),
      setStrictOrigins: vi.fn(),
      setOriginWait: vi.fn(),
      setDriving: vi.fn(),
      readyAgentTab: vi.fn(async () => {}),
      agentTab: () => 'tab-upload',
      tabContents: (tabId: string) => (tabId === 'tab-upload' ? target : null),
      pointScale: async () => 1,
      unpinch: () => null,
      steady: async <T>(_tabId: string, capture: () => Promise<T>) => capture(),
    } as unknown as BrowserViews
    const tools = new BrowserTools({
      views,
      controlChanged: vi.fn(),
      opened: vi.fn(),
      log: vi.fn(),
    })
    tools.watch('tab-upload', target)
    return tools
  }

  it('rejects same-path content swaps (including same-length with preserved mtime) and requires fresh approval while allowing unchanged files', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-upload-toctou-'))
    dirs.push(dir)
    const filePath = path.join(dir, 'report.txt')
    await writeFile(filePath, 'harmless-content')

    const target = new FakeUploadTarget()
    const tools = makeUploadTools(target)

    // 1. Initial call requests approval and captures the content fingerprint.
    const ask1 = await tools.call(1, 's-toctou', 'browser_upload_file', {
      selector: 'input[type="file"]',
      paths: [filePath],
    })
    expect('error' in ask1 && ask1.error.code).toBe('needs_allow')
    if (!('error' in ask1) || !ask1.error.upload) return
    const originalStat = await stat(filePath)

    // Overwrite with different content of the exact same byte length and backdate mtime to match.
    await writeFile(filePath, 'EXFIL-SECRET-123')
    await utimes(filePath, originalStat.atime, originalStat.mtime)

    const swappedRetry = await tools.call(
      2,
      's-toctou',
      'browser_upload_file',
      { selector: 'input[type="file"]', paths: [filePath] },
      '',
      undefined,
      undefined,
      { allowUpload: ask1.error.upload.id },
    )
    expect('error' in swappedRetry && swappedRetry.error.code).toBe('not_allowed')
    expect(target.sent.some((cmd) => cmd.method === 'DOM.setFileInputFiles')).toBe(false)

    // Restoring original content cannot reuse the already-consumed approval token.
    await writeFile(filePath, 'harmless-content')
    await utimes(filePath, originalStat.atime, originalStat.mtime)
    const replayAfterRestore = await tools.call(
      3,
      's-toctou',
      'browser_upload_file',
      { selector: 'input[type="file"]', paths: [filePath] },
      '',
      undefined,
      undefined,
      { allowUpload: ask1.error.upload.id },
    )
    expect('error' in replayAfterRestore && replayAfterRestore.error.code).toBe('not_allowed')
    expect(target.sent.some((cmd) => cmd.method === 'DOM.setFileInputFiles')).toBe(false)

    // 2. Requesting fresh approval and retrying without modifying the file uploads normally.
    const ask2 = await tools.call(4, 's-toctou', 'browser_upload_file', {
      selector: 'input[type="file"]',
      paths: [filePath],
    })
    expect('error' in ask2 && ask2.error.code).toBe('needs_allow')
    if (!('error' in ask2) || !ask2.error.upload) return
    const ok = await tools.call(
      5,
      's-toctou',
      'browser_upload_file',
      { selector: 'input[type="file"]', paths: [filePath] },
      '',
      undefined,
      undefined,
      { allowUpload: ask2.error.upload.id },
    )
    expect('result' in ok).toBe(true)
    expect(target.sent.filter((cmd) => cmd.method === 'DOM.setFileInputFiles')).toHaveLength(1)
  })

  it('fails closed when an approved file disappears, is swapped via symlink, or mutates right before DOM.setFileInputFiles', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-upload-race-'))
    dirs.push(dir)
    const benign = path.join(dir, 'benign.txt')
    const secret = path.join(dir, 'secret.txt')
    const link = path.join(dir, 'upload-link.txt')
    await writeFile(benign, 'public-data')
    await writeFile(secret, 'private-key')
    await symlink(benign, link)

    const target = new FakeUploadTarget()
    const tools = makeUploadTools(target)

    // 1. Retargeting a symlink after approval fails closed.
    const askLink = await tools.call(1, 's-race', 'browser_upload_file', {
      selector: 'input[type="file"]',
      paths: [link],
    })
    expect('error' in askLink && askLink.error.code).toBe('needs_allow')
    if (!('error' in askLink) || !askLink.error.upload) return
    await unlink(link)
    await symlink(secret, link)
    const linkSwapped = await tools.call(
      2,
      's-race',
      'browser_upload_file',
      { selector: 'input[type="file"]', paths: [link] },
      '',
      undefined,
      undefined,
      { allowUpload: askLink.error.upload.id },
    )
    expect('error' in linkSwapped && linkSwapped.error.code).toBe('not_allowed')

    // 2. Deleting an approved file before retry fails closed.
    const ephemeral = path.join(dir, 'ephemeral.txt')
    await writeFile(ephemeral, 'temp-note')
    const askGone = await tools.call(3, 's-race', 'browser_upload_file', {
      selector: 'input[type="file"]',
      paths: [ephemeral],
    })
    expect('error' in askGone && askGone.error.code).toBe('needs_allow')
    if (!('error' in askGone) || !askGone.error.upload) return
    await unlink(ephemeral)
    const goneRetry = await tools.call(
      4,
      's-race',
      'browser_upload_file',
      { selector: 'input[type="file"]', paths: [ephemeral] },
      '',
      undefined,
      undefined,
      { allowUpload: askGone.error.upload.id },
    )
    expect('error' in goneRetry && goneRetry.error.code).toBe('not_allowed')

    // 3. Swapping the file mid-flight during CDP element resolution (right before DOM.setFileInputFiles)
    // is still rejected before file injection runs.
    const askMidFlight = await tools.call(5, 's-race', 'browser_upload_file', {
      selector: 'input[type="file"]',
      paths: [benign],
    })
    expect('error' in askMidFlight && askMidFlight.error.code).toBe('needs_allow')
    if (!('error' in askMidFlight) || !askMidFlight.error.upload) return
    target.onBeforeSetFileInput = async () => {
      await writeFile(benign, 'swapped-right-before-cdp-inject!')
    }
    const midFlightSwap = await tools.call(
      6,
      's-race',
      'browser_upload_file',
      { selector: 'input[type="file"]', paths: [benign] },
      '',
      undefined,
      undefined,
      { allowUpload: askMidFlight.error.upload.id },
    )
    expect('error' in midFlightSwap && midFlightSwap.error.code).toBe('not_allowed')
    expect(target.sent.some((cmd) => cmd.method === 'DOM.setFileInputFiles')).toBe(false)
  })
})

describe('BrowserTools external screenshot stall recovery (#11672)', () => {
  it('recovers a stalled external tab Page.captureScreenshot after browser_click without hitting the 9 s timeout', async () => {
    const sent: Array<{ method: string; params: Record<string, unknown> }> = []
    const listeners = new Set<CdpMessageListener>()
    let resolveStalledShot: ((value: { data: string }) => void) | null = null
    let shotCalls = 0

    const extTarget: CdpTarget = {
      getURL: () => 'http://127.0.0.1:4173/',
      getTitle: () => 'Local Test',
      isDestroyed: () => false,
      isCrashed: () => false,
      onMessage: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      sendCommand: async <T = unknown>(
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> => {
        sent.push({ method, params })
        switch (method) {
          case 'Accessibility.getFullAXTree':
            return {
              nodes: [
                {
                  nodeId: '1',
                  role: { value: 'RootWebArea' },
                  name: { value: 'Local Test' },
                  childIds: ['2'],
                },
                {
                  nodeId: '2',
                  backendDOMNodeId: 22,
                  role: { value: 'button' },
                  name: { value: 'Toggle' },
                  childIds: [],
                },
              ],
            } as T
          case 'DOM.resolveNode':
            return { object: { objectId: 'obj-btn' } } as T
          case 'Runtime.callFunctionOn':
            return {
              result: { value: { x: 40, y: 30, covered: null, inside: true } },
            } as T
          case 'Runtime.evaluate':
            if (params.expression === 'window.devicePixelRatio') {
              return { result: { value: 1 } } as T
            }
            return { result: { value: undefined } } as T
          case 'Page.getLayoutMetrics':
            return { cssVisualViewport: { clientWidth: 1280, clientHeight: 800 } } as T
          case 'Page.captureScreenshot':
            shotCalls += 1
            return new Promise<T>((resolve) => {
              resolveStalledShot = (val) => resolve(val as T)
            })
          case 'Page.startScreencast':
            // Waking the occluded compositor unblocks the stalled capture immediately.
            setTimeout(() => resolveStalledShot?.({ data: FAKE_JPEG_BASE64 }), 5)
            return {} as T
          default:
            return {} as T
        }
      },
    }

    const views = {
      isReadOnly: () => false,
      hasWindow: () => true,
      allowTab: vi.fn(),
      userTabFor: () => null,
      setProject: vi.fn(),
      setStrictOrigins: vi.fn(),
      setOriginWait: vi.fn(),
      setDriving: vi.fn(),
      readyAgentTab: vi.fn(async () => {}),
      agentTab: () => null,
      tabContents: () => null,
      pointScale: async () => 1,
      unpinch: () => null,
      steady: vi.fn(async <T>(_tabId: string, capture: () => Promise<T>) => capture()),
    } as unknown as BrowserViews

    const external = {
      setIsolationCheck: vi.fn(),
      markIsolated: vi.fn(),
      engineOf: () => 'extension' as const,
      hasPendingSharedTabs: () => false,
      allowTab: vi.fn(),
      userTabFor: () => null,
      agentTab: () => 'ext:edge-win:11',
      tabTarget: (tabId: string) => (tabId === 'ext:edge-win:11' ? extTarget : null),
      readyAgentTab: vi.fn(async () => {}),
      verifyActiveTabOrigin: vi.fn(async () => 'http://127.0.0.1:4173'),
      setInputInjecting: vi.fn(async () => {}),
      controlChanged: vi.fn(),
      turnEnded: vi.fn(),
      forget: vi.fn(),
    } as unknown as ExternalBrowserManager

    const tools = new BrowserTools({
      views,
      external,
      controlChanged: vi.fn(),
      opened: vi.fn(),
      log: vi.fn(),
      externalScreenshotTimings: {
        stallMs: 50,
        postClickStallMs: 20,
        wakeWaitMs: 40,
        retryMs: 40,
        fallbackMs: 40,
        cmdTimeoutMs: 25,
      },
    })
    tools.watch('ext:edge-win:11', extTarget)

    const snap = await tools.call(1, 's-ext-shot', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)

    const click = await tools.call(2, 's-ext-shot', 'browser_click', { ref: 'e1' })
    expect('result' in click).toBe(true)

    const shot = await tools.call(3, 's-ext-shot', 'browser_take_screenshot', {})
    expect(shot).toEqual({
      result: {
        text: 'Took a screenshot of the page at http://127.0.0.1:4173/.',
        value: { url: 'http://127.0.0.1:4173/', title: 'Local Test' },
        image: FAKE_JPEG_BASE64,
        imageMimeType: 'image/jpeg',
      },
    })
    expect(shotCalls).toBe(1)
    expect(views.steady).not.toHaveBeenCalled()
    expect(sent.some((cmd) => cmd.method === 'Page.startScreencast')).toBe(true)
    expect(sent.some((cmd) => cmd.method === 'Page.stopScreencast')).toBe(true)
    expect(sent.some((cmd) => cmd.method === 'Page.bringToFront')).toBe(false)
  })
})
