import { describe, expect, it } from 'vitest'
import type { ArtifactChanges } from '@shared/artifact-changes'
import {
  cardPart,
  landingOf,
  landingPlace,
  markVersions,
  placeOf,
  startAt,
  stepFrom,
  walkPlaces,
  walkRange,
  walks,
  type LandingInput,
  type WalkInput,
} from './change-walk'

const base: WalkInput = {
  head: 19,
  openedAt: 19,
  seenAtOpen: 19,
  source: null,
  asked: null,
  arrived: null,
  arrivedOwn: false,
}

const frames = (...ids: string[]): ArtifactChanges => ({
  kind: 'frames',
  frames: ids.map((id) => ({ id, name: id, file: `${id}.html` })),
})

describe('walkRange', () => {
  it('counts from the version the user last saw', () => {
    expect(walkRange({ ...base, seenAtOpen: 17 })).toEqual({
      from: 17,
      to: 19,
      since: true,
      later: null,
    })
    expect(walkRange({ ...base, seenAtOpen: 18 })).toEqual({
      from: 18,
      to: 19,
      since: false,
      later: null,
    })
    expect(walkRange({ ...base, seenAtOpen: 17, source: 'list' })).toMatchObject({ from: 17 })
  })

  it('shows nothing once the newest version was seen, never seen, or not recorded', () => {
    expect(walkRange(base)).toBeNull()
    expect(walkRange({ ...base, seenAtOpen: null })).toBeNull()
    expect(walkRange({ ...base, seenAtOpen: undefined })).toBeNull()
  })

  it('takes what the card that opened it compared', () => {
    expect(
      walkRange({ ...base, source: 'updated', asked: { from: 18, to: 19 }, seenAtOpen: 12 }),
    ).toEqual({
      from: 18,
      to: 19,
      since: false,
      later: null,
    })
  })

  it('keeps the range of an earlier card and says the newest version came after it', () => {
    expect(
      walkRange({ ...base, source: 'updated', asked: { from: 16, to: 17 }, seenAtOpen: 19 }),
    ).toEqual({ from: 16, to: 17, since: false, later: 19 })
    expect(
      walkRange({ ...base, source: 'updated', asked: { from: 3, to: 5 }, seenAtOpen: 19 }),
    ).toEqual({ from: 3, to: 5, since: true, later: 19 })
  })

  it('refuses a range past the newest version or the wrong way round', () => {
    const asked = (from: number, to: number) =>
      walkRange({ ...base, source: 'updated', asked: { from, to } })
    expect(asked(19, 20)).toBeNull()
    expect(asked(18, 18)).toBeNull()
    expect(asked(0, 3)).toBeNull()
  })

  it('shows no bar for a creation or a link, whatever the user saw', () => {
    expect(walkRange({ ...base, seenAtOpen: 12, source: 'created' })).toBeNull()
    expect(walkRange({ ...base, seenAtOpen: 12, source: 'link' })).toBeNull()
  })

  it('takes a version that arrived while viewing over everything else', () => {
    const arrived = { ...base, head: 20, arrived: { from: 19, to: 20 }, seenAtOpen: 12 }
    expect(walkRange({ ...arrived, source: 'updated', asked: { from: 18, to: 19 } })).toEqual({
      from: 19,
      to: 20,
      since: false,
      later: null,
    })
  })

  it('shows no pill for a version the user wrote', () => {
    expect(
      walkRange({ ...base, head: 20, arrived: { from: 19, to: 20 }, arrivedOwn: true }),
    ).toBeNull()
  })
})

describe('walkPlaces', () => {
  it('walks frames, slides and passages in order, and lists a page files', () => {
    expect(walkPlaces(frames('a', 'b')).map((p) => p.key)).toEqual(['a', 'b'])
    expect(
      walkPlaces({ kind: 'slides', slides: [{ number: 3, title: null }] }).map((p) => p.key),
    ).toEqual(['3'])
    expect(
      walkPlaces({
        kind: 'sections',
        headings: ['A'],
        sections: [{ heading: 'A', slug: 'a', passages: 2 }],
        passages: [
          { change: 'added', section: 'a', from: 10, to: 20 },
          { change: 'changed', section: 'a', from: 30, to: 40 },
        ],
      }).map((p) => p.kind === 'passage' && p.at),
    ).toEqual([10, 30])
    expect(walkPlaces({ kind: 'files', paths: ['index.html'] })[0]).toMatchObject({
      kind: 'file',
      path: 'index.html',
    })
  })

  it('steps through the files of a web page one by one', () => {
    expect(walks(walkPlaces({ kind: 'files', paths: ['pricing.html', 'faq.html'] }))).toBe(true)
    expect(walks(walkPlaces({ kind: 'files', paths: ['index.html'] }))).toBe(false)
    expect(walks(walkPlaces(frames('a', 'b')))).toBe(true)
  })
})

