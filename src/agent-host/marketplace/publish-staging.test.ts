import { access, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketCall, MarketMine, MarketResults, MineListing } from '@shared/market-publish'
import { claudePluginFiles, writeFiles as writeTree } from '../plugins/claude-plugin-fixture'
import { PluginConverter } from './plugin-conversions'
import { checkFolder } from './publish-check'
import { PublishDrafts } from './publish-drafts'
import { PublishStaging } from './publish-staging'
import { MarketCallError, MarketTools } from './publish-tools'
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

function makeMineListing(overrides: Partial<MineListing> = {}): MineListing {
  return {
    id: 'pluginlist23',
    handle: 'ada',
    slug: 'release-tools',
    name: 'Release Tools',
    kind: 'agent-plugin',
    description: 'Helpers for cutting a release.',
    visibility: 'private',
    official: false,
    current: '1.2.0',
    icon: null,
    versions: [
      {
        version: '1.2.0',
        notes: '',
        status: 'live',
        bytes: 512,
        files: 5,
        checks: [],
        publishedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
    installs: { total: 0, week: 0, days: [] },
    takenDown: null,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  }
}

function createPublishHarness(options: {
  converter: PluginConverter
  drafts: PublishDrafts
  rejectPublish?: boolean
}) {
  const mine: MarketMine = {
    publisher: { handle: 'ada', since: '2026-11-01' },
    listings: [],
    storage: { bytes: 0, limit: 100_000 },
  }
  const listing = makeMineListing()
  return new MarketTools({
    account: () => ({ name: 'Ada', email: 'ada@example.com' }),
    call: async <K extends MarketCall['kind']>(
      call: Extract<MarketCall, { kind: K }>,
    ): Promise<MarketResults[K]> => {
      if (call.kind === 'mine') return mine as MarketResults[K]
      if (call.kind === 'publish') {
        if (options.rejectPublish) {
          throw new MarketCallError({
            code: 'invalid',
            status: 422,
            message: 'Rejected by marketplace policy',
            problems: [{ message: 'Rejected by marketplace policy' }],
          })
        }
        return listing as MarketResults[K]
      }
      throw new Error(`Unexpected market call: ${call.kind}`)
    },
    ask: () => null,
    settle: vi.fn(),
    tell: vi.fn(),
    drafts: options.drafts,
    changed: vi.fn(),
    agentOf: () => 'claude-code',
    sessionTitle: () => null,
    converter: options.converter,
    appVersion: APP,
    home: os.homedir(),
  })
}

async function createConverter(stagingInstance: PublishStaging): Promise<PluginConverter> {
  return new PluginConverter({
    call: async () => {
      throw new Error('Unexpected converter API call')
    },
    appVersion: APP,
    folder: path.join(base, 'plugin-conversions'),
    staging: stagingInstance,
  })
}

async function stageClaudeTarball(stagingInstance: PublishStaging): Promise<string> {
  const files = claudePluginFiles()
  const gz = gzipSync(
    tarball(
      Object.entries(files).map(([name, data]) => ({
        name: `repo-main/${name}`,
        data,
      })),
    ),
  )
  const parsed = await readTarball(gz, { unpackedBytes: 10 * 1024 * 1024 })
  return stagingInstance.stageTarballFolder(parsed, '')
}

async function stageCodexZip(stagingInstance: PublishStaging): Promise<string> {
  const zip = new JSZip()
  zip.file(
    'codex-pack/.codex-plugin/plugin.json',
    JSON.stringify({
      name: 'codex-helper',
      version: '1.0.0',
      description: 'Codex plugin packaged in a zip.',
    }),
  )
  zip.file(
    'codex-pack/skills/lint/SKILL.md',
    '---\nname: lint\ndescription: Runs project lint checks.\n---\n\nRun lint.\n',
  )
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  return stagingInstance.stageZipBuffer(buf)
}

describe('staged plugin conversion lifecycle (#7693)', () => {
  it('converts a staged GitHub/zip plugin into a tracked PublishStaging dir, removes the superseded source, and cleans up on discard/expiry/dispose', async () => {
    const converter = await createConverter(staging)

    // 1. Staged GitHub Claude Code plugin -> converted output stays inside PublishStaging.
    const stagedDir = await stageClaudeTarball(staging)
    expect(staging.isStagedPath(stagedDir)).toBe(true)

    const converted = await converter.folder(stagedDir)
    expect(converted.staged).toBe(true)
    expect(converted.path).not.toBe(stagedDir)
    expect(converted.path).not.toBe(`${stagedDir}-kettu`)
    expect(await exists(`${stagedDir}-kettu`)).toBe(false)
    expect(staging.isStagedPath(converted.path)).toBe(true)
    // Original superseded staging root was cleaned up immediately.
    expect(staging.isStagedPath(stagedDir)).toBe(false)
    expect(await exists(stagedDir)).toBe(false)
    expect(converter.conversionOf(converted.path)).toEqual(converted.conversion)

    const checked = await checkFolder(converted.path, APP)
    expect(checked.problems).toEqual([])
    expect(checked).toMatchObject({
      kind: 'agent-plugin',
      slug: 'release-tools',
      version: '1.2.0',
    })

    // Cancel discards the tracked converted directory cleanly.
    expect(await staging.discard(converted.path)).toBe(true)
    expect(staging.isStagedPath(converted.path)).toBe(false)
    expect(await exists(converted.path)).toBe(false)

    // 2. Staged .zip Codex plugin -> cleaned up on host shutdown (disposeAll).
    const zipStaged = await stageCodexZip(staging)
    const zipConverted = await converter.folder(zipStaged)
    expect(zipConverted.staged).toBe(true)
    expect(staging.isStagedPath(zipConverted.path)).toBe(true)
    expect(await exists(zipStaged)).toBe(false)
    expect(await exists(`${zipStaged}-kettu`)).toBe(false)

    await staging.disposeAll()
    expect(staging.isStagedPath(zipConverted.path)).toBe(false)
    expect(await exists(zipConverted.path)).toBe(false)

    // 3. Staged converted directory also expires via TTL sweep.
    const ttlStaged = await stageCodexZip(staging)
    const ttlConverted = await converter.folder(ttlStaged)
    expect(await exists(ttlConverted.path)).toBe(true)
    nowMs += 20_000
    await staging.sweepExpired()
    expect(staging.isStagedPath(ttlConverted.path)).toBe(false)
    expect(await exists(ttlConverted.path)).toBe(false)
  })

  it('converts a staged multi-package .zip subpackage into a fresh tracked staging root and discards the superseded archive root', async () => {
    const converter = await createConverter(staging)
    const zip = new JSZip()
    for (const [name, content] of Object.entries(claudePluginFiles())) {
      zip.file(`plugins/claude-pack/${name}`, content)
    }
    zip.file('themes/midnight/theme.json', VALID_THEME_JSON)
    const stagedRoot = await staging.stageZipBuffer(await zip.generateAsync({ type: 'nodebuffer' }))
    const subDir = path.join(stagedRoot, 'plugins', 'claude-pack')
    expect(staging.isStagedPath(subDir)).toBe(true)

    const converted = await converter.folder(subDir)
    expect(converted.staged).toBe(true)
    expect(staging.isStagedPath(converted.path)).toBe(true)
    expect(staging.isStagedPath(stagedRoot)).toBe(false)
    expect(await exists(stagedRoot)).toBe(false)
    expect(await exists(`${subDir}-kettu`)).toBe(false)

    expect(await staging.discard(converted.path)).toBe(true)
    expect(await exists(converted.path)).toBe(false)
  })

  it('preserves file executable permissions when staging converted package files', async () => {
    if (process.platform === 'win32') return
    const converter = await createConverter(staging)
    const files = claudePluginFiles()
    const stagedDir = await staging.stageFiles(
      Object.entries(files).map(([name, text]) => ({
        path: name,
        data: Buffer.from(text),
        mode: text.startsWith('#!') ? 0o755 : 0o644,
      })),
    )

    const converted = await converter.folder(stagedDir)
    const info = await lstat(path.join(converted.path, 'bin', 'server'))
    expect(info.mode & 0o111).toBe(0o111)
  })

  it('keeps the original staged directory intact if conversion fails', async () => {
    const converter = await createConverter(staging)
    const stagedDir = await staging.stageSingleFile('README.md', Buffer.from('# not a plugin\n'))
    await expect(converter.folder(stagedDir)).rejects.toThrow()
    expect(staging.isStagedPath(stagedDir)).toBe(true)
    expect(await exists(stagedDir)).toBe(true)
  })

  it('treats converted staged plugins as ephemeral during publish and rejection, never polluting PublishOrigin or drafts', async () => {
    const converter = await createConverter(staging)
    const userData = path.join(base, 'userdata-staged')
    const drafts = new PublishDrafts(userData, () => {})
    await drafts.ready

    // Successful publish: ephemeral=true -> no PublishOrigin, no drafts, staging cleaned up.
    const stagedOk = await stageClaudeTarball(staging)
    const convertedOk = await converter.folder(stagedOk)
    const okTools = createPublishHarness({ converter, drafts })
    const isStagedOk = staging.isStagedPath(convertedOk.path)
    expect(isStagedOk).toBe(true)
    await okTools.publishFolder(convertedOk.path, {
      draftId: null,
      visibility: 'private',
      notes: null,
      ...(isStagedOk ? { ephemeral: true } : {}),
    })
    if (isStagedOk) await staging.discard(convertedOk.path)

    expect(drafts.origins()).toEqual({})
    expect(drafts.list()).toEqual([])
    expect(staging.isStagedPath(convertedOk.path)).toBe(false)
    expect(await exists(convertedOk.path)).toBe(false)

    // Rejected publish: ephemeral=true -> no persistent draft pointing to temp dir, still tracked for cleanup.
    const stagedReject = await stageClaudeTarball(staging)
    const convertedReject = await converter.folder(stagedReject)
    const rejectTools = createPublishHarness({ converter, drafts, rejectPublish: true })
    const isStagedReject = staging.isStagedPath(convertedReject.path)
    expect(isStagedReject).toBe(true)
    await expect(
      rejectTools.publishFolder(convertedReject.path, {
        draftId: null,
        visibility: 'private',
        notes: null,
        ...(isStagedReject ? { ephemeral: true } : {}),
      }),
    ).rejects.toThrow(/Rejected/)

    expect(drafts.list()).toEqual([])
    expect(drafts.origins()).toEqual({})
    expect(staging.isStagedPath(convertedReject.path)).toBe(true)
    await staging.disposeAll()
    expect(await exists(convertedReject.path)).toBe(false)
  })

  it('keeps non-staged local folder conversion unchanged (sibling -kettu preserved, PublishOrigin and rejected drafts recorded)', async () => {
    const converter = await createConverter(staging)
    const userData = path.join(base, 'userdata-local')
    const drafts = new PublishDrafts(userData, () => {})
    await drafts.ready

    const localDir = path.join(base, 'my-claude-plugin')
    await writeTree(localDir, claudePluginFiles())
    expect(staging.isStagedPath(localDir)).toBe(false)

    const converted = await converter.folder(localDir)
    expect(converted.staged).toBeUndefined()
    expect(converted.path).toBe(`${localDir}-kettu`)
    expect(staging.isStagedPath(converted.path)).toBe(false)
    expect(await exists(localDir)).toBe(true)
    expect(await exists(converted.path)).toBe(true)

    // Staging discard and disposeAll never touch a user-owned converted folder.
    expect(await staging.discard(converted.path)).toBe(false)
    await staging.disposeAll()
    expect(await exists(converted.path)).toBe(true)

    // Publishing records PublishOrigin normally when not staged.
    const okTools = createPublishHarness({ converter, drafts })
    const isStaged = staging.isStagedPath(converted.path)
    expect(isStaged).toBe(false)
    await okTools.publishFolder(converted.path, {
      draftId: null,
      visibility: 'private',
      notes: null,
      ...(isStaged ? { ephemeral: true } : {}),
    })
    expect(drafts.origins()).toEqual({
      pluginlist23: { path: converted.path, sessions: {} },
    })

    // A rejected publish on a local converted folder still records a recoverable draft.
    const rejectTools = createPublishHarness({ converter, drafts, rejectPublish: true })
    await expect(
      rejectTools.publishFolder(converted.path, {
        draftId: null,
        visibility: 'private',
        notes: null,
        ...(isStaged ? { ephemeral: true } : {}),
      }),
    ).rejects.toThrow(/Rejected/)
    expect(drafts.list()).toHaveLength(1)
    expect(drafts.list()[0]!.path).toBe(converted.path)
    expect(await exists(converted.path)).toBe(true)
  })
})
