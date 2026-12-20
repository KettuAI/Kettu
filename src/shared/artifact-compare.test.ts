import { describe, expect, it } from 'vitest'
import {
  compareStatesEqual,
  exitCompareMode,
  isComparingArtifactVersion,
  normalizeArtifactVersionPatch,
  resolveArtifactCompareView,
  returnToLatestVersion,
  selectHistoryVersion,
  shouldClearStaleCompare,
  shouldResetComparedSlide,
  shouldShowCompareSwitch,
  shouldShowEarlierVersionBanner,
  toggleCompareMode,
  type ArtifactCompareRange,
  type ArtifactVersionView,
} from './artifact-compare'

const INITIAL: ArtifactVersionView = { version: null, compare: null }

function apply(
  current: ArtifactVersionView,
  patch: Partial<ArtifactVersionView>,
): ArtifactVersionView {
  return normalizeArtifactVersionPatch(current, patch)
}

function earlierOf(version: number | null, head: number | null): number | null {
  return version !== null && head !== null && version < head ? version : null
}

describe('artifact compare vs version history state', () => {
  it('shows the earlier-version restore banner when selecting vN-1 from Version History', () => {
    const head = 2
    const pageCompare: ArtifactCompareRange = { before: 1, after: 2 }

    const next = apply(INITIAL, selectHistoryVersion(1, head))
    const earlier = earlierOf(next.version, head)
    const comparing = isComparingArtifactVersion({
      compare: next.compare,
      pageCompare,
      earlier,
    })

    expect(next).toEqual({ version: 1, compare: null })
    expect(comparing).toBe(false)
    expect(shouldShowEarlierVersionBanner({ hasShown: true, earlier, head, comparing })).toBe(true)
    expect(shouldShowCompareSwitch({ pageCompare, earlier, comparing })).toBe(false)
  })

  it('shows the earlier-version restore banner for vN-1 on a slide deck too', () => {
    const head = 4
    const pageCompare: ArtifactCompareRange = { before: 3, after: 4 }

    const next = apply(INITIAL, selectHistoryVersion(3, head))
    const earlier = earlierOf(next.version, head)
    const comparing = isComparingArtifactVersion({
      compare: next.compare,
      pageCompare,
      earlier,
      deckSlide: 2,
    })

    expect(next).toEqual({ version: 3, compare: null })
    expect(comparing).toBe(false)
    expect(shouldShowEarlierVersionBanner({ hasShown: true, earlier, head, comparing })).toBe(true)
    expect(shouldResetComparedSlide(next.compare, 3)).toBe(false)
  })

  it('shows the restore banner when selecting an earlier version matching a multi-version walk range', () => {
    const head = 5
    const pageCompare: ArtifactCompareRange = { before: 2, after: 5 }

    const next = apply(INITIAL, selectHistoryVersion(2, head))
    const earlier = earlierOf(next.version, head)
    const comparing = isComparingArtifactVersion({
      compare: next.compare,
      pageCompare,
      earlier,
    })

    expect(comparing).toBe(false)
    expect(shouldShowEarlierVersionBanner({ hasShown: true, earlier, head, comparing })).toBe(true)
  })

  it('enters compare mode only when explicitly toggled from the Compare switch', () => {
    const head = 2
    const pageCompare: ArtifactCompareRange = { before: 1, after: 2 }

    const compared = apply(INITIAL, toggleCompareMode(true, pageCompare))
    const earlier = earlierOf(compared.version, head)
    const comparing = isComparingArtifactVersion({
      compare: compared.compare,
      pageCompare,
      earlier,
    })

    expect(compared).toEqual({ version: 1, compare: { before: 1, after: 2, slide: null } })
    expect(comparing).toBe(true)
    expect(shouldShowEarlierVersionBanner({ hasShown: true, earlier, head, comparing })).toBe(false)
    expect(shouldShowCompareSwitch({ pageCompare, earlier, comparing })).toBe(true)

    // Toggling Compare back to "after" returns to latest and resets compare state.
    const back = apply(compared, toggleCompareMode(false, pageCompare))
    expect(back).toEqual({ version: null, compare: null })
    expect(
      isComparingArtifactVersion({
        compare: back.compare,
        pageCompare,
        earlier: earlierOf(back.version, head),
      }),
    ).toBe(false)
    expect(
      shouldShowCompareSwitch({
        pageCompare,
        earlier: earlierOf(back.version, head),
        comparing: false,
      }),
    ).toBe(true)
  })

  it('exits compare mode and shows Restore when clicking vN-1 in Version History while already comparing vN-1', () => {
    const head = 2
    const pageCompare: ArtifactCompareRange = { before: 1, after: 2 }

    const compared = apply(INITIAL, toggleCompareMode(true, pageCompare))
    expect(
      isComparingArtifactVersion({
        compare: compared.compare,
        pageCompare,
        earlier: earlierOf(compared.version, head),
      }),
    ).toBe(true)

    const pickedSameVersion = apply(compared, selectHistoryVersion(1, head))
    const earlier = earlierOf(pickedSameVersion.version, head)
    const comparing = isComparingArtifactVersion({
      compare: pickedSameVersion.compare,
      pageCompare,
      earlier,
    })

    expect(pickedSameVersion).toEqual({ version: 1, compare: null })
    expect(comparing).toBe(false)
    expect(shouldShowEarlierVersionBanner({ hasShown: true, earlier, head, comparing })).toBe(true)
    expect(shouldShowCompareSwitch({ pageCompare, earlier, comparing })).toBe(false)
  })

  it('exits compare mode without losing the viewed version when opening History', () => {
    const head = 2
    const pageCompare: ArtifactCompareRange = { before: 1, after: 2 }
    const compared = apply(INITIAL, toggleCompareMode(true, pageCompare))

    const openedHistory = apply(compared, exitCompareMode())
    const earlier = earlierOf(openedHistory.version, head)
    const comparing = isComparingArtifactVersion({
      compare: openedHistory.compare,
      pageCompare,
      earlier,
    })

    expect(openedHistory).toEqual({ version: 1, compare: null })
    expect(comparing).toBe(false)
    expect(shouldShowEarlierVersionBanner({ hasShown: true, earlier, head, comparing })).toBe(true)
  })

  it('clears compare mode when selecting head in Version History or returning to latest', () => {
    const head = 3
    const pageCompare: ArtifactCompareRange = { before: 2, after: 3 }
    const compared = apply(INITIAL, toggleCompareMode(true, pageCompare))

    expect(apply(compared, selectHistoryVersion(head, head))).toEqual({
      version: null,
      compare: null,
    })
    expect(apply(compared, returnToLatestVersion())).toEqual({
      version: null,
      compare: null,
    })
  })

  it('tracks deck slide comparison and resets only when leaving the compared slide', () => {
    const head = 2
    const pageCompare: ArtifactCompareRange = { before: 1, after: 2 }

    const compared = apply(INITIAL, toggleCompareMode(true, pageCompare, 2))
    expect(compared).toEqual({ version: 1, compare: { before: 1, after: 2, slide: 2 } })
    expect(
      isComparingArtifactVersion({
        compare: compared.compare,
        pageCompare,
        earlier: 1,
        deckSlide: 2,
      }),
    ).toBe(true)
    expect(shouldResetComparedSlide(compared.compare, 2)).toBe(false)

    // Turning to another slide signals a reset to latest without flashing the Restore banner.
    const resettingComparedSlide = shouldResetComparedSlide(compared.compare, 3)
    const comparingOnSlide3 = isComparingArtifactVersion({
      compare: compared.compare,
      pageCompare,
      earlier: 1,
      deckSlide: 3,
    })
    expect(resettingComparedSlide).toBe(true)
    expect(comparingOnSlide3).toBe(false)
    expect(
      shouldShowEarlierVersionBanner({
        hasShown: true,
        earlier: 1,
        head,
        comparing: comparingOnSlide3,
        resettingComparedSlide,
      }),
    ).toBe(false)

    // After switching from Compare mode into Version History on v1, changing slides stays on v1.
    const fromHistory = apply(compared, selectHistoryVersion(1, head))
    expect(shouldResetComparedSlide(fromHistory.compare, 3)).toBe(false)
  })

  it('detects stale compare state when head advances without clearing during initial load', () => {
    const pageCompareV2: ArtifactCompareRange = { before: 1, after: 2 }
    const pageCompareV3: ArtifactCompareRange = { before: 2, after: 3 }
    const compared = apply(INITIAL, toggleCompareMode(true, pageCompareV2))

    // Head is not loaded yet -> keep compare state intact across remounts.
    expect(shouldClearStaleCompare(compared.compare, null, compared.version)).toBe(false)

    // Head still matches -> active comparison remains valid.
    expect(shouldClearStaleCompare(compared.compare, 2, compared.version)).toBe(false)

    // New version v3 arrives -> compare for v1->v2 is no longer active and becomes stale.
    expect(
      isComparingArtifactVersion({
        compare: compared.compare,
        pageCompare: pageCompareV3,
        earlier: earlierOf(compared.version, 3),
      }),
    ).toBe(false)
    expect(shouldClearStaleCompare(compared.compare, 3, compared.version)).toBe(true)

    // Even if a wider walkRange still starts at v1 (v1->v3), compare entered for v1->v2 is stale.
    expect(
      isComparingArtifactVersion({
        compare: compared.compare,
        pageCompare: { before: 1, after: 3 },
        earlier: 1,
      }),
    ).toBe(false)
  })

  it('enforces normalizeArtifactVersionPatch invariants for direct version updates and unrelated patches', () => {
    const pageCompare: ArtifactCompareRange = { before: 1, after: 2 }
    const compared = apply(INITIAL, toggleCompareMode(true, pageCompare))

    // Unrelated patch keeps compare state and preserves object identity.
    const unchanged = apply(compared, {})
    expect(unchanged.version).toBe(1)
    expect(unchanged.compare).toBe(compared.compare)

    // Re-applying identical compare state preserves the existing object reference.
    const sameCompare = apply(compared, toggleCompareMode(true, pageCompare))
    expect(sameCompare.compare).toBe(compared.compare)
    expect(compareStatesEqual(compared.compare, { before: 1, after: 2, slide: null })).toBe(true)
    expect(compareStatesEqual(compared.compare, { before: 1, after: 2, slide: 1 })).toBe(false)

    // Setting version without explicit compare (e.g. ChangePill "See vN" or error "Open vN-1")
    // always clears compare mode.
    expect(apply(compared, { version: 1 })).toEqual({ version: 1, compare: null })
    expect(apply(compared, { version: null })).toEqual({ version: null, compare: null })

    // Mismatched compare.before vs version is rejected.
    expect(
      apply(INITIAL, {
        version: 1,
        compare: { before: 2, after: 3, slide: null },
      }),
    ).toEqual({ version: 1, compare: null })

    // Cannot stay in compare mode when version is null.
    expect(
      apply(INITIAL, {
        version: null,
        compare: { before: 1, after: 2, slide: null },
      }),
    ).toEqual({ version: null, compare: null })
  })

  it('resolves all derived viewer flags consistently across history selection, compare toggle, and slide switches', () => {
    const head = 2
    const pageCompare: ArtifactCompareRange = { before: 1, after: 2 }

    // Latest web page: compare switch shown, no earlier banner.
    expect(
      resolveArtifactCompareView({
        compare: null,
        pageCompare,
        earlier: null,
        head,
        hasShown: true,
        isDeck: false,
        deckSlide: 1,
      }),
    ).toEqual({
      comparing: false,
      resettingComparedSlide: false,
      showEarlierBanner: false,
      showCompareSwitch: true,
    })

    // Picking vN-1 from Version History: earlier banner shown with Restore, compare switch hidden.
    const historyPick = apply(INITIAL, selectHistoryVersion(1, head))
    expect(
      resolveArtifactCompareView({
        compare: historyPick.compare,
        pageCompare,
        earlier: earlierOf(historyPick.version, head),
        head,
        hasShown: true,
        isDeck: false,
        deckSlide: 1,
      }),
    ).toEqual({
      comparing: false,
      resettingComparedSlide: false,
      showEarlierBanner: true,
      showCompareSwitch: false,
    })

    // Toggling Compare on slide 2: comparing active, earlier banner hidden, compare switch shown.
    const deckCompare = apply(INITIAL, toggleCompareMode(true, pageCompare, 2))
    expect(
      resolveArtifactCompareView({
        compare: deckCompare.compare,
        pageCompare,
        earlier: earlierOf(deckCompare.version, head),
        head,
        hasShown: true,
        isDeck: true,
        deckSlide: 2,
      }),
    ).toEqual({
      comparing: true,
      resettingComparedSlide: false,
      showEarlierBanner: false,
      showCompareSwitch: true,
    })

    // Leaving slide 2 for slide 3 while comparing: requests reset without flashing the Restore banner.
    expect(
      resolveArtifactCompareView({
        compare: deckCompare.compare,
        pageCompare: null,
        earlier: earlierOf(deckCompare.version, head),
        head,
        hasShown: true,
        isDeck: true,
        deckSlide: 3,
      }),
    ).toEqual({
      comparing: false,
      resettingComparedSlide: true,
      showEarlierBanner: false,
      showCompareSwitch: false,
    })
  })
})
