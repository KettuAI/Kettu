import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SKILL_COPY, type MarketSkill } from '@shared/marketplace'
import type { AgentId } from '@shared/thread'
import { MarketSkillsService, PRUNE_GRACE_MS, skillsCatalogFile } from './skills'

const md = (name: string, body = 'One.', extra = '') =>
  `---\nname: ${name}\ndescription: ${body}\n${extra}---\n\n${body}\n`

let root: string
let kept: MarketSkill[]
let clock: number

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-skill-sync-'))
  kept = []
  clock = Date.now()
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function makeService(agents: AgentId[] = []): MarketSkillsService {
  const log = () => {}
  const userDataPath = path.join(root, 'data')
  return new MarketSkillsService({
    userDataPath,
    file: skillsCatalogFile(userDataPath, log),
    log,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    home: root,
    settings: () => kept,
    agents: () => agents,
    configFolder: () => null,
    codexSkills: () => Promise.resolve(null),
    kettu: () => Promise.reject(new Error('not used')),
    now: () => clock,
  })
}

const save = async (skill: MarketSkill) => {
  kept = kept.map((item) => (item.id === skill.id ? skill : item))
}

async function put(folder: string, files: Record<string, string>): Promise<string> {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(folder, ...name.split('/'))
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  return folder
}

async function install(service: MarketSkillsService, name: string): Promise<string> {
  const folder = await put(path.join(root, 'src', name), {
    'SKILL.md': md(name),
    'scripts/run.sh': 'echo one\n',
  })
  kept = [...kept, await service.add({ kind: 'local', path: folder })]
  return folder
}

const stateOf = async (service: MarketSkillsService, skill = kept[0]!) =>
  (await service.localSources()).sources[skill.id]

const read = (service: MarketSkillsService, file = 'SKILL.md', skill = kept[0]!) =>
  readFile(path.join(service.managedSkillDir(skill), ...file.split('/')), 'utf8')

const stored = async () => (await readdir(path.join(root, 'data', 'marketplace', 'skills'))).sort()

const syncOne = async (service: MarketSkillsService, saver = save) =>
  (await service.syncLocalSkills([{ id: kept[0]!.id }], saver))[0]!

describe('comparing a skill with its local source', () => {
  it('goes by content: not times, ignored files or the installed name', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    expect(await stateOf(service)).toEqual({ state: 'same' })

    await utimes(path.join(folder, 'SKILL.md'), new Date(1), new Date(1))
    await put(folder, { '.git/HEAD': 'ref', 'node_modules/a/index.js': 'x', '.DS_Store': 'x' })
    expect(await stateOf(service)).toEqual({ state: 'same' })

    const again = await service.importExternalSkill({ path: folder, conflict: 'rename' })
    if (again.status !== 'imported') throw new Error('not imported')
    kept = [...kept, again.skill]
    expect(again.skill.name).toBe('alpha-2')
    expect(await stateOf(service, again.skill)).toEqual({ state: 'same' })
  })

  it('sees changed, added and removed files, before and after a sync', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    const change = async (edit: () => Promise<unknown>) => {
      await edit()
      expect(await stateOf(service)).toEqual({ state: 'changed' })
      expect(await syncOne(service)).toMatchObject({ status: 'synced' })
      expect(await stateOf(service)).toEqual({ state: 'same' })
    }
    // The same size, so only the content tells.
    await change(() => put(folder, { 'scripts/run.sh': 'echo two\n' }))
    await change(() => put(folder, { 'notes/more.md': 'more' }))
    await change(() => rm(path.join(folder, 'notes'), { recursive: true }))
    await expect(read(service, 'notes/more.md')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await syncOne(service)).toMatchObject({ status: 'same' })
  })

  it.skipIf(process.platform === 'win32')('sees a changed run bit', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    await chmod(path.join(folder, 'scripts/run.sh'), 0o755)
    expect(await stateOf(service)).toEqual({ state: 'changed' })
  })

  it('says a folder is gone, keeps the skill, and leaves out what has no folder', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    const base = { ...kept[0]!, agents: 'all' as const }
    kept = [
      ...kept,
      { ...base, id: 'local:zip', name: 'zip', origin: path.join(root, 'gone.zip', 'zip') },
      { ...base, id: 'local:own', name: 'own', origin: service.managedSkillDir(base) },
    ]
    await rename(folder, `${folder}-moved`)
    expect((await service.localSources()).sources).toEqual({ [base.id]: { state: 'missing' } })
    const before = structuredClone(kept)
    expect(await syncOne(service)).toMatchObject({
      status: 'failed',
      reason: expect.stringContaining(folder),
    })
    expect(kept).toEqual(before)
    expect(await read(service)).toContain('One.')
  })
})

