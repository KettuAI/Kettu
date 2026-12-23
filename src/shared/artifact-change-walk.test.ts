import { describe, expect, it } from 'vitest'
import type { ArtifactChanges } from './artifact-changes'
import { ARTIFACT_ENTRY, isWebPageFile } from './artifact-files'
import {
  askedPlaceOf,
  cardPart,
  changeCount,
  hasWalkChanges,
  landingOf,
  normalizeWebPageFile,
  placeOf,
  resolveWebPageFile,
  stepFrom,
  walkPlaces,
  walkRange,
  walks,
  type WalkPlace,
} from './artifact-change-walk'
import { parseArtifactPosition, sanitizeArtifactPosition } from './artifact-positions'

describe('web artifact change-walk and entry resolution', () => {
  it('lands on index.html and keeps the change badge count when v1->v2 updates only PNG/CSS/JS', () => {
    const changes: ArtifactChanges = {
      kind: 'files',
      paths: ['imgs/a.png', 'css/app.css', 'js/main.js'],
    }
    const range = walkRange({
      head: 2,
      openedAt: 2,
      seenAtOpen: 1,
      source: 'updated',
      asked: { from: 1, to: 2 },
      arrived: null,
      arrivedOwn: false,
    })

    expect(range).toEqual({ from: 1, to: 2, since: false, later: null })
    expect(hasWalkChanges(changes)).toBe(true)
    expect(changeCount(changes)).toEqual({ unit: 'files', count: 3 })

    const places = walkPlaces(changes)
    expect(places).toEqual([])
    expect(walks(places)).toBe(false)
    expect(cardPart(changes, 'light')).toBeNull()

    // Clicking the update card lands on start (index.html), never on imgs/a.png or css/app.css.
    expect(
      landingOf({
        source: 'updated',
        place: null,
        places,
        range,
        arrived: false,
        kept: null,
      }),
    ).toEqual({ kind: 'start' })

    // Opening from the artifacts list with unseen non-HTML changes keeps the badge and stays on
    // index.html when nothing was kept, or returns to the previously viewed HTML page.
    const listRange = walkRange({
      head: 2,
      openedAt: 2,
      seenAtOpen: 1,
      source: 'list',
      asked: null,
      arrived: null,
      arrivedOwn: false,
    })
    expect(listRange).toEqual({ from: 1, to: 2, since: false, later: null })
    expect(
      landingOf({
        source: 'list',
        place: null,
        places,
        range: listRange,
        arrived: false,
        kept: null,
      }),
    ).toBeNull()
    expect(
      landingOf({
        source: 'list',
        place: null,
        places,
        range: listRange,
        arrived: false,
        kept: { kind: 'file', path: 'about.html' },
      }),
    ).toEqual({ kind: 'place', place: { kind: 'file', path: 'about.html' }, index: -1 })

    // A non-HTML update arriving while viewing moves nothing while keeping the pill count.
    expect(
      landingOf({
        source: null,
        place: null,
        places,
        range: listRange,
        arrived: true,
        kept: null,
      }),
    ).toBeNull()
  })

  it('filters non-HTML assets in walkPlaces, landingOf, placeOf, askedPlaceOf, and walks', () => {
    const assetOnly: ArtifactChanges = {
      kind: 'files',
      paths: [
        'imgs/hero.png',
        'styles/app.css',
        'scripts/app.js',
        'data/config.json',
        'fonts/inter.woff2',
        'icons/logo.svg',
        '../escape.html',
      ],
    }
    expect(walkPlaces(assetOnly)).toEqual([])
    expect(hasWalkChanges(assetOnly)).toBe(true)
    expect(changeCount(assetOnly)).toEqual({ unit: 'files', count: 7 })

    // Defensive direct calls with raw non-HTML WalkPlace items must still never target assets.
    const rawAssetPlaces: WalkPlace[] = [
      { kind: 'file', key: 'imgs/a.png', path: 'imgs/a.png' },
      { kind: 'file', key: 'css/app.css', path: 'css/app.css' },
    ]
    const range = { from: 1, to: 2, since: false, later: null }
    expect(walks(rawAssetPlaces)).toBe(false)
    expect(
      landingOf({
        source: 'updated',
        place: null,
        places: rawAssetPlaces,
        range,
        arrived: false,
        kept: null,
      }),
    ).toEqual({ kind: 'start' })
    expect(
      landingOf({
        source: 'list',
        place: null,
        places: rawAssetPlaces,
        range,
        arrived: false,
        kept: { kind: 'file', path: 'about.html' },
      }),
    ).toEqual({ kind: 'place', place: { kind: 'file', path: 'about.html' }, index: -1 })

    // Mixed raw places skip leading non-HTML entries and land on the first valid HTML page.
    const mixedRawPlaces: WalkPlace[] = [
      { kind: 'file', key: 'css/app.css', path: 'css/app.css' },
      { kind: 'file', key: 'pages/about.html', path: 'pages/about.html' },
    ]
    expect(
      landingOf({
        source: 'updated',
        place: null,
        places: mixedRawPlaces,
        range,
        arrived: false,
        kept: null,
      }),
    ).toEqual({ kind: 'change', index: 1 })

    // Explicit non-HTML place requests fall back to start.
    expect(
      landingOf({
        source: 'link',
        place: { kind: 'file', path: 'css/app.css' },
        places: [],
        range: null,
        arrived: false,
        kept: null,
      }),
    ).toEqual({ kind: 'start' })

    // placeOf and askedPlaceOf return { start: true } for non-HTML files and { file } for HTML.
    expect(placeOf({ kind: 'file', key: 'imgs/a.png', path: 'imgs/a.png' }, true)).toEqual({
      start: true,
    })
    expect(placeOf({ kind: 'file', key: 'css/app.css', path: 'css/app.css' }, false)).toEqual({
      start: true,
    })
    expect(placeOf({ kind: 'file', key: '../evil.html', path: '../evil.html' }, true)).toEqual({
      start: true,
    })
    expect(placeOf({ kind: 'file', key: 'about.html', path: 'about.html' }, true)).toEqual({
      file: 'about.html',
    })

    expect(askedPlaceOf({ kind: 'file', path: 'js/main.js' })).toEqual({ start: true })
    expect(askedPlaceOf({ kind: 'file', path: 'fonts/inter.woff2' })).toEqual({ start: true })
    expect(askedPlaceOf({ kind: 'file', path: 'pages/pricing.htm' })).toEqual({
      file: 'pages/pricing.htm',
    })
  })

  it('recovers persisted stale non-HTML positions and dirty viewer file state back to index.html', () => {
    for (const stalePath of [
      'imgs/a.png',
      'css/components.css',
      'js/bundle.js',
      'data/state.json',
      'fonts/inter.woff2',
      'assets/icon.svg',
      '../outside.html',
    ]) {
      expect(isWebPageFile(stalePath)).toBe(false)
      expect(normalizeWebPageFile(stalePath)).toBeNull()

      // landingOf recovers stale kept non-HTML position to start.
      expect(
        landingOf({
          source: 'list',
          place: null,
          places: [],
          range: null,
          arrived: false,
          kept: { kind: 'file', path: stalePath },
        }),
      ).toEqual({ kind: 'start' })

      // Host position parser rejects non-HTML files; renderer sanitizer heals them to index.html.
      expect(
        parseArtifactPosition({ place: { kind: 'file', path: stalePath }, camera: null }),
      ).toBeNull()
      expect(
        sanitizeArtifactPosition({ place: { kind: 'file', path: stalePath }, camera: null }),
      ).toEqual({
        place: { kind: 'file', path: ARTIFACT_ENTRY },
        camera: null,
      })

      // Viewer / PageSheet entry resolution falls back to index.html even if store held stale file
      // (including bare art_... link clicks where landingOf returns null).
      expect(
        resolveWebPageFile(stalePath, new Set([ARTIFACT_ENTRY, stalePath, 'about.html'])),
      ).toBe(ARTIFACT_ENTRY)
    }

    // Falls back to the first HTML page when index.html is absent from paths.
    expect(
      resolveWebPageFile('css/app.css', new Set(['css/app.css', 'pages/z.html', 'pages/a.html'])),
    ).toBe('pages/a.html')

    // Falls back to index.html when a previously viewed HTML file was deleted in a newer version.
    expect(resolveWebPageFile('removed.html', new Set([ARTIFACT_ENTRY, 'css/app.css']))).toBe(
      ARTIFACT_ENTRY,
    )

    // Preserves valid HTML positions and non-file artifact positions untouched.
    expect(normalizeWebPageFile(ARTIFACT_ENTRY)).toBeNull()
    expect(normalizeWebPageFile('about.html')).toBe('about.html')
    expect(normalizeWebPageFile('pages/Pricing.HTML')).toBe('pages/Pricing.HTML')
    expect(
      sanitizeArtifactPosition({ place: { kind: 'file', path: 'about.html' }, camera: null }),
    ).toEqual({ place: { kind: 'file', path: 'about.html' }, camera: null })
    expect(
      sanitizeArtifactPosition({
        place: { kind: 'page', id: 'canvas-1' },
        camera: { x: 10, y: 20, z: 1, fitted: false },
      }),
    ).toEqual({
      place: { kind: 'page', id: 'canvas-1' },
      camera: { x: 10, y: 20, z: 1, fitted: false },
    })
  })

  it('keeps multi-HTML and canvas change-walk jumping working cleanly', () => {
    // Mixed update with one changed HTML page and non-HTML assets lands on the changed HTML page.
    const singlePageUpdate: ArtifactChanges = {
      kind: 'files',
      paths: ['css/app.css', 'about.html', 'imgs/banner.png'],
    }
    const singlePlaces = walkPlaces(singlePageUpdate)
    expect(singlePlaces).toEqual([{ kind: 'file', key: 'about.html', path: 'about.html' }])
    expect(changeCount(singlePageUpdate)).toEqual({ unit: 'files', count: 3 })
    expect(walks(singlePlaces)).toBe(false)
    expect(cardPart(singlePageUpdate, 'light')).toEqual({ file: 'about.html' })

    const range = { from: 1, to: 2, since: false, later: null }
    const singleLanding = landingOf({
      source: 'updated',
      place: null,
      places: singlePlaces,
      range,
      arrived: false,
      kept: null,
    })
    expect(singleLanding).toEqual({ kind: 'change', index: 0 })
    expect(placeOf(singlePlaces[0]!, true)).toEqual({ file: 'about.html' })
    expect(
      resolveWebPageFile('about.html', new Set([ARTIFACT_ENTRY, 'about.html', 'css/app.css'])),
    ).toBe('about.html')

    // Multi-HTML update steps across HTML files only, ignoring non-HTML assets in the walk.
    const multiPageUpdate: ArtifactChanges = {
      kind: 'files',
      paths: ['imgs/logo.png', 'about.html', 'pricing.htm', 'js/app.js'],
    }
    const multiPlaces = walkPlaces(multiPageUpdate)
    expect(multiPlaces).toEqual([
      { kind: 'file', key: 'about.html', path: 'about.html' },
      { kind: 'file', key: 'pricing.htm', path: 'pricing.htm' },
    ])
    expect(changeCount(multiPageUpdate)).toEqual({ unit: 'files', count: 4 })
    expect(walks(multiPlaces)).toBe(true)
    expect(
      landingOf({
        source: 'updated',
        place: null,
        places: multiPlaces,
        range,
        arrived: false,
        kept: null,
      }),
    ).toEqual({ kind: 'change', index: 0 })
    const nextIdx = stepFrom(0, multiPlaces.length, 1)
    expect(placeOf(multiPlaces[nextIdx]!, true)).toEqual({ file: 'pricing.htm' })

    // Canvas frames change-walk continues working cleanly.
    const canvasChanges: ArtifactChanges = {
      kind: 'frames',
      frames: [
        { id: 'f_home', name: 'Home', file: 'pages/home.html' },
        { id: 'f_about', name: 'About', file: 'pages/about.html' },
      ],
    }
    const framePlaces = walkPlaces(canvasChanges)
    expect(hasWalkChanges(canvasChanges)).toBe(true)
    expect(walks(framePlaces)).toBe(true)
    expect(cardPart(canvasChanges, 'dark')).toEqual({ frame: 'f_home' })
    expect(
      landingOf({
        source: 'updated',
        place: null,
        places: framePlaces,
        range,
        arrived: false,
        kept: null,
      }),
    ).toEqual({ kind: 'change', index: 0 })
    expect(placeOf(framePlaces[0]!, true)).toEqual({ frame: 'f_home' })
  })

  it("steps through a diagram's nodes, and to the page of one that is gone", () => {
    const changes: ArtifactChanges = {
      kind: 'nodes',
      nodes: [
        { page: 'p1', id: 'pay', name: 'Refund', change: 'changed' },
        { page: 'p2', id: 'old', name: 'Old', change: 'removed' },
      ],
    }
    const places = walkPlaces(changes)
    expect(changeCount(changes)).toEqual({ unit: 'nodes', count: 2 })
    expect(places.map((place) => place.key)).toEqual(['p1/pay', 'p2/old'])
    expect(placeOf(places[0]!, true)).toEqual({ page: 'p1', node: 'pay' })
    expect(placeOf(places[1]!, true)).toMatchObject({ page: 'p2' })
    expect(cardPart(changes, 'light')).toEqual({ page: 'p1' })
  })
})
