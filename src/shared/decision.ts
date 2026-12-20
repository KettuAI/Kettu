// Decision cards (`request_decision`): shared types, strict validators, option ordering,
// Markdown fallback generation, and resume/undo prompt formatters.

import { GENUI_LIMITS, validateGenUiHtml } from './genui'

export const DECISION_FORMAT = 1

export const DECISION_COMPARE_MODES = ['swipe', 'side', 'flip'] as const
export type DecisionCompareMode = (typeof DECISION_COMPARE_MODES)[number]

export const DECISION_STATUSES = ['waiting', 'answered', 'withdrawn', 'expired'] as const
export type DecisionStatus = (typeof DECISION_STATUSES)[number]

export const DECISION_ANSWER_KINDS = ['pick', 'revise', 'none'] as const
export type DecisionAnswerKind = (typeof DECISION_ANSWER_KINDS)[number]

/** Maximum time a blocking `request_decision` call waits before expiring. */
export const DECISION_WAIT_MS = 10 * 60_000

/** Delay before an answer is dispatched to the session so an immediate undo sends nothing. */
export const DECISION_UNDO_GRACE_MS = 1_200

export const DECISION_LIMITS = {
  minOptions: 2,
  maxOptions: 4,
  maxIdChars: 128,
  maxOptionIdChars: 64,
  maxTitleChars: 160,
  maxContextChars: 16_384,
  maxLabelChars: 120,
  maxSummaryChars: 240,
  maxThenChars: 500,
  maxNoteChars: 4_000,
  maxFrameIdChars: 128,
  maxImagePathChars: 1024,
  maxImageBytes: 10 * 1024 * 1024,
  maxHtmlBytes: GENUI_LIMITS.maxHtmlBytes,
  maxHistory: 20,
  defaultHtmlWidth: 720,
  defaultHtmlHeight: 480,
} as const

export type DecisionPreviewInput =
  { artifact: string; frame: string } | { image: string } | { html: string }

export interface DecisionOptionInput {
  id: string
  label: string
  summary: string
  then: string
  recommended?: true
  role?: 'current'
  preview: DecisionPreviewInput
}

export interface DecisionOptionPreview {
  kind: 'artifact' | 'image' | 'html'
  /** Artifact id when `kind === 'artifact'`. */
  artifactId?: string
  /** Artifact version locked at post time. */
  artifactVersion?: number
  /** Canvas frame id when `kind === 'artifact'`. */
  frame?: string
  /** Session blob SHA-256 of the copied source image (`kind === 'image'`). */
  blob?: string
  /** MIME type of `blob` (`kind === 'image'`). */
  mimeType?: string
  /** Session blob SHA-256 of the copied HTML document (`kind === 'html'`). */
  htmlBlob?: string
  /** Session blob SHA-256 of the rendered PNG fallback/preview image. */
  pngBlob?: string | null
  /** Natural pixel dimensions when known. */
  width?: number
  height?: number
}

export interface DecisionOption {
  id: string
  label: string
  summary: string
  then: string
  recommended?: true
  role?: 'current'
  preview: DecisionOptionPreview
}

export interface DecisionAnswerDevice {
  id: string
  name: string
}

export interface DecisionAnswer {
  kind: DecisionAnswerKind
  /** Chosen option id when `kind === 'pick'`. */
  optionId?: string
  /** Chosen option label snapshot when `kind === 'pick'`. */
  optionLabel?: string
  /** Optional note for `pick`/`none`, required feedback for `revise`. */
  note?: string
  answeredAt: number
  /** Paired device that submitted the answer, when not answered on this host. */
  device?: DecisionAnswerDevice
  /** True during the undo grace window before the answer is sent to the session. */
  pendingDispatch?: boolean
}

export interface DecisionSnapshot {
  version: number
  title: string
  context: string
  options: DecisionOption[]
  compare: DecisionCompareMode
  status: DecisionStatus
  answer: DecisionAnswer | null
  fallbackMarkdown: string
  at: number
}

