// Where a session's browser calls run: on the page of the desktop app that sent its latest turn,
// through that app's port, or in main, whose browser serves the host's own windows and, on a
// desktop host, the devices that have none. A navigation to a dev server on this host names the
// forward the app's page needs to reach it.

import type { HostEvent } from '@shared/agent-host'
import {
  isBrowserForwardPort,
  isBrowserScreenshotMimeType,
  loopbackForward,
  MAX_COMPANION_FORWARDS,
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_PATH_CHARS,
  type BrowserCallAnswer,
  type BrowserCallRequest,
  type BrowserDeviceCall,
  type BrowserForward,
  type BrowserToolName,
  type BrowserUploadApprovalRequest,
  type BrowserUploadFileInfo,
} from '@shared/browser'
import type { PortDevice } from '@shared/remote/device'
import type { TurnSender } from './sessions/live'

const ERROR_CODES = new Set([
  'user_has_control',
  'stopped',
  'not_allowed',
  'needs_allow',
  'stale_ref',
  'timeout',
  'navigation_failed',
  'no_page',
  'invalid',
  'unavailable',
])

/** What an agent is told when the desktop app its session's browser is in is not connected. */
export const BROWSER_GONE =
  "The browser is unavailable: the Kettu desktop app this session's browser opens in is offline, " +
  'not connected to this host now. Ask the user to check the page themselves, or try again once they are back.'

/** What main or a desktop app answered a browser call: its result, or the error that refused it. */
export function answerOf(result: unknown, problem: unknown): BrowserCallAnswer {
  const error = problem as
    | { code?: unknown; message?: unknown; tab?: unknown; target?: unknown; upload?: unknown }
    | undefined
  if (error && typeof error === 'object') {
    const code = typeof error.code === 'string' && ERROR_CODES.has(error.code) ? error.code : null
    if (code) {
      const tab = code === 'needs_allow' ? tabOf(error.tab) : null
      const target = code === 'needs_allow' ? targetOf(error.target) : null
      const upload = code === 'needs_allow' ? uploadOf(error.upload) : null
      // A tab, external browser target, or file upload request that cannot be named cannot be asked about either.
      if (code === 'needs_allow' && !tab && !target && !upload) {
        return { error: { code: 'invalid', message: 'Main gave no answer to the call.' } }
      }
      return {
        error: {
          code: code as Extract<BrowserCallAnswer, { error: unknown }>['error']['code'],
          message: typeof error.message === 'string' ? error.message : 'The call failed.',
          ...(tab ? { tab } : {}),
          ...(target ? { target } : {}),
          ...(upload ? { upload } : {}),
        },
      }
    }
  }
  const value = result as
    { text?: unknown; value?: unknown; image?: unknown; imageMimeType?: unknown } | undefined
  if (
    value &&
    typeof value === 'object' &&
    typeof value.text === 'string' &&
    typeof value.value === 'object' &&
    value.value !== null
  ) {
    return {
      result: {
        text: value.text,
        value: value.value as Record<string, unknown>,
        ...(typeof value.image === 'string' ? { image: value.image } : {}),
        ...(isBrowserScreenshotMimeType(value.imageMimeType)
          ? { imageMimeType: value.imageMimeType }
          : {}),
      },
    }
  }
  return { error: { code: 'invalid', message: 'Main gave no answer to the call.' } }
}

const MAX_TAB_ID = 64
const MAX_TARGET_ID = 256
const MAX_TAB_TITLE = 200

/** The user's tab a `needs_allow` names, as far as it can be one. */
function tabOf(value: unknown): { id: string; title: string } | null {
  const { id, title } = (value ?? {}) as { id?: unknown; title?: unknown }
  if (typeof id !== 'string' || id === '' || id.length > MAX_TAB_ID) return null
  return { id, title: typeof title === 'string' ? title.slice(0, MAX_TAB_TITLE) : id }
}

/** 解析 `needs_allow` 携带的待审批外部浏览器目标信息。 */
function targetOf(value: unknown): { id: string; name: string } | null {
  const { id, name } = (value ?? {}) as { id?: unknown; name?: unknown }
  if (typeof id !== 'string' || id === '' || id.length > MAX_TARGET_ID) return null
  return { id, name: typeof name === 'string' ? name.slice(0, MAX_TAB_TITLE) : id }
}

const MAX_UPLOAD_ID = 128
const MAX_UPLOAD_SITE = 256
const MAX_UPLOAD_URL = 8_192
const MAX_UPLOAD_NAME = 512

/** 解析 `needs_allow` 携带的待审批本地文件上传信息，拒绝畸形载荷。 */
function uploadOf(value: unknown): BrowserUploadApprovalRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { id, site, url, files } = value as {
    id?: unknown
    site?: unknown
    url?: unknown
    files?: unknown
  }
  if (typeof id !== 'string' || id === '' || id.length > MAX_UPLOAD_ID) return null
  if (typeof site !== 'string' || site === '' || site.length > MAX_UPLOAD_SITE) return null
  if (typeof url !== 'string' || url === '' || url.length > MAX_UPLOAD_URL) return null
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_UPLOAD_FILES) return null
  const parsed: BrowserUploadFileInfo[] = []
  for (const item of files) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
    const { path, name, size } = item as { path?: unknown; name?: unknown; size?: unknown }
    if (typeof path !== 'string' || path === '' || path.length > MAX_UPLOAD_PATH_CHARS) return null
    if (typeof name !== 'string' || name === '' || name.length > MAX_UPLOAD_NAME) return null
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null
    parsed.push({ path, name, size })
  }
  return { id, site, url, files: parsed }
}