describe('syncing a skill with its local source', () => {
  it('keeps the id, name, switch, agents and source', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    kept = [{ ...kept[0]!, name: 'alias', agents: ['codex'], on: false }]
    // Under the alias the first copy is not where the entry says, as after a rename import.
    const before = kept[0]!
    await put(folder, { 'SKILL.md': md('renamed', 'Two.') })
    expect(await syncOne(service)).toEqual({ id: before.id, status: 'synced' })
    const { copy, ...after } = kept[0]!
    expect(copy).toMatch(SKILL_COPY)
    expect(after).toEqual({ ...before, description: 'Two.' })
    expect(await read(service)).toMatch(/^---\nname: alias\ndescription: Two\.\n---\n/)
  })

  it('takes the agents and switch changed while the files were read', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    await put(folder, { 'SKILL.md': md('alpha', 'Two.') })
    const running = syncOne(service)
    kept = [{ ...kept[0]!, agents: ['pi'], on: false }]
    expect(await running).toMatchObject({ status: 'synced' })
    expect(kept[0]).toMatchObject({ agents: ['pi'], on: false, description: 'Two.' })
  })

  it('refuses what an install refuses, and goes on with the rest', async () => {
    const service = makeService()
    const names = ['good', 'linked', 'nameless', 'huge', 'last']
    const folders = new Map<string, string>()
    for (const name of names) folders.set(name, await install(service, name))
    for (const name of names) await put(folders.get(name)!, { 'SKILL.md': md(name, 'Two.') })
    await symlink(root, path.join(folders.get('linked')!, 'out'), 'junction')
    await put(folders.get('nameless')!, { 'SKILL.md': '# no description\n' })
    const many = Array.from({ length: 1_000 }, (_, n) => [`f/${n}`, ''] as const)
    await put(folders.get('huge')!, Object.fromEntries(many))

    const before = structuredClone(kept)
    const { sources } = await service.localSources()
    const results = await service.syncLocalSkills(
      kept.map(({ id }) => ({ id })),
      save,
    )
    for (const [index, name] of names.entries()) {
      const result = results[index]!
      const bad = name !== 'good' && name !== 'last'
      expect(result.status, name).toBe(bad ? 'failed' : 'synced')
      expect(await read(service, 'SKILL.md', kept[index]), name).toContain(bad ? 'One.' : 'Two.')
      if (result.status !== 'failed') continue
      // The page said why before the sync did.
      expect(sources[result.id]).toEqual({ state: 'changed', problem: result.reason })
      expect(kept[index]).toEqual(before[index])
    }
  }, 30_000)

  it('asks before it lets agents use more tools, about exactly what it then writes', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    await put(folder, { 'SKILL.md': md('alpha', 'Two.', 'allowed-tools: Read, Bash\n') })
    const asked = await syncOne(service)
    expect(asked).toMatchObject({ status: 'confirm', tools: ['Read', 'Bash'] })
    expect(kept[0]!.copy).toBeUndefined()
    if (asked.status !== 'confirm') return

    // Changed after the user was asked: they are asked again.
    await put(folder, { 'scripts/run.sh': 'echo other\n' })
    const item = { id: kept[0]!.id, confirmed: asked.digest }
    const [again] = await service.syncLocalSkills([item], save)
    expect(again).toMatchObject({ status: 'confirm' })
    expect(await read(service)).toContain('One.')
    if (again?.status !== 'confirm') return

    const [done] = await service.syncLocalSkills([{ ...item, confirmed: again.digest }], save)
    expect(done).toMatchObject({ status: 'synced' })
    expect(await read(service, 'scripts/run.sh')).toBe('echo other\n')
    // Tools it has already are not asked about again.
    await put(folder, { 'SKILL.md': md('alpha', 'Three.', 'allowed-tools: Read\n') })
    expect(await syncOne(service)).toMatchObject({ status: 'synced' })
  })

  it('writes nothing when the source changes while it is checked', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    const before = await stored()
    await put(folder, { 'SKILL.md': md('alpha', 'Two.') })
    const inner = service as unknown as {
      readSource(skill: MarketSkill): Promise<unknown>
    }
    const original = inner.readSource.bind(service)
    inner.readSource = async (skill) => {
      const source = await original(skill)
      await put(folder, { 'scripts/run.sh': 'echo late\n' })
      return source
    }
    const entry = structuredClone(kept[0])
    expect(await syncOne(service)).toMatchObject({ status: 'failed' })
    expect(kept[0]).toEqual(entry)
    expect(await stored()).toEqual(before)
    expect(await read(service)).toContain('One.')
  })

  it('leaves the earlier version whole when the settings refuse it or the host stops', async () => {
    const service = makeService()
    const folder = await install(service, 'alpha')
    const [first] = await stored()
    await put(folder, { 'SKILL.md': md('alpha', 'Two.') })
    const entry = structuredClone(kept[0])
    const refuse = () => Promise.reject(new Error('settings refused'))
    expect(await syncOne(service, refuse)).toEqual({
      id: entry!.id,
      status: 'failed',
      reason: 'settings refused',
    })
    expect(kept[0]).toEqual(entry)
    expect(await read(service)).toContain('One.')

    // A host that starts after one stopped here has the earlier skill, and clears the other copy.
    clock += PRUNE_GRACE_MS + 60_000
    const next = makeService(['codex'])
    await next.sync()
    expect(await stored()).toEqual([first])
    expect(next.roots('codex')).toEqual([path.join(root, 'data', 'marketplace', 'skills', first!)])
    expect(await stateOf(next)).toEqual({ state: 'changed' })
  })
})

