import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ArtifactShelfPatch } from '@shared/artifact-shelf'
import { ArtifactShelves } from './shelf'

const A = '6f9619ff-8b86-d011-b42d-00c04fc964ff'
const B = '7a1122bb-9c00-4d11-9e22-00c04fc964aa'
const id = (n: number): string => `art_01J9Z3K4V5W6X7Y8Z9A0B1C2D${n}`

let dir: string
let account: string | null
let hidden: string[]
let known: string[]
let told: ArtifactShelfPatch[]

const fileOf = (): string => path.join(dir, 'state', 'artifact-shelf.json')

function shelves(): ArtifactShelves {
  return new ArtifactShelves({
    userDataPath: dir,
    log: () => {},
    account: () => account,
    hidden: () => Promise.resolve(hidden),
    known: () => Promise.resolve(known),
    changed: (patch) => told.push(patch),
  })
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-artifact-shelf-'))
  account = null
  hidden = []
  known = [id(1), id(2), id(3)]
  told = []
})

afterEach(() => rm(dir, { recursive: true, force: true }))

describe('the shelf of the artifacts', () => {
  it('is on disk before a change is answered, and there again after a restart', async () => {
    const patch: ArtifactShelfPatch = {
      folders: { f: { name: 'Designs', rank: 1 } },
      members: { [id(1)]: 'f' },
      pins: { [id(2)]: 3 },
      ranks: { [id(3)]: -4 },
    }
    await shelves().change(patch)
    expect(JSON.parse(await readFile(fileOf(), 'utf8'))).toMatchObject({ version: 1 })
    expect(told).toEqual([patch])
    expect(await shelves().get()).toEqual({
      folders: [{ id: 'f', name: 'Designs', rank: 1 }],
      members: { [id(1)]: 'f' },
      pins: { [id(2)]: 3 },
      ranks: { [id(3)]: -4 },
    })
  })

  it('makes changes sent together one after the other', async () => {
    const shelf = shelves()
    await shelf.change({ folders: { f: { name: 'Designs', rank: 1 } } })
    await Promise.all([1, 2, 3].map((n) => shelf.change({ members: { [id(n)]: 'f' } })))
    expect(Object.keys((await shelf.get()).members)).toHaveLength(3)
  })

  it('refuses a folder that is not there whole, and changes nothing', async () => {
    const shelf = shelves()
    await expect(
      shelf.change({ pins: { [id(1)]: 1 }, members: { [id(1)]: 'gone' } }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(await shelf.get()).toEqual({ folders: [], members: {}, pins: {}, ranks: {} })
    expect(told).toEqual([])
  })

  it("keeps one account's folders and artifacts from another", async () => {
    const shelf = shelves()
    await shelf.change({ folders: { shared: { name: 'Everyone', rank: 1 } } })
    account = A
    await shelf.change({
      folders: { own: { name: 'Secret plans', rank: 2 } },
      members: { [id(1)]: 'own', [id(2)]: 'own' },
      pins: { [id(1)]: 1 },
    })
    // The second artifact is nobody's, so both accounts see it.
    for (const other of [B, null]) {
      account = other
      hidden = [id(1)]
      expect(await shelf.get()).toEqual({
        folders: [{ id: 'shared', name: 'Everyone', rank: 1 }],
        members: {},
        pins: {},
        ranks: {},
      })
      for (const patch of [
        { folders: { own: null } },
        { folders: { own: { name: 'Mine now', rank: 1 } } },
        { members: { [id(2)]: 'own' } },
        { pins: { [id(1)]: null } },
      ]) {
        await expect(shelf.change(patch)).rejects.toMatchObject({ code: 'not_found' })
      }
    }
    account = A
    hidden = []
    expect((await shelves().get()).folders.map((folder) => folder.name)).toEqual([
      'Everyone',
      'Secret plans',
    ])
    expect((await shelf.get()).members).toEqual({ [id(1)]: 'own', [id(2)]: 'own' })
  })

  it('forgets the artifacts gone for good, and no others', async () => {
    const shelf = shelves()
    await shelf.change({ pins: { [id(1)]: 1, [id(2)]: 2 }, ranks: { [id(3)]: 3 } })
    known = [id(2), id(3)]
    await shelf.prune()
    expect(await shelves().get()).toMatchObject({ pins: { [id(2)]: 2 }, ranks: { [id(3)]: 3 } })
  })

  it('never writes over a file of a newer Kettu', async () => {
    await mkdir(path.dirname(fileOf()), { recursive: true })
    const newer = JSON.stringify({ version: 99, folders: [] })
    await writeFile(fileOf(), newer)
    await expect(shelves().change({ pins: { [id(1)]: 1 } })).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(await readFile(fileOf(), 'utf8')).toBe(newer)
  })
})
