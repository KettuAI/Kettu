// Pure target-formatting, mention-formatting, and keyboard helpers for asking the agent about a
// diff change or selection (both working tree and commit diffs).

export type DiffAskSide = 'additions' | 'deletions' | 'mixed'

export interface DiffAskTarget {
  /** Relative path displayed to the agent (project-relative when inside the project). */
  path: string
  /** 1-based inclusive line range, or null when referring to the whole file. */
  lines: readonly [start: number, end: number] | null
  /** Which side of the diff the lines belong to. */
  side: DiffAskSide
  /** Commit hash when viewing a commit diff; null for the working tree. */
  commitRef: string | null
  /** Optional hunk header (e.g. `@@ -14,3 +14,2 @@`). */
  hunkHeader?: string | null
  /** Extracted code or diff lines for the target. */
  text: string
  /** Whether the target comes from an explicit selection, the active change, or the whole file. */
  source: 'selection' | 'change' | 'file'
}

export const DIFF_ASK_EXCERPT_LIMIT = 4000
const SHORT_HASH_LEN = 7

/** Locale keys under `files` for why the diff ask bar cannot send to the session. */
export const DIFF_ASK_DISABLED_KEY = {
  'no-session': 'diff.askDisabled.noSession',
  subagent: 'diff.askDisabled.subagent',
  starting: 'diff.askDisabled.starting',
  'held-outside': 'diff.askDisabled.heldOutside',
  unavailable: 'diff.askDisabled.unavailable',
} as const

/** Formats `path#Lstart` or `path#Lstart-end`. */
export function formatDiffLineRef(path: string, lines: readonly [number, number]): string {
  const [start, end] = lines
  return `${path}#L${start}${end > start ? `-${end}` : ''}`
}

/** Formats a short 7-character commit hash, or `null` when empty. */
export function shortCommitRef(ref: string | null | undefined): string | null {
  const trimmed = ref?.trim() ?? ''
  return trimmed.length > 0 ? trimmed.slice(0, SHORT_HASH_LEN) : null
}

/**
 * Formats an `@` mention for a diff line selection:
 * - Working tree additions (attached): `@name#L16` / `@name#L16-18` (or full path when `fullPath`)
 * - Working tree deletions (old file): `@path@HEAD#L14-16`
 * - Commit diff: `@path@113b241#L16` (always includes the full path and short hash so the agent
 *   inspects that commit instead of the working tree)
 */
export function formatDiffMentionText(
  path: string,
  lines: readonly [number, number],
  options?: {
    fullPath?: boolean
    commitRef?: string | null
    side?: DiffAskSide
  },
): string {
  const [start, end] = lines
  const range = end > start ? `${start}-${end}` : `${start}`
  const shortRef = shortCommitRef(options?.commitRef)
  if (shortRef) {
    return `@${path}@${shortRef}#L${range}`
  }
  if (options?.side === 'deletions') {
    return `@${path}@HEAD#L${range}`
  }
  const slash = path.lastIndexOf('/')
  const name = slash >= 0 ? path.slice(slash + 1) : path
  return `@${options?.fullPath ? path : name}#L${range}`
}

/** Backticks one longer than the longest backtick run in `text`, so fences never close early. */
function fenceTicks(text: string, min = 3): string {
  let longest = 0
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  return '`'.repeat(Math.max(min, longest + 1))
}

function inlineCode(text: string): string {
  const mark = fenceTicks(text, 1)
  const pad = text.includes('`') ? ' ' : ''
  return `${mark}${pad}${text}${pad}${mark}`
}

function fenceLanguage(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (ext === 'svg') return 'xml'
  return /^[a-z0-9+#-]+$/.test(ext) && ext !== 'mermaid' && ext !== 'math' ? ext : ''
}

function clipExcerpt(text: string, limit: number): string {
  if (text.length <= limit) return text
  const cut = text.lastIndexOf('\n', limit)
  return cut > 0 ? `${text.slice(0, cut)}\n…` : `${text.slice(0, limit)}…`
}

function hasDiffMarkers(text: string): boolean {
  return text.split('\n').some((line) => line.startsWith('+') || line.startsWith('-'))
}

/**
 * Formats the prompt sent to the session when asking the agent about a diff change or selection.
 * Always carries the file path and line numbers, includes the commit's short hash when viewing a
 * commit so the agent does not inspect the working tree, and appends the user's question.
 */
export function formatDiffAskMessage(
  target: DiffAskTarget,
  question: string,
  limit = DIFF_ASK_EXCERPT_LIMIT,
): string {
  const trimmedQuestion = question.trim()
  const loc = target.lines ? formatDiffLineRef(target.path, target.lines) : target.path
  const shortRef = shortCommitRef(target.commitRef)
  const trimmedExcerpt = target.text.trim()

  const metaParts: string[] = []
  if (shortRef) metaParts.push(`commit ${shortRef}`)
  if (target.side === 'deletions') {
    metaParts.push('removed lines')
  } else if (target.side === 'mixed') {
    metaParts.push('diff')
  } else if (trimmedExcerpt && (hasDiffMarkers(target.text) || target.hunkHeader)) {
    metaParts.push('diff')
  }
  if (target.hunkHeader) metaParts.push(target.hunkHeader)

  const header =
    metaParts.length > 0 ? `${inlineCode(loc)} (${metaParts.join(', ')})` : inlineCode(loc)

  let contextBlock = header
  if (trimmedExcerpt) {
    const body = clipExcerpt(target.text, limit)
    const fence = fenceTicks(body, 3)
    const isDiffBlock =
      target.side === 'deletions' || target.side === 'mixed' || hasDiffMarkers(target.text)
    if (isDiffBlock) {
      contextBlock = `${header}\n${fence}diff\n${body}\n${fence}`
    } else {
      const lang = fenceLanguage(target.path) || 'text'
      const startInfo = target.lines ? ` startLine=${target.lines[0]}` : ''
      contextBlock = `${header}\n${fence}${lang}${startInfo}\n${body}\n${fence}`
    }
  }

  return trimmedQuestion ? `${contextBlock}\n\n${trimmedQuestion}` : contextBlock
}

export interface DiffAskKeyEventLike {
  key: string
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
  ctrlKey: boolean
  isComposing: boolean
  keyCode: number
}

export type DiffAskKeyAction = 'send' | 'close' | 'ignore'

/**
 * Keyboard decision for the docked diff ask input:
 * - Ignores every key while an IME is composing (`isComposing` or `keyCode === 229`).
 * - Plain Enter sends; Shift+Enter inserts a newline.
 * - Escape closes the input while keeping the draft.
 */
export function diffAskKeyAction(event: DiffAskKeyEventLike): DiffAskKeyAction {
  if (event.isComposing || event.keyCode === 229) return 'ignore'
  if (event.key === 'Escape') return 'close'
  if (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.ctrlKey
  ) {
    return 'send'
  }
  return 'ignore'
}
