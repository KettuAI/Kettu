import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketSkill } from '@shared/marketplace'
import { MarketSkillsService, skillsCatalogFile } from './skills'

/** Whether a rename is refused, as Windows does while something holds the folder open. */
const refuse = vi.hoisted((): { when: (from: string, to: string) => boolean } => ({
  when: () => false,
}))

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  const refusing = async (from: string, to: string): Promise<void> => {
    if (refuse.when(String(from), String(to))) {
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), {
        code: 'EPERM',
      })
    }
    await fs.rename(from, to)
  }
  return { ...fs, rename: refusing, default: { ...fs, rename: refusing } }
})

let root: string
let kept: MarketSkill[]
let version: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-skill-folders-')))
  kept = []
  version = '1.0.0'
})

afterEach(async () => {
  refuse.when = () => false
  await rm(root, { recursive: true, force: true })
})

const market = (...inner: string[]) => path.join(root, 'marketplace', ...inner)
const text = (body: string) => `---\nname: alpha\ndescription: Alpha.\n---\n\n${body}\n`

function makeService(): MarketSkillsService {
  const log = () => {}
  return new MarketSkillsService({
    userDataPath: root,
    file: skillsCatalogFile(root, log),
    log,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    home: root,
    settings: () => kept,
    agents: () => [],
    configFolder: () => null,
    codexSkills: () => Promise.resolve(null),
    kettu: async (id) => ({
      listing: { id, kind: 'skill', slug: 'alpha', handle: 'made-up', version } as never,
      files: [{ path: 'SKILL.md', data: Buffer.from(text(`Version ${version}`)), sha256: '' }],
    }),
  })
}

/** Applies a synced custom skill as the sync does, its settings entry after its files. */
async function sync(service: MarketSkillsService, body: string): Promise<string> {
  const applied = await service.syncUpsertCustomSkill({
    kind: 'custom',
    id: 'local:alpha',
    name: 'alpha',
    description: 'Alpha.',
    agents: 'all',
    on: true,
    files: [{ relativePath: 'SKILL.md', content: text(body) }],
  })
  const { id, name, description, agents, on } = applied
  kept = [{ id, name, description, agents, on, source: 'local', origin: '', version: null }]
  return applied.managedDir
}

const skillText = (dir: string) => readFile(path.join(dir, 'SKILL.md'), 'utf8')
const intoPlace = (folder: string) => (from: string, to: string) =>
  to === folder && path.basename(from).startsWith('.partial-')

describe('replacing a synced custom skill', () => {
  it('keeps the skill when the new files cannot be put in place', async () => {
    const service = makeService()
    const dir = await sync(service, 'One.')
    const folder = path.dirname(dir)
    refuse.when = intoPlace(folder)
    await expect(sync(service, 'Two.')).rejects.toThrow('EPERM')
    expect(await skillText(dir)).toBe(text('One.'))
    expect(await readdir(market('skills'))).toEqual([path.basename(folder)])

    refuse.when = () => false
    expect(await sync(service, 'Two.')).toBe(dir)
    expect(await skillText(dir)).toBe(text('Two.'))
    expect(await readdir(market('skills'))).toEqual([path.basename(folder)])
  })

  it('tries again when a rename is refused for a moment', async () => {
    const service = makeService()
    const dir = await sync(service, 'One.')
    let left = 2
    const last = intoPlace(path.dirname(dir))
    refuse.when = (from, to) => last(from, to) && left-- > 0
    await sync(service, 'Two.')
    expect(await skillText(dir)).toBe(text('Two.'))
  })

  it('keeps the copy it cannot put back, says where, and restores it at the next start', async () => {
    const service = makeService()
    const dir = await sync(service, 'One.')
    const folder = path.dirname(dir)
    refuse.when = (_, to) => to === folder
    const error = await sync(service, 'Two.').catch((reason: unknown) => reason as Error)
    const [copy, ...others] = await readdir(market('skills'))
    expect(others).toEqual([])
    expect((error as Error).message).toContain(market('skills', copy!))
    expect(await skillText(market('skills', copy!, 'alpha'))).toBe(text('One.'))
    // A sync of the store meanwhile leaves the only copy alone.
    await service.sync()
    expect(await readdir(market('skills'))).toEqual([copy])

    refuse.when = () => false
    await makeService().sync()
    expect(await skillText(dir)).toBe(text('One.'))
    expect(await readdir(market('skills'))).toEqual([path.basename(folder)])
  })

  it('brings no copy back for a skill that was deleted', async () => {
    const service = makeService()
    const dir = await sync(service, 'One.')
    const folder = path.dirname(dir)
    refuse.when = (_, to) => to === folder
    await expect(sync(service, 'Two.')).rejects.toThrow()
    refuse.when = () => false
    await service.syncDeleteCustomSkill('local:alpha')
    expect(await readdir(market('skills'))).toEqual([])
    await makeService().sync()
    expect(await readdir(market('skills'))).toEqual([])
    await sync(service, 'Three.')
    expect(await skillText(dir)).toBe(text('Three.'))
  })

  it('deletes a skill once the change under way is done, and leaves nothing of it', async () => {
    const service = makeService()
    const last = intoPlace(path.dirname(await sync(service, 'One.')))
    let left = 2
    const swapping = new Promise<void>((resolve) => {
      refuse.when = (from, to) => {
        if (!last(from, to)) return false
        resolve()
        return left-- > 0
      }
    })
    const change = sync(service, 'Two.')
    await swapping
    expect(await service.syncDeleteCustomSkill('local:alpha')).toBe(true)
    await change
    expect(await readdir(market('skills'))).toEqual([])
  })

  it('deletes a skill whose failed change still cannot be put back', async () => {
    const service = makeService()
    const folder = path.dirname(await sync(service, 'One.'))
    refuse.when = (_, to) => to === folder
    await expect(sync(service, 'Two.')).rejects.toThrow()
    expect(await service.syncDeleteCustomSkill('local:alpha')).toBe(true)
    expect(await readdir(market('skills'))).toEqual([])
  })
})