describe('cardPart', () => {
  const sections = (section: string | null): ArtifactChanges => ({
    kind: 'sections',
    headings: ['A'],
    sections: [{ heading: 'A', slug: 'a', passages: 1 }],
    passages: [{ change: 'added', section, from: 10, to: 20 }],
  })

  it('draws the place an update card lands on: its first frame, slide, page file or section', () => {
    expect(cardPart(frames('b', 'a'), 'light')).toEqual({ frame: 'b' })
    expect(cardPart({ kind: 'slides', slides: [{ number: 4, title: 'Plan' }] }, 'light')).toEqual({
      slide: 4,
    })
    expect(cardPart({ kind: 'files', paths: ['app.css', 'docs/faq.html'] }, 'light')).toEqual({
      file: 'docs/faq.html',
    })
    expect(cardPart(sections('a'), 'dark')).toEqual(
      { section: 'a', theme: 'dark' },
    )
  })

  it('draws the whole version for a lead passage, or a page whose other files changed alone', () => {
    expect(cardPart(sections(null), 'light')).toBeNull()
    expect(cardPart({ kind: 'files', paths: ['app.css'] }, 'light')).toBeNull()
    expect(cardPart(frames(), 'light')).toBeNull()
  })
})

describe('landingOf', () => {
  const open: LandingInput = {
    source: null,
    place: null,
    places: walkPlaces(frames('a', 'b')),
    range: null,
    arrived: false,
    kept: null,
  }
  const range = { from: 3, to: 4, since: false, later: null }

  it('lands a created card on the start, with or without changes since', () => {
    expect(landingOf({ ...open, source: 'created' })).toEqual({ kind: 'start' })
  })

  it('lands an update card on its first change, else on the start', () => {
    expect(landingOf({ ...open, source: 'updated', range })).toEqual({ kind: 'change', index: 0 })
    expect(landingOf({ ...open, source: 'updated', range, places: [] })).toEqual({
      kind: 'start',
    })
    expect(landingOf({ ...open, source: 'updated', range: null })).toEqual({ kind: 'start' })
  })

  it('lands on the place asked for, counted among the changes when it is one', () => {
    expect(
      landingOf({ ...open, source: 'updated', range, place: { kind: 'frame', id: 'b' } }),
    ).toEqual({ kind: 'place', place: { kind: 'frame', id: 'b' }, index: 1 })
    expect(
      landingOf({ ...open, source: 'link', place: { kind: 'file', path: 'faq.html' } }),
    ).toEqual({ kind: 'place', place: { kind: 'file', path: 'faq.html' }, index: -1 })
  })

  it('opens from a list on the first change since, else where this device left it', () => {
    const kept = { kind: 'slide' as const, number: 4, slug: null }
    expect(landingOf({ ...open, source: 'list', range, kept })).toEqual({
      kind: 'change',
      index: 0,
    })
    expect(landingOf({ ...open, source: 'list', kept })).toEqual({
      kind: 'place',
      place: kept,
      index: -1,
    })
    expect(landingOf({ ...open, kept })).toEqual({ kind: 'place', place: kept, index: -1 })
    expect(landingOf(open)).toBeNull()
  })

  it('moves nothing for a version that arrived while viewing', () => {
    expect(landingOf({ ...open, range, arrived: true })).toBeNull()
  })
})

