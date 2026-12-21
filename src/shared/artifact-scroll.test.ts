import { describe, expect, it } from 'vitest'
import {
  ArtifactScrollStore,
  MAX_ARTIFACT_SCROLL_PX,
  artifactScrollKey,
  clampArtifactScrollPosition,
  isArtifactScrollRestoreSettled,
  normalizeArtifactScrollPage,
  sanitizeArtifactScrollPosition,
  shouldRestoreArtifactScroll,
  shouldSuppressKeptLanding,
} from './artifact-scroll'

describe('artifact scroll key and value normalization', () => {
  it('builds collision-free keys and rejects invalid targets', () => {
    expect(
      artifactScrollKey({
        panel: 'session-a',
        artifactId: 'art_1',
        version: 2,
        page: 'document.md',
      }),
    ).not.toBeNull()
    expect(
      artifactScrollKey({ panel: 'a\0b', artifactId: 'c', version: 1, page: 'index.html' }),
    ).not.toBe(
      artifactScrollKey({ panel: 'a', artifactId: 'b\0c', version: 1, page: 'index.html' }),
    )
    expect(artifactScrollKey({ panel: '', artifactId: 'art_1', version: 1 })).toBeNull()
    expect(artifactScrollKey({ panel: 'session-a', artifactId: '', version: 1 })).toBeNull()
    expect(artifactScrollKey({ panel: 'session-a', artifactId: 'art_1', version: 0 })).toBeNull()
    expect(artifactScrollKey({ panel: 'session-a', artifactId: 'art_1', version: -2 })).toBeNull()
    expect(artifactScrollKey({ panel: 'session-a', artifactId: 'art_1', version: 1.5 })).toBeNull()
    expect(normalizeArtifactScrollPage(undefined)).toBe('')
    expect(normalizeArtifactScrollPage(null)).toBe('')
    expect(normalizeArtifactScrollPage('')).toBe('')
    expect(normalizeArtifactScrollPage('about.html')).toBe('about.html')
  })

  it('sanitizes, clamps, and evaluates settle tolerance for scroll positions', () => {
    expect(sanitizeArtifactScrollPosition({ x: -12, y: 420.126 })).toEqual({ x: 0, y: 420.13 })
    expect(sanitizeArtifactScrollPosition({ x: -0, y: MAX_ARTIFACT_SCROLL_PX + 500 })).toEqual({
      x: 0,
      y: MAX_ARTIFACT_SCROLL_PX,
    })
    expect(sanitizeArtifactScrollPosition({ y: 120 })).toEqual({ x: 0, y: 120 })
    expect(sanitizeArtifactScrollPosition({ x: Number.NaN, y: 10 })).toBeNull()
    expect(sanitizeArtifactScrollPosition({ x: 0, y: Number.POSITIVE_INFINITY })).toBeNull()

    expect(clampArtifactScrollPosition({ x: 300, y: 2400 }, { maxX: 120, maxY: 1600 })).toEqual({
      x: 120,
      y: 1600,
    })
    expect(clampArtifactScrollPosition({ x: 50, y: 800 }, { maxX: -10, maxY: Number.NaN })).toEqual(
      { x: 0, y: 0 },
    )

    expect(isArtifactScrollRestoreSettled({ x: 0, y: 900 }, { x: 0, y: 899.4 })).toBe(true)
    expect(isArtifactScrollRestoreSettled({ x: 0, y: 900 }, { x: 0, y: 897 })).toBe(false)
    expect(isArtifactScrollRestoreSettled({ x: 40, y: 900 }, { x: 38, y: 900 }, 2)).toBe(true)
  })
})

