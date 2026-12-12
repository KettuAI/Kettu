import { mkdir, mkdtemp, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MarketSkill } from '@shared/marketplace'
import { MarketSkillsService, isIgnoredSkillEntry, skillsCatalogFile } from './skills'

const SKILL_MD = (name = 'demo-skill', description = 'Demo skill for local import tests.') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`

let root: string
let userDataPath: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-skills-'))
  userDataPath = path.join(root, 'user-data')
  await mkdir(userDataPath, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function makeService(kept: MarketSkill[] = []): MarketSkillsService {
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