describe('sessions during a sync', () => {
  it('keeps the copy a session was handed until the next start', async () => {
    const service = makeService(['codex'])
    const folder = await install(service, 'alpha')
    await service.sync()
    const [old] = (await service.sessionOptions('codex', false)).skillRoots!
    await put(folder, { 'SKILL.md': md('alpha', 'Two.') })
    await syncOne(service)
    clock += PRUNE_GRACE_MS + 60_000
    await service.sync()

    const [now] = (await service.sessionOptions('codex', false)).skillRoots!
    expect(now).not.toBe(old)
    expect(await readFile(path.join(old!, 'alpha', 'SKILL.md'), 'utf8')).toContain('One.')
    expect(await readFile(path.join(now!, 'alpha', 'SKILL.md'), 'utf8')).toContain('Two.')

    const next = makeService(['codex'])
    await next.sync()
    expect(await stored()).toEqual([path.basename(now!)])
    expect(next.roots('codex')).toEqual([now])
  })

  it('leaves the plugin a Claude Code session loaded linked to its copy', async () => {
    const service = makeService(['claude-code'])
    const folder = await install(service, 'alpha')
    await service.sync()
    const plugin = async () =>
      (await service.sessionOptions('claude-code', false)).localPlugins![0]!
    const target = (dir: string) => readlink(path.join(dir, 'skills', 'alpha'))
    const versions: string[] = [await plugin()]
    for (const body of ['Two.', 'Three.']) {
      await put(folder, { 'SKILL.md': md('alpha', body) })
      await syncOne(service)
      clock += PRUNE_GRACE_MS + 60_000
      await service.sync()
      versions.push(await plugin())
    }
    const texts = await Promise.all(
      versions.map(async (dir) => readFile(path.join(await target(dir), 'SKILL.md'), 'utf8')),
    )
    expect(texts.map((text) => text.trim().split('\n').at(-1))).toEqual(['One.', 'Two.', 'Three.'])

    const next = makeService(['claude-code'])
    await next.sync()
    const left = await readdir(path.dirname(versions[0]!))
    expect(left).toContain(path.basename(versions[2]!))
    expect(left).not.toContain(path.basename(versions[1]!))
  })
})

const CAN_TEST_CHMOD = process.platform !== 'win32' && process.getuid?.() !== 0