export type DecisionCheck<T> = { ok: true; value: T } | { ok: false; error: string }

const BLOB_HASH = /^[0-9a-f]{64}$/
const LETTERS = ['A', 'B', 'C', 'D'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function defaultDecisionCompare(optionCount: number): DecisionCompareMode {
  return optionCount <= 2 ? 'swipe' : 'side'
}

export function validateDecisionCompare(
  raw: unknown,
  optionCount: number,
): DecisionCheck<DecisionCompareMode> {
  if (raw === undefined) {
    return { ok: true, value: defaultDecisionCompare(optionCount) }
  }
  if (raw !== 'swipe' && raw !== 'side' && raw !== 'flip') {
    return { ok: false, error: 'compare must be one of "swipe", "side", or "flip".' }
  }
  return { ok: true, value: raw }
}

export function validateDecisionTitle(raw: unknown): DecisionCheck<string> {
  if (typeof raw !== 'string') return { ok: false, error: 'title must be a non-empty string.' }
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, error: 'title must be a non-empty string.' }
  if (trimmed.length > DECISION_LIMITS.maxTitleChars) {
    return {
      ok: false,
      error: `title must be at most ${DECISION_LIMITS.maxTitleChars} characters.`,
    }
  }
  return { ok: true, value: trimmed }
}

export function validateDecisionContext(raw: unknown): DecisionCheck<string> {
  if (typeof raw !== 'string') return { ok: false, error: 'context must be a string.' }
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, error: 'context must be a non-empty Markdown string.' }
  if (trimmed.length > DECISION_LIMITS.maxContextChars) {
    return {
      ok: false,
      error: `context must be at most ${DECISION_LIMITS.maxContextChars} characters.`,
    }
  }
  return { ok: true, value: trimmed }
}

export function validateDecisionPreviewInput(
  raw: unknown,
  index: number,
): DecisionCheck<DecisionPreviewInput> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: `options[${index}].preview must be an object.` }
  }
  const keys = Object.keys(raw)
  const hasArtifact = raw.artifact !== undefined || raw.frame !== undefined
  const hasImage = raw.image !== undefined
  const hasHtml = raw.html !== undefined
  const kinds = Number(hasArtifact) + Number(hasImage) + Number(hasHtml)
  if (kinds !== 1) {
    return {
      ok: false,
      error: `options[${index}].preview must specify exactly one of { artifact, frame }, { image }, or { html }.`,
    }
  }

  if (hasArtifact) {
    for (const key of keys) {
      if (key !== 'artifact' && key !== 'frame') {
        return {
          ok: false,
          error: `Unknown key "${key}" in options[${index}].preview for an artifact preview.`,
        }
      }
    }
    if (typeof raw.artifact !== 'string' || raw.artifact.trim() === '') {
      return {
        ok: false,
        error: `options[${index}].preview.artifact must be a non-empty artifact id.`,
      }
    }
    if (
      typeof raw.frame !== 'string' ||
      raw.frame.trim() === '' ||
      raw.frame.trim().length > DECISION_LIMITS.maxFrameIdChars
    ) {
      return {
        ok: false,
        error: `options[${index}].preview.frame must be a non-empty frame id.`,
      }
    }
    return {
      ok: true,
      value: { artifact: raw.artifact.trim(), frame: raw.frame.trim() },
    }
  }

  if (hasImage) {
    for (const key of keys) {
      if (key !== 'image') {
        return {
          ok: false,
          error: `Unknown key "${key}" in options[${index}].preview for an image preview.`,
        }
      }
    }
    if (
      typeof raw.image !== 'string' ||
      raw.image.trim() === '' ||
      raw.image.trim().length > DECISION_LIMITS.maxImagePathChars
    ) {
      return {
        ok: false,
        error: `options[${index}].preview.image must be a non-empty file path.`,
      }
    }
    return { ok: true, value: { image: raw.image.trim() } }
  }

  for (const key of keys) {
    if (key !== 'html') {
      return {
        ok: false,
        error: `Unknown key "${key}" in options[${index}].preview for an HTML preview.`,
      }
    }
  }
  const htmlCheck = validateGenUiHtml(raw.html)
  if (!htmlCheck.ok) {
    return { ok: false, error: `options[${index}].preview.html is invalid: ${htmlCheck.error}` }
  }
  return { ok: true, value: { html: htmlCheck.value } }
}

