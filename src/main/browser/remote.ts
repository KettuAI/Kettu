// The pages of other hosts' sessions: an agent on another host that uses the browser in a turn
// this computer sent drives this computer's page, as one of this computer's agents does. A
// navigation to a dev server on that host opens through a forward to it, and the agent reads its
// own addresses in what comes back. Site questions go to the host, for the session's thread.

import {
  BROWSER_TOOL_NAMES,
  isBrowserForward,
  isBrowserForwardPort,
  isOriginDecision,
  loopbackForward,
  MAX_COMPANION_FORWARDS,
  type BrowserCallAnswer,
  type BrowserDeviceCall,
  type BrowserForward,
  type BrowserOriginAnswer,
  type BrowserOriginDecision,
  type BrowserToolName,
} from '@shared/browser'
import { isControlOutcome, type ControlOutcome } from '@shared/control'
import { DEVICE_ID } from '@shared/remote/device'
import { hostOfSessionKey, rawSessionId, sessionKey } from '@shared/session-keys'
import { t } from '../i18n'

const MAX_ID_CHARS = 256
const MAX_PATH_CHARS = 32_767
/** Deeper than any result nests. */
const MAX_DEPTH = 64

/** The window's name for a folder on another host, as its sessions' projects carry it. */
export function onHost(hostId: string, path: string): string {
  return path === '' ? '' : `kettu-host:${hostId}:${path}`
}

/** A host's call as main reads it, or null when it is not one. */
export function parseDeviceCall(value: unknown): BrowserDeviceCall | null {
  if (typeof value !== 'object' || value === null) return null
  const {
    callId,
    sessionId,
    tool,
    args,
    projectPath,
    forward,
    forwards,
    allowTab,
    allowTarget,
    isolated,
    strictOrigins,
  } = value as Record<string, unknown>
  if (typeof callId !== 'number' || !Number.isSafeInteger(callId) || callId < 1) return null
  if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_ID_CHARS) {
    return null
  }
  if (!(BROWSER_TOOL_NAMES as readonly unknown[]).includes(tool)) return null
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null
  if (typeof projectPath !== 'string' || projectPath.length > MAX_PATH_CHARS) return null
  if (forward !== undefined && !isBrowserForward(forward)) return null
  if (forwards !== undefined) {
    if (
      !Array.isArray(forwards) ||
      forwards.length > MAX_COMPANION_FORWARDS ||
      !forwards.every(isBrowserForward)
    ) {
      return null
    }
  }
  if (allowTab !== undefined && (typeof allowTab !== 'string' || allowTab.length > MAX_ID_CHARS)) {
    return null
  }
  if (
    allowTarget !== undefined &&
    (typeof allowTarget !== 'string' || allowTarget.length > MAX_ID_CHARS)
  ) {
    return null
  }
  if (isolated !== undefined && typeof isolated !== 'boolean') {
    return null
  }
  if (strictOrigins !== undefined && typeof strictOrigins !== 'boolean') {
    return null
  }
  return {
    callId,
    sessionId,
    tool: tool as BrowserToolName,
    args: args as Record<string, unknown>,
    projectPath,
    ...(forward ? { forward } : {}),
    ...(forwards && forwards.length > 0 ? { forwards } : {}),
    ...(typeof allowTab === 'string' ? { allowTab } : {}),
    ...(typeof allowTarget === 'string' ? { allowTarget } : {}),
    ...(isolated === true ? { isolated: true } : {}),
    ...(strictOrigins !== undefined ? { strictOrigins } : {}),
  }
}

/** A forwarded origin: the address the page opens, and the one on the agent's host. */
interface Mapping {
  local: string
  remote: string
}

