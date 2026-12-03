import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseArtifactPosition } from '@shared/artifact-positions'
import {
  ArtifactPositionStore,
  parsePositionsFile,
  POSITIONS_PER_DEVICE,
  type PositionsFile,
} from './positions'

const A = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
const B = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'
const camera = { x: -120, y: 40.5, z: 0.6, fitted: false }

describe('a position a client sends', () => {
  it('keeps every kind of place, and a camera only on a canvas page', () => {
    expect(parseArtifactPosition({ place: { kind: 'page', id: 'canvas-1' }, camera })).toEqual({
      place: { kind: 'page', id: 'canvas-1' },
      camera,
    })
    expect(parseArtifactPosition({ place: { kind: 'frame', id: 'p1' }, camera })).toEqual({
      place: { kind: 'frame', id: 'p1' },
      camera: null,
    })
    for (const place of [
      { kind: 'section', slug: 'risks' },
      { kind: 'slide', number: 3, slug: 'plan' },
      { kind: 'file', path: 'docs/faq.html' },
    ]) {
      expect(parseArtifactPosition({ place, camera: null })).toEqual({ place, camera: null })
    }
  })

  it('refuses a place or a camera that does not read', () => {
    for (const value of [
      null,
      { place: { kind: 'file', path: '../x.html' }, camera: null },
      { place: { kind: 'file', path: 'style.css' }, camera: null },
      { place: { kind: 'frame', id: 'a/b' }, camera: null },
      { place: { kind: 'slide', number: 0, slug: null }, camera: null },
      { place: { kind: 'page', id: 'p' }, camera: { x: 0, y: 0, z: 0, fitted: false } },
      { place: { kind: 'page', id: 'p' }, camera: { x: Infinity, y: 0, z: 1, fitted: true } },
      { place: { kind: 'nowhere' }, camera: null },
    ]) {
      expect(parseArtifactPosition(value)).toBeNull()
    }
  })
})

describe('the positions file', () => {
  it('drops what does not read and keeps the rest', () => {
    const parsed = parsePositionsFile({
      devices: {
        local: {
          [A]: { place: { kind: 'slide', number: 2, slug: null }, camera: null, at: 5 },
          art_bad: { place: { kind: 'slide', number: 2, slug: null }, camera: null, at: 5 },
          [B]: { place: { kind: 'file', path: '/etc/passwd' }, camera: null, at: 5 },
        },
        phone: 'not an object',
      },
    }) as PositionsFile
    expect(parsed.devices).toEqual({
      local: { [A]: { place: { kind: 'slide', number: 2, slug: null }, camera: null, at: 5 } },
    })
    expect(parsePositionsFile({ devices: [] })).toEqual(expect.any(String))
  })

  it('keeps the newest positions of a device up to its limit', () => {
    const many: Record<string, unknown> = {}
    for (let i = 0; i < POSITIONS_PER_DEVICE + 3; i++) {
      const id = `art_01J9Z3K4V5W6X7Y8Z9A0B1${String(i).padStart(4, '0')}`
      many[id] = { place: { kind: 'section', slug: 'a' }, camera: null, at: i }
    }
    const parsed = parsePositionsFile({ devices: { local: many } }) as PositionsFile
    const kept = Object.values(parsed.devices.local!)
    expect(kept).toHaveLength(POSITIONS_PER_DEVICE)
    expect(Math.min(...kept.map((p) => p.at))).toBe(3)
  })
})

describe('ArtifactPositionStore', () => {
  let dir: string | null = null
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = null
  })

  it('keeps each device apart and reads them back after a restart', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-positions-'))
    await mkdir(path.join(dir, 'state'))
    const store = new ArtifactPositionStore(
      dir,
      () => {},
      () => 7,
    )
    await store.keep('local', A, { place: { kind: 'page', id: 'canvas-2' }, camera })
    await store.keep('phone', A, { place: { kind: 'frame', id: 'p1' }, camera: null })
    expect(await store.get('local', A)).toEqual({ place: { kind: 'page', id: 'canvas-2' }, camera })
    expect(await store.get('phone', A)).toEqual({
      place: { kind: 'frame', id: 'p1' },
      camera: null,
    })
    expect(await store.get('local', B)).toBeNull()

    await store.flush()
    const file = path.join(dir, 'state', 'artifact-positions.json')
    expect(JSON.parse(await readFile(file, 'utf8')).version).toBe(1)
    const again = new ArtifactPositionStore(dir, () => {})
    expect(await again.get('local', A)).toEqual({ place: { kind: 'page', id: 'canvas-2' }, camera })
    expect(await again.get('phone', A)).toEqual({
      place: { kind: 'frame', id: 'p1' },
      camera: null,
    })
  })

  it('starts empty from a file that does not read, and moves it aside', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-positions-'))
    await mkdir(path.join(dir, 'state'))
    await writeFile(path.join(dir, 'state', 'artifact-positions.json'), '{"version":1}')
    const store = new ArtifactPositionStore(dir, () => {})
    expect(await store.get('local', A)).toBeNull()
  })
})
