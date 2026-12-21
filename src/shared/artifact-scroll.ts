// In-memory LRU store and restoration policy for artifact viewer scroll positions across session
// and side-panel switches. Keyed by panel/session, artifact, version, and sub-page so switching
// sessions preserves reading progress without interfering with explicit version or anchor jumps.

/** Maximum scroll entries retained in memory before least-recently-used entries are evicted. */
export const DEFAULT_MAX_ARTIFACT_SCROLL_ENTRIES = 200

/** Upper bound for stored scroll coordinates in CSS pixels. */
export const MAX_ARTIFACT_SCROLL_PX = 10_000_000

/** Default pixel tolerance for considering a restored scroll offset settled. */
export const DEFAULT_SCROLL_TOLERANCE_PX = 1

export type ArtifactScrollOpenSource = 'created' | 'updated' | 'link' | 'list'

export interface ArtifactScrollTarget {
  /** Session or panel identifier (for example a session id, new-session panel, or main viewer). */
  panel: string
  /** Artifact identifier. */
  artifactId: string
  /** Positive integer artifact version currently shown. */
  version: number
  /** Optional sub-target within the artifact (HTML path, document entry, or opened frame id). */
  page?: string | null
}

export interface ArtifactScrollPosition {
  x: number
  y: number
}

export interface ArtifactScrollBounds {
  maxX: number
  maxY: number
}

interface StoredEntry {
  panel: string
  artifactId: string
  version: number
  page: string
  x: number
  y: number
}

function roundPx(value: number): number {
  const rounded = Math.round(value * 100) / 100
  return rounded === 0 ? 0 : rounded
}

function finiteNonNegative(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(value, MAX_ARTIFACT_SCROLL_PX)
}

/** Normalizes an optional sub-page identifier to a canonical string. */
export function normalizeArtifactScrollPage(page?: string | null): string {
  return typeof page === 'string' && page.length > 0 ? page : ''
}

/**
 * Builds a collision-free storage key for `target`, or returns null when `panel`, `artifactId`,
 * or `version` is invalid.
 */
export function artifactScrollKey(target: ArtifactScrollTarget): string | null {
  if (typeof target.panel !== 'string' || target.panel.length === 0) return null
  if (typeof target.artifactId !== 'string' || target.artifactId.length === 0) return null
  if (!Number.isSafeInteger(target.version) || target.version < 1) return null
  const page = normalizeArtifactScrollPage(target.page)
  return JSON.stringify([target.panel, target.artifactId, target.version, page])
}

/**
 * Validates and normalizes a scroll offset, clamping negatives to 0 and oversized offsets to
 * `MAX_ARTIFACT_SCROLL_PX`. Returns null for non-finite coordinates.
 */
export function sanitizeArtifactScrollPosition(
  position: Partial<ArtifactScrollPosition> | null | undefined,
): ArtifactScrollPosition | null {
  if (!position || typeof position !== 'object') return null
  const x = position.x ?? 0
  const y = position.y ?? 0
  if (typeof x !== 'number' || !Number.isFinite(x)) return null
  if (typeof y !== 'number' || !Number.isFinite(y)) return null
  return {
    x: roundPx(finiteNonNegative(x)),
    y: roundPx(finiteNonNegative(y)),
  }
}

/** Clamps a desired scroll position to the currently scrollable container bounds. */
export function clampArtifactScrollPosition(
  position: ArtifactScrollPosition,
  bounds: ArtifactScrollBounds,
): ArtifactScrollPosition {
  const maxX = finiteNonNegative(bounds.maxX)
  const maxY = finiteNonNegative(bounds.maxY)
  return {
    x: roundPx(Math.min(finiteNonNegative(position.x), maxX)),
    y: roundPx(Math.min(finiteNonNegative(position.y), maxY)),
  }
}

/** Whether `actual` reached `desired` within `tolerancePx` on both axes. */
export function isArtifactScrollRestoreSettled(
  desired: ArtifactScrollPosition,
  actual: ArtifactScrollPosition,
  tolerancePx = DEFAULT_SCROLL_TOLERANCE_PX,
): boolean {
  const tol = Number.isFinite(tolerancePx) && tolerancePx >= 0 ? tolerancePx : 0
  return Math.abs(desired.x - actual.x) <= tol && Math.abs(desired.y - actual.y) <= tol
}

/**
 * Decides whether a viewer mount or panel switch should restore a saved scroll offset instead of
 * yielding to explicit navigation (anchors, version/page switches, or open requests).
 */
export function shouldRestoreArtifactScroll(input: {
  saved: ArtifactScrollPosition | null
  hasExplicitNavigation: boolean
  hasHashAnchor?: boolean
  inPlaceVersionOrPageChange?: boolean
}): boolean {
  return (
    input.saved !== null &&
    !input.hasExplicitNavigation &&
    input.hasHashAnchor !== true &&
    input.inPlaceVersionOrPageChange !== true
  )
}

/**
 * Decides whether the host's coarse persisted landing (`useKeptPosition`) should be suppressed so
 * an exact in-memory scroll position restored on passive session return is not overwritten.
 */