function errnoError(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

describe('exportCustomSkillsForSync read error handling (#12438)', () => {
  async function installWithNotes(service: MarketSkillsService): Promise<string> {
    const folder = await put(path.join(root, 'src', 'custom-notes'), {
      'SKILL.md': md('custom-notes', 'Original.'),
      'notes.md': 'keep me',
      'refs/guide.md': 'reference',
    })
    kept = [...kept, await service.add({ kind: 'local', path: folder })]
    return service.managedSkillDir(kept[0]!)
  }

  it.skipIf(!CAN_TEST_CHMOD)(
    'aborts with EACCES instead of exporting an incomplete file list when a file or directory is unreadable',
    async () => {
      const service = makeService()
      const managedDir = await installWithNotes(service)
      const notesPath = path.join(managedDir, 'notes.md')
      const refsDir = path.join(managedDir, 'refs')

      const baseline = await service.exportCustomSkillsForSync()
      expect(baseline).toHaveLength(1)
      expect(baseline[0]!.files.map((f) => f.relativePath)).toEqual([
        'notes.md',
        'refs/guide.md',
        'SKILL.md',
      ])

      // 1. Auxiliary file chmod 000 -> EACCES aborts export instead of dropping notes.md.
      await chmod(notesPath, 0o000)
      try {
        await expect(service.exportCustomSkillsForSync()).rejects.toMatchObject({ code: 'EACCES' })
      } finally {
        await chmod(notesPath, 0o644).catch(() => {})
      }

      // 2. Nested subdirectory chmod 000 -> EACCES on readdir aborts export.
      await chmod(refsDir, 0o000)
      try {
        await expect(service.exportCustomSkillsForSync()).rejects.toMatchObject({ code: 'EACCES' })
      } finally {
        await chmod(refsDir, 0o755).catch(() => {})
      }

      // 3. Skill root directory chmod 000 -> EACCES aborts export instead of omitting whole skill.
      await chmod(managedDir, 0o000)
      try {
        await expect(service.exportCustomSkillsForSync()).rejects.toMatchObject({ code: 'EACCES' })
      } finally {
        await chmod(managedDir, 0o755).catch(() => {})
      }

      // 4. After restoring permissions, full file list exports cleanly again.
      const recovered = await service.exportCustomSkillsForSync()
      expect(recovered[0]!.files.map((f) => f.relativePath)).toEqual([
        'notes.md',
        'refs/guide.md',
        'SKILL.md',
      ])
    },
  )

  it.each(['EACCES', 'EPERM', 'EBUSY'] as const)(
    'propagates %s from readFile, lstat, and readdir instead of silently skipping entries',
    async (code) => {
      const service = makeService()
      const managedDir = await installWithNotes(service)
      const notesPath = path.join(managedDir, 'notes.md')
      const refsDir = path.join(managedDir, 'refs')

      await expect(
        service.exportCustomSkillsForSync({
          readFile: async (filePath) => {
            if (filePath === notesPath) throw errnoError(code)
            return readFile(filePath)
          },
        }),
      ).rejects.toMatchObject({ code })

      await expect(
        service.exportCustomSkillsForSync({
          lstat: async (targetPath) => {
            if (targetPath === notesPath) throw errnoError(code)
            return lstat(targetPath)
          },
        }),
      ).rejects.toMatchObject({ code })

      await expect(
        service.exportCustomSkillsForSync({
          lstat: async (targetPath) => {
            if (targetPath === managedDir) throw errnoError(code)
            return lstat(targetPath)
          },
        }),
      ).rejects.toMatchObject({ code })

      await expect(
        service.exportCustomSkillsForSync({
          readdir: async (dirPath, options) => {
            if (dirPath === refsDir) throw errnoError(code)
            return readdir(dirPath, options)
          },
        }),
      ).rejects.toMatchObject({ code })
    },
  )

  it('preserves ENOENT deletion behavior for vanished files, subdirs, and removed skills', async () => {
    const service = makeService()
    const managedDir = await installWithNotes(service)
    const notesPath = path.join(managedDir, 'notes.md')
    const refsDir = path.join(managedDir, 'refs')

    // Mid-walk ENOENT on a single file skips only that vanished file.
    const vanishedFile = await service.exportCustomSkillsForSync({
      readFile: async (filePath) => {
        if (filePath === notesPath) throw errnoError('ENOENT')
        return readFile(filePath)
      },
    })
    expect(vanishedFile[0]!.files.map((f) => f.relativePath)).toEqual(['refs/guide.md', 'SKILL.md'])

    // Mid-walk ENOENT on a subdirectory skips only that vanished directory.
    const vanishedDir = await service.exportCustomSkillsForSync({
      readdir: async (dirPath, options) => {
        if (dirPath === refsDir) throw errnoError('ENOENT')
        return readdir(dirPath, options)
      },
    })
    expect(vanishedDir[0]!.files.map((f) => f.relativePath)).toEqual(['notes.md', 'SKILL.md'])

    // Genuine file removal on disk omits the deleted file cleanly.
    await rm(notesPath)
    const afterFileDelete = await service.exportCustomSkillsForSync()
    expect(afterFileDelete[0]!.files.map((f) => f.relativePath)).toEqual([
      'refs/guide.md',
      'SKILL.md',
    ])

    // Genuine skill folder removal (ENOENT on root lstat) returns empty cleanly.
    await rm(managedDir, { recursive: true, force: true })
    expect(await service.exportCustomSkillsForSync()).toEqual([])
  })
})
