import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ADD_CANCELLED, type MarketSkill } from '@shared/marketplace'
import { blobSha } from './github-tree'
import type { SkillRepositorySpec } from './skill-catalog'
import type { LogFn } from '../storage'
import type { DiskSpace } from './skill-download'
import { MarketSkillsService, skillsCatalogFile } from './skills'

const MB = 1024 * 1024
const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)
const ID = 'example/kit:alpha'
const SPEC: SkillRepositorySpec = {
  owner: 'example',
  repo: 'kit',
  branch: 'main',
  publisher: 'Example',
  trust: 'community',
  category: 'design',
  read: ['skills'],
  byFolder: true,
}

type Files = Record<string, string>
const SKILL_MD = '---\nname: alpha\ndescription: Alpha skill.\n---\n\n# Alpha\n'
const alpha = (files: Files): Files =>
  Object.fromEntries(
    Object.entries({ 'SKILL.md': SKILL_MD, ...files }).map(([name, text]) => [
      `skills/alpha/${name}`,
      text,
    ]),
  )
const parts = (count: number): Files =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`assets/${i}.txt`, `part ${i}`]))

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-skill-download-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

/** GitHub with example/kit, whose archive is too large; `sizes` are what its tree says instead. */
function github(commits: Record<string, Files>, sizes: Record<string, number> = {}) {
  const state = {
    head: Object.keys(commits)[0]!,
    files: [] as string[],
    onFile: (() => {}) as (name: string) => void | Promise<void>,
  }
  const fetcher: typeof fetch = async (input) => {
    const url = new URL(String(input))
    if (url.host === 'codeload.github.com') {
      const piece = new Uint8Array(MB)
      let left = 65
      return new Response(
        new ReadableStream({ pull: (out) => (left-- > 0 ? out.enqueue(piece) : out.close()) }),
      )
    }
    if (url.host === 'api.github.com') {
      if (url.pathname.includes('/commits/')) return new Response(state.head)
      const tree = Object.entries(commits[url.pathname.split('/').at(-1)!]!).map(
        ([name, text]) => ({
          path: name,
          type: 'blob',
          mode: name.endsWith('.sh') ? '100755' : '100644',
          sha: blobSha(Buffer.from(text)),
          size: sizes[name] ?? Buffer.byteLength(text),
        }),
      )
      return Response.json({ tree, truncated: false })
    }
    const [, , , commit, ...rest] = url.pathname.split('/')
    const name = rest.join('/')
    state.files.push(name.replace('skills/alpha/', ''))
    await state.onFile(name)
    return new Response(commits[commit!]![name])
  }
  return { state, fetcher }
}

function makeService(
  fetcher: typeof fetch,
  {
    kept = [],
    space,
    log = () => {},
  }: { kept?: MarketSkill[]; space?: DiskSpace; log?: LogFn } = {},
) {
  return new MarketSkillsService({
    userDataPath: root,
    file: skillsCatalogFile(root, log),
    log,
    platform: 'darwin',
    home: root,
    settings: () => kept,
    agents: () => [],
    configFolder: () => null,
    codexSkills: () => Promise.resolve(null),
    kettu: () => Promise.reject(new Error('not used')),
    repositories: [SPEC],
    fetch: fetcher,
    space,
  })
}

const market = (...rest: string[]) => path.join(root, 'marketplace', ...rest)
const names = async (dir: string) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'),
    )
    .sort()
const add = (service: MarketSkillsService) => service.add({ kind: 'catalog', id: ID })

