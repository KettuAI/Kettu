import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KETTU_BUILTIN_GROUPS } from '@shared/kettu-builtin'
import {
  collectLocalSkillFolders,
  previewLocalSkillBatch,
  runLocalSkillBatchInstall,
  withGivenNames,
} from '@shared/local-skill-batch'
import {
  githubSkillUpdateUrl,
  resolveSkillName,
  skillNameProblem,
  type MarketSkill,
} from '@shared/marketplace'
import type { GuideFlags } from '../guide/guide'
import { tarball } from '../testing/tarball'
import { blobSha } from './github-tree'
import { inspectGithubToAdd, inspectLocalPath } from './inspect'
import {
  SKILL_REPOSITORIES,
  licenseOfText,
  repositoryId,
  type SkillRepositorySpec,
} from './skill-catalog'
import { isIgnoredSkillEntry } from './ignored-entries'
import { MarketSkillsService, skillsCatalogFile, type RepositoryCopy } from './skills'

const SKILL_MD = (name = 'demo-skill', description = 'Demo skill for local import tests.') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`

const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)
const COMMIT_HEAD = 'c'.repeat(40)

function gzTar(entries: { name: string; data: string }[], commit: string): Uint8Array {
  return gzipSync(tarball(entries, commit))
}

let root: string
let userDataPath: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-skills-'))
  userDataPath = path.join(root, 'user-data')
  await mkdir(userDataPath, { recursive: true })
})

afterEach(async () => {
  // A file still being written as the folder goes is tried again.
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function makeService(
  kept: MarketSkill[] = [],
  fetcher?: typeof fetch,
  repositories?: readonly SkillRepositorySpec[],
  now?: () => number,
): MarketSkillsService {
  const log = () => {}
  return new MarketSkillsService({
    userDataPath,
    file: skillsCatalogFile(userDataPath, log),
    log,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    home: root,
    settings: () => kept,
    agents: () => [],
    configFolder: () => null,
    codexSkills: () => Promise.resolve(null),
    kettu: () => Promise.reject(new Error('not used')),
    ...(fetcher ? { fetch: fetcher } : {}),
    ...(repositories ? { repositories } : {}),
    ...(now ? { now } : {}),
  })
}

async function putFiles(base: string, files: Record<string, string | Buffer>): Promise<string> {
  await mkdir(base, { recursive: true })
  await Promise.all(
    Object.entries(files).map(async ([rel, data]) => {
      const target = path.join(base, ...rel.split('/'))
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, data)
    }),
  )
  return base
}

async function createManyFiles(dir: string, count: number): Promise<void> {
  await mkdir(dir, { recursive: true })
  const batchSize = 100
  for (let start = 0; start < count; start += batchSize) {
    const end = Math.min(start + batchSize, count)
    await Promise.all(
      Array.from({ length: end - start }, (_, idx) =>
        writeFile(path.join(dir, `f-${start + idx}.js`), 'module.exports = 1\n'),
      ),
    )
  }
}

async function listRelativeFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
    )
    .sort()
}

describe('isIgnoredSkillEntry', () => {
  const entry = (name: string, kind: 'dir' | 'file' | 'link') => ({
    name,
    isDirectory: () => kind === 'dir',
    isFile: () => kind === 'file',
    isSymbolicLink: () => kind === 'link',
  })

  it('matches dependency/VCS directories and OS metadata files case-insensitively', () => {
    expect(isIgnoredSkillEntry(entry('node_modules', 'dir'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('Node_Modules', 'dir'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('node_modules', 'link'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('.git', 'dir'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('__pycache__', 'dir'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('.venv', 'dir'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('venv', 'dir'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('.DS_Store', 'file'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('Thumbs.db', 'file'))).toBe(true)
    expect(isIgnoredSkillEntry(entry('desktop.ini', 'file'))).toBe(true)
  })

  it('keeps regular files named like ignored dirs and keeps symlinks named like OS metadata files', () => {
    expect(isIgnoredSkillEntry(entry('node_modules', 'file'))).toBe(false)
    expect(isIgnoredSkillEntry(entry('.DS_Store', 'link'))).toBe(false)
    expect(isIgnoredSkillEntry(entry('Thumbs.db', 'link'))).toBe(false)
    expect(isIgnoredSkillEntry(entry('scripts', 'dir'))).toBe(false)
    expect(isIgnoredSkillEntry(entry('SKILL.md', 'file'))).toBe(false)
  })
})

describe('MarketSkillsService local skill import boundaries', () => {
  it('ignores node_modules (including >1000 files and internal symlinks), VCS, Python caches, and OS junk during preview, add, reload, and tree read', async () => {
    const skillDir = path.join(root, 'skills', 'demo-skill')
    await putFiles(skillDir, {
      'SKILL.md': SKILL_MD('demo-skill'),
      'scripts/index.mjs': 'console.log("ok")\n',
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/objects/pack/a': 'x',
      '__pycache__/helper.pyc': Buffer.from([0, 1, 2]),
      '.venv/lib/site.py': 'x = 1\n',
      '.DS_Store': Buffer.from([0, 1, 2]),
      'Thumbs.db': Buffer.from([0, 1, 2]),
      'scripts/node_modules/nested/index.js': 'module.exports = 1\n',
    })
    await createManyFiles(path.join(skillDir, 'node_modules', 'pkg'), 1_050)
    await mkdir(path.join(skillDir, 'node_modules', '.bin'), { recursive: true })
    await symlink(
      path.join(skillDir, 'node_modules', 'pkg', 'f-0.js'),
      path.join(skillDir, 'node_modules', '.bin', 'cli'),
    )

    const kept: MarketSkill[] = []
    const service = makeService(kept)

    const preview = await service.previewLocalSkill(skillDir)
    expect(preview.name).toBe('demo-skill')
    expect(preview.files.map((file) => file.path).sort()).toEqual(['SKILL.md', 'scripts/index.mjs'])

    const tree = await service.skillFiles({ id: 'demo-skill', kind: 'local', path: skillDir })
    expect(tree.files.map((file) => file.path).sort()).toEqual(['SKILL.md', 'scripts/index.mjs'])
    expect(tree.truncated).toBeUndefined()

    const installed = await service.add({ kind: 'local', path: skillDir })
    kept.push(installed)
    expect(installed.name).toBe('demo-skill')
    expect(await listRelativeFiles(service.managedSkillDir(installed))).toEqual([
      'SKILL.md',
      'scripts/index.mjs',
    ])

    await writeFile(path.join(skillDir, 'SKILL.md'), SKILL_MD('demo-skill', 'Updated description.'))
    const reloaded = await service.reloadSkill(installed.id)
    expect(reloaded.description).toBe('Updated description.')
    expect(await listRelativeFiles(service.managedSkillDir(reloaded))).toEqual([
      'SKILL.md',
      'scripts/index.mjs',
    ])
  })

  it('skips symlinked node_modules directories without following them', async () => {
    const externalDeps = path.join(root, 'shared-deps')
    await createManyFiles(externalDeps, 50)
    const skillDir = path.join(root, 'linked-deps-skill')
    await putFiles(skillDir, {
      'SKILL.md': SKILL_MD('linked-deps-skill'),
      'index.js': 'export const ok = true\n',
    })
    await symlink(
      externalDeps,
      path.join(skillDir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )

    const service = makeService()
    const preview = await service.previewLocalSkill(skillDir)
    expect(preview.files.map((file) => file.path).sort()).toEqual(['SKILL.md', 'index.js'])

    const imported = await service.importExternalSkill({ path: skillDir })
    expect(imported.status).toBe('imported')
    if (imported.status === 'imported') {
      expect(await listRelativeFiles(service.managedSkillDir(imported.skill))).toEqual([
        'SKILL.md',
        'index.js',
      ])
    }
  })

  it('still rejects symlinks outside ignored directories, including a symlinked SKILL.md or OS metadata file', async () => {
    const outside = path.join(root, 'outside.txt')
    await writeFile(outside, 'secret')
    const service = makeService()

    const linkedSkillMd = path.join(root, 'symlink-skill-md')
    await mkdir(linkedSkillMd, { recursive: true })
    await symlink(outside, path.join(linkedSkillMd, 'SKILL.md'))
    await expect(service.previewLocalSkill(linkedSkillMd)).rejects.toThrow(/link/i)
    await expect(service.add({ kind: 'local', path: linkedSkillMd })).rejects.toThrow(/link/i)

    const nestedLink = path.join(root, 'nested-link-skill')
    await putFiles(nestedLink, { 'SKILL.md': SKILL_MD('nested-link-skill') })
    await mkdir(path.join(nestedLink, 'scripts'), { recursive: true })
    await symlink(outside, path.join(nestedLink, 'scripts', 'escape.txt'))
    await expect(service.previewLocalSkill(nestedLink)).rejects.toThrow(/link/i)

    const fakeDsStoreLink = path.join(root, 'ds-store-link-skill')
    await putFiles(fakeDsStoreLink, { 'SKILL.md': SKILL_MD('ds-store-link-skill') })
    await symlink(outside, path.join(fakeDsStoreLink, '.DS_Store'))
    await expect(service.previewLocalSkill(fakeDsStoreLink)).rejects.toThrow(/link/i)
  })

  it('still enforces the 1000-file guard on legitimate non-ignored skill files', async () => {
    const hugeSkill = path.join(root, 'huge-skill')
    await putFiles(hugeSkill, { 'SKILL.md': SKILL_MD('huge-skill') })
    await createManyFiles(path.join(hugeSkill, 'assets'), 1_000)

    const service = makeService()
    await expect(service.previewLocalSkill(hugeSkill)).rejects.toThrow(/more than 1000 files/)
    await expect(service.add({ kind: 'local', path: hugeSkill })).rejects.toThrow(
      /more than 1000 files/,
    )
  })

  it('reports a clear subfolder prompt instead of file-count errors when selecting a parent skills directory', async () => {
    const parentSkillsDir = path.join(root, '.agents', 'skills')
    await putFiles(path.join(parentSkillsDir, 'alpha-skill'), {
      'SKILL.md': SKILL_MD('alpha-skill'),
    })
    await putFiles(path.join(parentSkillsDir, 'beta-skill'), {
      'SKILL.md': SKILL_MD('beta-skill'),
    })
    // Exceed the 1000-file limit across child folders so we prove SKILL.md is checked first.
    await createManyFiles(path.join(parentSkillsDir, 'alpha-skill', 'assets'), 600)
    await createManyFiles(path.join(parentSkillsDir, 'beta-skill', 'assets'), 600)

    const service = makeService()
    await expect(service.previewLocalSkill(parentSkillsDir)).rejects.toThrow(
      /has no SKILL\.md, but contains 2 skill subfolders; choose a subfolder containing SKILL\.md/,
    )
    await expect(service.add({ kind: 'local', path: parentSkillsDir })).rejects.toThrow(
      /contains 2 skill subfolders/,
    )
    await expect(service.importExternalSkill({ path: parentSkillsDir })).rejects.toThrow(
      /contains 2 skill subfolders/,
    )
  })

  it('reports singular subfolder prompt for a wrapper folder with one child skill or a repo skills/ dir', async () => {
    const wrapper = path.join(root, 'wrapper')
    await putFiles(path.join(wrapper, 'only-skill'), {
      'SKILL.md': SKILL_MD('only-skill'),
    })
    const service = makeService()
    await expect(service.previewLocalSkill(wrapper)).rejects.toThrow(
      /contains 1 skill subfolder; choose a subfolder containing SKILL\.md/,
    )

    const clonedRepo = path.join(root, 'cloned-repo')
    await putFiles(path.join(clonedRepo, 'skills', 'first-skill'), {
      'SKILL.md': SKILL_MD('first-skill'),
    })
    await putFiles(path.join(clonedRepo, 'skills', 'second-skill'), {
      'SKILL.md': SKILL_MD('second-skill'),
    })
    await expect(service.previewLocalSkill(clonedRepo)).rejects.toThrow(
      /contains 2 skill subfolders; choose a subfolder containing SKILL\.md/,
    )
  })

  it('reports missing SKILL.md before scanning unrelated large folders without SKILL.md', async () => {
    const unrelatedDir = path.join(root, 'unrelated-project')
    await createManyFiles(path.join(unrelatedDir, 'src'), 1_050)

    const service = makeService()
    await expect(service.previewLocalSkill(unrelatedDir)).rejects.toThrow(/has no SKILL\.md$/)
    await expect(service.add({ kind: 'local', path: unrelatedDir })).rejects.toThrow(
      /has no SKILL\.md$/,
    )
  })

  it('reports actual total size and top largest files when a local skill exceeds 50 MB', async () => {
    const skillDir = path.join(root, 'oversized-skill')
    await putFiles(skillDir, {
      'SKILL.md': SKILL_MD('oversized-skill'),
      'assets/model.bin': '',
      'assets/weights.bin': '',
      'data/cache.bin': '',
      'notes/readme.txt': 'small note\n',
    })
    const MB = 1024 * 1024
    await truncate(path.join(skillDir, 'assets/model.bin'), Math.round(48.2 * MB))
    await truncate(path.join(skillDir, 'assets/weights.bin'), Math.round(14.2 * MB))
    await truncate(path.join(skillDir, 'data/cache.bin'), Math.round(3.5 * MB))

    const service = makeService()
    await expect(service.add({ kind: 'local', path: skillDir })).rejects.toThrow(
      /65\.9 MB.*50 MB.*assets\/model\.bin \(48\.2 MB\), assets\/weights\.bin \(14\.2 MB\), data\/cache\.bin \(3\.5 MB\)/,
    )
  })

  it('rounds total size above the 50 MB limit and bounds scanning when also exceeding 1,000 files', async () => {
    const MB = 1024 * 1024
    const barelyOverDir = path.join(root, 'barely-over-skill')
    await putFiles(barelyOverDir, {
      'SKILL.md': SKILL_MD('barely-over-skill'),
      'blob.bin': '',
    })
    await truncate(path.join(barelyOverDir, 'blob.bin'), 50 * MB + 1024)

    const service = makeService()
    await expect(service.add({ kind: 'local', path: barelyOverDir })).rejects.toThrow(
      /50\.1 MB.*50 MB.*blob\.bin \(50\.0 MB\)/,
    )

    const hugeManyDir = path.join(root, 'huge-many-skill')
    await putFiles(hugeManyDir, {
      'SKILL.md': SKILL_MD('huge-many-skill'),
      '00-huge.bin': '',
    })
    await truncate(path.join(hugeManyDir, '00-huge.bin'), 55 * MB)
    await createManyFiles(path.join(hugeManyDir, 'many'), 1_050)

    await expect(service.add({ kind: 'local', path: hugeManyDir })).rejects.toThrow(
      /55\.0 MB\+.*50 MB.*00-huge\.bin \(55\.0 MB\)/,
    )
  })
})

describe('MarketSkillsService renamed local skill reload (#6001)', () => {
  it('keeps the chosen import alias when reloading both with and without the conflicting skill', async () => {
    const originDir = path.join(root, 'external-alpha')
    await putFiles(originDir, {
      'SKILL.md': SKILL_MD('alpha', 'Initial external description.'),
    })

    const existing: MarketSkill = {
      id: 'local:existing-alpha',
      name: 'alpha',
      description: 'Existing alpha skill.',
      source: 'local',
      origin: path.join(root, 'existing-alpha'),
      version: null,
      agents: 'all',
      on: true,
    }
    const kept: MarketSkill[] = [existing]
    const service = makeService(kept)

    const imported = await service.importExternalSkill({ path: originDir, conflict: 'rename' })
    expect(imported.status).toBe('imported')
    if (imported.status !== 'imported') throw new Error('Expected imported result')
    expect(imported.skill.name).toBe('alpha-2')
    kept.push(imported.skill)

    // Update the external source (still declaring `name: alpha`) while the original `alpha` stays installed.
    await putFiles(originDir, {
      'SKILL.md': SKILL_MD('alpha', 'Refreshed description v2.'),
      'notes.md': 'Extra helper notes.\n',
    })

    const reloadedWithConflict = await service.reloadSkill(imported.skill.id)
    expect(reloadedWithConflict.name).toBe('alpha-2')
    expect(reloadedWithConflict.description).toBe('Refreshed description v2.')
    kept[1] = reloadedWithConflict

    const managedMdWithConflict = await readFile(
      path.join(service.managedSkillDir(reloadedWithConflict), 'SKILL.md'),
      'utf8',
    )
    expect(managedMdWithConflict).toContain('name: alpha-2')
    expect(managedMdWithConflict).toContain('description: Refreshed description v2.')
    expect(await listRelativeFiles(service.managedSkillDir(reloadedWithConflict))).toEqual([
      'SKILL.md',
      'notes.md',
    ])

    // Remove the original `alpha` skill and reload again: alias must stay `alpha-2`, not revert to `alpha`.
    kept.splice(0, 1)
    await writeFile(
      path.join(originDir, 'SKILL.md'),
      SKILL_MD('alpha', 'Refreshed description v3.'),
      'utf8',
    )

    const reloadedWithoutConflict = await service.reloadSkill(imported.skill.id)
    expect(reloadedWithoutConflict.name).toBe('alpha-2')
    expect(reloadedWithoutConflict.description).toBe('Refreshed description v3.')
    const managedMdWithoutConflict = await readFile(
      path.join(service.managedSkillDir(reloadedWithoutConflict), 'SKILL.md'),
      'utf8',
    )
    expect(managedMdWithoutConflict).toContain('name: alpha-2')
    expect(managedMdWithoutConflict).toContain('description: Refreshed description v3.')
  })

  it('keeps an explicit custom alias chosen during rename import across reloads', async () => {
    const originDir = path.join(root, 'external-custom')
    await putFiles(originDir, {
      'SKILL.md': SKILL_MD('alpha', 'Original custom source.'),
    })
    const kept: MarketSkill[] = []
    const service = makeService(kept)

    const imported = await service.importExternalSkill({
      path: originDir,
      conflict: 'rename',
      newName: 'alpha-custom',
    })
    expect(imported.status).toBe('imported')
    if (imported.status !== 'imported') throw new Error('Expected imported result')
    expect(imported.skill.name).toBe('alpha-custom')
    kept.push(imported.skill)

    await writeFile(
      path.join(originDir, 'SKILL.md'),
      SKILL_MD('alpha', 'Updated custom source.'),
      'utf8',
    )
    const reloaded = await service.reloadSkill(imported.skill.id)
    expect(reloaded.name).toBe('alpha-custom')
    expect(reloaded.description).toBe('Updated custom source.')
    const managedMd = await readFile(
      path.join(service.managedSkillDir(reloaded), 'SKILL.md'),
      'utf8',
    )
    expect(managedMd).toContain('name: alpha-custom')
  })
})

describe('MarketSkillsService GitHub ref, subfolder, and HEAD updates (#6000, #6004)', () => {
  it('persists ref and subfolder on GitHub installs so multi-skill and non-default branch updates stay pinned', async () => {
    const fetches: string[] = []
    let releaseCommit = COMMIT_A
    let alphaDesc = 'Alpha v1.'
    const kept: MarketSkill[] = []

    const fetcher: typeof fetch = async (input) => {
      const url = String(input)
      fetches.push(url)
      if (url === 'https://codeload.github.com/example/kit/tar.gz/release') {
        return new Response(
          gzTar(
            [
              { name: 'kit-release/skills/alpha/SKILL.md', data: SKILL_MD('alpha', alphaDesc) },
              { name: 'kit-release/skills/beta/SKILL.md', data: SKILL_MD('beta', 'Beta.') },
            ],
            releaseCommit,
          ),
        )
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }

    const service = makeService(kept, fetcher)
    const requested = 'https://github.com/example/kit/tree/release/skills/alpha'
    const installed = await service.add({ kind: 'github', url: requested })
    expect(installed.id).toBe('github:example/kit/skills/alpha')
    expect(installed.name).toBe('alpha')
    expect(installed.origin).toBe(requested)
    expect(installed.version).toBe(COMMIT_A)
    kept.push(installed)

    // Advance the release branch and update using the persisted origin (and update helper).
    releaseCommit = COMMIT_B
    alphaDesc = 'Alpha v2.'
    const updated = await service.add({ kind: 'github', url: githubSkillUpdateUrl(installed) })
    expect(updated.id).toBe(installed.id)
    expect(updated.origin).toBe(requested)
    expect(updated.version).toBe(COMMIT_B)
    expect(updated.description).toBe('Alpha v2.')
    expect(fetches).toEqual([
      'https://codeload.github.com/example/kit/tar.gz/release',
      'https://codeload.github.com/example/kit/tar.gz/release',
    ])

    // Single-skill non-default branch install must not switch to HEAD on update or update-check.
    const branchFetches: string[] = []
    let branchCommit = COMMIT_A
    const keptBranch: MarketSkill[] = []
    const branchService = makeService(keptBranch, async (input) => {
      const url = String(input)
      branchFetches.push(url)
      if (url === 'https://codeload.github.com/example/solo/tar.gz/release') {
        return new Response(
          gzTar(
            [{ name: 'solo-release/SKILL.md', data: SKILL_MD('solo', 'Release.') }],
            branchCommit,
          ),
        )
      }
      if (url === 'https://codeload.github.com/example/solo/tar.gz/HEAD') {
        return new Response(
          gzTar([{ name: 'solo-head/SKILL.md', data: SKILL_MD('solo', 'Head.') }], COMMIT_HEAD),
        )
      }
      if (url === 'https://api.github.com/repos/example/solo/commits/release') {
        return new Response(COMMIT_B)
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    const released = await branchService.add({
      kind: 'github',
      url: 'https://github.com/example/solo/tree/release',
    })
    expect(released.origin).toBe('https://github.com/example/solo/tree/release')
    expect(released.version).toBe(COMMIT_A)
    keptBranch.push(released)

    const checked = await branchService.checkSkillUpdates()
    expect(checked.updates[released.id]).toEqual({
      id: released.id,
      current: COMMIT_A,
      latest: COMMIT_B,
      hasUpdate: true,
    })

    branchCommit = COMMIT_B
    const updatedBranch = await branchService.add({
      kind: 'github',
      url: githubSkillUpdateUrl(released),
    })
    expect(updatedBranch.origin).toBe('https://github.com/example/solo/tree/release')
    expect(updatedBranch.version).toBe(COMMIT_B)
    expect(branchFetches).toEqual([
      'https://codeload.github.com/example/solo/tar.gz/release',
      'https://api.github.com/repos/example/solo/commits/release',
      'https://codeload.github.com/example/solo/tar.gz/release',
    ])
  })

  it('reconstructs subfolder when updating a legacy root-only GitHub skill record', async () => {
    const legacy: MarketSkill = {
      id: 'github:example/kit/skills/alpha',
      name: 'alpha',
      description: 'Legacy alpha.',
      source: 'github',
      origin: 'https://github.com/example/kit',
      version: COMMIT_A,
      agents: 'all',
      on: true,
    }
    const kept: MarketSkill[] = [legacy]
    const service = makeService(kept, async (input) => {
      const url = String(input)
      if (url === 'https://codeload.github.com/example/kit/tar.gz/HEAD') {
        return new Response(
          gzTar(
            [
              { name: 'kit-head/skills/alpha/SKILL.md', data: SKILL_MD('alpha', 'Updated alpha.') },
              { name: 'kit-head/skills/beta/SKILL.md', data: SKILL_MD('beta', 'Beta.') },
            ],
            COMMIT_B,
          ),
        )
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    const updated = await service.add({ kind: 'github', url: githubSkillUpdateUrl(legacy) })
    expect(updated.id).toBe(legacy.id)
    expect(updated.version).toBe(COMMIT_B)
    expect(updated.description).toBe('Updated alpha.')
    expect(updated.origin).toBe('https://github.com/example/kit/tree/HEAD/skills/alpha')
  })

  it('queries HEAD rather than hardcoded main when checking updates for default-branch GitHub skills', async () => {
    for (const kind of ['non-main-default', 'stale-main-branch'] as const) {
      const kept: MarketSkill[] = []
      const calls: string[] = []
      const service = makeService(kept, async (input) => {
        const url = String(input)
        calls.push(url)
        if (url === 'https://codeload.github.com/example/kit/tar.gz/HEAD') {
          return new Response(
            gzTar(
              [{ name: 'kit-head/SKILL.md', data: SKILL_MD('alpha', 'Root skill.') }],
              COMMIT_A,
            ),
          )
        }
        if (url === 'https://api.github.com/repos/example/kit/commits/main') {
          if (kind === 'non-main-default') return new Response('', { status: 404 })
          return new Response(COMMIT_A)
        }
        if (url === 'https://api.github.com/repos/example/kit/commits/HEAD') {
          return new Response(COMMIT_B)
        }
        throw new Error(`Unexpected fetch URL: ${url}`)
      })

      const installed = await service.add({ kind: 'github', url: 'https://github.com/example/kit' })
      expect(installed.origin).toBe('https://github.com/example/kit')
      expect(installed.version).toBe(COMMIT_A)
      kept.push(installed)

      const result = (await service.checkSkillUpdates()).updates[installed.id]
      expect(result).toEqual({
        id: installed.id,
        current: COMMIT_A,
        latest: COMMIT_B,
        hasUpdate: true,
      })
      expect(calls).toEqual([
        'https://codeload.github.com/example/kit/tar.gz/HEAD',
        'https://api.github.com/repos/example/kit/commits/HEAD',
      ])

      // Batch checkSkillUpdates() skips disabled skills while single-skill checks still inspect them.
      kept[0] = { ...installed, on: false }
      const batchOff = await service.checkSkillUpdates()
      expect(batchOff.updates).toEqual({})

      const targetedOff = await service.checkSkillUpdates([installed.id])
      expect(targetedOff.updates[installed.id]).toEqual({
        id: installed.id,
        current: COMMIT_A,
        latest: COMMIT_B,
        hasUpdate: true,
      })
    }
  })
})

describe('内置 kettu-* Skills 随能力组与单关裁剪的落盘与 Agent 注入 (#6109)', () => {
  function makeBuiltinService(getFlags: () => GuideFlags): MarketSkillsService {
    const log = () => {}
    return new MarketSkillsService({
      userDataPath,
      file: skillsCatalogFile(userDataPath, log),
      log,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      home: root,
      settings: () => [],
      agents: () => ['codex', 'claude-code', 'opencode', 'pi'],
      configFolder: () => null,
      codexSkills: () => Promise.resolve(null),
      kettu: () => Promise.reject(new Error('not used')),
      ownSkills: getFlags,
      kettuOn: () => true,
    })
  }

  it('仅保留 genui 组时，Codex/Pi/Claude/OpenCode 仅拿到 kettu-genui 且不含已关能力引用', async () => {
    const flags: GuideFlags = {
      computer: false,
      market: false,
      suggest: false,
      memory: false,
      passwords: false,
      disabledGroups: KETTU_BUILTIN_GROUPS.filter((g) => g !== 'genui'),
    }
    const service = makeBuiltinService(() => flags)
    await service.sync()

    const codexOpts = await service.sessionOptions('codex', true)
    expect(codexOpts.skillRoots).toHaveLength(1)
    const entries = await readdir(codexOpts.skillRoots![0]!)
    expect(entries).toEqual(['kettu-genui'])
    const genuiMd = await readFile(
      path.join(codexOpts.skillRoots![0]!, 'kettu-genui', 'SKILL.md'),
      'utf8',
    )
    expect(genuiMd).not.toContain('create_artifact')
    expect(genuiMd).not.toContain('request_decision')

    const claudeOpts = await service.sessionOptions('claude-code', true)
    expect(claudeOpts.localPlugins).toHaveLength(1)
    const claudeLinks = await readdir(path.join(claudeOpts.localPlugins![0]!, 'skills'))
    expect(claudeLinks).toEqual(['kettu-genui'])

    const ocEnv = service.launchEnv('opencode', {})
    expect(ocEnv.OPENCODE_CONFIG_CONTENT).toBeDefined()
    expect(JSON.parse(ocEnv.OPENCODE_CONFIG_CONTENT!).skills).toEqual(codexOpts.skillRoots)
  })

  it('全部内置 Skills 关闭时，sync 正常完成不抛 ENOENT，且所有目录型 Agent 不注入空技能目录', async () => {
    const flags: GuideFlags = {
      computer: false,
      market: false,
      suggest: false,
      memory: false,
      passwords: false,
      disabledGroups: [...KETTU_BUILTIN_GROUPS],
    }
    const service = makeBuiltinService(() => flags)
    await expect(service.sync()).resolves.toBeUndefined()

    expect(await service.sessionOptions('codex', true)).toEqual({ skillRoots: [] })
    expect(await service.sessionOptions('pi', true)).toEqual({ skillRoots: [] })
    expect(await service.sessionOptions('claude-code', true)).toEqual({})
    expect(service.launchEnv('opencode', {})).toEqual({})
  })
})

describe('skill update rollback', () => {
  it('saves previous version on update, surfaces recentUpdates, and rolls back files and version', async () => {
    let clock = Date.UTC(2026, 11, 18, 10, 0, 0)
    const kept: MarketSkill[] = []
    let currentVersion = '1.0.0'
    let currentBody = '# v1 instructions\n'
    const log = () => {}

    const service = new MarketSkillsService({
      userDataPath,
      file: skillsCatalogFile(userDataPath, log),
      log,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      home: root,
      settings: () => kept,
      agents: () => [],
      configFolder: () => null,
      codexSkills: () => Promise.resolve(null),
      kettu: async (id) => ({
        listing: {
          id,
          kind: 'skill',
          slug: 'frontend-design',
          handle: 'kettu',
          name: 'Frontend design',
          summary: 'Build polished interfaces.',
          version: currentVersion,
        } as never,
        files: [
          {
            path: 'SKILL.md',
            data: Buffer.from(
              `---\nname: frontend-design\ndescription: Version ${currentVersion}\n---\n\n${currentBody}`,
            ),
            sha256: '',
          },
        ],
      }),
      now: () => clock,
    })

    // Initial install does not create a rollback entry.
    const installed = await service.add({ kind: 'kettu', id: 'lst-fd' })
    kept.push(installed)
    expect(await service.recentUpdates()).toEqual([])

    // Update to 1.1.0 backs up 1.0.0 and surfaces it in recentUpdates.
    clock += 2 * 24 * 60 * 60 * 1000
    currentVersion = '1.1.0'
    currentBody = '# v2 instructions\n'
    const updated = await service.add({ kind: 'kettu', id: 'lst-fd' })
    kept[0] = { ...updated, agents: ['claude-code'], on: false }

    const recent = await service.recentUpdates()
    expect(recent).toEqual([
      {
        id: installed.id,
        name: 'frontend-design',
        fromVersion: '1.0.0',
        toVersion: '1.1.0',
        updatedAt: clock,
      },
    ])

    const v2Text = await readFile(path.join(service.managedSkillDir(updated), 'SKILL.md'), 'utf8')
    expect(v2Text).toContain('# v2 instructions')

    // Roll back restores v1 files & version while keeping current agents and enabled state.
    const restored = await service.rollBackSkill(installed.id)
    expect(restored.version).toBe('1.0.0')
    expect(restored.description).toBe('Version 1.0.0')
    expect(restored.agents).toEqual(['claude-code'])
    expect(restored.on).toBe(false)

    const v1Text = await readFile(path.join(service.managedSkillDir(restored), 'SKILL.md'), 'utf8')
    expect(v1Text).toContain('# v1 instructions')
    expect(await service.recentUpdates()).toEqual([])
  })
})

describe('a refused or failed skill change', () => {
  const ID = 'kettu:lst-fd'

  /** A skill at v2 with its v1 to roll back to; `next` is what the Marketplace then lists. */
  async function updatedSkill() {
    const kept: MarketSkill[] = []
    const next = { name: 'alpha', version: '1.0.0' }
    const log = () => {}
    const service = new MarketSkillsService({
      userDataPath,
      file: skillsCatalogFile(userDataPath, log),
      log,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      home: root,
      settings: () => kept,
      agents: () => [],
      configFolder: () => null,
      codexSkills: () => Promise.resolve(null),
      kettu: async (id) => ({
        listing: { id, kind: 'skill', slug: 'fd', handle: 'kettu', version: next.version } as never,
        files: [
          {
            path: 'SKILL.md',
            data: Buffer.from(SKILL_MD(next.name, `Version ${next.version}`)),
            sha256: '',
          },
        ],
      }),
    })
    const save = async (skill: MarketSkill) => {
      kept.splice(0, 1, skill)
    }
    kept.push({ ...(await service.add({ kind: 'kettu', id: 'lst-fd' })), agents: ['codex'] })
    expect(kept[0]!.id).toBe(ID)
    kept[0]!.on = false
    Object.assign(next, { name: 'beta', version: '2.0.0' })
    await service.add({ kind: 'kettu', id: 'lst-fd' }, save)
    expect(kept[0]).toMatchObject({ name: 'beta', version: '2.0.0', agents: ['codex'], on: false })
    return { service, kept, next, save }
  }

  /** Every file under the skills and their backups, with its text, and the backups' entries. */
  async function state(service: MarketSkillsService) {
    await service.flush()
    const market = path.join(userDataPath, 'marketplace')
    const files = await Promise.all(
      (await listRelativeFiles(market)).map(async (file) => [
        file,
        await readFile(path.join(market, file), 'utf8'),
      ]),
    )
    const entries = await readFile(
      path.join(userDataPath, 'state', 'market-skill-rollbacks.json'),
      'utf8',
    )
    return { files, entries }
  }

  it('refuses a rollback to a taken name before touching anything', async () => {
    const { service, kept, save } = await updatedSkill()
    kept.push({ ...kept[0]!, id: 'local:other', name: 'alpha', origin: '/elsewhere' })
    const settings = structuredClone(kept)
    const before = await state(service)
    expect(before.files).toHaveLength(2)

    await expect(service.rollBackSkill(ID, save)).rejects.toMatchObject({ code: 'conflict' })
    expect(await state(service)).toEqual(before)
    expect(kept).toEqual(settings)
  })

  it('puts everything back when the settings refuse a rollback, update or replacement', async () => {
    const { service, kept, next, save } = await updatedSkill()
    const settings = structuredClone(kept)
    const before = await state(service)
    const refuse = async () => {
      // A sync while the folders are aside leaves them alone.
      await service.sync()
      throw new Error('settings refused')
    }

    await expect(service.rollBackSkill(ID, refuse)).rejects.toThrow('settings refused')
    expect(await state(service)).toEqual(before)

    next.version = '3.0.0'
    await expect(service.add({ kind: 'kettu', id: 'lst-fd' }, refuse)).rejects.toThrow(
      'settings refused',
    )
    expect(await state(service)).toEqual(before)

    const folder = await putFiles(path.join(root, 'from', 'beta'), { 'SKILL.md': SKILL_MD('beta') })
    await expect(
      service.importExternalSkill({ path: folder, conflict: 'replace' }, refuse),
    ).rejects.toThrow('settings refused')
    expect(await state(service)).toEqual(before)
    await expect(service.reloadSkill(ID, refuse)).rejects.toThrow('settings refused')
    expect(await state(service)).toEqual(before)
    expect(kept).toEqual(settings)

    await service.rollBackSkill(ID, save)
    expect(kept[0]).toMatchObject({ name: 'alpha', version: '1.0.0', agents: ['codex'], on: false })
    expect((await state(service)).files).toHaveLength(1)
  })

  it('says when the folders could not go back, and puts them back on a retry', async () => {
    const { service, kept, save } = await updatedSkill()
    const target = path.dirname(service.managedSkillDir(kept[0]!))
    const away = path.join(root, 'away')
    await expect(
      service.rollBackSkill(ID, async () => {
        await rename(target, away)
        throw new Error('settings refused')
      }),
    ).rejects.toMatchObject({ code: 'internal', message: expect.stringContaining('put back') })

    await rename(away, target)
    await service.rollBackSkill(ID, save)
    expect(kept[0]).toMatchObject({ name: 'alpha', version: '1.0.0' })
  })
})

describe('undo of a skill removal', () => {
  it('keeps a removed local skill for the grace, so it comes back without its folder', async () => {
    const kept: MarketSkill[] = []
    let clock = Date.now() + 24 * 60 * 60 * 1000
    const log = () => {}
    const service = new MarketSkillsService({
      userDataPath,
      file: skillsCatalogFile(userDataPath, log),
      log,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      home: root,
      settings: () => kept,
      agents: () => [],
      configFolder: () => null,
      codexSkills: () => Promise.resolve(null),
      kettu: () => Promise.reject(new Error('not used')),
      now: () => clock,
    })
    const source = await putFiles(path.join(root, 'from', 'notes'), {
      'SKILL.md': SKILL_MD('notes'),
    })
    const added = await service.add({ kind: 'local', path: source })
    const skill: MarketSkill = { ...added, agents: ['codex'], on: false }
    kept.push(skill)
    await service.sync()
    await rm(source, { recursive: true, force: true })

    kept.length = 0
    await service.sync()
    clock += 60_000
    await service.sync()
    expect(await service.restoreRemoved(skill.id)).toEqual(skill)
    const text = await readFile(path.join(service.managedSkillDir(skill), 'SKILL.md'), 'utf8')
    expect(text).toContain('# notes')

    clock += 10 * 60_000
    await service.sync()
    await expect(service.restoreRemoved(skill.id)).rejects.toThrow()
    await expect(readdir(path.join(userDataPath, 'marketplace', 'skills'))).resolves.toEqual([])
  })

  it('restores nothing that was never removed', async () => {
    const service = makeService()
    await service.sync()
    await expect(service.restoreRemoved('local:nothing')).rejects.toThrow()
  })
})

describe('batch local skill discovery, preview, and install (#7434)', () => {
  it('discovers and installs all selected skills from a local .agents directory in one batch', async () => {
    const agentsDir = path.join(root, '.agents')
    await putFiles(path.join(agentsDir, 'skills', 'alpha'), {
      'SKILL.md': SKILL_MD('alpha', 'Alpha skill.'),
      'helper.md': 'alpha helper\n',
    })
    await putFiles(path.join(agentsDir, 'skills', 'beta'), {
      'SKILL.md': SKILL_MD('beta', 'Beta skill.'),
    })
    await putFiles(path.join(agentsDir, 'skills', 'gamma'), {
      'SKILL.md': SKILL_MD('gamma', 'Gamma skill.'),
    })

    const inspected = await inspectLocalPath(agentsDir, '1.0.0')
    const validItems = inspected.items.filter((item) => item.valid)
    expect(validItems.map((item) => item.name)).toEqual(['alpha', 'beta', 'gamma'])

    const folders = collectLocalSkillFolders(validItems)
    expect(folders).toHaveLength(3)

    const kept: MarketSkill[] = []
    const service = makeService(kept)
    const previewSummary = await previewLocalSkillBatch(folders, (folder) =>
      service.previewLocalSkill(folder),
    )
    expect(previewSummary.readyItems).toHaveLength(3)
    expect(previewSummary.errorItems).toHaveLength(0)
    expect(previewSummary.hasAnyConflict).toBe(false)

    const result = await runLocalSkillBatchInstall({
      items: previewSummary.readyItems,
      agents: ['claude-code'],
      importSkill: async (req) => {
        const res = await service.importExternalSkill(req)
        if (res.status === 'imported') {
          const idx = kept.findIndex((skill) => skill.id === res.skill.id)
          if (idx >= 0) kept[idx] = res.skill
          else kept.push(res.skill)
        }
        return res
      },
    })

    expect(result.installedCount).toBe(3)
    expect(result.failedCount).toBe(0)
    expect(result.toastKind).toBe('all-installed')
    expect(kept.map((skill) => skill.name)).toEqual(['alpha', 'beta', 'gamma'])
    expect(
      kept.every((skill) => Array.isArray(skill.agents) && skill.agents[0] === 'claude-code'),
    ).toBe(true)
    expect(await listRelativeFiles(service.managedSkillDir(kept[0]!))).toEqual([
      'SKILL.md',
      'helper.md',
    ])
    expect(await listRelativeFiles(service.managedSkillDir(kept[1]!))).toEqual(['SKILL.md'])
    expect(await listRelativeFiles(service.managedSkillDir(kept[2]!))).toEqual(['SKILL.md'])
  })

  it('handles pre-existing conflicts, intra-batch duplicate names, and partial failures on disk', async () => {
    const existingOrigin = path.join(root, 'existing-alpha')
    await putFiles(existingOrigin, { 'SKILL.md': SKILL_MD('alpha', 'Existing alpha.') })
    const kept: MarketSkill[] = []
    const service = makeService(kept)
    const initial = await service.importExternalSkill({ path: existingOrigin, conflict: 'check' })
    if (initial.status !== 'imported') throw new Error('Expected initial import to succeed')
    kept.push(initial.skill)

    const agentsDir = path.join(root, '.agents')
    const alphaOne = path.join(agentsDir, 'group-1', 'alpha')
    const alphaTwo = path.join(agentsDir, 'group-2', 'alpha')
    const doomed = path.join(agentsDir, 'group-1', 'doomed')
    const clean = path.join(agentsDir, 'group-1', 'clean')
    await putFiles(alphaOne, { 'SKILL.md': SKILL_MD('alpha', 'Alpha from group 1.') })
    await putFiles(alphaTwo, { 'SKILL.md': SKILL_MD('alpha', 'Alpha from group 2.') })
    await putFiles(doomed, { 'SKILL.md': SKILL_MD('doomed', 'Will disappear before install.') })
    await putFiles(clean, { 'SKILL.md': SKILL_MD('clean', 'Clean skill.') })

    const previewSummary = await previewLocalSkillBatch(
      [alphaOne, alphaTwo, doomed, clean],
      (folder) => service.previewLocalSkill(folder),
    )
    expect(previewSummary.existingConflictCount).toBe(2)
    expect(previewSummary.batchDuplicateCount).toBe(1)

    // Remove one folder between preview and install to exercise partial-failure resilience.
    await rm(doomed, { recursive: true, force: true })

    const result = await runLocalSkillBatchInstall({
      items: previewSummary.readyItems,
      agents: 'all',
      chosenStrategy: 'replace',
      importSkill: async (req) => {
        const res = await service.importExternalSkill(req)
        if (res.status === 'imported') {
          const idx = kept.findIndex((skill) => skill.id === res.skill.id)
          if (idx >= 0) kept[idx] = res.skill
          else kept.push(res.skill)
        }
        return res
      },
    })

    expect(result.installedCount).toBe(3)
    expect(result.failedCount).toBe(1)
    expect(result.replacedCount).toBe(1)
    expect(result.renamedCount).toBe(1)
    expect(result.toastKind).toBe('partial')
    expect(kept.map((skill) => skill.name)).toEqual(['alpha', 'alpha-2', 'clean'])

    const alphaReplacedMd = await readFile(
      path.join(service.managedSkillDir(kept[0]!), 'SKILL.md'),
      'utf8',
    )
    const alphaRenamedMd = await readFile(
      path.join(service.managedSkillDir(kept[1]!), 'SKILL.md'),
      'utf8',
    )
    expect(alphaReplacedMd).toContain('Alpha from group 1.')
    expect(alphaRenamedMd).toContain('name: alpha-2')
    expect(alphaRenamedMd).toContain('Alpha from group 2.')
  })
})

describe('a SKILL.md whose name is not a valid skill name', () => {
  const add = async (folder: string, name: string): Promise<string> =>
    putFiles(path.join(root, 'src', folder), { 'SKILL.md': SKILL_MD(name) })
  const storedMd = (service: MarketSkillsService, skill: MarketSkill) =>
    readFile(path.join(service.managedSkillDir(skill), 'SKILL.md'), 'utf8')

  it('takes the folder name, then the converted name, and never a path or a reserved name', () => {
    const cases: [string | undefined, string, string | null, string | null][] = [
      ['demo', 'Any Folder', 'demo', null],
      ['demo--x', 'other', 'demo--x', null],
      [undefined, 'demo', 'demo', null],
      ['demo \u8bbe\u8ba1', 'mobile-design', 'mobile-design', 'demo \u8bbe\u8ba1'],
      ['My Skill', 'My Folder', 'my-skill', 'My Skill'],
      ['Caf\u00e9 \uff21\uff29', '\u6280\u80fd', 'cafe-ai', 'Caf\u00e9 \uff21\uff29'],
      ['\u8bbe\u8ba1', '\u6280\u80fd', null, '\u8bbe\u8ba1'],
      ['../../etc/passwd', '..', 'etc-passwd', '../../etc/passwd'],
      ['..', '..', null, '..'],
      ['a/b\\c', 'x/y', 'a-b-c', 'a/b\\c'],
      ['CON', 'aux', null, 'CON'],
      ['Con!', 'NUL', null, 'Con!'],
      ['A\u202eB', '\u6280', 'a-b', 'AB'],
    ]
    for (const [declared, folder, name, displayName] of cases) {
      expect(resolveSkillName(declared, folder), `${declared} in ${folder}`).toEqual({
        name,
        displayName,
      })
    }
    const long = resolveSkillName(`${'Long '.repeat(40)}`, '\u6280')
    expect(long.name).toMatch(/^[a-z-]{1,64}$/)
    expect(long.name).not.toMatch(/-$/)
    expect(long.displayName!.length).toBeLessThanOrEqual(120)
    expect(
      ['', 'a'.repeat(65), '../x', 'a/b', 'a b', '-a', 'com1', 'ok-1'].map(skillNameProblem),
    ).toEqual([
      'empty',
      'length',
      'characters',
      'characters',
      'characters',
      'characters',
      'reserved',
      null,
    ])
  })

  it('installs under the folder name, keeps the name to show and leaves the source alone', async () => {
    const shown = 'mobile-design \u79fb\u52a8\u7aef\u8bbe\u8ba1'
    const folder = await add('mobile-design', shown)
    const kept: MarketSkill[] = []
    const service = makeService(kept)

    const [item] = (await inspectLocalPath(folder, '1.0.0')).items
    expect(item).toMatchObject({ valid: true, name: shown, installName: 'mobile-design' })
    expect(await service.previewLocalSkill(folder)).toMatchObject({
      name: 'mobile-design',
      displayName: shown,
      conflict: null,
    })
    const skill = await service.add({ kind: 'local', path: folder })
    kept.push(skill)
    expect(skill).toMatchObject({ name: 'mobile-design', displayName: shown })
    expect(await storedMd(service, skill)).toContain('name: mobile-design\n')
    expect(await readFile(path.join(folder, 'SKILL.md'), 'utf8')).toBe(SKILL_MD(shown))

    const reloaded = await service.reloadSkill(skill.id)
    expect(reloaded).toEqual({ ...skill, copy: expect.any(String) })
    expect(await storedMd(service, reloaded)).toContain('name: mobile-design\n')
    // Kettu's own copy has only the name it was given, so the one to show stays.
    await rm(folder, { recursive: true })
    expect((await service.reloadSkill(skill.id)).displayName).toBe(shown)
  })

  it('replaces the whole of a folded name in the copy', async () => {
    const folder = await putFiles(path.join(root, 'src', 'folded'), {
      'SKILL.md': '---\nname: >\n  My\n  Skill\ndescription: Folded.\n---\nBody\n',
    })
    const service = makeService()
    const skill = await service.add({ kind: 'local', path: folder })
    expect(skill).toMatchObject({ name: 'folded', displayName: 'My Skill' })
    expect(await storedMd(service, skill)).toBe(
      '---\nname: folded\ndescription: Folded.\n---\nBody\n',
    )
  })

  it('asks for a name when there is none to make, and refuses one that is no folder name', async () => {
    const folder = await add('\u6280\u80fd', '\u8bbe\u8ba1')
    const service = makeService()
    expect(await service.previewLocalSkill(folder)).toMatchObject({ name: '', needsName: true })
    await expect(service.add({ kind: 'local', path: folder })).rejects.toThrow(/type one/)
    await expect(service.importExternalSkill({ path: folder })).rejects.toThrow(/type one/)
    for (const newName of ['../x', 'a/b', 'con', 'Big', '']) {
      await expect(service.importExternalSkill({ path: folder, newName })).rejects.toThrow(
        /not a skill name/,
      )
    }
    const res = await service.importExternalSkill({ path: folder, newName: 'design' })
    if (res.status !== 'imported') throw new Error('Expected the import to succeed')
    expect(res.skill).toMatchObject({ name: 'design', displayName: '\u8bbe\u8ba1' })
    expect(await storedMd(service, res.skill)).toContain('name: design\n')
  })

  it('never replaces a kept skill with the same made-up name unasked', async () => {
    const kept: MarketSkill[] = []
    const service = makeService(kept)
    kept.push(await service.add({ kind: 'local', path: await add('alpha', 'alpha') }))
    const before = await storedMd(service, kept[0]!)
    const folder = await add('other/alpha', 'Alpha Two')

    await expect(service.add({ kind: 'local', path: folder })).rejects.toThrow()
    expect((await service.previewLocalSkill(folder)).conflict?.id).toBe(kept[0]!.id)
    const check = await service.importExternalSkill({ path: folder })
    expect(check.status).toBe('conflict')
    expect(await storedMd(service, kept[0]!)).toBe(before)

    const both = await service.importExternalSkill({ path: folder, conflict: 'rename' })
    if (both.status !== 'imported') throw new Error('Expected the rename to succeed')
    expect(both.skill).toMatchObject({ name: 'alpha-2', displayName: 'Alpha Two' })
    expect(await storedMd(service, both.skill)).toContain('name: alpha-2\n')

    const replaced = await service.importExternalSkill({ path: folder, conflict: 'replace' })
    if (replaced.status !== 'imported') throw new Error('Expected the replace to succeed')
    expect(replaced).toMatchObject({
      replacedId: kept[0]!.id,
      skill: { name: 'alpha', displayName: 'Alpha Two' },
    })
    expect(await storedMd(service, replaced.skill)).toContain('name: alpha\n')
  })

  it('checks the names given in a batch against the kept skills and each other', async () => {
    const kept: MarketSkill[] = []
    const service = makeService(kept)
    kept.push(await service.add({ kind: 'local', path: await add('alpha', 'alpha') }))
    const one = await add('\u4e00', '\u4e00')
    const two = await add('\u4e8c', '\u4e8c')
    const read = await previewLocalSkillBatch([one, two], (folder) =>
      service.previewLocalSkill(folder),
    )
    expect(read.hasAnyConflict).toBe(false)
    const clash = withGivenNames(read, { [one]: 'alpha', [two]: 'alpha' }, kept)
    expect(clash.items.map((item) => item.conflictKind)).toEqual(['existing', 'both'])
    const named = withGivenNames(read, { [one]: 'first', [two]: 'Second' }, kept)
    expect(named.items.map((item) => item.preview?.name)).toEqual(['first', ''])
    const result = await runLocalSkillBatchInstall({
      items: withGivenNames(read, { [one]: 'first', [two]: 'second' }, kept).readyItems,
      agents: 'all',
      importSkill: (request) => service.importExternalSkill(request),
    })
    expect(
      result.outcomes.map((item) =>
        item.status === 'installed' ? item.installedName : item.error,
      ),
    ).toEqual(['first', 'second'])
  })

  it('makes the name of a skill from GitHub the same way, but shows none in the catalog', async () => {
    const tar = gzTar(
      [{ name: 'kit-main/skills/pdf/SKILL.md', data: SKILL_MD('PDF Tools') }],
      COMMIT_A,
    )
    const service = makeService([], async () => new Response(tar), [
      {
        owner: 'example',
        repo: 'kit',
        branch: 'main',
        publisher: 'Example',
        trust: 'official',
        category: 'development',
        read: ['skills'],
      },
    ])
    const skill = await service.add({
      kind: 'github',
      url: 'https://github.com/example/kit/tree/main/skills/pdf',
    })
    expect(skill).toMatchObject({ name: 'pdf', displayName: 'PDF Tools' })
    const { catalog } = await service.skills()
    expect(catalog.map((item) => [item.name, 'displayName' in item])).toEqual([['pdf', false]])
  })
})

describe('the skill catalog', () => {
  const spec = (repo: string): SkillRepositorySpec => ({
    owner: 'example',
    repo,
    branch: 'main',
    publisher: 'Example',
    trust: 'official',
    category: 'development',
    read: ['skills'],
  })
  const kit = (name: string, commit: string) =>
    gzTar([{ name: `kit-main/skills/${name}/SKILL.md`, data: SKILL_MD(name) }], commit)

  it('sends the ETag of the copy it has, and keeps both when a read fails', async () => {
    const sent: (string | null)[] = []
    const answers = [
      () => new Response(kit('alpha', COMMIT_A), { headers: { etag: '"a"' } }),
      () => new Response(null, { status: 304 }),
      // A new ETag whose content cannot be read must not stand for the copy before.
      () => new Response(Buffer.from('not a tarball'), { headers: { etag: '"b"' } }),
      () => new Response('', { status: 500 }),
      () => new Response(kit('beta', COMMIT_B), { headers: { etag: '"c"' } }),
      () => new Response(null, { status: 304 }),
    ]
    const fetcher: typeof fetch = async (input, init) => {
      expect(String(input)).toBe('https://codeload.github.com/example/kit/tar.gz/main')
      sent.push(new Headers(init?.headers).get('if-none-match'))
      return answers.shift()!()
    }
    const service = makeService([], fetcher, [spec('kit')])
    const names = async (refresh: boolean) => {
      const read = await service.skills(refresh)
      return { names: read.catalog.map((skill) => skill.name), failed: read.error !== null }
    }
    expect(await names(false)).toEqual({ names: ['alpha'], failed: false })
    expect(await names(true)).toEqual({ names: ['alpha'], failed: false })
    expect(await names(true)).toEqual({ names: ['alpha'], failed: true })
    expect(await names(true)).toEqual({ names: ['alpha'], failed: true })
    expect(await names(true)).toEqual({ names: ['beta'], failed: false })
    expect(await names(true)).toEqual({ names: ['beta'], failed: false })
    expect(sent).toEqual([null, '"a"', '"a"', '"a"', '"a"', '"c"'])
  })

  it('reads at most four repositories at once, and one that fails stops no other', async () => {
    let running = 0
    let most = 0
    const specs = Array.from({ length: 10 }, (_, i) => spec(`kit-${i}`))
    const fetcher: typeof fetch = async (input) => {
      most = Math.max(most, ++running)
      await new Promise((resolve) => setTimeout(resolve, 5))
      running--
      const repo = String(input).split('/')[4]!
      if (repo === 'kit-3') throw new Error('offline')
      return new Response(kit(repo, COMMIT_A))
    }
    const read = await makeService([], fetcher, specs).skills()
    expect(most).toBe(4)
    expect(read.catalog.map((skill) => skill.name)).toEqual(
      specs.map((item) => item.repo).filter((repo) => repo !== 'kit-3'),
    )
    expect(read.repositories?.filter((r) => r.error !== null).map((r) => r.id)).toEqual([
      'example/kit-3',
    ])
  })

  /** A repository's archive of skills, by their folders under `skills`, with the names they give. */
  const named = (skills: Record<string, string>, commit: string) =>
    gzTar(
      Object.entries(skills).map(([folder, name]) => ({
        name: `kit-main/skills/${folder}/SKILL.md`,
        data: SKILL_MD(name),
      })),
      commit,
    )
  const listed = async (service: MarketSkillsService, refresh = false) =>
    Object.fromEntries(
      (await service.skills(refresh)).catalog.map((skill) => [
        skill.path.replace('skills/', ''),
        skill.name,
      ]),
    )

  it('names a skill without its namespace, by its folder when that is not enough', async () => {
    const tar = named(
      {
        'a/react': 'stitch::react-components',
        'a/spaced': 'stitch::Not Valid',
        'b/pdf-one': 'one::pdf',
        'b/pdf-two': 'two::pdf',
        // Before the skill whose own name it would take.
        'c/first': 'stitch::plain',
        'c/second': 'plain',
        'd/Bad Folder': 'Bad Name',
      },
      COMMIT_A,
    )
    const service = makeService([], async () => new Response(tar), [spec('kit')])
    expect(await listed(service)).toEqual({
      'a/react': 'react-components',
      'a/spaced': 'spaced',
      'b/pdf-one': 'pdf-one',
      'b/pdf-two': 'pdf-two',
      'c/first': 'first',
      'c/second': 'plain',
    })
  })

  it('installs a namespaced skill under its short name, with its content as it is', async () => {
    const tar = named({ react: 'stitch::react-components' }, COMMIT_A)
    const service = makeService([], async () => new Response(tar), [spec('kit')])
    const skill = await service.add({ kind: 'catalog', id: 'example/kit:react-components' })
    expect(skill).toMatchObject({ name: 'react-components', source: 'catalog' })
    const dir = service.managedSkillDir(skill)
    expect(path.basename(dir)).toBe('react-components')
    expect(await readFile(path.join(dir, 'SKILL.md'), 'utf8')).toBe(
      SKILL_MD('stitch::react-components'),
    )
  })

  it('keeps the names skills have when a later commit adds one with the same', async () => {
    const answers = [
      named({ zeta: 'one::pdf' }, COMMIT_A),
      named({ alpha: 'two::pdf', zeta: 'one::pdf' }, COMMIT_B),
    ]
    const service = makeService([], async () => new Response(answers.shift()), [spec('kit')])
    expect(await listed(service)).toEqual({ zeta: 'pdf' })
    expect(await listed(service, true)).toEqual({ alpha: 'alpha', zeta: 'pdf' })
  })

  it('reads a copy from before short names once more though its repository is the same', async () => {
    const sent: (string | null)[] = []
    const fetcher: typeof fetch = async (_input, init) => {
      const etag = new Headers(init?.headers).get('if-none-match')
      sent.push(etag)
      if (etag === '"a"') return new Response(null, { status: 304 })
      const tar = named({ react: 'stitch::react', plain: 'plain' }, COMMIT_A)
      return new Response(tar, { headers: { etag: '"a"' } })
    }
    const file = skillsCatalogFile(userDataPath, () => {})
    await putFiles(path.join(userDataPath, 'marketplace', 'catalog', 'example-kit', COMMIT_A), {
      'plain/SKILL.md': SKILL_MD('plain'),
    })
    const plain = { name: 'plain', description: 'Plain.', path: 'skills/plain' }
    file.save({
      version: 2,
      repositories: {
        'example/kit': {
          fetchedAt: 1,
          commit: COMMIT_A,
          etag: '"a"',
          dir: COMMIT_A,
          skills: [{ ...plain, license: null, allowedTools: [] }],
        },
      },
    })
    await file.flush()
    const service = makeService([], fetcher, [spec('kit')])
    expect(await listed(service)).toEqual({ plain: 'plain', react: 'react' })
    await listed(service, true)
    expect(sent).toEqual([null, '"a"'])
  })

  describe('read by folder', () => {
    type Files = Record<string, string>
    const LINK = 'link:'
    /** A file GitHub says is far larger than a skill may be. */
    const HUGE = 'huge:'

    /** GitHub with one repository, example/kit: its files at each commit, and the branch's commit. */
    function github(commits: Record<string, Files>) {
      const state = {
        head: Object.keys(commits)[0]!,
        limited: false,
        /** What was asked for since it was last emptied. */
        asked: [] as string[],
        onFile: (() => {}) as (name: string) => void | Promise<void>,
      }
      const limit = () =>
        new Response('', {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 1800),
          },
        })
      const fetcher: typeof fetch = async (input) => {
        const url = new URL(String(input))
        state.asked.push(`${url.host}${url.pathname}`)
        if (url.host === 'codeload.github.com') {
          // One more than 64 MB, in pieces that share their memory.
          const piece = new Uint8Array(1024 * 1024)
          let left = 65
          return new Response(
            new ReadableStream({
              pull: (out) => (left-- > 0 ? out.enqueue(piece) : out.close()),
            }),
          )
        }
        if (url.host === 'api.github.com') {
          if (state.limited) return limit()
          if (url.pathname.includes('/commits/')) return new Response(state.head)
          const tree = Object.entries(commits[url.pathname.split('/').at(-1)!]!).map(
            ([name, text]) => ({
              path: name,
              type: 'blob',
              mode: text === LINK ? '120000' : name.endsWith('.sh') ? '100755' : '100644',
              sha: blobSha(Buffer.from(text)),
              size: text === HUGE ? 251 * 1024 * 1024 : Buffer.byteLength(text),
            }),
          )
          return Response.json({ tree, truncated: false })
        }
        const [, , , commit, ...rest] = url.pathname.split('/')
        const name = rest.map(decodeURIComponent).join('/')
        await state.onFile(name)
        const text = commits[commit!]?.[name]
        return text === undefined ? new Response('', { status: 404 }) : new Response(text)
      }
      return { state, fetcher }
    }

    const kitFiles = (version: string): Files => ({
      LICENSE: 'MIT License',
      'src/big.ts': 'the project',
      'skills/alpha/SKILL.md': SKILL_MD('alpha', `Alpha ${version}.`),
      'skills/alpha/scripts/run it.sh': `echo ${version}`,
      'skills/alpha/notes.md': `notes ${version}`,
      'skills/beta/SKILL.md': SKILL_MD('beta', `Beta ${version}.`),
      'skills/linked/SKILL.md': SKILL_MD('linked'),
      'skills/linked/secrets': LINK,
      'skills/unsafe/SKILL.md': SKILL_MD('unsafe'),
      'skills/unsafe/a\\..\\b': 'out',
    })
    const byFolder: SkillRepositorySpec = { ...spec('kit'), byFolder: true }
    const raw = (commit: string, file: string) =>
      `raw.githubusercontent.com/example/kit/${commit}/${file}`

    it('lists from each SKILL.md, and reads the other files at the same commit once opened', async () => {
      const { state, fetcher } = github({
        [COMMIT_A]: kitFiles('one'),
        [COMMIT_B]: kitFiles('two'),
      })
      // The branch moves while the first files are on their way.
      state.onFile = () => {
        state.head = COMMIT_B
      }
      const service = makeService([], fetcher, [byFolder])
      const read = await service.skills()
      expect(read.error).toBeNull()
      expect(read.catalog.map((s) => [s.name, s.description, s.license, s.version])).toEqual([
        ['alpha', 'Alpha one.', 'MIT', COMMIT_A],
        ['beta', 'Beta one.', 'MIT', COMMIT_A],
      ])
      expect(state.asked.sort()).toEqual([
        'api.github.com/repos/example/kit/commits/main',
        `api.github.com/repos/example/kit/git/trees/${COMMIT_A}`,
        raw(COMMIT_A, 'LICENSE'),
        raw(COMMIT_A, 'skills/alpha/SKILL.md'),
        raw(COMMIT_A, 'skills/beta/SKILL.md'),
      ])

      state.asked = []
      const opened = await service.skillFiles({ id: 'example/kit:alpha' })
      expect(opened.files.map((file) => file.path)).toEqual([
        'notes.md',
        'scripts/run it.sh',
        'SKILL.md',
      ])
      expect(state.asked.sort()).toEqual([
        raw(COMMIT_A, 'skills/alpha/notes.md'),
        raw(COMMIT_A, 'skills/alpha/scripts/run%20it.sh'),
      ])

      state.asked = []
      const added = await service.add({ kind: 'catalog', id: 'example/kit:alpha' })
      expect(added.version).toBe(COMMIT_A)
      expect(state.asked).toEqual([])
      const kept = path.join(userDataPath, 'marketplace', 'skills')
      const files = await readdir(kept, { recursive: true })
      const script = files.find((file) => file.endsWith('run it.sh'))!
      expect(await readFile(path.join(kept, script), 'utf8')).toBe('echo one')
    })

    it('keeps the last copy over the limit, never takes the archive, and reads again after it', async () => {
      const { state, fetcher } = github({
        [COMMIT_A]: kitFiles('one'),
        [COMMIT_B]: kitFiles('two'),
      })
      let now = Date.now()
      const service = makeService([], fetcher, [byFolder], () => now)
      await service.skills()
      state.head = COMMIT_B
      state.limited = true
      const refused = await service.skills(true)
      expect(refused.catalog.map((skill) => skill.description)).toEqual(['Alpha one.', 'Beta one.'])
      const [repository] = refused.repositories!
      expect(repository).toMatchObject({ read: true, error: expect.stringContaining('limit') })
      expect(repository!.retryAt).toBeGreaterThan(now)

      state.asked = []
      await service.skills()
      expect(state.asked).toEqual([])
      state.limited = false
      now = repository!.retryAt!
      const again = await service.skills()
      expect(again.error).toBeNull()
      expect(again.catalog.map((skill) => skill.description)).toEqual(['Alpha two.', 'Beta two.'])
      expect(state.asked.some((url) => url.startsWith('codeload'))).toBe(false)
    })

    /** So many small files of a skill, all with one content. */
    const many = (skill: string, count: number): Files =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`skills/${skill}/assets/${i}.txt`, 'x']),
      )
    const installed = async () =>
      (await readdir(path.join(userDataPath, 'marketplace', 'skills')).catch(() => [])).length

    it('lists skills over the limits with the reason, and installs up to 5,000 files', async () => {
      const { state, fetcher } = github({
        [COMMIT_A]: {
          'skills/large/SKILL.md': SKILL_MD('large'),
          'skills/large/video.mp4': HUGE,
          'skills/many/SKILL.md': SKILL_MD('many'),
          ...many('many', 1_200),
          'skills/wide/SKILL.md': SKILL_MD('wide'),
          ...many('wide', 5_000),
        },
      })
      const service = makeService([], fetcher, [byFolder])
      const { catalog } = await service.skills()
      expect(catalog.map((skill) => [skill.name, skill.blocked])).toEqual([
        ['large', 'The skill is larger than 250 MB'],
        ['many', undefined],
        ['wide', 'The skill holds more than 5000 files'],
      ])
      state.asked = []
      for (const name of ['large', 'wide']) {
        await expect(service.add({ kind: 'catalog', id: `example/kit:${name}` })).rejects.toThrow(
          'The skill',
        )
      }
      // A page that is only looked at reads the list alone.
      const page = await service.skillFiles({ id: 'example/kit:many' })
      expect(page.truncated).toBe(true)
      expect(state.asked).toEqual([])
      // The reason is still there after a restart.
      const again = await makeService([], fetcher, [byFolder]).skills()
      expect(again.catalog.map((skill) => Boolean(skill.blocked))).toEqual([true, false, true])

      const added = await service.add({ kind: 'catalog', id: 'example/kit:many' })
      expect(await readdir(path.join(service.managedSkillDir(added), 'assets'))).toHaveLength(1_200)
      // Now that the copy has every file, it is installed from there.
      await service.add({ kind: 'catalog', id: 'example/kit:many' })
    }, 60_000)

    it('installs nothing of a download that fails, and goes on from there', async () => {
      const parts = Array.from({ length: 30 }, (_, i) => `skills/alpha/part-${i}.md`)
      const { state, fetcher } = github({
        [COMMIT_A]: {
          'skills/alpha/SKILL.md': SKILL_MD('alpha'),
          ...Object.fromEntries(parts.map((name) => [name, name])),
        },
      })
      const service = makeService([], fetcher, [byFolder])
      await service.skills()
      const id = 'example/kit:alpha'
      const reads = () => state.asked.filter((url) => url.includes('/part-')).length

      state.asked = []
      state.onFile = (name) => {
        if (name === parts[20]) throw new Error('socket closed')
      }
      await expect(service.add({ kind: 'catalog', id })).rejects.toThrow('socket closed')
      expect(await installed()).toBe(0)

      state.asked = []
      state.onFile = () => {}
      const added = await service.add({ kind: 'catalog', id })
      expect(reads()).toBeLessThan(15)
      expect(await readdir(service.managedSkillDir(added))).toHaveLength(31)
    })

    it('reads a copy that left out large skills once more though its commit is the same', async () => {
      const files = {
        'skills/alpha/SKILL.md': SKILL_MD('alpha'),
        'skills/wide/SKILL.md': SKILL_MD('wide'),
        ...many('wide', 1_500),
      }
      const { fetcher } = github({ [COMMIT_A]: files })
      const file = skillsCatalogFile(userDataPath, () => {})
      await putFiles(path.join(userDataPath, 'marketplace', 'catalog', 'example-kit', COMMIT_A), {
        'alpha/SKILL.md': SKILL_MD('alpha'),
      })
      const alpha = { name: 'alpha', description: 'Alpha.', path: 'skills/alpha' }
      const now = Date.now()
      const before = {
        fetchedAt: now,
        commit: COMMIT_A,
        etag: null,
        dir: COMMIT_A,
        skills: [{ ...alpha, license: null, allowedTools: [] }],
        naming: 2,
      }
      file.save({
        version: 2,
        repositories: { 'example/kit': before as unknown as RepositoryCopy },
      })
      await file.flush()
      const service = makeService([], fetcher, [byFolder], () => now)
      expect(await listed(service)).toEqual({ alpha: 'alpha', wide: 'wide' })
    })

    it('adds from a repository whose archive is over 64 MB', async () => {
      const { state, fetcher } = github({ [COMMIT_A]: kitFiles('one') })
      const service = makeService([], fetcher, [])
      const found = await inspectGithubToAdd('example/kit', '1.0.0', fetcher)
      expect(found.commit).toBe(COMMIT_A)
      expect(found.items.map((item) => [item.name, item.valid, item.summary?.fileCount])).toEqual([
        ['alpha', true, 3],
        ['beta', true, 1],
        ['linked', false, 1],
        ['unsafe', false, 1],
      ])
      const url = 'https://github.com/example/kit/tree/main/skills'
      const added = await service.add({ kind: 'github', url: `${url}/alpha` })
      expect(added).toMatchObject({ name: 'alpha', version: COMMIT_A, source: 'github' })
      for (const name of ['linked', 'unsafe']) {
        await expect(service.add({ kind: 'github', url: `${url}/${name}` })).rejects.toThrow()
      }
      state.limited = true
      await expect(service.add({ kind: 'github', url: `${url}/beta` })).rejects.toThrow('limit')
    })

    it('names a skill from such a repository as from any other', async () => {
      const { fetcher } = github({
        [COMMIT_A]: {
          'skills/mobile/SKILL.md': SKILL_MD('Mobile Design'),
          'skills/\u8bbe\u8ba1/SKILL.md': SKILL_MD('\u8bbe\u8ba1'),
        },
      })
      const service = makeService([], fetcher, [])
      const found = await inspectGithubToAdd('example/kit', '1.0.0', fetcher)
      expect(found.items.map((item) => [item.name, item.installName, item.valid])).toEqual([
        ['Mobile Design', 'mobile', true],
        ['\u8bbe\u8ba1', null, false],
      ])
      const url = 'https://github.com/example/kit/tree/main/skills'
      const added = await service.add({ kind: 'github', url: `${url}/mobile` })
      expect(added).toMatchObject({ name: 'mobile', displayName: 'Mobile Design' })
    })
  })

  it('lists a skill of an archive that is over the limits with the reason', async () => {
    const files = Array.from({ length: 1_000 }, (_, i) => ({
      name: `kit-main/skills/wide/${i}.txt`,
      data: 'x',
    }))
    const skill = { name: 'kit-main/skills/wide/SKILL.md', data: SKILL_MD('wide') }
    const tar = gzTar([skill, ...files], COMMIT_A)
    const service = makeService([], async () => new Response(tar), [spec('kit')])
    const { catalog } = await service.skills()
    expect(catalog.map((item) => item.blocked)).toEqual(['The skill holds more than 1000 files'])

    const large = gzTar(
      [skill, { name: 'kit-main/skills/wide/video.mp4', data: '0'.repeat(51 * 1024 * 1024) }],
      COMMIT_B,
    )
    const heavy = makeService([], async () => new Response(large), [spec('heavy')])
    const [listed] = (await heavy.skills()).catalog
    expect(listed!.blocked).toBe('The skill is larger than 50 MB')
    expect(listed!.size).toBeUndefined()
  }, 30_000)

  it('lists each repository once, with folders inside it', () => {
    const ids = SKILL_REPOSITORIES.map((item) => repositoryId(item).toLowerCase())
    expect(new Set(ids).size).toBe(ids.length)
    for (const item of SKILL_REPOSITORIES) {
      expect(repositoryId(item)).toMatch(/^[\w.-]+\/[\w.-]+$/)
      expect(item.read.length).toBeGreaterThan(0)
      for (const folder of item.read) expect(folder).not.toMatch(/^\/|\/$|\.\.|\\/)
    }
  })

  it('tells a GPL grant to later versions from the bare license', () => {
    expect(
      licenseOfText(
        'This program is free software; you can redistribute it and/or modify it under the terms ' +
          'of the GNU General Public License as published by the Free Software Foundation; either ' +
          'version 2 of the License, or (at your option) any later version.',
      ),
    ).toBe('GPL-2.0-or-later')
    expect(licenseOfText('GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007')).toBe('GPL-3.0')
  })
})