const OPTION_KEYS = new Set(['id', 'label', 'summary', 'then', 'recommended', 'role', 'preview'])

export function validateDecisionOptionsInput(raw: unknown): DecisionCheck<DecisionOptionInput[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'options must be an array of 2 to 4 options.' }
  }
  if (raw.length < DECISION_LIMITS.minOptions || raw.length > DECISION_LIMITS.maxOptions) {
    return {
      ok: false,
      error: `options must contain between ${DECISION_LIMITS.minOptions} and ${DECISION_LIMITS.maxOptions} items.`,
    }
  }

  const seenIds = new Set<string>()
  let recommendedCount = 0
  let currentCount = 0
  const parsed: DecisionOptionInput[] = []

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isPlainObject(item)) {
      return { ok: false, error: `options[${i}] must be an object.` }
    }
    for (const key of Object.keys(item)) {
      if (!OPTION_KEYS.has(key)) {
        return { ok: false, error: `Unknown argument "${key}" in options[${i}].` }
      }
    }

    if (typeof item.id !== 'string' || item.id.trim() === '') {
      return { ok: false, error: `options[${i}].id must be a non-empty string.` }
    }
    const id = item.id.trim()
    if (id.length > DECISION_LIMITS.maxOptionIdChars) {
      return {
        ok: false,
        error: `options[${i}].id must be at most ${DECISION_LIMITS.maxOptionIdChars} characters.`,
      }
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplicate option id "${id}".` }
    }
    seenIds.add(id)

    if (typeof item.label !== 'string' || item.label.trim() === '') {
      return { ok: false, error: `options[${i}].label must be a non-empty string.` }
    }
    const label = item.label.trim()
    if (label.length > DECISION_LIMITS.maxLabelChars) {
      return {
        ok: false,
        error: `options[${i}].label must be at most ${DECISION_LIMITS.maxLabelChars} characters.`,
      }
    }

    if (typeof item.summary !== 'string' || item.summary.trim() === '') {
      return { ok: false, error: `options[${i}].summary must be a non-empty string.` }
    }
    const summary = item.summary.trim()
    if (summary.length > DECISION_LIMITS.maxSummaryChars) {
      return {
        ok: false,
        error: `options[${i}].summary must be at most ${DECISION_LIMITS.maxSummaryChars} characters.`,
      }
    }

    if (typeof item.then !== 'string' || item.then.trim() === '') {
      return { ok: false, error: `options[${i}].then must be a non-empty string.` }
    }
    const thenText = item.then.trim()
    if (thenText.length > DECISION_LIMITS.maxThenChars) {
      return {
        ok: false,
        error: `options[${i}].then must be at most ${DECISION_LIMITS.maxThenChars} characters.`,
      }
    }

    let recommended: true | undefined
    if (item.recommended !== undefined) {
      if (typeof item.recommended !== 'boolean') {
        return { ok: false, error: `options[${i}].recommended must be a boolean.` }
      }
      if (item.recommended) {
        recommended = true
        recommendedCount++
      }
    }

    let role: 'current' | undefined
    if (item.role !== undefined) {
      if (item.role !== 'current') {
        return { ok: false, error: `options[${i}].role must be "current" when set.` }
      }
      role = 'current'
      currentCount++
    }

    const previewCheck = validateDecisionPreviewInput(item.preview, i)
    if (!previewCheck.ok) return previewCheck

    parsed.push({
      id,
      label,
      summary,
      then: thenText,
      ...(recommended ? { recommended } : {}),
      ...(role ? { role } : {}),
      preview: previewCheck.value,
    })
  }

  if (recommendedCount > 1) {
    return { ok: false, error: 'At most one option may set recommended: true.' }
  }
  if (currentCount > 1) {
    return { ok: false, error: 'At most one option may set role: "current".' }
  }

  return { ok: true, value: orderDecisionOptions(parsed) }
}

/** Keeps the `current` option first while preserving the relative order of the rest. */
export function orderDecisionOptions<T extends { role?: 'current' }>(options: readonly T[]): T[] {
  const currentIndex = options.findIndex((o) => o.role === 'current')
  if (currentIndex <= 0) return [...options]
  return [
    options[currentIndex]!,
    ...options.slice(0, currentIndex),
    ...options.slice(currentIndex + 1),
  ]
}

/**
 * Short option letter badge (`A`..`D`) for non-current options, or `null` for `role: "current"`.
 * Uses a single ASCII letter id directly when given, otherwise assigns sequentially.
 */
export function decisionOptionLetter(
  option: Pick<DecisionOption, 'id' | 'role'>,
  options: readonly Pick<DecisionOption, 'id' | 'role'>[],
): string | null {
  if (option.role === 'current') return null
  if (/^[A-Za-z]$/.test(option.id)) return option.id.toUpperCase()
  let seq = 0
  for (const item of options) {
    if (item.role === 'current') continue
    if (item.id === option.id) return LETTERS[seq] ?? String(seq + 1)
    seq++
  }
  return null
}

/** Formats an option's title with its letter prefix unless it already carries one. */
export function decisionOptionHeading(
  option: Pick<DecisionOption, 'id' | 'label' | 'role'>,
  options: readonly Pick<DecisionOption, 'id' | 'label' | 'role'>[],
): string {
  const letter = decisionOptionLetter(option, options)
  if (!letter) return option.label
  const prefix = new RegExp(`^${letter}(?:\\s*[·.:\\-–—]|\\s+)`, 'i')
  return prefix.test(option.label) ? option.label : `${letter} · ${option.label}`
}

/** Builds a clean Markdown fallback for older clients and phones. */
export function buildDecisionFallbackMarkdown(
  title: string,
  context: string,
  options: readonly DecisionOption[],
  answer?: DecisionAnswer | null,
): string {
  const lines: string[] = [`### ${title}`, '', context.trim(), '']
  options.forEach((option, index) => {
    const heading = decisionOptionHeading(option, options)
    const tags: string[] = []
    if (option.role === 'current') tags.push('Current')
    if (option.recommended) tags.push('Recommended')
    const tagText = tags.length > 0 ? ` (${tags.join(', ')})` : ''
    lines.push(`${index + 1}. **${heading}**${tagText} — ${option.summary}`)
    lines.push(`   - If picked: ${option.then}`)
  })
  if (answer) {
    lines.push('')
    if (answer.kind === 'pick') {
      const picked = options.find((o) => o.id === answer.optionId)
      const label = picked
        ? decisionOptionHeading(picked, options)
        : (answer.optionLabel ?? answer.optionId ?? '')
      lines.push(`**Picked:** ${label}`)
    } else if (answer.kind === 'revise') {
      lines.push('**Asked for another version**')
    } else {
      lines.push('**None picked**')
    }
    if (answer.note) lines.push(`> ${answer.note}`)
  }
  return lines.join('\n')
}

