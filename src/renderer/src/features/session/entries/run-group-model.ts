import {
  isDiffContentItem,
  isMemoryStep,
  toolContentItems,
  type AnyToolContent,
  type ThreadEntry,
} from '@shared/thread'
import { countCache } from '@renderer/lib/cache-sizes'
import { onMediaCacheInvalidate } from '../media/grants'
import { thoughtTitle, toolStep, type RunStep } from './helpers'
import { drawnTiles, trailingPictures, type DrawnTile, type RowPicture } from './row-pictures'
import { stepFacts, type StepFacts } from './tool-call-model'

const EMPTY_DIFFS: readonly AnyToolContent[] = []
const EMPTY_PICTURES: readonly RowPicture[] = []
const EMPTY_TILES: readonly DrawnTile[] = []
const MAX_RUN_SNAPSHOT_CACHE = 400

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
      if (step.status === 'pending' || step.status === 'in_progress') running = true
    } else if (entry.kind === 'memory' && isMemoryStep(entry)) {
      step = { kind: 'memory' }
    }
    items.push({ id: entry.id, kind: entry.kind, facts, step })
  }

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

export interface CachedRunSelection {
  key: string
  sessionId: string
  projectPath: string
  latest: boolean
  entryIds: readonly string[]
  byId: Readonly<Record<string, ThreadEntry>> | undefined
  rawEntries: (ThreadEntry | undefined)[]
  snapshot: RunSnapshot
}

const runSnapshotCache = new Map<string, CachedRunSelection>()
countCache('runs', () => runSnapshotCache.size)

onMediaCacheInvalidate((event) => {
  if (event.kind === 'all' && event.cleared) {
    runSnapshotCache.clear()
    return
  }
  if (event.kind === 'session' && event.forgotten) {
    for (const [key, entry] of runSnapshotCache) {
      if (entry.sessionId === event.sessionId) runSnapshotCache.delete(key)
    }
  }
})

export function runSnapshotCacheKey(
  sessionId: string,
  projectPath: string,
  latest: boolean,
  entryIds: readonly string[],
): string {
  const len = entryIds.length
  const first = len > 0 ? entryIds[0]! : ''
  const mid = len > 2 ? entryIds[len >> 1]! : ''
  const last = len > 1 ? entryIds[len - 1]! : ''
  return `${sessionId}\0${projectPath}\0${latest ? '1' : '0'}\0${len}\0${first}\0${mid}\0${last}`
}

function readCachedRunSelection(key: string): CachedRunSelection | undefined {
  const hit = runSnapshotCache.get(key)
  if (!hit) return undefined
  runSnapshotCache.delete(key)
  runSnapshotCache.set(key, hit)
  return hit
}

function writeCachedRunSelection(selection: CachedRunSelection): void {
  runSnapshotCache.delete(selection.key)
  runSnapshotCache.set(selection.key, selection)
  while (runSnapshotCache.size > MAX_RUN_SNAPSHOT_CACHE) {
    const oldest = runSnapshotCache.keys().next().value
    if (oldest === undefined) break
    runSnapshotCache.delete(oldest)
  }
}

/**
 * Selects or rebuilds a `RunSnapshot` backed by a bounded cross-mount LRU cache, with an O(1)
 * `byId` reference fast path when remounting an unchanged session thread.
 */
export function selectCachedRunSnapshot(params: {
  key: string
  sessionId: string
  projectPath: string
  entryIds: readonly string[]
  latest: boolean
  byId: Readonly<Record<string, ThreadEntry>> | undefined
  localPrev?: CachedRunSelection
}): CachedRunSelection {
  const { key, sessionId, projectPath, entryIds, latest, byId, localPrev } = params
  const exact = localPrev?.key === key ? localPrev : readCachedRunSelection(key)
  const exactMatchesIds =
    exact !== undefined &&
    exact.sessionId === sessionId &&
    exact.projectPath === projectPath &&
    exact.latest === latest &&
    sameStrings(exact.entryIds, entryIds)
  if (exactMatchesIds) {
    if (exact.byId === byId) return exact
    let unchanged = true
    for (let i = 0; i < entryIds.length; i++) {
      const id = entryIds[i]!
      if (exact.rawEntries[i] !== byId?.[id]) {
        unchanged = false
        break
      }
    }
    if (unchanged) {
      const refreshed: CachedRunSelection = { ...exact, entryIds, byId }
      if (byId) writeCachedRunSelection(refreshed)
      return refreshed
    }
  }

  const rawEntries = entryIds.map((id) => byId?.[id])
  const candidate = buildRunSnapshot(sessionId, rawEntries, latest, projectPath)
  const prevSnapshot = (exactMatchesIds ? exact.snapshot : undefined) ?? localPrev?.snapshot
  if (prevSnapshot && sameRunSnapshot(prevSnapshot, candidate)) {
    const kept: CachedRunSelection = {
      key,
      sessionId,
      projectPath,
      latest,
      entryIds,
      byId,
      rawEntries,
      snapshot: prevSnapshot,
    }
    if (byId) writeCachedRunSelection(kept)
    return kept
  }

  const snapshot: RunSnapshot = prevSnapshot
    ? {
        items: candidate.items,
        diffs: sameDiffs(prevSnapshot.diffs, candidate.diffs)
          ? prevSnapshot.diffs
          : candidate.diffs,
        pictures: samePictures(prevSnapshot.pictures, candidate.pictures)
          ? prevSnapshot.pictures
          : candidate.pictures,
        drawn: sameTiles(prevSnapshot.drawn, candidate.drawn)
          ? prevSnapshot.drawn
          : candidate.drawn,
        lastThoughtTitle: candidate.lastThoughtTitle,
      }
    : candidate
  const next: CachedRunSelection = {
    key,
    sessionId,
    projectPath,
    latest,
    entryIds,
    byId,
    rawEntries,
    snapshot,
  }
  if (byId) writeCachedRunSelection(next)
  return next
}