describe('a Marketplace skill whose update was cut off', () => {
  const ID = 'kettu:lst-made-up'
  const add = (service: MarketSkillsService) =>
    service.add({ kind: 'kettu', id: 'lst-made-up' }, async (skill) => {
      kept = [skill]
    })

  /** Updates to `next`, stopped with the skill out of its place and nothing put back. */
  async function cutOff(service: MarketSkillsService, next: string): Promise<string> {
    const dir = service.managedSkillDir(kept[0]!)
    const folder = path.dirname(dir)
    version = next
    refuse.when = (_, to) => to === folder
    await expect(add(service)).rejects.toThrow()
    refuse.when = () => false
    await service.flush()
    expect(await readdir(market('skills'))).toEqual([])
    return dir
  }

  it('has the version its settings name again after a restart', async () => {
    const first = makeService()
    kept = [await add(first)]
    const dir = await cutOff(first, '2.0.0')
    const second = makeService()
    await second.sync()
    expect(await skillText(dir)).toBe(text('Version 1.0.0'))

    // The same with the backup of an earlier update, which goes back to be the backup.
    await add(second)
    expect(kept[0]!.version).toBe('2.0.0')
    await second.flush()
    await cutOff(second, '3.0.0')
    const third = makeService()
    await third.sync()
    expect(await skillText(dir)).toBe(text('Version 2.0.0'))
    expect(await readdir(market('skill-rollbacks'))).toEqual([path.basename(path.dirname(dir))])
    const back = await third.rollBackSkill(ID)
    expect(back.version).toBe('1.0.0')
    expect(await skillText(dir)).toBe(text('Version 1.0.0'))
  })

  it('does not take an earlier version for the one that is missing', async () => {
    const service = makeService()
    kept = [await add(service)]
    version = '2.0.0'
    await add(service)
    await service.flush()
    await rm(path.dirname(service.managedSkillDir(kept[0]!)), { recursive: true })
    await makeService().sync()
    expect(await readdir(market('skills'))).toEqual([])
    expect(await readdir(market('skill-rollbacks'))).toHaveLength(1)
  })

  it('leaves the folders of others in the store alone', async () => {
    const mine = market('skills', '.replaced-notes')
    await mkdir(mine, { recursive: true })
    await writeFile(path.join(mine, 'a.txt'), 'a')
    await rename(mine, market('skills', '.replaced-by-me'))
    await makeService().sync()
    expect(await readdir(market('skills', '.replaced-by-me'))).toEqual(['a.txt'])
  })
})
