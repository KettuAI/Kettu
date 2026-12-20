import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkFolder } from './publish-check'
import { PublishStaging } from './publish-staging'
import { readTarball } from './tarball'
import { tarball } from '../testing/tarball'

const APP = '0.3.0'

const VALID_THEME_JSON = JSON.stringify({
  kettuTheme: 2,
  name: 'Paper Midnight',
  version: '1.0.0',
  description: 'Warm ink surfaces with high contrast.',
  light: {
    colors: {
      'bg-app': '#faf7f2',
      'bg-surface': '#ffffff',
      'text-primary': '#26233a',
    },
  },
  dark: {
    colors: {
      'bg-app': '#191724',
      'bg-surface': '#1f1d2e',
      'text-primary': '#e0def4',
    },
  },
  options: [
    {
      id: 'contrast',
      label: 'Contrast',
      type: 'choice',
      default: 'standard',
      choices: [{ value: 'standard', label: 'Standard' }],
    },
  ],
})

const VALID_PLUGIN_JSON = JSON.stringify({
  $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
  name: 'sample-plugin',
  version: '1.0.0',
  description: 'A sample plugin for multi-package discovery.',
  extensions: { 'sh.kettu': { format: 1, title: 'Sample Plugin' } },
})

let base: string
let staging: PublishStaging
let nowMs: number

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'kettu-staging-test-'))
  nowMs = 1_700_000_000_000
  staging = new PublishStaging({
    baseDir: path.join(base, 'staging'),
    ttlMs: 10_000,
    now: () => nowMs,
  })
})

afterEach(async () => {
  await staging.disposeAll()
  await rm(base, { recursive: true, force: true })
})

async function exists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

