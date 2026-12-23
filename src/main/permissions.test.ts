import type { Session, WebContents } from 'electron'
import { describe, expect, it } from 'vitest'
import { isPermissionAllowed, restrictPermissions } from './permissions'

const APP_URL = 'http://localhost:5173/'
const isOwnUrl = (url: string | undefined): boolean => !!url?.startsWith('http://localhost:5173')
const own = { url: APP_URL, isMainFrame: true }

// 除应用明确放行的权限外，其余 Electron 45 权限名称均应保持拒绝。
const DENIED = [
  'ar',
  'automatic-fullscreen',
  'background-fetch',
  'background-sync',
  'captured-surface-control',
  'deprecated-sync-clipboard-read',
  'display-capture',
  'fileSystem',
  'geolocation',
  'geolocation-approximate',
  'hand-tracking',
  'hid',
  'idle-detection',
  'local-network',
  'local-network-access',
  'loopback-network',
  'media',
  'mediaKeySystem',
  'midi',
  'midiSysex',
  'nfc',
  'notifications',
  'openExternal',
  'payment-handler',
  'periodic-background-sync',
  'persistent-storage',
  'pointerLock',
  'screen-wake-lock',
  'sensors',
  'serial',
  'smart-card',
  'speaker-selection',
  'storage-access',
  'system-wake-lock',
  'top-level-storage-access',
  'usb',
  'vr',
  'web-app-installation',
  'web-printing',
  'window-management',
  'unknown',
]

describe('isPermissionAllowed', () => {
  it.each([
    'clipboard-read',
    'clipboard-sanitized-write',
    'local-fonts',
    'fullscreen',
    'keyboardLock',
  ])('grants %s to the app', (permission) => {
    expect(isPermissionAllowed(permission, own, isOwnUrl)).toBe(true)
  })

  it("grants a window with another computer's screen full screen and its keys, nothing else", () => {
    const screen = { url: `${APP_URL}screen.html`, isMainFrame: true }
    const isScreenUrl = (url: string | undefined): boolean => url === screen.url
    const allowed = (permission: string, context = screen): boolean =>
      isPermissionAllowed(permission, context, isOwnUrl, true, isScreenUrl)
    expect(allowed('fullscreen')).toBe(true)
    expect(allowed('keyboardLock')).toBe(true)
    for (const permission of [
      'clipboard-read',
      'clipboard-sanitized-write',
      'local-fonts',
      ...DENIED,
    ]) {
      expect(allowed(permission), permission).toBe(false)
    }
    expect(allowed('fullscreen', { ...screen, isMainFrame: false })).toBe(false)
  })

  it('仅对主窗口主帧放行 fullscreen，拒绝子帧、Artifact 与外部网页', () => {
    expect(isPermissionAllowed('fullscreen', { url: APP_URL, isMainFrame: false }, isOwnUrl)).toBe(
      false,
    )
    expect(
      isPermissionAllowed(
        'fullscreen',
        { url: 'https://example.com/', isMainFrame: true },
        isOwnUrl,
      ),
    ).toBe(false)
    expect(
      isPermissionAllowed(
        'fullscreen',
        { url: 'kettu-artifact://0123456789abcdef0123456789/', isMainFrame: true },
        isOwnUrl,
      ),
    ).toBe(false)
    expect(isPermissionAllowed('automatic-fullscreen', own, isOwnUrl)).toBe(false)
  })

  it.each(DENIED)('denies %s', (permission) => {
    expect(isPermissionAllowed(permission, own, isOwnUrl)).toBe(false)
  })

  it('denies the clipboard to any other page', () => {
    for (const url of ['https://example.com/', 'devtools://devtools/bundled/', 'about:blank']) {
      expect(isPermissionAllowed('clipboard-read', { url, isMainFrame: true }, isOwnUrl)).toBe(
        false,
      )
    }
  })

  it('denies the clipboard to a frame inside the app', () => {
    const frame = { url: APP_URL, isMainFrame: false }
    expect(isPermissionAllowed('clipboard-sanitized-write', frame, isOwnUrl)).toBe(false)
  })

  it('denies every permission to an artifact, in its frame or alone', () => {
    const artifact = 'kettu-artifact://0123456789abcdef0123456789/'
    for (const permission of [
      ...DENIED,
      'clipboard-read',
      'clipboard-sanitized-write',
      'local-fonts',
      'fullscreen',
    ]) {
      for (const isMainFrame of [false, true]) {
        const context = { url: artifact, isMainFrame }
        expect(isPermissionAllowed(permission, context, isOwnUrl)).toBe(false)
      }
    }
  })

  it('denies a request that has no URL', () => {
    const unknown = { url: undefined, isMainFrame: true }
    expect(isPermissionAllowed('clipboard-read', unknown, isOwnUrl)).toBe(false)
  })

  it('lets the app capture a window only while an agent uses the computer', () => {
    const capture = { ...own, mediaTypes: [] }
    expect(isPermissionAllowed('display-capture', own, isOwnUrl, true)).toBe(true)
    expect(isPermissionAllowed('display-capture', own, isOwnUrl, false)).toBe(false)
    expect(isPermissionAllowed('media', capture, isOwnUrl, true)).toBe(true)
    expect(isPermissionAllowed('media', capture, isOwnUrl, false)).toBe(false)
  })

  it('never grants a camera or a microphone, even while an agent uses the computer', () => {
    for (const mediaTypes of [['video'], ['audio'], ['audio', 'video']]) {
      expect(isPermissionAllowed('media', { ...own, mediaTypes }, isOwnUrl, true)).toBe(false)
    }
    expect(isPermissionAllowed('media', own, isOwnUrl, true)).toBe(false)
  })

  it('denies a capture to any other page and to a frame inside the app', () => {
    for (const context of [
      { url: 'https://example.com/', isMainFrame: true, mediaTypes: [] },
      { url: 'kettu-artifact://0123456789abcdef0123456789/', isMainFrame: true, mediaTypes: [] },
      { url: 'kettu-artifact://0123456789abcdef0123456789/', isMainFrame: false, mediaTypes: [] },
      { url: APP_URL, isMainFrame: false, mediaTypes: [] },
    ]) {
      expect(isPermissionAllowed('display-capture', context, isOwnUrl, true)).toBe(false)
      expect(isPermissionAllowed('media', context, isOwnUrl, true)).toBe(false)
    }
  })

  it('grants nothing more while an agent uses the computer', () => {
    const capture = { ...own, mediaTypes: [] }
    for (const permission of DENIED.filter(
      (name) => name !== 'media' && name !== 'display-capture',
    )) {
      expect(isPermissionAllowed(permission, capture, isOwnUrl, true)).toBe(false)
    }
  })
})