/** `url` at the forward's port on this computer, and the origins the page and the agent name. */
export function forwardedUrl(url: string, port: number): { url: string; mapping: Mapping } {
  const parsed = new URL(url)
  const remote = parsed.origin
  // The forward listens on 127.0.0.1 alone; the other names resolve there as a browser does.
  if (parsed.hostname === '[::1]') parsed.hostname = '127.0.0.1'
  parsed.port = String(port)
  return { url: parsed.href, mapping: { local: parsed.origin, remote } }
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Every string in `value` with the page's origins named as the agent's host names them. */
export function unmapped(value: unknown, mappings: readonly Mapping[], depth = 0): unknown {
  if (mappings.length === 0 || depth > MAX_DEPTH) return value
  if (typeof value === 'string') {
    let text = value
    for (const { local, remote } of mappings) {
      // Not a longer port that starts the same.
      text = text.replace(new RegExp(`${escape(local)}(?![0-9])`, 'g'), remote)
    }
    return text
  }
  if (Array.isArray(value)) return value.map((item) => unmapped(item, mappings, depth + 1))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, unmapped(item, mappings, depth + 1)]),
    )
  }
  return value
}

export interface RemoteBrowserDeps {
  /** Runs a call on the session's page, as for this computer's agent host. */
  run(
    callId: number,
    sessionId: string,
    tool: BrowserToolName,
    args: Record<string, unknown>,
    projectPath: string,
    waiting: (waiting: boolean) => void,
    allowTab?: string,
    options?: { allowTarget?: string; isolated?: boolean; strictOrigins?: boolean },
  ): Promise<BrowserCallAnswer>
  /** A port on this computer's loopback that reaches `forward` on the host; null when none can. */
  forward(hostId: string, sessionId: string, forward: BrowserForward): Promise<number | null>
  closeForwards(hostId: string, sessionId: string): void
  /** Answers the new origin a page waits for, as the pane does. */
  answerOrigin(sessionId: string, requestId: number, decision: BrowserOriginDecision): void
  /** Main's own request to the host; false while its session is not open. */
  request(hostId: string, method: string, params: unknown): boolean
  /** The last running turn on the host that used the session's page ended. */
  turnEnded(sessionId: string): void
  /** Done or Skip on the host's card of a step its agent asked for on the session's page. */
  askAnswered(sessionId: string, outcome: ControlOutcome): void
  log(level: 'info' | 'warn', message: string): void
}

export class RemoteBrowser {
  /** The host each page's session is on, from the first call that drove it. */
  private readonly hosts = new Map<string, string>()
  /** Each page's forwarded origins. */
  private readonly mappings = new Map<string, Mapping[]>()
  /** The sessions whose pages this computer's own agents drive, which no other host may. */
  private readonly local = new Set<string>()

  constructor(private readonly deps: RemoteBrowserDeps) {}

  /** The host whose session the page belongs to, or null for this computer's. */
  hostOf(sessionId: string): string | null {
    return this.hosts.get(sessionId) ?? hostOfSessionKey(sessionId)
  }

  /** This computer's agent host drives the session's page; false when another host's does. */
  claimLocal(sessionId: string): boolean {
    if (hostOfSessionKey(sessionId) !== null || this.hosts.has(sessionId)) return false
    this.local.add(sessionId)
    return true
  }

  /** A host's `browser.call`: it runs on the session's page, and the host hears the answer. */
  async call(hostId: string, value: unknown): Promise<void> {
    const call = parseDeviceCall(value)
    if (!call || !DEVICE_ID.test(hostId)) {
      this.deps.log('warn', `Ignored a browser call from host ${hostId} that is not one`)
      return
    }
    const answer = await this.answer(hostId, call).catch((error: unknown): BrowserCallAnswer => ({
      error: { code: 'invalid', message: (error as Error)?.message ?? String(error) },
    }))
    if (!this.deps.request(hostId, 'browser.answer', { callId: call.callId, answer })) {
      this.deps.log('info', `Host ${hostId} went before its browser call was answered`)
    }
  }

  /** A page asked for a new origin: a host's session shows the question in its thread. */
  originAsked(request: { id: number; sessionId: string; origin: string }): boolean {
    const hostId = this.hostOf(request.sessionId)
    if (!hostId) return false
    const { id, sessionId, origin } = request
    this.deps.request(hostId, 'browser.origin', {
      sessionId: rawSessionId(sessionId),
      requestId: id,
      origin,
    })
    return true
  }

