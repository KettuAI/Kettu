// Pure before-and-after comparison state transitions and predicates for the Artifact viewer.

/** Version pair eligible for before-and-after comparison on a web page or slide. */
export interface ArtifactCompareRange {
  before: number
  after: number
}

/**
 * Explicit before-and-after comparison state entered from the Compare toggle.
 * Null when viewing the latest version or inspecting an earlier version outside compare mode.
 */
export interface ArtifactCompareState {
  /** The "before" version requested via the Compare toggle. */
  before: number
  /** The head ("after") version that comparison was entered against. */
  after: number
  /** For slide decks, the 1-based slide number where comparison was entered; null for web pages. */
  slide: number | null
}

/** Slice of viewer state governing which version is shown and whether it is in compare mode. */
export interface ArtifactVersionView {
  /** Earlier version currently displayed, or null for the latest head version. */
  version: number | null
  /** Explicit compare session, non-null only while showing "before" via Compare mode. */
  compare: ArtifactCompareState | null
}

/** Whether two compare state snapshots represent the same active comparison. */
export function compareStatesEqual(
  a: ArtifactCompareState | null,
  b: ArtifactCompareState | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.before === b.before && a.after === b.after && a.slide === b.slide
}

/**
 * Applies a partial version/compare patch while preserving state invariants:
 * - Returning to latest (`version: null`) always clears compare mode.
 * - Changing `version` without an explicit `compare` value exits compare mode.
 * - An explicit `compare` value must match the active `version`.
 * - Keeping an equal compare value reuses the prior object reference.
 */
export function normalizeArtifactVersionPatch(
  current: ArtifactVersionView,
  patch: Partial<ArtifactVersionView>,
): ArtifactVersionView {
  const hasVersion = 'version' in patch
  const hasCompare = 'compare' in patch
  const version = hasVersion ? (patch.version ?? null) : current.version
  let compare = hasCompare ? (patch.compare ?? null) : hasVersion ? null : current.compare
  if (version === null || (compare !== null && compare.before !== version)) {
    compare = null
  }
  if (compareStatesEqual(current.compare, compare)) {
    compare = current.compare
  }
  return { version, compare }
}

/** Builds the viewer state patch for toggling the before/after Compare switch. */
export function toggleCompareMode(
  showBefore: boolean,
  range: ArtifactCompareRange,
  slide: number | null = null,
): ArtifactVersionView {
  if (!showBefore) return { version: null, compare: null }
  return {
    version: range.before,
    compare: { before: range.before, after: range.after, slide },
  }
}

/** Builds the viewer state patch for explicitly selecting a version from Version History. */
export function selectHistoryVersion(version: number, head: number | null): ArtifactVersionView {
  return {
    version: version === head ? null : version,
    compare: null,
  }
}

/** Builds the viewer state patch for returning to the latest head version and exiting compare mode. */
export function returnToLatestVersion(): ArtifactVersionView {
  return { version: null, compare: null }
}

/** Builds the viewer state patch for exiting compare mode without changing the viewed version. */
export function exitCompareMode(): Pick<ArtifactVersionView, 'compare'> {
  return { compare: null }
}

/**
 * Whether the viewer is actively showing the "before" version in before/after Compare mode.
 * Requires explicit compare state matching the current `pageCompare` range (and slide for decks),
 * so selecting `vN-1` from Version History never triggers compare mode.
 */
export function isComparingArtifactVersion({
  compare,
  pageCompare,
  earlier,
  deckSlide = null,
}: {
  compare: ArtifactCompareState | null
  pageCompare: ArtifactCompareRange | null
  earlier: number | null
  deckSlide?: number | null
}): boolean {
  if (!compare || !pageCompare || earlier === null) return false
  if (earlier !== pageCompare.before) return false
  if (compare.before !== pageCompare.before || compare.after !== pageCompare.after) return false
  if (compare.slide !== null && compare.slide !== deckSlide) return false
  return true
}

/**
 * Whether turning away from the slide where comparison started should exit compare mode
 * and return to the latest version.
 */
export function shouldResetComparedSlide(
  compare: ArtifactCompareState | null,
  deckSlide: number | null,
): boolean {
  return (
    compare !== null && compare.slide !== null && deckSlide !== null && compare.slide !== deckSlide
  )
}

/**
 * Whether stored compare state is stale and should be cleared without changing the viewed version
 * (for example when a newer head version arrived while comparing an older range).
 */
export function shouldClearStaleCompare(
  compare: ArtifactCompareState | null,
  head: number | null,
  picked: number | null,
): boolean {
  if (!compare || head === null) return false
  if (picked === null || picked >= head) return true
  return compare.after !== head || compare.before !== picked
}

/**
 * Whether the viewer should display the "Viewing earlier version / Restore this version" banner.
 * Shown for any earlier version (including `head - 1`) unless actively in Compare mode or
 * transitioning out of a compared slide back to latest.
 */
export function shouldShowEarlierVersionBanner({
  hasShown,
  earlier,
  head,
  comparing,
  resettingComparedSlide = false,
}: {
  hasShown: boolean
  earlier: number | null
  head: number | null
  comparing: boolean
  resettingComparedSlide?: boolean
}): boolean {
  return hasShown && earlier !== null && head !== null && !comparing && !resettingComparedSlide
}

/**
 * Whether the before/after Compare switch should be shown in the dock: available on the latest
 * version or while explicitly comparing, and hidden when inspecting an earlier version from History.
 */
export function shouldShowCompareSwitch({
  pageCompare,
  earlier,
  comparing,
}: {
  pageCompare: ArtifactCompareRange | null
  earlier: number | null
  comparing: boolean
}): boolean {
  return pageCompare !== null && (earlier === null || comparing)
}

/** Derived comparison and earlier-version banner state for the Artifact viewer. */
export interface ArtifactCompareView {
  /** Actively viewing "before" in explicit before/after Compare mode. */
  comparing: boolean
  /** Turning away from a compared slide; caller should exit compare mode back to latest. */
  resettingComparedSlide: boolean
  /** Whether to show the "Viewing earlier version / Restore this version" pill. */
  showEarlierBanner: boolean
  /** Whether to show the before/after Compare switch in the dock. */
  showCompareSwitch: boolean
}

/** Resolves all derived compare-mode and earlier-version banner flags in one pass. */
export function resolveArtifactCompareView({
  compare,
  pageCompare,
  earlier,
  head,
  hasShown,
  isDeck,
  deckSlide,
}: {
  compare: ArtifactCompareState | null
  pageCompare: ArtifactCompareRange | null
  earlier: number | null
  head: number | null
  hasShown: boolean
  isDeck: boolean
  deckSlide: number
}): ArtifactCompareView {
  const resettingComparedSlide = shouldResetComparedSlide(compare, deckSlide)
  const comparing = isComparingArtifactVersion({
    compare,
    pageCompare,
    earlier,
    deckSlide: isDeck ? deckSlide : null,
  })
  return {
    comparing,
    resettingComparedSlide,
    showEarlierBanner: shouldShowEarlierVersionBanner({
      hasShown,
      earlier,
      head,
      comparing,
      resettingComparedSlide,
    }),
    showCompareSwitch: shouldShowCompareSwitch({ pageCompare, earlier, comparing }),
  }
}