/** Formats the follow-up message Kettu sends to the session once an answer commits. */
export function formatDecisionResumePrompt(
  entry: {
    id: string
    version: number
    title: string
    options: readonly DecisionOption[]
  },
  answer: DecisionAnswer,
): string {
  const noteLine = answer.note?.trim() ? `\nUser note: ${answer.note.trim()}` : ''
  if (answer.kind === 'pick') {
    const picked = entry.options.find((o) => o.id === answer.optionId)
    const heading = picked
      ? decisionOptionHeading(picked, entry.options)
      : (answer.optionLabel ?? answer.optionId ?? '')
    const thenLine = picked ? `\nNext step: ${picked.then}` : ''
    return (
      `Decision "${entry.title}" (${entry.id}, v${entry.version}): the user picked ` +
      `option "${answer.optionId}" (${heading}).${thenLine}${noteLine}\n` +
      'Carry on with the chosen option.'
    )
  }
  if (answer.kind === 'revise') {
    return (
      `Decision "${entry.title}" (${entry.id}, v${entry.version}): the user asked for another version.${noteLine}\n` +
      `Revise the options based on their feedback and call request_decision with id "${entry.id}" to post v${entry.version + 1}.`
    )
  }
  return (
    `Decision "${entry.title}" (${entry.id}, v${entry.version}): the user picked none of the options.${noteLine}\n` +
    'Do not apply any of those options; clarify or propose a different direction.'
  )
}