  /** The question's wait ended, from the pane or the card. */
  originAnswered(request: {
    id: number
    sessionId: string
    decision: BrowserOriginAnswer
  }): boolean {
    const hostId = this.hostOf(request.sessionId)
    if (!hostId) return false
    this.deps.request(hostId, 'browser.originSettled', {
      requestId: request.id,
      decision: request.decision,
    })
    return true
  }

  /** A host's `browser.originDecided`: a window or device answered its session's card. */
  originDecided(hostId: string, value: unknown): void {
    const { sessionId, requestId, decision } = (value ?? {}) as Record<string, unknown>
    const scopedId = typeof sessionId === 'string' && sessionId ? sessionKey(hostId, sessionId) : ''
    if (
      !scopedId ||
      this.hosts.get(scopedId) !== hostId ||
      typeof requestId !== 'number' ||
      !Number.isSafeInteger(requestId) ||
      !isOriginDecision(decision)
    ) {
      this.deps.log('warn', `Ignored an answer to a new site from host ${hostId}`)
      return
    }
    this.deps.answerOrigin(scopedId, requestId, decision)
  }

  /** The user handed a host's session's page back: its thread says for how long. */
  handedBack(sessionId: string, durationMs: number): boolean {
    const hostId = this.hostOf(sessionId)
    if (!hostId) return false
    this.deps.request(hostId, 'browser.handedBack', {
      sessionId: rawSessionId(sessionId),
      durationMs: Math.max(0, Math.round(durationMs)),
    })
    return true
  }

  /** The user answered a step on a host's session's page while no ask call waited for it. */
  askAnswered(sessionId: string, outcome: ControlOutcome): boolean {
    const hostId = this.hostOf(sessionId)
    if (!hostId) return false
    this.deps.request(hostId, 'browser.askSettled', {
      sessionId: rawSessionId(sessionId),
      outcome,
    })
    return true
  }

  /** A host's `browser.turnEnded` or `browser.askAnswered`, for a page of its session's. */
  browserEvent(hostId: string, value: unknown): void {
    const { type, sessionId, outcome } = (value ?? {}) as Record<string, unknown>
    const scopedId = typeof sessionId === 'string' && sessionId ? sessionKey(hostId, sessionId) : ''
    if (!scopedId || this.hosts.get(scopedId) !== hostId) {
      this.deps.log('warn', `Ignored a browser event from host ${hostId} for another page`)
      return
    }
    if (type === 'browser.turnEnded') this.deps.turnEnded(scopedId)
    else if (type === 'browser.askAnswered' && isControlOutcome(outcome)) {
      this.deps.askAnswered(scopedId, outcome)
    }
  }

  /** The sessions of `hostId`'s whose pages this computer has. */
  sessionsOf(hostId: string): string[] {
    return [...this.hosts].filter(([, owner]) => owner === hostId).map(([sessionId]) => sessionId)
  }

  /** Whether another host's session has the page. */
  isRemote(sessionId: string): boolean {
    return this.hosts.has(sessionId) || hostOfSessionKey(sessionId) !== null
  }

  /** The session's browser closed, freeing its local forwarded ports while the session stays. */
  pageClosed(sessionId: string): void {
    const hostId = this.hosts.get(sessionId)
    if (!hostId) return
    this.mappings.delete(sessionId)
    this.deps.closeForwards(hostId, rawSessionId(sessionId))
  }

  /** The session's page is gone with its session: its forwards close. */
  pageRemoved(sessionId: string): void {
    this.local.delete(sessionId)
    const hostId = this.hosts.get(sessionId)
    if (!hostId) return
    this.hosts.delete(sessionId)
    this.mappings.delete(sessionId)
    this.deps.closeForwards(hostId, rawSessionId(sessionId))
  }

  /** The host's session ended, which closed its forwards; its pages stay its own. */
  hostClosed(hostId: string): void {
    for (const [sessionId, owner] of this.hosts) {
      if (owner === hostId) this.mappings.delete(sessionId)
    }
  }

  private rememberMapping(sessionId: string, mapping: Mapping): void {
    if (mapping.local === mapping.remote) return
    const known = (this.mappings.get(sessionId) ?? []).filter((m) => m.local !== mapping.local)
    this.mappings.set(sessionId, [...known, mapping])
  }

