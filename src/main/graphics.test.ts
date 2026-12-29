import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Theme } from '@shared/themes'
import { Graphics, parseGraphics } from './graphics'
import { resolveWindowMaterial } from './theme-window'

let folder = ''
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'kettu-graphics-'))
})
afterEach(() => rm(folder, { recursive: true, force: true }))

const DEFAULTS = { acceleration: true, active: true, crashedLastRun: false }

test('keeps acceleration on for a missing or damaged file', async () => {
  expect(new Graphics(folder).status()).toEqual(DEFAULTS)
  for (const text of ['', '{', 'null', '[]', '{"acceleration":"no","crashedAt":"x"}']) {
    expect(parseGraphics(text)).toEqual({ acceleration: true, crashedAt: null })
  }
  await writeFile(join(folder, 'graphics.json'), '{"acceleration":')
  expect(new Graphics(folder).status()).toEqual(DEFAULTS)
})

test('tells the next start of two crashes close together, until the user answers', async () => {
  const run = new Graphics(folder)
  run.crashed(1_000)
  run.crashed(1_000 + 11 * 60_000)
  expect(new Graphics(folder).status()).toEqual(DEFAULTS)
  run.crashed(1_000 + 12 * 60_000)
  // This run says nothing: its window may be gone at any moment.
  expect(run.status()).toEqual(DEFAULTS)

  const next = new Graphics(folder)
  expect(next.status()).toEqual({ ...DEFAULTS, crashedLastRun: true })
  await next.dismissNotice()
  expect(next.status()).toEqual(DEFAULTS)
  expect(new Graphics(folder).status()).toEqual(DEFAULTS)
})

test('applies the choice at the next start', async () => {
  const run = new Graphics(folder)
  expect(await run.setAcceleration(false)).toEqual({
    acceleration: false,
    active: true,
    crashedLastRun: false,
  })
  expect(new Graphics(folder).status()).toEqual({
    acceleration: false,
    active: false,
    crashedLastRun: false,
  })
  expect(JSON.parse(await readFile(join(folder, 'graphics.json'), 'utf8'))).toEqual({
    version: 1,
    acceleration: false,
    crashedAt: null,
  })
})

test('saves the choice and the closed notice at the same time', async () => {
  await writeFile(join(folder, 'graphics.json'), '{"crashedAt":1}')
  const run = new Graphics(folder)
  await Promise.all([run.setAcceleration(false), run.dismissNotice(), run.dismissNotice()])
  expect(parseGraphics(await readFile(join(folder, 'graphics.json'), 'utf8'))).toEqual({
    acceleration: false,
    crashedAt: null,
  })
})

test('forces opaque Windows window material when hardware acceleration is disabled (#13483)', () => {
  const acrylicTheme = {
    window: { material: 'acrylic' },
  } as unknown as Theme
  const micaTheme = {
    window: { material: 'mica' },
  } as unknown as Theme

  expect(resolveWindowMaterial(acrylicTheme, 'dark', 'win32', false, true)).toEqual({
    kind: 'material',
    material: 'acrylic',
  })
  expect(resolveWindowMaterial(micaTheme, 'dark', 'win32', false, true)).toEqual({
    kind: 'material',
    material: 'mica',
  })
  expect(resolveWindowMaterial(acrylicTheme, 'dark', 'win32', false, false)).toEqual({
    kind: 'opaque',
  })
  expect(resolveWindowMaterial(micaTheme, 'dark', 'win32', false, false)).toEqual({
    kind: 'opaque',
  })
})
