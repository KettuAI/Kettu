import {
  isDiffContentItem,
  isMemoryStep,
  toolContentItems,
  type AnyToolContent,
  type ThreadEntry,
} from '@shared/thread'
import { thoughtTitle, toolStep, type RunStep } from './helpers'
import { splitStepPictures, type RowPicture } from './row-pictures'
import { stepFacts, type StepFacts } from './tool-call-model'

const EMPTY_DIFFS: readonly AnyToolContent[] = []
const EMPTY_PICTURES: readonly RowPicture[] = []

/** Minimal projection of one entry needed by `RunGroup`'s header and child fact props. */
export interface RunItemSnapshot {
  id: string
  kind: ThreadEntry['kind']
  facts: StepFacts | null
  step: RunStep | null
}

/**
 * Projection of a `RunGroup`'s store state containing only fields that affect the collapsed header
 * and step stub props. Streaming text/output deltas that leave these fields unchanged keep the
 * previous snapshot reference so `RunGroup` skips re-rendering entirely.
 */
export interface RunSnapshot {
  items: readonly RunItemSnapshot[]
  diffs: readonly AnyToolContent[]
  pictures: readonly RowPicture[]
  generatedPictures: readonly RowPicture[]
  lastThoughtTitle: string | null
}

export function sameDiffs(a: readonly AnyToolContent[], b: readonly AnyToolContent[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function samePictures(a: readonly RowPicture[], b: readonly RowPicture[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const pa = a[i]!
    const pb = b[i]!
    if (pa.kind !== pb.kind || pa.key !== pb.key || pa.entryId !== pb.entryId) return false
    if (pa.kind === 'ref' && pb.kind === 'ref') {
      if (pa.index !== pb.index || pa.image !== pb.image) return false
    } else if (pa.kind === 'file' && pb.kind === 'file') {
      if (pa.path !== pb.path) return false
    }
  }
  return true
}

function sameStepFacts(a: StepFacts | null, b: StepFacts | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.glyph === b.glyph &&
    a.status === b.status &&
    a.startedAt === b.startedAt &&
    a.duration === b.duration &&
    a.time === b.time
  )
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameRunStep(a: RunStep | null, b: RunStep | null): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'memory') return true
  if (a.kind === 'thought' && b.kind === 'thought') {
    return a.durationMs === b.durationMs && a.streaming === b.streaming
  }
  if (a.kind === 'tool' && b.kind === 'tool') {
    return (
      a.toolKind === b.toolKind &&
      a.status === b.status &&
      a.description === b.description &&
      a.label === b.label &&
      sameStrings(a.paths, b.paths) &&
      sameDiffs(a.diffs ?? EMPTY_DIFFS, b.diffs ?? EMPTY_DIFFS)
    )
  }
  return false
}

export function sameRunSnapshot(a: RunSnapshot, b: RunSnapshot): boolean {
  if (a === b) return true
  if (
    a.lastThoughtTitle !== b.lastThoughtTitle ||
    a.items.length !== b.items.length ||
    !sameDiffs(a.diffs, b.diffs) ||
    !samePictures(a.pictures, b.pictures) ||
    !samePictures(a.generatedPictures, b.generatedPictures)
  ) {
    return false
  }
  for (let i = 0; i < a.items.length; i++) {
    const ia = a.items[i]!
    const ib = b.items[i]!
    if (
      ia.id !== ib.id ||
      ia.kind !== ib.kind ||
      !sameStepFacts(ia.facts, ib.facts) ||
      !sameRunStep(ia.step, ib.step)
    ) {
      return false
    }
  }
  return true
}

export function buildRunSnapshot(
  sessionId: string,
  entries: readonly (ThreadEntry | undefined)[],
  latest: boolean,
  projectPath?: string | null,
): RunSnapshot {
  const shown: ThreadEntry[] = []
  for (const entry of entries) {
    if (entry !== undefined) shown.push(entry)
  }
  const items: RunItemSnapshot[] = []
  let running = false
  for (const entry of shown) {
    const facts = stepFacts(sessionId, entry)
    let step: RunStep | null = null
    if (entry.kind === 'thought') {
      step = { kind: 'thought', durationMs: entry.durationMs, streaming: entry.streaming }
      if (entry.streaming) running = true
    } else if (entry.kind === 'tool') {
      step = toolStep(entry)
      if (entry.status === 'pending' || entry.status === 'in_progress') running = true
    } else if (entry.kind === 'memory' && isMemoryStep(entry)) {
      step = { kind: 'memory' }
    }
    items.push({ id: entry.id, kind: entry.kind, facts, step })
  }

  const { pictures, generated } = splitStepPictures(shown, projectPath)
  const generatedPictures = generated.length > 0 ? generated : EMPTY_PICTURES

  if (shown.length <= 1) {
    return {
      items,
      diffs: EMPTY_DIFFS,
      pictures: pictures.length > 0 ? pictures : EMPTY_PICTURES,
      generatedPictures,
      lastThoughtTitle: null,
    }
  }

  const diffs: AnyToolContent[] = []
  for (const entry of shown) {
    if (entry.kind !== 'tool') continue
    for (const item of toolContentItems(entry)) {
      if (isDiffContentItem(item)) diffs.push(item)
    }
  }
  let lastThoughtTitle: string | null = null
  if (running || latest) {
    for (let i = shown.length - 1; i >= 0; i--) {
      const entry = shown[i]!
      if (entry.kind !== 'thought') continue
      lastThoughtTitle = thoughtTitle(entry.markdown)
      break
    }
  }
  return {
    items,
    diffs: diffs.length > 0 ? diffs : EMPTY_DIFFS,
    pictures: pictures.length > 0 ? pictures : EMPTY_PICTURES,
    generatedPictures,
    lastThoughtTitle,
  }
}