interface Handlers {
  request: (...args: unknown[]) => void
  check: (...args: unknown[]) => boolean
  device: () => boolean
}

function installed(
  isFramed: (webContents: WebContents) => boolean = () => false,
  capturing?: () => boolean,
): Handlers {
  const handlers: Partial<Handlers> = {}
  const session = {
    setPermissionRequestHandler: (handler: Handlers['request']) => (handlers.request = handler),
    setPermissionCheckHandler: (handler: Handlers['check']) => (handlers.check = handler),
    setDevicePermissionHandler: (handler: Handlers['device']) => (handlers.device = handler),
  }
  restrictPermissions(session as unknown as Session, isOwnUrl, isFramed, capturing)
  return handlers as Handlers
}

describe('restrictPermissions', () => {
  const webContents = {}

  it('answers requests by the decision', () => {
    const { request } = installed()
    const answers: boolean[] = []
    const details = { isMainFrame: true, requestingUrl: APP_URL }
    request(webContents, 'clipboard-read', (granted: boolean) => answers.push(granted), details)
    request(webContents, 'notifications', (granted: boolean) => answers.push(granted), details)
    expect(answers).toEqual([true, false])
  })

  it('answers checks by the decision', () => {
    const { check } = installed()
    const details = { isMainFrame: true, requestingUrl: APP_URL }
    expect(check(webContents, 'clipboard-sanitized-write', APP_URL, details)).toBe(true)
    expect(check(webContents, 'media', APP_URL, details)).toBe(false)
  })

  it('falls back to the requesting origin when a check has no URL', () => {
    const { check } = installed()
    expect(check(webContents, 'clipboard-read', APP_URL, { isMainFrame: true })).toBe(true)
  })

  it('denies a check made for no window', () => {
    const { check } = installed()
    const details = { isMainFrame: true, requestingUrl: APP_URL }
    expect(check(null, 'clipboard-read', APP_URL, details)).toBe(false)
  })

  it('answers a capture by its devices and whether an agent uses the computer', () => {
    let holding = false
    const { request, check } = installed(undefined, () => holding)
    const answers: boolean[] = []
    const askMedia = (mediaTypes: string[]) =>
      request(webContents, 'media', (granted: boolean) => answers.push(granted), {
        isMainFrame: true,
        requestingUrl: APP_URL,
        mediaTypes,
      })
    const askDisplay = () =>
      request(webContents, 'display-capture', (granted: boolean) => answers.push(granted), {
        isMainFrame: true,
        requestingUrl: APP_URL,
      })
    askMedia([])
    askDisplay()
    holding = true
    askMedia([])
    askDisplay()
    askMedia(['video'])
    expect(answers).toEqual([false, false, true, true, false])
    const details = { isMainFrame: true, requestingUrl: APP_URL }
    expect(check(webContents, 'media', APP_URL, details)).toBe(false)
    expect(check(webContents, 'display-capture', APP_URL, details)).toBe(false)
  })

  it('never grants a device', () => {
    expect(installed().device()).toBe(false)
  })

  it("denies every request and check from an artifact's frame", () => {
    const { request, check } = installed()
    const artifact = 'kettu-artifact://0123456789abcdef0123456789/'
    const details = { isMainFrame: false, requestingUrl: artifact }
    const answers: boolean[] = []
    for (const permission of [
      ...DENIED,
      'clipboard-read',
      'clipboard-sanitized-write',
      'local-fonts',
      'fullscreen',
    ]) {
      request(webContents, permission, (granted: boolean) => answers.push(granted), details)
      answers.push(check(webContents, permission, artifact.slice(0, -1), details))
    }
    expect(answers.every((granted) => !granted)).toBe(true)
  })

  it('denies everything to a page the frame guard does not trust', () => {
    const framed = {}
    const { request, check } = installed((contents) => contents === (framed as WebContents))
    const details = { isMainFrame: true, requestingUrl: APP_URL }
    const answers: boolean[] = []
    request(framed, 'clipboard-read', (granted: boolean) => answers.push(granted), details)
    request(webContents, 'clipboard-read', (granted: boolean) => answers.push(granted), details)
    expect(answers).toEqual([false, true])
    expect(check(framed, 'clipboard-sanitized-write', APP_URL, details)).toBe(false)
    expect(check(webContents, 'clipboard-sanitized-write', APP_URL, details)).toBe(true)
  })
})