/** The ports the host serves, as far as the browser's routing reads them. */
export interface BrowserPorts {
  deviceOf(portId: string): PortDevice | null
  browserPort(deviceId: string): string | null
}

/** Main, a desktop app's port, or none: the app that sent the turn has gone. */
export type BrowserTarget = { kind: 'main' } | { kind: 'device'; portId: string } | { kind: 'gone' }

/**
 * Sticky browser route bound to a session: either this host's own desktop browser (`main`) or a
 * paired desktop device (`device`, keyed by stable `deviceId` with its last observed `portId`).
 */
export type BrowserRoute = { kind: 'main' } | { kind: 'device'; deviceId: string; portId: string }

/** Resolves a bound browser route to a live execution target, or null when unreachable. */
export function resolveBoundRoute(
  bound: BrowserRoute,
  ports: BrowserPorts,
  hasMainBrowser = false,
): Exclude<BrowserTarget, { kind: 'gone' }> | null {
  if (bound.kind === 'main') {
    return hasMainBrowser ? { kind: 'main' } : null
  }
  const direct = ports.deviceOf(bound.portId)
  if (direct?.browser && direct.id === bound.deviceId) {
    return { kind: 'device', portId: bound.portId }
  }
  const portId = ports.browserPort(bound.deviceId)
  return portId ? { kind: 'device', portId } : null
}

function resolveSenderBrowserTarget(
  sender: TurnSender | null,
  ports: BrowserPorts,
  hasMainBrowser: boolean,
): BrowserTarget {
  if (!sender?.device) return { kind: 'main' }
  if (!sender.device.browser) return { kind: 'main' }
  const direct = ports.deviceOf(sender.portId)
  if (direct?.browser && direct.id === sender.device.id) {
    return { kind: 'device', portId: sender.portId }
  }
  const portId = ports.browserPort(sender.device.id)
  if (portId) return { kind: 'device', portId }
  return hasMainBrowser ? { kind: 'main' } : { kind: 'gone' }
}

/**
 * Resolves where a session's browser tool calls run:
 * - When `bound` is present and reachable (`main` on a desktop host, or an online paired desktop
 *   device, including after reconnecting on a new port), keeps that route so messages from another
 *   paired device do not silently hijack the session's browser.
 * - When a bound paired desktop is offline, routes to an online paired desktop sender if one sent
 *   the turn, otherwise falls back to `main` on a desktop host or `gone` on a headless daemon.
 * - When unbound, prefers the turn sender's paired desktop browser (or its reconnected port),
 *   falling back to `main` on a desktop host or `gone` on a headless daemon when disconnected.
 */
export function browserTarget(
  sender: TurnSender | null,
  ports: BrowserPorts,
  hasMainBrowser = false,
  bound: BrowserRoute | null = null,
): BrowserTarget {
  // A session that follows its starter's desktop app says that one is offline, rather than open
  // its pages on another computer.
  if (sender?.followed && bound?.kind !== 'main') hasMainBrowser = false
  if (bound) {
    const boundTarget = resolveBoundRoute(bound, ports, hasMainBrowser)
    if (boundTarget) return boundTarget
    if (bound.kind === 'device') {
      if (sender?.device?.browser) {
        return resolveSenderBrowserTarget(sender, ports, hasMainBrowser)
      }
      return hasMainBrowser ? { kind: 'main' } : { kind: 'gone' }
    }
  }
  return resolveSenderBrowserTarget(sender, ports, hasMainBrowser)
}

/**
 * The paired desktop app whose browser a session uses now, which a session it starts follows; one
 * that is offline still counts. Null when it uses the host's own browser or none, and for a
 * session that follows another itself.
 */
export function browserInUse(
  sender: TurnSender | null,
  ports: BrowserPorts,
  bound: BrowserRoute | null,
): TurnSender | null {
  if (sender?.followed || bound?.kind === 'main') return null
  const target = browserTarget(sender, ports, false, bound)
  if (target.kind === 'main') return null
  if (target.kind === 'device') {
    return { portId: target.portId, device: ports.deviceOf(target.portId), followed: true }
  }
  if (sender?.device?.browser) return { ...sender, followed: true }
  if (!bound) return null
  const device: PortDevice = { id: bound.deviceId, name: '', browser: true }
  return { portId: bound.portId, device, followed: true }
}

/** The route that keeps a session on the browser a call of its ran in; null for none to keep. */
export function routeOfTarget(
  target: Exclude<BrowserTarget, { kind: 'gone' }>,
  ports: BrowserPorts,
  hasMainBrowser: boolean,
): BrowserRoute | null {
  if (target.kind === 'main') return hasMainBrowser ? { kind: 'main' } : null
  const device = ports.deviceOf(target.portId)
  if (!device?.browser) return null
  return { kind: 'device', deviceId: device.id, portId: target.portId }
}

