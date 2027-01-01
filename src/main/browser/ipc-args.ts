// What a page may pass to the built-in browser's calls, each read as untrusted input.

import { isAgentId } from '@shared/agents'
import {
  BROWSER_DIALOG_LIMITS,
  BROWSER_FIND_TEXT_MAX_CHARS,
  DRAFT_BROWSER_SESSION_MAX_CHARS,
  isBrowserDevToolsMode,
  isDraftBrowserSession,
  type BrowserBounds,
  type BrowserDevToolsMode,
  type BrowserFindOptions,
  type BrowserOriginDecision,
} from '@shared/browser'
import type { ControlAgent } from '@shared/control'
import { isAgentColor } from '@shared/settings'
import { originOf } from './origins'

export const SESSION_ID_MAX_CHARS = 256
export const URL_MAX_CHARS = 8_192
export const BOUNDS_MAX = 100_000

/** Whether `value` is a valid browser context id (persisted session id or draft browser key). */
export function isValidBrowserSessionId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false
  const max = isDraftBrowserSession(value) ? DRAFT_BROWSER_SESSION_MAX_CHARS : SESSION_ID_MAX_CHARS
  return value.length <= max
}

/** A session a browser call is for: untrusted input from the renderer. */
export function sessionId(value: unknown): string {
  if (!isValidBrowserSessionId(value)) {
    throw new Error(`A session id must be a string of 1 to ${SESSION_ID_MAX_CHARS} characters`)
  }
  return value
}

/** A browser tab's id, as main named it: untrusted input from the renderer. */
export function browserTabId(value: unknown): string {
  if (typeof value !== 'string' || !/^t[0-9]{1,15}$/.test(value)) {
    throw new Error('A browser tab id must be a tab main named')
  }
  return value
}

export function externalTargetId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(value)) {
    throw new Error('An external browser target id must be a valid identifier')
  }
  return value
}

export function externalInstanceId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) {
    throw new Error('An external browser instance id must be a valid identifier')
  }
  return value
}

const AGENT_NAME_MAX_CHARS = 200

/** The agent a page's pill names: untrusted input from the renderer. */
export function controlAgent(value: unknown): ControlAgent | null {
  if (value === null) return null
  const { id, name, dot } = (value ?? {}) as Record<string, unknown>
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > SESSION_ID_MAX_CHARS ||
    !isAgentId(id) ||
    typeof name !== 'string' ||
    name.length > AGENT_NAME_MAX_CHARS ||
    (dot !== null && !isAgentColor(dot))
  ) {
    throw new Error('A page agent must name an agent')
  }
  return { id, name, dot }
}

/** An address the browser may open, and nothing else. */
export function browserUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > URL_MAX_CHARS) {
    throw new Error(`A browser URL must be a string of 1 to ${URL_MAX_CHARS} characters`)
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('A browser URL must be absolute')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('A browser URL must be http or https')
  }
  return url.href
}

export function browserBounds(value: unknown): BrowserBounds {
  if (typeof value !== 'object' || value === null)
    throw new Error('Browser bounds must be an object')
  const { x, y, width, height, radius } = value as Record<string, unknown>
  const numbers = [x, y, width, height, radius]
  if (
    numbers.some(
      (number) =>
        typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > BOUNDS_MAX,
    )
  ) {
    throw new Error('Browser bounds take five numbers from 0 to 100000')
  }
  return {
    x: Math.round(x as number),
    y: Math.round(y as number),
    width: Math.round(width as number),
    height: Math.round(height as number),
    radius: Math.round(radius as number),
  }
}

/** Validates an in-page search query passed over IPC from the renderer. */
export function browserFindText(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > BROWSER_FIND_TEXT_MAX_CHARS ||
    value.includes('\0')
  ) {
    throw new Error(
      `A find query must be a string of at most ${BROWSER_FIND_TEXT_MAX_CHARS} characters`,
    )
  }
  return value
}

/** Validates optional in-page find flags passed over IPC from the renderer. */
export function browserFindOptions(value: unknown): BrowserFindOptions | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Find options must be an object')
  }
  const { forward, findNext, matchCase } = value as Record<string, unknown>
  if (forward !== undefined && typeof forward !== 'boolean') {
    throw new Error('Find option "forward" must be a boolean')
  }
  if (findNext !== undefined && typeof findNext !== 'boolean') {
    throw new Error('Find option "findNext" must be a boolean')
  }
  if (matchCase !== undefined && typeof matchCase !== 'boolean') {
    throw new Error('Find option "matchCase" must be a boolean')
  }
  return {
    ...(forward !== undefined ? { forward } : {}),
    ...(findNext !== undefined ? { findNext } : {}),
    ...(matchCase !== undefined ? { matchCase } : {}),
  }
}

/** Validates a built-in browser DevTools mode passed over IPC from the renderer. */
export function browserDevToolsMode(value: unknown): BrowserDevToolsMode {
  if (!isBrowserDevToolsMode(value)) {
    throw new Error('A DevTools mode must be closed, docked or detached')
  }
  return value
}

/** An origin Settings lists: scheme, host and port, as it was stored. */
export function browserOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > URL_MAX_CHARS) {
    throw new Error(`An origin must be a string of 1 to ${URL_MAX_CHARS} characters`)
  }
  if (originOf(value) !== value) throw new Error('An origin is a scheme, a host and a port')
  return value
}

/** A request id main handed out for a new origin. */
export function originRequestId(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error('A browser origin request id must be a positive integer')
  }
  return value as number
}

/** The user's answer to a new origin, as the pane or the card gives it. */
export function originDecision(value: unknown): BrowserOriginDecision {
  if (value !== 'session' && value !== 'project' && value !== 'deny') {
    throw new Error('A browser origin answer must be session, project or deny')
  }
  return value
}

/** Positive integer dialog id issued by main for a pending JavaScript dialog. */
export function browserDialogId(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error('A browser dialog id must be a positive integer')
  }
  return value as number
}

/** Positive integer id issued by main for a pending TLS certificate error. */
export function browserCertErrorId(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error('A browser certificate error id must be a positive integer')
  }
  return value as number
}

/** Optional prompt text submitted by the user for a `window.prompt()` dialog. */
export function browserDialogPromptText(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string' || value.length > BROWSER_DIALOG_LIMITS.promptText) {
    throw new Error(
      `A browser dialog prompt must be a string of at most ${BROWSER_DIALOG_LIMITS.promptText} characters`,
    )
  }
  return value
}
