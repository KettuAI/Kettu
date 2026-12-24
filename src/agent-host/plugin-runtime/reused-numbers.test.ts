import { link, mkdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { tempFolder } from '../testing/temp'
import { testPlatform } from '../testing/plugin-parts'
import { ProtectedPaths } from './protected-paths'

/** What `stat` says of a file besides what the disk does, by the number the disk gave it. */
const told = vi.hoisted(() => ({
  numbers: new Map<bigint, bigint>(),
  born: new Map<bigint, bigint>(),
}))

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    stat: async (target: string, options: { bigint: true }) => {
      const info = await fs.stat(target, options)
      const { ino, birthtimeNs } = info
      return Object.assign(info, {
        ino: told.numbers.get(ino) ?? ino,
        birthtimeNs: told.born.get(ino) ?? birthtimeNs,
      })
    },
  }
})

beforeEach(() => {
  told.numbers.clear()
  told.born.clear()
})

const windows = process.platform === 'win32'

async function setup() {
  const root = await tempFolder('kettu-numbers-')
  const project = path.join(root, 'app')
  const at = (name: string): string => path.join(project, ...name.split('/'))
  const put = async (name: string): Promise<void> => {
    await mkdir(path.dirname(at(name)), { recursive: true })
    await writeFile(at(name), 'fine')
  }
  await mkdir(project)
  const paths = new ProtectedPaths({
    platform: testPlatform,
    home: path.join(root, 'home'),
    userDataPath: path.join(root, 'data'),
    env: () => ({}),
    agentFolders: () => [],
    projectFolders: () => [project],
  })
  const decides = async (name: string, reach: readonly string[] | null = null) =>
    (await paths.look()).decides(at(name), reach)
  const closes = async (name: string) => (await paths.look()).closes(at(name))
  /** The numbers are the disk's own, and the file at `name` gets the one of `before`. */
  const numberOf = async (name: string) => (await stat(at(name), { bigint: true })).ino
  const later = () => new Promise((resolve) => setTimeout(resolve, 20))
  return { root, project, at, put, decides, closes, numberOf, later }
}

describe('a new file with the number of a deleted one', () => {
  it('is judged by its own path', async () => {
    const { at, put, decides, numberOf, later } = await setup()
    await put('.mcp.json')
    const before = await numberOf('.mcp.json')
    expect(await decides('.mcp.json')).toBe(true)
    await rm(at('.mcp.json'))
    await later()
    await put('notes.txt')
    told.numbers.set(await numberOf('notes.txt'), before)
    expect(await numberOf('notes.txt')).toBe(before)
    expect(await decides('notes.txt')).toBe(false)
    // The place of the old one stays closed.
    expect(await decides('.mcp.json')).toBe(true)
  })

  it('is so in a folder with the number of a deleted one', async () => {
    const { at, put, decides, numberOf, later } = await setup()
    await put('web/.claude/settings.json')
    const before = await numberOf('web/.claude')
    expect(await decides('web/.claude/settings.json')).toBe(true)
    await rm(at('web'), { recursive: true })
    await later()
    await put('docs/notes.txt')
    told.numbers.set(await numberOf('docs'), before)
    expect(await decides('docs/settings.json')).toBe(false)
  })

  it("is so with the number of what was in Kettu's data", async () => {
    const { root, at, put, closes, numberOf, later } = await setup()
    await mkdir(path.join(root, 'data'))
    const before = await numberOf('../data')
    expect(await closes('../data/keys.json')).toBe(true)
    await rm(path.join(root, 'data'), { recursive: true })
    await later()
    await put('docs/notes.txt')
    told.numbers.set(await numberOf('docs'), before)
    expect(await closes('docs/notes.txt')).toBe(false)
    expect(at('docs')).toContain('app')
  })

  it.runIf(process.platform === 'linux')('is so when the disk itself gives it', async (context) => {
    const { at, put, decides, numberOf, later } = await setup()
    await put('.mcp.json')
    const before = await numberOf('.mcp.json')
    expect(await decides('.mcp.json')).toBe(true)
    await rm(at('.mcp.json'))
    await later()
    for (let i = 0; i < 200; i++) {
      await put(`notes-${i}.txt`)
      if ((await numberOf(`notes-${i}.txt`)) !== before) continue
      expect(await decides(`notes-${i}.txt`)).toBe(false)
      return
    }
    context.skip()
  })

  it('stays closed when the disk does not say when a file was made', async () => {
    const { at, put, decides, numberOf, later } = await setup()
    await put('.mcp.json')
    const before = await numberOf('.mcp.json')
    expect(await decides('.mcp.json')).toBe(true)
    await rm(at('.mcp.json'))
    await later()
    await put('notes.txt')
    const now = await numberOf('notes.txt')
    told.numbers.set(now, before)
    told.born.set(now, 0n)
    expect(await decides('notes.txt')).toBe(true)
  })
})

describe('one file with two names', () => {
  it('stays closed under both, whatever its times say', async () => {
    const { at, put, decides, numberOf } = await setup()
    await put('.mcp.json')
    await link(at('.mcp.json'), at('servers.txt'))
    expect(await decides('servers.txt')).toBe(true)
    // On a Mac this makes it older than it was.
    await utimes(at('servers.txt'), new Date(0), new Date(0))
    expect(await decides('servers.txt')).toBe(true)
    // And with a later one, while the name an agent reads is still there.
    told.born.set(await numberOf('servers.txt'), BigInt(Date.now() + 60_000) * 1_000_000n)
    expect(await decides('servers.txt')).toBe(true)
    expect(await decides('.mcp.json')).toBe(true)
  })

  it('stays closed under the one left, as before', async () => {
    const { at, put, decides } = await setup()
    await put('.mcp.json')
    await link(at('.mcp.json'), at('servers.txt'))
    expect(await decides('servers.txt')).toBe(true)
    await rm(at('.mcp.json'))
    await utimes(at('servers.txt'), new Date(0), new Date(0))
    expect(await decides('servers.txt')).toBe(true)
  })

  it.skipIf(windows)('stays closed where a link leads', async () => {
    const { at, put, decides } = await setup()
    await put('config/servers.json')
    await symlink('config/servers.json', at('.mcp.json'))
    await link(at('config/servers.json'), at('third.txt'))
    for (const name of ['config/servers.json', 'third.txt', '.mcp.json']) {
      expect(await decides(name), name).toBe(true)
    }
  })
})