describe('artifact scroll restoration and landing precedence', () => {
  it('restores saved scroll on passive session switches and yields to explicit navigation', () => {
    expect(
      shouldRestoreArtifactScroll({
        saved: { x: 0, y: 1200 },
        hasExplicitNavigation: false,
      }),
    ).toBe(true)
    expect(
      shouldRestoreArtifactScroll({
        saved: { x: 0, y: 0 },
        hasExplicitNavigation: false,
      }),
    ).toBe(true)
    expect(
      shouldRestoreArtifactScroll({
        saved: null,
        hasExplicitNavigation: false,
      }),
    ).toBe(false)
    expect(
      shouldRestoreArtifactScroll({
        saved: { x: 0, y: 1200 },
        hasExplicitNavigation: true,
      }),
    ).toBe(false)
    expect(
      shouldRestoreArtifactScroll({
        saved: { x: 0, y: 1200 },
        hasExplicitNavigation: false,
        hasHashAnchor: true,
      }),
    ).toBe(false)
    expect(
      shouldRestoreArtifactScroll({
        saved: { x: 0, y: 1200 },
        hasExplicitNavigation: false,
        inPlaceVersionOrPageChange: true,
      }),
    ).toBe(false)
  })

  it('suppresses coarse host kept-position landing only on passive returns with saved scroll', () => {
    expect(
      shouldSuppressKeptLanding({
        hasSavedScroll: true,
        source: null,
        hasRequestedPlace: false,
        hasWalkChanges: false,
      }),
    ).toBe(true)

    // Explicit open sources, requested anchors, unseen changes, or cold opens still land normally.
    expect(
      shouldSuppressKeptLanding({
        hasSavedScroll: false,
        source: null,
        hasRequestedPlace: false,
        hasWalkChanges: false,
      }),
    ).toBe(false)
    expect(
      shouldSuppressKeptLanding({
        hasSavedScroll: true,
        source: 'link',
        hasRequestedPlace: true,
        hasWalkChanges: false,
      }),
    ).toBe(false)
    expect(
      shouldSuppressKeptLanding({
        hasSavedScroll: true,
        source: 'updated',
        hasRequestedPlace: false,
        hasWalkChanges: false,
      }),
    ).toBe(false)
    expect(
      shouldSuppressKeptLanding({
        hasSavedScroll: true,
        source: 'list',
        hasRequestedPlace: false,
        hasWalkChanges: false,
      }),
    ).toBe(false)
    expect(
      shouldSuppressKeptLanding({
        hasSavedScroll: true,
        source: null,
        hasRequestedPlace: false,
        hasWalkChanges: true,
      }),
    ).toBe(false)
  })
})

