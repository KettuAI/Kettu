// Pure helpers for inferring which comment thread an agent is working on (without guessing) and
// for gathering nearby pins on a surface. Shared between host, renderer, and presence views.

import type { CommentAnchor, CommentThread } from './artifact-comments'
import type { ArtifactFocus, ArtifactWriting } from './artifacts'
import { DOCUMENT_ENTRY } from './artifact-document-anchors'
import { parseRange } from './artifact-sheet'

/** Optional extra context the host has from the artifact's latest version to match writes accurately. */
export interface WriteMatchContext {
  /** Canvas frame id -> HTML file path, when the artifact is a canvas document. */
  frameFiles?: ReadonlyMap<string, string>
  /** Workbook sheet name (lowercase) -> 1-based page number, when the artifact is a sheet. */
  sheetNumbers?: ReadonlyMap<string, number>
  /** Section slug -> [from, to) character range in document.md, when the artifact is a document. */
  sectionRanges?: ReadonlyMap<string, { from: number; to: number }>
}

function rangesOverlap(a: string, b: string): boolean {
  const ra = parseRange(a)
  const rb = parseRange(b)
  if (!ra || !rb) return false
  return ra.r1 <= rb.r2 && rb.r1 <= ra.r2 && ra.c1 <= rb.c2 && rb.c1 <= ra.c2
}

function textMatches(haystack: string | null | undefined, needle: string): boolean {
  if (!haystack) return false
  const clean = needle.trim().toLowerCase()
  if (clean.length < 3) return false
  return haystack.toLowerCase().includes(clean)
}

function anchorMatchesWrite(
  anchor: CommentAnchor,
  writing: ArtifactWriting | null,
  focus: ArtifactFocus | null,
  ctx?: WriteMatchContext,
): 'exact' | 'place' | null {
  const place = writing?.place ?? null
  const writePath = writing?.path ?? focus?.path ?? null

  if (place?.kind === 'frame') {
    const frameFile = ctx?.frameFiles?.get(place.id)
    const sameFrame = frameFile
      ? anchor.path === frameFile
      : writePath !== null && anchor.path === writePath
    if (!sameFrame) return null
    if (
      (focus?.offset !== null && focus?.offset !== undefined && anchor.offset === focus.offset) ||
      textMatches(writing?.replacing, anchor.text) ||
      textMatches(writing?.text, anchor.text)
    ) {
      return 'exact'
    }
    return 'place'
  }

  if (place?.kind === 'node') {
    if (!anchor.nodes) return null
    if (anchor.nodes.page === place.page && anchor.nodes.ids.includes(place.id)) {
      return 'exact'
    }
    return null
  }

  if (place?.kind === 'page') {
    if (anchor.nodes?.page === place.id) return 'place'
    return null
  }

  if (place?.kind === 'slide') {
    if (anchor.page?.number !== place.number) return null
    if (textMatches(writing?.replacing, anchor.text) || textMatches(writing?.text, anchor.text)) {
      return 'exact'
    }
    return 'place'
  }

  if (place?.kind === 'range') {
    if (anchor.tag !== 'cells') return null
    const targetSheet = ctx?.sheetNumbers?.get(place.sheet.toLowerCase())
    const sameSheet =
      targetSheet !== undefined
        ? anchor.page?.number === targetSheet
        : anchor.page?.name?.toLowerCase() === place.sheet.toLowerCase()
    if (!sameSheet) return null
    return rangesOverlap(anchor.text, place.range) ? 'exact' : null
  }

  if (place?.kind === 'section') {
    if (anchor.path !== DOCUMENT_ENTRY) return null
    if (
      textMatches(writing?.replacing, anchor.quote ?? anchor.text) ||
      textMatches(writing?.text, anchor.quote ?? anchor.text)
    ) {
      return 'exact'
    }
    const range = ctx?.sectionRanges?.get(place.slug)
    if (
      range &&
      anchor.offset !== null &&
      anchor.offset >= range.from &&
      anchor.offset < range.to
    ) {
      return 'place'
    }
    return null
  }

  if (place?.kind === 'file') {
    if (anchor.path !== place.path) return null
    if (
      (focus?.offset !== null && focus?.offset !== undefined && anchor.offset === focus.offset) ||
      textMatches(writing?.replacing, anchor.text) ||
      textMatches(writing?.text, anchor.text)
    ) {
      return 'exact'
    }
    return 'place'
  }

  if (focus) {
    if (focus.page && ctx?.frameFiles) {
      const file = ctx.frameFiles.get(focus.page)
      if (file && anchor.path === file) return 'place'
    }
    if (focus.path && anchor.path === focus.path) {
      if (focus.offset !== null && anchor.offset === focus.offset) return 'exact'
      return 'place'
    }
  }

  return null
}