  private async answer(hostId: string, call: BrowserDeviceCall): Promise<BrowserCallAnswer> {
    const { callId, sessionId: rawId, tool } = call
    if (tool === 'browser_upload_file') {
      return {
        error: {
          code: 'unavailable',
          message:
            'browser_upload_file only supports local files on the same computer as the browser. Cross-host file upload is not supported; use browser_ask_user to ask the user to choose the file manually.',
        },
      }
    }
    const scopedId = sessionKey(hostId, rawId)
    const owner = this.hosts.get(scopedId)
    if ((owner !== undefined && owner !== hostId) || this.local.has(scopedId)) {
      return { error: { code: 'no_page', message: t('browserRemote.otherHost') } }
    }
    this.hosts.set(scopedId, hostId)
    let args = call.args
    const remappedCompanions: { remotePort: number; localPort: number }[] = []
    if (tool === 'browser_navigate' && call.forward && typeof args.url === 'string') {
      const forward = loopbackForward(args.url)
      if (forward?.host !== call.forward.host || forward.port !== call.forward.port) {
        return { error: { code: 'invalid', message: 'The forward does not match the address.' } }
      }
      const extras = call.forwards ?? []
      if (extras.length > 0) {
        const declared = Array.isArray(args.forward_ports)
          ? new Set(args.forward_ports.filter(isBrowserForwardPort))
          : null
        if (
          !declared ||
          extras.some((item) => item.host !== forward.host || !declared.has(item.port))
        ) {
          return {
            error: {
              code: 'invalid',
              message: 'The companion forwards do not match the requested ports.',
            },
          }
        }
      }
      const port = await this.deps.forward(hostId, rawId, forward)
      if (port === null) {
        return {
          error: {
            code: 'navigation_failed',
            message: t('browserRemote.forwardFailed', { port: forward.port }),
          },
        }
      }
      const { url, mapping } = forwardedUrl(args.url, port)
      this.rememberMapping(scopedId, mapping)

      const parsed = new URL(args.url)
      for (const extra of extras) {
        if (extra.port === forward.port) continue
        const companionPort = await this.deps.forward(hostId, rawId, extra)
        if (companionPort === null) {
          return {
            error: {
              code: 'navigation_failed',
              message: t('browserRemote.forwardFailed', { port: extra.port }),
            },
          }
        }
        const companionUrl = `${parsed.protocol}//${parsed.hostname}:${extra.port}/`
        const { mapping: companionMapping } = forwardedUrl(companionUrl, companionPort)
        this.rememberMapping(scopedId, companionMapping)
        if (companionPort !== extra.port) {
          remappedCompanions.push({ remotePort: extra.port, localPort: companionPort })
        }
      }
      args = { ...args, url }
    }
    const answer = await this.deps.run(
      callId,
      scopedId,
      tool,
      args,
      onHost(hostId, call.projectPath),
      (waiting) => void this.deps.request(hostId, 'browser.waiting', { callId, waiting }),
      call.allowTab,
      call.allowTarget || call.isolated || call.strictOrigins !== undefined
        ? {
            allowTarget: call.allowTarget,
            isolated: call.isolated,
            ...(call.strictOrigins !== undefined ? { strictOrigins: call.strictOrigins } : {}),
          }
        : undefined,
    )
    const mappings = this.mappings.get(scopedId) ?? []
    const remapNote =
      remappedCompanions.length > 0
        ? `\nNote: ${remappedCompanions
            .map(
              ({ remotePort, localPort }) =>
                `local port ${remotePort} was busy, so remote port ${remotePort} is forwarded on 127.0.0.1:${localPort}`,
            )
            .join('; ')}.`
        : ''
    if (mappings.length === 0 && remapNote === '') return answer
    if ('error' in answer) {
      return {
        error: { ...answer.error, message: unmapped(answer.error.message, mappings) as string },
      }
    }
    const { text, value, image, imageMimeType } = answer.result
    return {
      result: {
        text: `${unmapped(text, mappings) as string}${remapNote}`,
        value: unmapped(value, mappings) as Record<string, unknown>,
        ...(image ? { image } : {}),
        ...(imageMimeType ? { imageMimeType } : {}),
      },
    }
  }
}