/** Formats the undo message sent if the user undoes after the 1.2 s grace window. */
export function formatDecisionUndoPrompt(entry: { id: string; title: string }): string {
  return (
    `Hold on: the user undid the last choice on "${entry.title}" (${entry.id}). ` +
    'Pause before applying that choice and wait for their updated answer.'
  )
}

/** Returns every session blob SHA-256 referenced by a decision entry and its earlier versions. */
export function collectDecisionBlobHashes(entry: {
  options: readonly DecisionOption[]
  history?: readonly DecisionSnapshot[]
}): string[] {
  const hashes = new Set<string>()
  const scan = (options: readonly DecisionOption[]): void => {
    for (const option of options) {
      const p = option.preview
      if (p.blob && BLOB_HASH.test(p.blob)) hashes.add(p.blob)
      if (p.htmlBlob && BLOB_HASH.test(p.htmlBlob)) hashes.add(p.htmlBlob)
      if (p.pngBlob && BLOB_HASH.test(p.pngBlob)) hashes.add(p.pngBlob)
    }
  }
  scan(entry.options)
  for (const snap of entry.history ?? []) scan(snap.options)
  return [...hashes]
}

// Runtime guards used when loading persisted or remote thread entries.

export function isDecisionOptionPreview(value: unknown): value is DecisionOptionPreview {
  if (!isPlainObject(value)) return false
  const kind = value.kind
  if (kind !== 'artifact' && kind !== 'image' && kind !== 'html') return false
  if (value.width !== undefined && !isPositiveInt(value.width)) return false
  if (value.height !== undefined && !isPositiveInt(value.height)) return false
  if (
    value.pngBlob !== undefined &&
    value.pngBlob !== null &&
    (typeof value.pngBlob !== 'string' || !BLOB_HASH.test(value.pngBlob))
  ) {
    return false
  }
  if (kind === 'artifact') {
    return (
      typeof value.artifactId === 'string' &&
      value.artifactId !== '' &&
      isPositiveInt(value.artifactVersion) &&
      typeof value.frame === 'string' &&
      value.frame !== ''
    )
  }
  if (kind === 'image') {
    return (
      typeof value.blob === 'string' &&
      BLOB_HASH.test(value.blob) &&
      typeof value.mimeType === 'string' &&
      value.mimeType !== ''
    )
  }
  return typeof value.htmlBlob === 'string' && BLOB_HASH.test(value.htmlBlob)
}

export function isDecisionOption(value: unknown): value is DecisionOption {
  if (!isPlainObject(value)) return false
  return (
    typeof value.id === 'string' &&
    value.id !== '' &&
    typeof value.label === 'string' &&
    typeof value.summary === 'string' &&
    typeof value.then === 'string' &&
    (value.recommended === undefined || value.recommended === true) &&
    (value.role === undefined || value.role === 'current') &&
    isDecisionOptionPreview(value.preview)
  )
}