describe('ArtifactScrollStore session, artifact, version, and page isolation', () => {
  it('preserves and restores scroll positions across Session A -> Session B -> Session A switches', () => {
    const store = new ArtifactScrollStore()
    const docA = {
      panel: 'session-a',
      artifactId: 'art_doc',
      version: 3,
      page: 'document.md',
    }
    const webA = {
      panel: 'session-a',
      artifactId: 'art_web',
      version: 1,
      page: 'index.html',
    }
    const docB = {
      panel: 'session-b',
      artifactId: 'art_doc',
      version: 3,
      page: 'document.md',
    }

    // Session A scrolls its document and web artifact.
    expect(store.set(docA, { x: 0, y: 1450 })).toBe(true)
    expect(store.set(webA, { x: 24, y: 980 })).toBe(true)

    // Session B opens the same document independently and scrolls elsewhere.
    expect(store.get(docB)).toBeNull()
    expect(store.set(docB, { x: 0, y: 320 })).toBe(true)

    // Returning to Session A restores Session A's exact positions without Session B bleed.
    expect(store.get(docA)).toEqual({ x: 0, y: 1450 })
    expect(store.get(webA)).toEqual({ x: 24, y: 980 })
    expect(store.get(docB)).toEqual({ x: 0, y: 320 })

    // Explicitly scrolling back to top (0, 0) stays distinct from an unvisited null target.
    expect(store.set(docA, { x: 0, y: 0 })).toBe(true)
    expect(store.has(docA)).toBe(true)
    expect(store.get(docA)).toEqual({ x: 0, y: 0 })
  })

  it('isolates versions, web sub-pages, and opened canvas frames within the same session', () => {
    const store = new ArtifactScrollStore()
    const v1 = { panel: 'session-a', artifactId: 'art_1', version: 1, page: 'index.html' }
    const v2 = { panel: 'session-a', artifactId: 'art_1', version: 2, page: 'index.html' }
    const subPage = { panel: 'session-a', artifactId: 'art_1', version: 2, page: 'details.html' }
    const frameA = { panel: 'session-a', artifactId: 'art_canvas', version: 1, page: 'frame:hero' }
    const frameB = {
      panel: 'session-a',
      artifactId: 'art_canvas',
      version: 1,
      page: 'frame:pricing',
    }

    store.set(v1, { x: 0, y: 500 })
    store.set(v2, { x: 0, y: 1200 })
    store.set(subPage, { x: 0, y: 340 })
    store.set(frameA, { x: 0, y: 780 })
    store.set(frameB, { x: 0, y: 150 })

    expect(store.get(v1)).toEqual({ x: 0, y: 500 })
    expect(store.get(v2)).toEqual({ x: 0, y: 1200 })
    expect(store.get(subPage)).toEqual({ x: 0, y: 340 })
    expect(store.get(frameA)).toEqual({ x: 0, y: 780 })
    expect(store.get(frameB)).toEqual({ x: 0, y: 150 })

    // Returned objects are defensive copies.
    const read = store.get(v2)!
    read.y = 9999
    expect(store.get(v2)).toEqual({ x: 0, y: 1200 })
  })

  it('enforces LRU capacity bounds and refreshes recency on get() but not peek()', () => {
    const store = new ArtifactScrollStore(3)
    const t1 = { panel: 's1', artifactId: 'a1', version: 1, page: 'index.html' }
    const t2 = { panel: 's1', artifactId: 'a2', version: 1, page: 'index.html' }
    const t3 = { panel: 's1', artifactId: 'a3', version: 1, page: 'index.html' }
    const t4 = { panel: 's1', artifactId: 'a4', version: 1, page: 'index.html' }

    store.set(t1, { x: 0, y: 100 })
    store.set(t2, { x: 0, y: 200 })
    store.set(t3, { x: 0, y: 300 })

    // Touch t1 via get() so t2 becomes least-recently-used; peek(t2) must not refresh it.
    expect(store.get(t1)).toEqual({ x: 0, y: 100 })
    expect(store.peek(t2)).toEqual({ x: 0, y: 200 })

    store.set(t4, { x: 0, y: 400 })
    expect(store.size).toBe(3)
    expect(store.get(t2)).toBeNull()
    expect(store.get(t1)).toEqual({ x: 0, y: 100 })
    expect(store.get(t3)).toEqual({ x: 0, y: 300 })
    expect(store.get(t4)).toEqual({ x: 0, y: 400 })
  })

  it('supports scoped cleanup by artifact, panel, tab, and draft panel handoff migration', () => {
    const store = new ArtifactScrollStore()
    const draftA = { panel: 'new:/proj', artifactId: 'art_1', version: 1, page: 'document.md' }
    const draftB = { panel: 'new:/proj', artifactId: 'art_2', version: 1, page: 'index.html' }
    const otherPanel = { panel: 'session-x', artifactId: 'art_1', version: 1, page: 'document.md' }

    store.set(draftA, { x: 0, y: 640 })
    store.set(draftB, { x: 0, y: 880 })
    store.set(otherPanel, { x: 0, y: 210 })

    // Draft panel hands off to created session id.
    expect(store.migratePanel('new:/proj', 'session-new')).toBe(2)
    expect(store.get(draftA)).toBeNull()
    expect(store.get({ ...draftA, panel: 'session-new' })).toEqual({ x: 0, y: 640 })
    expect(store.get({ ...draftB, panel: 'session-new' })).toEqual({ x: 0, y: 880 })

    // Closing one artifact tab in session-new clears only that panel+artifact pair.
    expect(store.clearPanelArtifact('session-new', 'art_1')).toBe(1)
    expect(store.get({ ...draftA, panel: 'session-new' })).toBeNull()
    expect(store.get({ ...draftB, panel: 'session-new' })).toEqual({ x: 0, y: 880 })
    expect(store.get(otherPanel)).toEqual({ x: 0, y: 210 })

    // Clearing hidden artifacts removes them across all panels.
    store.set({ ...draftA, panel: 'session-new' }, { x: 0, y: 500 })
    expect(store.clearArtifacts(new Set(['art_1']))).toBe(2)
    expect(store.get(otherPanel)).toBeNull()
    expect(store.get({ ...draftB, panel: 'session-new' })).toEqual({ x: 0, y: 880 })

    // Clearing a panel removes remaining entries for that panel only.
    expect(store.clearPanel('session-new')).toBe(1)
    expect(store.size).toBe(0)
  })
})