/**
 * Whether a browser call answer proves the target holds live browser state or a pending approval
 * for the session, so subsequent cross-device messages must not overwrite its browser route.
 * Read-only target inspection (`browser_targets`) creates no browser state and never binds a route.
 */
export function shouldBindBrowserRoute(answer: BrowserCallAnswer, tool?: BrowserToolName): boolean {
  if (tool === 'browser_targets') return false
  if ('result' in answer) return true
  return answer.error.code === 'needs_allow' || answer.error.code === 'user_has_control'
}

/** Tracks each session's sticky browser route until the session is removed or ended. */
export class SessionBrowserRoutes {
  private readonly routes = new Map<string, BrowserRoute>()

  get(sessionId: string): BrowserRoute | null {
    return this.routes.get(sessionId) ?? null
  }

  /** Binds or refreshes `sessionId` to `route`. */
  bind(sessionId: string, route: BrowserRoute): void {
    this.routes.set(sessionId, route)
  }

  /**
   * Binds `sessionId` to `route` only when it does not already hold a reachable bound route, so
   * passive signals (such as tab reports from another device) never hijack an active binding.
   */
  bindIfUnbound(
    sessionId: string,
    route: BrowserRoute,
    ports: BrowserPorts,
    hasMainBrowser = false,
  ): boolean {
    const existing = this.routes.get(sessionId)
    if (existing && resolveBoundRoute(existing, ports, hasMainBrowser) !== null) {
      return false
    }
    this.routes.set(sessionId, route)
    return true
  }

  /** Drops bound routes for removed or ended sessions. */
  removeSessions(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      this.routes.delete(sessionId)
    }
  }

  clear(): void {
    this.routes.clear()
  }
}

export interface DeviceBrowserDeps {
  send(portId: string, event: HostEvent): void
  /** The artifacts service's port, which no page may reach. */
  servicePort(): number | null
}

/** Browser calls sent to desktop apps' ports, until each app answers or its port closes. */
export class DeviceBrowserCalls {
  private readonly calls = new Map<
    number,
    { portId: string; resolve: (answer: BrowserCallAnswer) => void }
  >()

  constructor(private readonly deps: DeviceBrowserDeps) {}

  /** Sends the call to the app's port; it settles with the app's answer. */
  call(portId: string, request: BrowserCallRequest): Promise<BrowserCallAnswer> {
    if (request.tool === 'browser_upload_file') {
      return Promise.resolve({
        error: {
          code: 'unavailable',
          message:
            'browser_upload_file only supports local files on the same computer as the browser. Cross-host file upload is not supported; use browser_ask_user to ask the user to choose the file manually.',
        },
      })
    }
    const url = request.tool === 'browser_navigate' ? request.args.url : undefined
    const forward = typeof url === 'string' ? loopbackForward(url) : null
    const servicePort = this.deps.servicePort()
    if (forward && forward.port === servicePort) {
      return Promise.resolve({
        error: {
          code: 'not_allowed',
          message: 'That port is Kettu’s own service on this host, which pages may not open.',
        },
      })
    }
    const forwards: BrowserForward[] = []
    if (forward && Array.isArray(request.args.forward_ports)) {
      const seen = new Set<number>([forward.port])
      for (const value of request.args.forward_ports.slice(0, MAX_COMPANION_FORWARDS)) {
        if (!isBrowserForwardPort(value)) continue
        if (value === servicePort) {
          return Promise.resolve({
            error: {
              code: 'not_allowed',
              message: 'That port is Kettu’s own service on this host, which pages may not open.',
            },
          })
        }
        if (seen.has(value)) continue
        seen.add(value)
        forwards.push({ host: forward.host, port: value })
      }
    }
    const call: BrowserDeviceCall = {
      ...request,
      ...(forward ? { forward } : {}),
      ...(forwards.length > 0 ? { forwards } : {}),
    }
    return new Promise((resolve) => {
      this.calls.set(request.callId, { portId, resolve })
      this.deps.send(portId, { type: 'browser.call', call })
    })
  }

  /** Whether `callId` is a call sent to `portId` that waits for its answer. */
  owns(portId: string, callId: number): boolean {
    return this.calls.get(callId)?.portId === portId
  }

  /** The app's answer to a call; false when the port was sent no such call. */
  answer(portId: string, callId: number, answer: unknown): boolean {
    if (!this.owns(portId, callId)) return false
    const { resolve } = this.calls.get(callId)!
    this.calls.delete(callId)
    const { result, error } = (answer ?? {}) as { result?: unknown; error?: unknown }
    resolve(answerOf(result, error))
    return true
  }

  /** The app's port closed: its calls fail, as nothing can answer them now. */
  portClosed(portId: string): void {
    for (const [callId, call] of [...this.calls]) {
      if (call.portId !== portId) continue
      this.calls.delete(callId)
      call.resolve({ error: { code: 'unavailable', message: BROWSER_GONE } })
    }
  }
}
