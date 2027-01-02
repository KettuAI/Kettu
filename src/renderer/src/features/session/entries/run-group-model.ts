import {
  isDiffContentItem,
  isMemoryStep,
  toolContentItems,
  type AnyToolContent,
  type ThreadEntry,
} from '@shared/thread'
import { toolTime } from '../tool-times'
import { thoughtTitle, toolStep, type RunStep } from './helpers'
import { drawnTiles, trailingPictures, type DrawnTile, type RowPicture } from './row-pictures'
import { stepFacts, type StepFacts } from './tool-call-model'

const EMPTY_DIFFS: readonly AnyToolContent[] = []
const EMPTY_PICTURES: readonly RowPicture[] = []
const EMPTY_TILES: readonly DrawnTile[] = []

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
  /** The places of the pictures its tools make, below its steps. */
  drawn: readonly DrawnTile[]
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

export function sameTiles(a: readonly DrawnTile[], b: readonly DrawnTile[]): boolean {
  if (a === b) return true
  return (
    a.length === b.length &&
    a.every((tile, i) => {
      const other = b[i]!
      return (
        tile.key === other.key &&
        tile.state === other.state &&
        tile.prompt === other.prompt &&
        tile.reason === other.reason &&
        tile.ratio === other.ratio &&
        tile.server === other.server &&
        samePictures(
          tile.picture ? [tile.picture] : EMPTY_PICTURES,
          other.picture ? [other.picture] : EMPTY_PICTURES,
        )
      )
    })
  )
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
      a.drawn === b.drawn &&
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
    !sameTiles(a.drawn, b.drawn)
  ) {
    return false
  }
  for (let i = 0; i < a.items.length; i++) {
    const ia = a.items[i]!
    const ib = b.items[i]!
    if (ia === ib) continue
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

function runStep(entry: ThreadEntry): RunStep | null {
  if (entry.kind === 'thought') {
    return { kind: 'thought', durationMs: entry.durationMs, streaming: entry.streaming }
  }
  if (entry.kind === 'tool') return toolStep(entry)
  return entry.kind === 'memory' && isMemoryStep(entry) ? { kind: 'memory' } : null
}

// Worked out once per entry, since one that changes is a new object, and gone with it.
const itemOfEntry = new WeakMap<
  ThreadEntry,
  { startedAt?: number; durationMs?: number; item: RunItemSnapshot }
>()

/** A step as its run shows it. */
function runItem(sessionId: string, entry: ThreadEntry): RunItemSnapshot {
  // A call's time is the one thing its entry does not say.
  const time: ReturnType<typeof toolTime> =
    entry.kind === 'tool' ? toolTime(sessionId, entry.id) : {}
  const known = itemOfEntry.get(entry)
  const timed = known?.startedAt === time.startedAt && known?.durationMs === time.durationMs
  if (known && timed) return known.item
  const item: RunItemSnapshot = {
    id: entry.id,
    kind: entry.kind,
    facts: stepFacts(sessionId, entry),
    step: runStep(entry),
  }
  itemOfEntry.set(entry, { ...time, item })
  return item
}

function goesOn({ step }: RunItemSnapshot): boolean {
  if (step?.kind === 'thought') return step.streaming === true
  return step?.kind === 'tool' && (step.status === 'pending' || step.status === 'in_progress')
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
  const items = shown.map((entry) => runItem(sessionId, entry))

  const pictures = trailingPictures(shown, projectPath)
  const tiles = drawnTiles(shown, projectPath)
  const drawn = tiles.length > 0 ? tiles : EMPTY_TILES

  if (shown.length <= 1) {
    return {
      items,
      diffs: EMPTY_DIFFS,
      pictures: pictures.length > 0 ? pictures : EMPTY_PICTURES,
      drawn,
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
  if (latest || items.some(goesOn)) {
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
    drawn,
    lastThoughtTitle,
  }
}

/** A run that goes on: the call its line names and how many steps are done. */
export interface RunProgress {
  entryId: string
  /** False between two calls, when the line keeps the one that ended last. */
  running: boolean
  done: number
}

/** When a call that ended did so, as far as this window saw it. */
function endedAt({ facts }: RunItemSnapshot): number | undefined {
  return facts?.startedAt !== undefined && facts.duration !== undefined
    ? facts.startedAt + facts.duration
    : undefined
}

/**
 * The call a run's line names while the run goes on: the running one that started last, or, in the
 * `latest` run of a running turn, the one that ended last until the next starts. Null once the run
 * is over, and while it holds no call.
 */
export function runProgress(
  items: readonly RunItemSnapshot[],
  latest: boolean,
): RunProgress | null {
  // Thread order decides between two whose times are not both known.
  const later = (a: number | undefined, b: number | undefined): boolean =>
    a === undefined || b === undefined || b >= a
  let current: RunItemSnapshot | null = null
  let begun = false
  let ended: RunItemSnapshot | null = null
  let done = 0
  for (const item of items) {
    const { step } = item
    if (step?.kind === 'memory') done++
    if (step?.kind !== 'tool') continue
    if (step.status === 'pending' || step.status === 'in_progress') {
      // A call still being written or waiting its turn comes after one that does its work.
      const begins = step.status === 'in_progress'
      if (
        !current ||
        (begins === begun ? later(current.facts?.startedAt, item.facts?.startedAt) : begins)
      ) {
        current = item
        begun = begins
      }
      continue
    }
    if (step.status === 'completed') done++
    if (!ended || later(endedAt(ended), endedAt(item))) ended = item
  }
  const named = current ?? (latest ? ended : null)
  return named && { entryId: named.id, running: current !== null, done }
}

/** What a run's snapshot is read from. */
export interface RunSource {
  sessionId: string
  projectPath: string
  latest: boolean
  entryIds: readonly string[]
  byId: Readonly<Record<string, ThreadEntry>> | undefined
}

/**
 * The newest snapshot of a run on screen, which alone keeps it. Its source tells an update that
 * leaves the run as it was; without one the snapshot is built again and compared.
 */
export interface RunSelection {
  snapshot: RunSnapshot
  source: (RunSource & { entries: readonly (ThreadEntry | undefined)[] }) | null
}

/** The snapshot of a run as it is `now`: the one before where nothing it shows has changed. */
export function selectRunSnapshot(now: RunSource, prev?: RunSelection): RunSelection {
  const { sessionId, projectPath, latest, entryIds, byId } = now
  const source = prev?.source
  if (
    source &&
    source.sessionId === sessionId &&
    source.projectPath === projectPath &&
    source.latest === latest &&
    sameStrings(source.entryIds, entryIds)
  ) {
    if (source.byId === byId) return prev
    const { entries } = source
    if (entryIds.every((id, i) => entries[i] === byId?.[id])) {
      return { snapshot: prev.snapshot, source: { ...now, entries } }
    }
  }

  const entries = entryIds.map((id) => byId?.[id])
  const built = buildRunSnapshot(sessionId, entries, latest, projectPath)
  return {
    snapshot: prev ? keepSame(prev.snapshot, built) : built,
    source: { ...now, entries },
  }
}

function keepSame(prev: RunSnapshot, next: RunSnapshot): RunSnapshot {
  if (sameRunSnapshot(prev, next)) return prev
  return {
    items: next.items,
    diffs: sameDiffs(prev.diffs, next.diffs) ? prev.diffs : next.diffs,
    pictures: samePictures(prev.pictures, next.pictures) ? prev.pictures : next.pictures,
    drawn: sameTiles(prev.drawn, next.drawn) ? prev.drawn : next.drawn,
    lastThoughtTitle: next.lastThoughtTitle,
  }
}