describe('PublishStaging', () => {
  it('stages a GitHub theme snapshot, filters repo noise, checks cleanly, and cleans up on discard', async () => {
    const gz = gzipSync(
      tarball([
        { name: 'repo-main/README.md', data: '# Theme repo\n' },
        { name: 'repo-main/themes/midnight/theme.json', data: VALID_THEME_JSON },
        { name: 'repo-main/themes/midnight/README.md', data: 'extra' },
      ]),
    )
    const parsed = await readTarball(gz, { unpackedBytes: 10 * 1024 * 1024 })
    const dir = await staging.stageTarballFolder(parsed, 'themes/midnight', undefined, {
      themeOnly: true,
    })

    expect(staging.isStagedPath(dir)).toBe(true)
    const checked = await checkFolder(dir, APP)
    expect(checked.problems).toEqual([])
    expect(checked.kind).toBe('theme')
    expect(checked.name).toBe('Paper Midnight')
    expect(checked.theme).toMatchObject({
      format: 2,
      optionsCount: 1,
      hasCss: false,
      modes: ['light', 'dark'],
    })

    expect(await staging.discard(dir)).toBe(true)
    expect(staging.isStagedPath(dir)).toBe(false)
    expect(await exists(dir)).toBe(false)
  })

  it('rejects path escape in subpath and never deletes arbitrary paths outside staging', async () => {
    const gz = gzipSync(tarball([{ name: 'repo-main/theme.json', data: VALID_THEME_JSON }]))
    const parsed = await readTarball(gz, { unpackedBytes: 10 * 1024 * 1024 })
    await expect(staging.stageTarballFolder(parsed, '../outside')).rejects.toThrow(/Unsafe/)

    const outside = path.join(base, 'user-files')
    await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, 'keep.txt'), 'important')
    expect(staging.isStagedPath(outside)).toBe(false)
    expect(await staging.discard(outside)).toBe(false)
    expect(await exists(path.join(outside, 'keep.txt'))).toBe(true)
  })

  it('stages a wrapped .zip archive safely, rejects zip bombs/traversal, and expires old staging dirs', async () => {
    const zip = new JSZip()
    zip.file('paper-midnight/theme.json', VALID_THEME_JSON)
    const buf = await zip.generateAsync({ type: 'nodebuffer' })
    const dir = await staging.stageZipBuffer(buf)
    const checked = await checkFolder(dir, APP)
    expect(checked.problems).toEqual([])
    expect(checked.kind).toBe('theme')

    // Exceeding byte limit fails cleanly.
    const bigZip = new JSZip()
    bigZip.file('a.txt', 'x'.repeat(2048))
    const bigBuf = await bigZip.generateAsync({ type: 'nodebuffer' })
    await expect(staging.stageZipBuffer(bigBuf, { maxBytes: 512 })).rejects.toThrow(/exceeds/)

    // TTL expiration sweeps the earlier staged directory.
    nowMs += 20_000
    await staging.sweepExpired()
    expect(await exists(dir)).toBe(false)
  })

  it('tracks multi-package .zip candidates inside staging and removes the full staging root on discard', async () => {
    const makeMultiZip = async () => {
      const zip = new JSZip()
      zip.file('plugins/sample/plugin.json', VALID_PLUGIN_JSON)
      zip.file('themes/midnight/theme.json', VALID_THEME_JSON)
      return zip.generateAsync({ type: 'nodebuffer' })
    }

    const dir = await staging.stageZipBuffer(await makeMultiZip())
    const checked = await checkFolder(dir, APP)
    expect(checked.kind).toBeNull()
    expect(checked.problems).toEqual([])
    expect(checked.candidates.map((c) => [c.kind, c.subpath])).toEqual([
      ['agent-plugin', 'plugins/sample'],
      ['theme', 'themes/midnight'],
    ])

    for (const candidate of checked.candidates) {
      expect(candidate.path).toBeTruthy()
      expect(staging.isStagedPath(candidate.path!)).toBe(true)
      const subChecked = await checkFolder(candidate.path!, APP)
      expect(subChecked.problems).toEqual([])
      expect(subChecked.kind).toBe(candidate.kind)
    }

    // Discarding the top-level staging root removes all unpacked subpackages.
    expect(await staging.discard(dir)).toBe(true)
    expect(staging.isStagedPath(dir)).toBe(false)
    expect(staging.isStagedPath(checked.candidates[0]!.path!)).toBe(false)
    expect(await exists(dir)).toBe(false)

    // Discarding via a candidate subpath also removes the entire top-level staging root.
    const dir2 = await staging.stageZipBuffer(await makeMultiZip())
    const checked2 = await checkFolder(dir2, APP)
    const themePath = checked2.candidates.find((c) => c.kind === 'theme')!.path!
    expect(staging.isStagedPath(themePath)).toBe(true)
    expect(await staging.discard(themePath)).toBe(true)
    expect(staging.isStagedPath(dir2)).toBe(false)
    expect(await exists(dir2)).toBe(false)
  })
})

describe('checkFolder enhancements', () => {
  it('discovers multi-package local subpackages as publish candidates and accepts single-file .json themes', async () => {
    const multiRoot = path.join(base, 'multi')
    await mkdir(path.join(multiRoot, 'plugins', 'sample'), { recursive: true })
    await mkdir(path.join(multiRoot, 'themes', 'midnight'), { recursive: true })
    await writeFile(path.join(multiRoot, 'plugins', 'sample', 'plugin.json'), VALID_PLUGIN_JSON)
    await writeFile(path.join(multiRoot, 'themes', 'midnight', 'theme.json'), VALID_THEME_JSON)

    const multi = await checkFolder(multiRoot, APP)
    expect(multi.kind).toBeNull()
    expect(multi.problems).toEqual([])
    expect(multi.candidates.map((c) => [c.kind, c.subpath])).toEqual([
      ['agent-plugin', 'plugins/sample'],
      ['theme', 'themes/midnight'],
    ])

    const singleTheme = path.join(base, 'solo-theme.json')
    await writeFile(singleTheme, VALID_THEME_JSON)
    const solo = await checkFolder(singleTheme, APP)
    expect(solo.problems).toEqual([])
    expect(solo.kind).toBe('theme')
    expect(solo.name).toBe('Paper Midnight')
    expect(solo.theme?.format).toBe(2)
  })
})