describe('placeOf', () => {
  const passage = walkPlaces({
    kind: 'sections',
    headings: ['Risks'],
    sections: [{ heading: 'Risks', slug: 'risks', passages: 1 }],
    passages: [
      { change: 'changed', section: 'risks', from: 40, to: 60 },
      { change: 'added', section: null, from: 0, to: 10 },
    ],
  })

  it('finds a passage by where it starts in the version that changed it', () => {
    expect(placeOf(passage[0]!, true)).toEqual({ at: 40 })
  })

  it('finds a passage of an earlier version by its section in the newest, else the start', () => {
    expect(placeOf(passage[0]!, false)).toEqual({ section: 'risks' })
    expect(placeOf(passage[1]!, false)).toEqual({ start: true })
  })

  it('finds a passage of an earlier version by its paragraph when it names one', () => {
    const [named] = walkPlaces({
      kind: 'sections',
      headings: ['Risks'],
      sections: [{ heading: 'Risks', slug: 'risks', passages: 1 }],
      passages: [
        {
          change: 'changed',
          section: 'risks',
          from: 40,
          to: 60,
          paragraph: { number: 2, slug: 'none' },
        },
      ],
    })
    expect(placeOf(named!, false)).toEqual({
      section: 'risks',
      paragraph: { number: 2, slug: 'none' },
    })
    expect(placeOf(named!, true)).toEqual({ at: 40 })
  })

  it('finds a slide of an earlier version by its title, a frame by its id, a file by its path', () => {
    expect(placeOf({ kind: 'slide', key: '2', number: 2, title: 'Plan' }, false)).toEqual({
      slide: 2,
      slug: 'plan',
    })
    expect(placeOf({ kind: 'slide', key: '2', number: 2, title: 'Plan' }, true)).toEqual({
      slide: 2,
    })
    expect(placeOf({ kind: 'frame', key: 'a', id: 'a', name: 'A' }, false)).toEqual({ frame: 'a' })
    expect(placeOf({ kind: 'file', key: 'faq.html', path: 'faq.html' }, false)).toEqual({
      file: 'faq.html',
    })
  })
})

describe('markVersions', () => {
  it('marks each place with the version that last changed it', () => {
    const marks = markVersions({ to: 19 }, frames('a', 'b', 'c'), [frames('a', 'b'), frames('b')])
    expect([...marks]).toEqual([
      ['a', 18],
      ['b', 19],
      ['c', 19],
    ])
  })

  it('marks everything with the last version without the steps', () => {
    expect([...markVersions({ to: 19 }, frames('a'), null)]).toEqual([['a', 19]])
  })

  it('marks a document by its sections', () => {
    const doc = (slugs: string[]): ArtifactChanges => ({
      kind: 'sections',
      headings: slugs,
      sections: slugs.map((slug) => ({ heading: slug, slug, passages: 1 })),
      passages: [],
    })
    expect([...markVersions({ to: 4 }, doc(['a', 'b']), [doc(['a']), null])]).toEqual([
      ['a', 3],
      ['b', 4],
    ])
  })
})

describe('startAt and stepFrom', () => {
  it('starts at the place asked for, else the first', () => {
    const places = walkPlaces(frames('a', 'b', 'c'))
    expect(startAt(places, 'b')).toBe(1)
    expect(startAt(places, 'x')).toBe(0)
    expect(startAt(places, null)).toBe(0)
  })

  it('steps round', () => {
    expect(stepFrom(2, 3, 1)).toBe(0)
    expect(stepFrom(0, 3, -1)).toBe(2)
  })
})

describe('landingPlace', () => {
  const outline = {
    slides: [
      { number: 1, title: 'Intro' },
      { number: 2, title: 'Results' },
      { number: 3, title: 'Plan' },
      { number: 6, title: 'Results' },
    ],
  }
  it('finds a moved slide by its slug', () => {
    expect(landingPlace({ kind: 'slide', number: 2, slug: 'plan' }, outline)).toEqual({
      kind: 'slide',
      number: 3,
      slug: 'plan',
    })
  })
  it('takes the match nearest the number', () => {
    expect(landingPlace({ kind: 'slide', number: 5, slug: 'results' }, outline)).toMatchObject({
      number: 6,
    })
    expect(landingPlace({ kind: 'slide', number: 1, slug: 'results' }, outline)).toMatchObject({
      number: 2,
    })
  })
  it('falls back to the number', () => {
    expect(landingPlace({ kind: 'slide', number: 4, slug: 'gone' }, outline)).toMatchObject({
      number: 4,
    })
    expect(landingPlace({ kind: 'slide', number: 3, slug: null }, outline)).toMatchObject({
      number: 3,
    })
    expect(landingPlace({ kind: 'slide', number: 3, slug: 'plan' }, null)).toMatchObject({
      number: 3,
    })
  })
})