export function shouldSuppressKeptLanding(input: {
  hasSavedScroll: boolean
  source: ArtifactScrollOpenSource | null
  hasRequestedPlace: boolean
  hasWalkChanges: boolean
}): boolean {
  return (
    input.hasSavedScroll &&
    input.source === null &&
    !input.hasRequestedPlace &&
    !input.hasWalkChanges
  )
}

/**
 * Bounded LRU store of artifact viewer scroll offsets, keyed by `(panel, artifactId, version,
 * page)` with explicit cleanup and panel handoff operations.
 */
export class ArtifactScrollStore {
  private readonly entries = new Map<string, StoredEntry>()
  readonly maxEntries: number

  constructor(maxEntries = DEFAULT_MAX_ARTIFACT_SCROLL_ENTRIES) {
    this.maxEntries =
      Number.isFinite(maxEntries) && maxEntries >= 1
        ? Math.floor(maxEntries)
        : DEFAULT_MAX_ARTIFACT_SCROLL_ENTRIES
  }

  get size(): number {
    return this.entries.size
  }

  /** Reads a saved scroll position without modifying LRU recency. */
  peek(target: ArtifactScrollTarget): ArtifactScrollPosition | null {
    const key = artifactScrollKey(target)
    if (!key) return null
    const entry = this.entries.get(key)
    return entry ? { x: entry.x, y: entry.y } : null
  }

  /** Whether a scroll position is stored for `target`. */
  has(target: ArtifactScrollTarget): boolean {
    const key = artifactScrollKey(target)
    return key !== null && this.entries.has(key)
  }

  /** Reads a saved scroll position and marks it most-recently-used. */
  get(target: ArtifactScrollTarget): ArtifactScrollPosition | null {
    const key = artifactScrollKey(target)
    if (!key) return null
    const entry = this.entries.get(key)
    if (!entry) return null
    this.entries.delete(key)
    this.entries.set(key, entry)
    return { x: entry.x, y: entry.y }
  }

  /** Saves a scroll position for `target`, evicting the oldest entries if over capacity. */
  set(target: ArtifactScrollTarget, position: Partial<ArtifactScrollPosition>): boolean {
    const key = artifactScrollKey(target)
    const sanitized = sanitizeArtifactScrollPosition(position)
    if (!key || !sanitized) return false
    const entry: StoredEntry = {
      panel: target.panel,
      artifactId: target.artifactId,
      version: target.version,
      page: normalizeArtifactScrollPage(target.page),
      x: sanitized.x,
      y: sanitized.y,
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.trim()
    return true
  }

  /** Removes the stored scroll position for an exact target. */
  delete(target: ArtifactScrollTarget): boolean {
    const key = artifactScrollKey(target)
    return key !== null && this.entries.delete(key)
  }

  /** Removes all stored scroll positions belonging to `artifactId`. */
  clearArtifact(artifactId: string): number {
    if (!artifactId) return 0
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (entry.artifactId === artifactId) {
        this.entries.delete(key)
        removed++
      }
    }
    return removed
  }

  /** Removes all stored scroll positions whose artifact id is in `ids`. */
  clearArtifacts(ids: ReadonlySet<string>): number {
    if (ids.size === 0) return 0
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (ids.has(entry.artifactId)) {
        this.entries.delete(key)
        removed++
      }
    }
    return removed
  }

  /** Removes all stored scroll positions belonging to `panel`. */
  clearPanel(panel: string): number {
    if (!panel) return 0
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (entry.panel === panel) {
        this.entries.delete(key)
        removed++
      }
    }
    return removed
  }

  /** Removes all stored scroll positions for a specific artifact tab closed in `panel`. */
  clearPanelArtifact(panel: string, artifactId: string): number {
    if (!panel || !artifactId) return 0
    let removed = 0
    for (const [key, entry] of this.entries) {
      if (entry.panel === panel && entry.artifactId === artifactId) {
        this.entries.delete(key)
        removed++
      }
    }
    return removed
  }

  /**
   * Moves all stored scroll positions from `fromPanel` to `toPanel` (for example when a
   * new-session draft panel hands off to the created session id).
   */
  migratePanel(fromPanel: string, toPanel: string): number {
    if (!fromPanel || !toPanel || fromPanel === toPanel) return 0
    const moving: Array<[string, StoredEntry]> = []
    for (const [key, entry] of this.entries) {
      if (entry.panel === fromPanel) moving.push([key, entry])
    }
    if (moving.length === 0) return 0
    for (const [oldKey, entry] of moving) {
      this.entries.delete(oldKey)
      const nextEntry: StoredEntry = { ...entry, panel: toPanel }
      const nextKey = artifactScrollKey(nextEntry)
      if (!nextKey) continue
      this.entries.delete(nextKey)
      this.entries.set(nextKey, nextEntry)
    }
    this.trim()
    return moving.length
  }

  /** Clears every stored scroll position. */
  clear(): void {
    this.entries.clear()
  }

  private trim(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}