describe('a skill downloaded by folder', () => {
  it('says how large it is before anything of a large one is read', async () => {
    const { state, fetcher } = github(
      { [COMMIT_A]: alpha({ 'video.mp4': 'x' }) },
      { 'skills/alpha/video.mp4': 60 * MB },
    )
    const service = makeService(fetcher)
    const [skill] = (await service.skills()).catalog
    expect(skill!.blocked).toBeUndefined()
    expect(skill!.size).toEqual({ files: 2, bytes: 60 * MB + SKILL_MD.length })
    state.files = []
    const page = await service.skillFiles({ id: ID })
    expect(page.files.map((file) => file.path)).toEqual(['SKILL.md', 'video.mp4'])
    expect(state.files).toEqual([])
    await service.flush()
    const again = await makeService(fetcher).skills(false, true)
    expect(again.catalog[0]!.size).toEqual(skill!.size)
  })

  it('leaves nothing behind when it is cancelled, and installs on another try', async () => {
    const { state, fetcher } = github({ [COMMIT_A]: alpha(parts(30)) })
    const service = makeService(fetcher)
    await service.skills()
    let read = 0
    state.onFile = async () => {
      if (++read === 15) await service.cancelAdd(ID)
    }
    await expect(add(service)).rejects.toMatchObject({ data: { reason: ADD_CANCELLED } })
    expect(await names(market('skills'))).toEqual([])
    const catalog = market('catalog', 'example-kit', COMMIT_A)
    expect(await names(catalog)).toEqual(['alpha.files.json', 'alpha/SKILL.md'])
    expect(await readdir(catalog)).toEqual(['alpha', 'alpha.files.json'])

    const added = await add(service)
    expect(await names(service.managedSkillDir(added))).toHaveLength(31)
    expect(await names(catalog)).not.toContain('alpha.files.json')
  })

  it('keeps the run bit, and writes files with the same content each in its place', async () => {
    const same = { 'run.sh': 'echo', 'a/copy.txt': 'echo', 'b/copy.txt': 'echo', empty: '' }
    const { state, fetcher } = github({ [COMMIT_A]: alpha(same) })
    const service = makeService(fetcher)
    await service.skills()
    state.files = []
    const dir = service.managedSkillDir(await add(service))
    expect(state.files.sort()).toHaveLength(2)
    expect(await names(dir)).toEqual(['SKILL.md', 'a/copy.txt', 'b/copy.txt', 'empty', 'run.sh'])
    if (process.platform !== 'win32') {
      const mode = async (file: string) => (await stat(path.join(dir, file))).mode & 0o111
      expect(await mode('run.sh')).not.toBe(0)
      expect(await mode('a/copy.txt')).toBe(0)
    }
  })

  it('refuses before the download when the disk has no room for it and its copy', async () => {
    const { state, fetcher } = github({ [COMMIT_A]: alpha({ 'a.bin': 'a'.repeat(3 * MB) }) })
    let free = 4 * MB
    const service = makeService(fetcher, { space: async () => ({ free, block: 4096 }) })
    await service.skills()
    state.files = []
    await expect(add(service)).rejects.toThrow('it needs 7 MB and 4 MB is free')
    expect(state.files).toEqual([])
    expect(await names(market('skills'))).toEqual([])
    free = 7 * MB
    await add(service)
    expect(state.files).toEqual(['a.bin'])
  })

  it('stops at the size GitHub named when more comes, and installs nothing', async () => {
    const { fetcher } = github(
      { [COMMIT_A]: alpha({ 'a.bin': 'a'.repeat(1000) }) },
      { 'skills/alpha/a.bin': 10 },
    )
    const service = makeService(fetcher)
    await service.skills()
    await expect(add(service)).rejects.toThrow('something other than what was asked for')
    expect(await names(market('skills'))).toEqual([])
    expect(await names(market('catalog', 'example-kit', COMMIT_A, 'alpha'))).toEqual(['SKILL.md'])
  })

  it('downloads only what changed for an update, and keeps no older copy in the catalog', async () => {
    const { state, fetcher } = github({
      [COMMIT_A]: alpha({ ...parts(20), 'gone.txt': 'gone' }),
      [COMMIT_B]: alpha({ ...parts(20), 'assets/3.txt': 'changed', 'new.txt': 'new' }),
    })
    const kept: MarketSkill[] = []
    const service = makeService(fetcher, { kept })
    await service.skills()
    kept.push(await add(service))
    state.head = COMMIT_B
    await service.skills(true)
    state.files = []
    const updated = await add(service)
    expect(updated.version).toBe(COMMIT_B)
    expect(state.files.sort()).toEqual(['assets/3.txt', 'new.txt'])
    const dir = service.managedSkillDir(updated)
    expect(await readFile(path.join(dir, 'assets', '3.txt'), 'utf8')).toBe('changed')
    expect(await names(dir)).not.toContain('gone.txt')
    expect(await readdir(market('catalog', 'example-kit'))).toEqual([COMMIT_B])
  })

  it('finishes from the copy it began with when a newer one comes meanwhile', async () => {
    const { state, fetcher } = github({
      [COMMIT_A]: alpha(parts(12)),
      [COMMIT_B]: alpha({ 'assets/0.txt': 'newer' }),
    })
    const service = makeService(fetcher)
    await service.skills()
    let read = 0
    state.onFile = async () => {
      if (++read !== 5) return
      state.head = COMMIT_B
      await service.skills(true)
    }
    const added = await add(service)
    expect(added.version).toBe(COMMIT_A)
    expect(await names(service.managedSkillDir(added))).toHaveLength(13)
    expect(await readdir(market('catalog', 'example-kit'))).toEqual([COMMIT_B])
  })

  it('adds from an address the same way, and clears what a crash left', async () => {
    await mkdir(market('downloads', 'left'), { recursive: true })
    const { state, fetcher } = github({ [COMMIT_A]: alpha(parts(12)) })
    const service = makeService(fetcher)
    const url = 'https://github.com/example/kit/tree/main/skills/alpha'
    state.onFile = (name) => {
      if (name.endsWith('/7.txt')) throw new Error('socket closed')
    }
    await expect(service.add({ kind: 'github', url })).rejects.toThrow('socket closed')
    expect(await readdir(market('downloads'))).toEqual([])
    expect(await names(market('skills'))).toEqual([])
    state.onFile = () => {}
    const added = await service.add({ kind: 'github', url })
    expect(await names(service.managedSkillDir(added))).toHaveLength(13)
    expect(await readdir(market('downloads'))).toEqual([])
  })

  describe('whose list of files is damaged', () => {
    const list = async (): Promise<string> => {
      const folder = market('catalog')
      const found = (await names(folder)).filter((name) => name.endsWith('alpha.files.json'))
      expect(found).toHaveLength(1)
      return path.join(folder, found[0]!)
    }

    it.each([
      ['cut off', '[{"path":"SKILL.md","sh'],
      ['empty', ''],
      ['no list', '{"path":"SKILL.md"}'],
      ['a list of something else', '[{"path":"SKILL.md"}]'],
    ])('installs all of it though the commit is the same: %s', async (_, damaged) => {
      const { fetcher } = github({ [COMMIT_A]: alpha(parts(3)) })
      const warnings: string[] = []
      const service = makeService(fetcher, { log: (_level, message) => warnings.push(message) })
      await service.skills()
      await writeFile(await list(), damaged)
      const skill = await add(service)
      expect(await names(service.managedSkillDir(skill))).toEqual([
        'SKILL.md',
        'assets/0.txt',
        'assets/1.txt',
        'assets/2.txt',
      ])
      expect(warnings.filter((message) => message.includes(ID))).toHaveLength(1)
    })

    it('shows all of it on its page, and is repaired by a refresh too', async () => {
      const { fetcher } = github({ [COMMIT_A]: alpha(parts(1)) })
      const service = makeService(fetcher)
      await service.skills()
      await writeFile(await list(), '[')
      await service.skills(true)
      expect(JSON.parse(await readFile(await list(), 'utf8'))).toHaveLength(2)
      await writeFile(await list(), '[')
      const page = await service.skillFiles({ id: ID })
      expect(page.files.map((file) => file.path)).toEqual(['assets/0.txt', 'SKILL.md'])
    })

    it('installs nothing of it while the repository cannot be read', async () => {
      const { fetcher } = github({ [COMMIT_A]: alpha(parts(1)) })
      let offline = false
      const service = makeService((...args) =>
        offline ? Promise.reject(new Error('offline')) : fetcher(...args),
      )
      await service.skills()
      await writeFile(await list(), '[')
      offline = true
      await expect(add(service)).rejects.toThrow('offline')
      expect(await names(market('skills'))).toEqual([])
      expect((await service.skillFiles({ id: ID })).files.map((file) => file.path)).toEqual([
        'SKILL.md',
      ])
      offline = false
      expect((await add(service)).name).toBe('alpha')
    })
  })
})
