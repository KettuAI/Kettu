// Parses and sanitizes console errors and uncaught exceptions received over CDP from built-in
// browser pages, capping length and volume before sending them to the renderer.

import {
  BROWSER_CONSOLE_ERROR_LIMITS,
  MAX_BROWSER_CONSOLE_ERRORS,
  type BrowserConsoleError,
} from '@shared/browser'

interface CallFrameLike {
  functionName?: unknown
  url?: unknown
  lineNumber?: unknown
  columnNumber?: unknown
}

interface StackTraceLike {
  callFrames?: unknown
}

function stripControl(value: string): string {
  return value.replace(/\0/g, '').trim()
}

function clampText(value: string, max: number): string {
  const clean = stripControl(value)
  if (clean.length <= max) return clean
  return `${clean.slice(0, max - 1).trimEnd()}...`
}

function clampUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  return clampText(value, BROWSER_CONSOLE_ERROR_LIMITS.url)
}

function formatRemoteArg(arg: Record<string, unknown>): string {
  if (arg.value !== undefined) {
    if (typeof arg.value === 'string') return arg.value
    try {
      return JSON.stringify(arg.value)
    } catch {
      return String(arg.value)
    }
  }
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue)
  if (arg.description !== undefined) return String(arg.description)
  return String(arg.type ?? '')
}

function parseFrames(stackTrace: unknown): CallFrameLike[] {
  if (typeof stackTrace !== 'object' || stackTrace === null) return []
  const raw = (stackTrace as StackTraceLike).callFrames
  if (!Array.isArray(raw)) return []
  return raw.filter((frame): frame is CallFrameLike => typeof frame === 'object' && frame !== null)
}

function formatStack(frames: readonly CallFrameLike[]): string | null {
  if (frames.length === 0) return null
  const lines: string[] = []
  for (const frame of frames.slice(0, BROWSER_CONSOLE_ERROR_LIMITS.maxFrames)) {
    const fn =
      typeof frame.functionName === 'string' && frame.functionName
        ? frame.functionName
        : '(anonymous)'
    const url = clampUrl(frame.url)
    const line =
      typeof frame.lineNumber === 'number' && Number.isFinite(frame.lineNumber)
        ? frame.lineNumber + 1
        : 0
    const col =
      typeof frame.columnNumber === 'number' && Number.isFinite(frame.columnNumber)
        ? frame.columnNumber + 1
        : 0
    const loc = url ? (line > 0 ? `${url}:${line}${col > 0 ? `:${col}` : ''}` : url) : ''
    lines.push(loc ? `at ${fn} (${loc})` : `at ${fn}`)
  }
  const joined = lines.join('\n')
  return joined ? clampText(joined, BROWSER_CONSOLE_ERROR_LIMITS.stack) : null
}

function oneBased(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value) + 1
    : 0
}

/**
 * Extracts a sanitized console error entry from a CDP event when the event represents an error or
 * uncaught exception; returns null for non-error console messages or malformed payloads.
 */
export function parseCdpConsoleError(
  method: string,
  params: Record<string, unknown>,
  tabId: string,
  nextId: () => string,
  now = Date.now(),
): BrowserConsoleError | null {
  if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails
    if (typeof details !== 'object' || details === null) return null
    const record = details as Record<string, unknown>
    const exception =
      typeof record.exception === 'object' && record.exception !== null
        ? (record.exception as Record<string, unknown>)
        : null
    const rawDescription =
      typeof exception?.description === 'string' && exception.description.trim() !== ''
        ? exception.description
        : typeof exception?.value === 'string' && exception.value.trim() !== ''
          ? exception.value
          : typeof record.text === 'string'
            ? record.text
            : ''
    // Chrome prefixes descriptions with stack lines; keep the headline in text and full stack below.
    const lines = stripControl(rawDescription).split('\n')
    const headline = clampText(lines[0] ?? '', BROWSER_CONSOLE_ERROR_LIMITS.text)
    if (!headline) return null
    const frames = parseFrames(record.stackTrace)
    const top = frames[0]
    const url = clampUrl(record.url) || clampUrl(top?.url)
    const line = oneBased(record.lineNumber) || oneBased(top?.lineNumber)
    const column = oneBased(record.columnNumber) || oneBased(top?.columnNumber)
    const stackFromDesc =
      lines.length > 1
        ? clampText(lines.slice(1).join('\n'), BROWSER_CONSOLE_ERROR_LIMITS.stack)
        : null
    const stack = formatStack(frames) ?? stackFromDesc
    return {
      id: nextId(),
      tabId,
      level: 'error',
      text: headline,
      url,
      line,
      column,
      stack,
      timestamp: now,
      count: 1,
    }
  }

  if (method === 'Runtime.consoleAPICalled') {
    const type = params.type
    if (type !== 'error' && type !== 'assert') return null
    const args = Array.isArray(params.args)
      ? params.args.filter(
          (item): item is Record<string, unknown> => typeof item === 'object' && item !== null,
        )
      : []
    const rawText = args.map(formatRemoteArg).join(' ')
    const text = clampText(
      rawText || (type === 'assert' ? 'Assertion failed' : ''),
      BROWSER_CONSOLE_ERROR_LIMITS.text,
    )
    if (!text) return null
    const frames = parseFrames(params.stackTrace)
    const top = frames[0]
    return {
      id: nextId(),
      tabId,
      level: 'error',
      text,
      url: clampUrl(top?.url),
      line: oneBased(top?.lineNumber),
      column: oneBased(top?.columnNumber),
      stack: formatStack(frames),
      timestamp: now,
      count: 1,
    }
  }

  if (method === 'Log.entryAdded') {
    const entry = params.entry
    if (typeof entry !== 'object' || entry === null) return null
    const record = entry as Record<string, unknown>
    if (record.level !== 'error') return null
    const text = clampText(
      typeof record.text === 'string' ? record.text : '',
      BROWSER_CONSOLE_ERROR_LIMITS.text,
    )
    if (!text) return null
    const frames = parseFrames(record.stackTrace)
    const top = frames[0]
    return {
      id: nextId(),
      tabId,
      level: 'error',
      text,
      url: clampUrl(record.url) || clampUrl(top?.url),
      line: oneBased(record.lineNumber) || oneBased(top?.lineNumber),
      column: oneBased(top?.columnNumber),
      stack: formatStack(frames),
      timestamp: now,
      count: 1,
    }
  }

  return null
}

function errorKey(entry: Pick<BrowserConsoleError, 'text' | 'url' | 'line' | 'column'>): string {
  return `${entry.text}\0${entry.url}\0${entry.line}\0${entry.column}`
}

/**
 * Appends `incoming` to `list`, coalescing identical errors by incrementing their count and
 * capping total stored entries at `limit` (dropping oldest first).
 */
export function appendConsoleError(
  list: readonly BrowserConsoleError[],
  incoming: BrowserConsoleError,
  limit = MAX_BROWSER_CONSOLE_ERRORS,
): BrowserConsoleError[] {
  const key = errorKey(incoming)
  const existingIndex = list.findIndex((item) => errorKey(item) === key)
  if (existingIndex >= 0) {
    const existing = list[existingIndex]!
    const next = list.filter((_, i) => i !== existingIndex)
    next.push({
      ...existing,
      count: existing.count + incoming.count,
      timestamp: incoming.timestamp,
      stack: incoming.stack ?? existing.stack,
    })
    return next.length > limit ? next.slice(next.length - limit) : next
  }
  const next = [...list, incoming]
  return next.length > limit ? next.slice(next.length - limit) : next
}
