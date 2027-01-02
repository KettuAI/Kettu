import { describe, expect, it } from 'vitest'
import {
  applyShelfPatch,
  EMPTY_SHELF,
  invertShelfPatch,
  parseArtifactShelf,
  placeBetween,
  rankOf,
  type ArtifactShelf,
  type ArtifactShelfPatch,
} from './artifact-shelf'

const id = (n: number): string => `art_01J9Z3K4V5W6X7Y8Z9A0B1C2D${n}`

const shelf: ArtifactShelf = {
  folders: [
    { id: 'a', name: 'Designs', rank: 1 },
    { id: 'b', name: 'Releases', rank: 2 },
  ],
  members: { [id(1)]: 'a', [id(2)]: 'a', [id(3)]: 'b' },
  pins: { [id(1)]: 5 },
  ranks: { [id(2)]: -10 },
}

describe('a change of the shelf', () => {
  it('sets each entry by itself and leaves the shelf it starts from alone', () => {
    const before = structuredClone(shelf)
    const next = applyShelfPatch(shelf, {
      members: { [id(3)]: 'a', [id(2)]: null },
      pins: { [id(3)]: 6 },
    })
    expect(next.members).toEqual({ [id(1)]: 'a', [id(3)]: 'a' })
    expect(next.pins).toEqual({ [id(1)]: 5, [id(3)]: 6 })
    expect(shelf).toEqual(before)
  })

  it('lets go of the artifacts of a folder taken away, and of one that is not there', () => {
    expect(applyShelfPatch(shelf, { folders: { a: null } }).members).toEqual({ [id(3)]: 'b' })
    expect(applyShelfPatch(shelf, { members: { [id(4)]: 'gone' } }).members).toEqual(shelf.members)
  })

  it('orders the folders by their place', () => {
    const next = applyShelfPatch(shelf, { folders: { b: { name: 'Releases', rank: 0 } } })
    expect(next.folders.map((folder) => folder.id)).toEqual(['b', 'a'])
  })

  it('is taken back whole, a dissolved folder with what was in it', () => {
    const changes: ArtifactShelfPatch[] = [
      { folders: { a: null } },
      { folders: { c: { name: 'New', rank: 9 } }, members: { [id(1)]: 'c', [id(4)]: 'c' } },
      { pins: { [id(1)]: null, [id(2)]: 1 }, ranks: { [id(2)]: 4, [id(3)]: 5 } },
    ]
    for (const patch of changes) {
      const back = applyShelfPatch(applyShelfPatch(shelf, patch), invertShelfPatch(shelf, patch))
      expect(back).toEqual(shelf)
    }
  })
})

describe('reading a shelf', () => {
  it('leaves out what does not parse and artifacts of folders that are gone', () => {
    expect(
      parseArtifactShelf({
        folders: [
          { id: 'a', name: ' Designs ', rank: 'x' },
          { id: '', name: 'No id' },
          { id: 'c', name: '  ' },
          null,
        ],
        members: { [id(1)]: 'a', [id(2)]: 'c', other: 'a' },
        pins: { [id(1)]: 1, [id(2)]: Number.NaN, other: 3 },
        ranks: 'none',
      }),
    ).toEqual({
      folders: [{ id: 'a', name: 'Designs', rank: 0 }],
      members: { [id(1)]: 'a' },
      pins: { [id(1)]: 1 },
      ranks: {},
    })
    expect(parseArtifactShelf(null)).toEqual(EMPTY_SHELF)
  })
})

describe('the places of an order', () => {
  const sorted = (places: Record<string, number>): string[] =>
    Object.entries(places)
      .sort((a, b) => a[1] - b[1])
      .map(([key]) => key)

  it('puts an artifact made later in front of an order numbered before it', () => {
    const now = 1_800_000_000_000
    const places = placeBetween([], ['x'], 0, -now)
    expect(rankOf(undefined, { id: 'y', createdAt: now + 60_000 })).toBeLessThan(places.x!)
  })

  it('puts what moves between its neighbours, or numbers the list anew without room', () => {
    const list = [
      { id: 'a', rank: 1 },
      { id: 'b', rank: 2 },
    ]
    const between = placeBetween(list, ['x', 'y'], 1, 0)
    expect(sorted({ a: 1, b: 2, ...between })).toEqual(['a', 'x', 'y', 'b'])
    const tight = placeBetween([list[0]!, { id: 'b', rank: 1.000001 }], ['x'], 1, 0)
    expect(sorted(tight)).toEqual(['a', 'x', 'b'])
    expect(sorted({ a: 1, b: 2, ...placeBetween(list, ['x'], 0, 0) })).toEqual(['x', 'a', 'b'])
    expect(sorted({ a: 1, b: 2, ...placeBetween(list, ['x'], 2, 0) })).toEqual(['a', 'b', 'x'])
  })
})