export function isDecisionAnswer(value: unknown): value is DecisionAnswer {
  if (!isPlainObject(value)) return false
  if (value.kind !== 'pick' && value.kind !== 'revise' && value.kind !== 'none') return false
  if (value.optionId !== undefined && typeof value.optionId !== 'string') return false
  if (value.optionLabel !== undefined && typeof value.optionLabel !== 'string') return false
  if (value.note !== undefined && typeof value.note !== 'string') return false
  if (typeof value.answeredAt !== 'number' || !Number.isFinite(value.answeredAt)) return false
  if (value.pendingDispatch !== undefined && typeof value.pendingDispatch !== 'boolean') {
    return false
  }
  if (value.device !== undefined) {
    if (
      !isPlainObject(value.device) ||
      typeof value.device.id !== 'string' ||
      typeof value.device.name !== 'string'
    ) {
      return false
    }
  }
  return true
}

export function isDecisionSnapshot(value: unknown): value is DecisionSnapshot {
  if (!isPlainObject(value)) return false
  return (
    isPositiveInt(value.version) &&
    typeof value.title === 'string' &&
    typeof value.context === 'string' &&
    Array.isArray(value.options) &&
    value.options.every(isDecisionOption) &&
    (value.compare === 'swipe' || value.compare === 'side' || value.compare === 'flip') &&
    (value.status === 'waiting' ||
      value.status === 'answered' ||
      value.status === 'withdrawn' ||
      value.status === 'expired') &&
    (value.answer === null || isDecisionAnswer(value.answer)) &&
    typeof value.fallbackMarkdown === 'string' &&
    typeof value.at === 'number'
  )
}

export const MAX_DECISION_SELECTIONS = 100

export interface DecisionSelectionEntry {
  version: number
  optionId: string
}

/** Returns the recommended option id, or null when no option is marked recommended. */
export function defaultDecisionOptionId(
  options: readonly Pick<DecisionOption, 'id' | 'recommended'>[],
): string | null {
  return options.find((o) => o.recommended)?.id ?? null
}

/** Collision-free key scoping a decision selection to its session and entry id. */
export function decisionSelectionKey(sessionId: string, entryId: string): string {
  return JSON.stringify([sessionId, entryId])
}

/**
 * Resolves the active option id for a decision version: preserves an explicit user selection for
 * the same version when that option still exists, and falls back to the recommended option only
 * when no valid selection has been made yet.
 */
export function resolveDecisionSelectedId(
  stored: DecisionSelectionEntry | undefined,
  version: number,
  options: readonly Pick<DecisionOption, 'id' | 'recommended'>[],
): string | null {
  if (stored && stored.version === version && options.some((o) => o.id === stored.optionId)) {
    return stored.optionId
  }
  return defaultDecisionOptionId(options)
}

/** Records the user's selected option for a decision version with bounded LRU eviction. */
export function recordDecisionSelection(
  selections: Readonly<Record<string, DecisionSelectionEntry>>,
  sessionId: string,
  entryId: string,
  version: number,
  optionId: string,
  limit = MAX_DECISION_SELECTIONS,
): Record<string, DecisionSelectionEntry> {
  const key = decisionSelectionKey(sessionId, entryId)
  const existing = selections[key]
  if (existing && existing.version === version && existing.optionId === optionId) {
    return selections as Record<string, DecisionSelectionEntry>
  }
  const next: Record<string, DecisionSelectionEntry> = {}
  for (const existingKey of Object.keys(selections)) {
    if (existingKey !== key) next[existingKey] = selections[existingKey]!
  }
  next[key] = { version, optionId }
  const keys = Object.keys(next)
  if (keys.length > limit) {
    for (let i = 0; i < keys.length - limit; i++) {
      delete next[keys[i]!]
    }
  }
  return next
}

/** Removes any stored selection for a decision entry. */
export function clearDecisionSelection(
  selections: Readonly<Record<string, DecisionSelectionEntry>>,
  sessionId: string,
  entryId: string,
): Record<string, DecisionSelectionEntry> {
  const key = decisionSelectionKey(sessionId, entryId)
  if (!(key in selections)) return selections as Record<string, DecisionSelectionEntry>
  const next = { ...selections }
  delete next[key]
  return next
}