/**
 * Infers which single thread from `candidates` (remaining queued threads in the active batch) an
 * agent is currently working on, strictly from:
 * 1. An explicit thread reply (`repliedThreadId`, when still in `candidates`), OR
 * 2. Where the agent is currently writing (`writing` / `focus`).
 *
 * Never guesses: if 0 or more than 1 candidate matches equally, returns `null` so the UI shows
 * only the batch count.
 */
export function inferActiveCommentThread(input: {
  candidates: readonly CommentThread[]
  repliedThreadId: string | null
  writing: ArtifactWriting | null
  focus: ArtifactFocus | null
  context?: WriteMatchContext
}): string | null {
  const { candidates, repliedThreadId, writing, focus, context } = input
  if (candidates.length === 0) return null

  if (repliedThreadId !== null && candidates.some((thread) => thread.id === repliedThreadId)) {
    return repliedThreadId
  }

  if (!writing && !focus) return null

  const exact: string[] = []
  const byPlace: string[] = []
  for (const thread of candidates) {
    if (thread.anchor.missing) continue
    const hit = anchorMatchesWrite(thread.anchor, writing, focus, context)
    if (hit === 'exact') exact.push(thread.id)
    else if (hit === 'place') byPlace.push(thread.id)
  }

  if (exact.length === 1) return exact[0]!
  if (exact.length > 1) return null
  if (byPlace.length === 1) return byPlace[0]!
  return null
}

/** One placed pin in screen/overlay pixels for proximity gathering. */
export interface PlacedPin<T = unknown> {
  id: string
  x: number
  y: number
  /** Active or dragged pins are never gathered into a cluster. */
  pinned?: boolean
  data: T
}

export type GatheredPin<T = unknown> =
  | { kind: 'single'; pin: PlacedPin<T> }
  | {
      kind: 'group'
      id: string
      x: number
      y: number
      pins: PlacedPin<T>[]
    }

/**
 * Gathers touching pins (within `radiusPx` of each other in screen pixels) into cluster pins.
 * Active or dragged pins (`pinned: true`) always stay separate so open threads and drag targets
 * remain unobstructed.
 */
export function gatherPins<T>(pins: readonly PlacedPin<T>[], radiusPx = 19): GatheredPin<T>[] {
  const out: GatheredPin<T>[] = []
  const pool: PlacedPin<T>[] = []
  for (const pin of pins) {
    if (pin.pinned) out.push({ kind: 'single', pin })
    else pool.push(pin)
  }
  const used = new Set<number>()
  for (let i = 0; i < pool.length; i++) {
    if (used.has(i)) continue
    const a = pool[i]!
    const cluster: PlacedPin<T>[] = [a]
    used.add(i)
    for (let j = i + 1; j < pool.length; j++) {
      if (used.has(j)) continue
      const b = pool[j]!
      if (Math.hypot(a.x - b.x, a.y - b.y) < radiusPx) {
        used.add(j)
        cluster.push(b)
      }
    }
    if (cluster.length === 1) {
      out.push({ kind: 'single', pin: a })
    } else {
      const x = cluster.reduce((sum, p) => sum + p.x, 0) / cluster.length
      const y = cluster.reduce((sum, p) => sum + p.y, 0) / cluster.length
      out.push({
        kind: 'group',
        id: cluster.map((p) => p.id).join('+'),
        x,
        y,
        pins: cluster,
      })
    }
  }
  return out
}
