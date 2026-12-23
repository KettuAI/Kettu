import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import { emptyThemeTweak } from '@shared/theme-tweaks'
import { BUILTIN_THEME_ID } from '@shared/themes'
import {
  readPluginThemes,
  readThemeFolder,
  readThemeSources,
  readThemeTweaksFolder,
  ThemeStore,
} from '../main/themes'
import { AvatarPackStore } from './bots/avatar-packs'
import { bundlesFile, MarketBundlesService } from './marketplace/bundles'
import { recoverFolders, removeFolder, replacedPath, replaceFolder } from './replace-folder'

/** Whether a rename is refused, as Windows does while something holds the folder open. */
const refuse = vi.hoisted((): { when: (from: string, to: string) => boolean } => ({
  when: () => false,
}))

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  const refusing = async (from: string, to: string): Promise<void> => {
    if (refuse.when(String(from), String(to))) {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    }
    await fs.rename(from, to)
  }
  return { ...fs, rename: refusing, default: { ...fs, rename: refusing } }
})

let root: string

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-replace-folder-')))
})

afterEach(async () => {
  refuse.when = () => false
  await rm(root, { recursive: true, force: true })
})

async function folder(dir: string, text: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'a.txt'), text)
  return dir
}

const textIn = (dir: string) => readFile(path.join(dir, 'a.txt'), 'utf8')
/** Refuses to put a new folder at `target`; an old one may still go back there. */
const onlyNew = (target: string) => (from: string, to: string) =>
  to === target && !path.basename(from).startsWith('.replaced-')

describe('replaceFolder', () => {
  it('replaces a folder and leaves nothing beside it', async () => {
    const target = await folder(path.join(root, 'x'), 'one')
    await replaceFolder(await folder(path.join(root, 'new'), 'two'), target)
    expect(await textIn(target)).toBe('two')
    expect(await readdir(root)).toEqual(['x'])
  })

  it('puts the old folder back, or keeps it and says where', async () => {
    const target = await folder(path.join(root, 'x'), 'one')
    const staged = await folder(path.join(root, 'new'), 'two')
    refuse.when = onlyNew(target)
    await expect(replaceFolder(staged, target)).rejects.toThrow('EPERM')
    expect(await textIn(target)).toBe('one')
    expect((await readdir(root)).sort()).toEqual(['new', 'x'])

    refuse.when = (_, to) => to === target
    const error = await replaceFolder(staged, target).catch((reason: unknown) => reason as Error)
    const copy = (await readdir(root)).find((name) => name !== 'new')!
    expect((error as Error).message).toContain(path.join(root, copy))
    expect(await textIn(path.join(root, copy))).toBe('one')

    refuse.when = () => false
    expect(await recoverFolders(root)).toBe(true)
    expect(await textIn(target)).toBe('one')
  })
})

describe('recoverFolders', () => {
  it('puts a folder back only where nothing is, and removes it only where something is', async () => {
    const [gone, there, refused] = ['gone', 'there', 'refused'].map((name) => path.join(root, name))
    await folder(replacedPath(gone!), 'gone')
    await folder(there!, 'new')
    await folder(replacedPath(there!), 'old')
    const left = await folder(replacedPath(refused!), 'refused')
    await recoverFolders(root, (name) => name !== 'refused')
    expect(await textIn(gone!)).toBe('gone')
    expect(await textIn(there!)).toBe('new')
    expect((await readdir(root)).sort()).toEqual([path.basename(left), 'gone', 'there'])
  })

  it('touches no other folder and follows no link', async () => {
    const outside = await folder(path.join(root, 'outside'), 'mine')
    const dir = path.join(root, 'store')
    await folder(path.join(dir, 'x'), 'x')
    const names = ['.replaced-x', '.replaced-x-1', '.replaced-x-1700000000000-zz', 'x-old']
    for (const name of names) await folder(path.join(dir, name), name)
    const link = replacedPath(path.join(dir, 'x'))
    await symlink(outside, link, 'junction')
    // An old folder may itself hold a link, which goes without what it points to.
    const old = await folder(replacedPath(path.join(dir, 'x')), 'old')
    await symlink(outside, path.join(old, 'link'), 'junction')
    // A link in the place of a folder is the user's: neither replaced nor cleaned up after.
    await symlink(outside, path.join(dir, 'linked'), 'junction')
    const kept = await folder(replacedPath(path.join(dir, 'linked')), 'kept')

    await recoverFolders(dir)
    expect((await readdir(dir)).sort()).toEqual(
      ['x', 'linked', ...names, path.basename(link), path.basename(kept)].sort(),
    )
    expect(await textIn(outside)).toBe('mine')
  })

  it('brings nothing back that was removed', async () => {
    const target = await folder(path.join(root, 'x'), 'one')
    await folder(replacedPath(target), 'zero')
    await removeFolder(target)
    await recoverFolders(root)
    expect(await readdir(root)).toEqual([])
  })

  it('leaves a folder that is being replaced alone', async () => {
    const target = await folder(path.join(root, 'x'), 'one')
    const staged = await folder(path.join(root, 'new'), 'two')
    await replaceFolder(staged, target, async () => {
      expect(await recoverFolders(root)).toBe(false)
    })
    expect(await textIn(target)).toBe('two')
  })
})

describe('what replaces its folders this way', () => {
  it('keeps an avatar pack whose update fails, and finds it after a crash', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>'
    const install = (version: string) => {
      const avatars = [{ id: 'a', name: 'A', mode: 'tinted', states: { idle: 'assets/a.svg' } }]
      const manifest = { format: 1, id: 'made-up', version, name: 'P', description: 'P.', avatars }
      const files = { 'avatars.json': JSON.stringify(manifest), 'assets/a.svg': svg }
      return store.installFromFiles(
        Object.entries(files).map(([name, text]) => ({ path: name, bytes: Buffer.from(text) })),
        { kind: 'local', path: root },
      )
    }
    const store = new AvatarPackStore(root)
    expect(await install('1.0.0')).toMatchObject({ ok: true })
    refuse.when = onlyNew(store.packDir('made-up'))
    await expect(install('2.0.0')).rejects.toThrow('EPERM')
    expect(await store.list()).toMatchObject([{ version: '1.0.0' }])

    refuse.when = (_, to) => to === store.packDir('made-up')
    await expect(install('2.0.0')).rejects.toThrow('kept at')
    refuse.when = () => false
    expect(await new AvatarPackStore(root).list()).toMatchObject([{ version: '1.0.0' }])
    expect(await readdir(store.rootDir)).toEqual(['made-up'])
  })

  it('keeps an MCP bundle whose reinstall fails, and finds it after a crash', async () => {
    const servers: MarketServer[] = []
    const make = () =>
      new MarketBundlesService({
        userDataPath: root,
        file: bundlesFile(root, () => {}),
        log: () => {},
        platform: 'darwin',
        home: root,
        nodeVersion: '24.0.0',
        find: async () => null,
        servers: () => servers,
      } as unknown as ConstructorParameters<typeof MarketBundlesService>[0])
    const service = make()
    const install = async (body: string) => {
      const zip = new JSZip()
      const server = {
        type: 'node',
        entry_point: 'index.js',
        mcp_config: { command: 'node', args: ['${__dirname}/index.js'] },
      }
      const author = { name: 'Bea' }
      const about = { name: 'echo', version: '1.0.0', description: 'Echo.', author }
      zip.file('manifest.json', JSON.stringify({ manifest_version: '0.3', ...about, server }))
      zip.file('index.js', body)
      const file = path.join(root, 'echo.mcpb')
      await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }))
      return service.commit((await service.prepareLocal(file)).token!, {})
    }
    const added = await install('one')
    const spec = added.spec as Extract<MarketServer['spec'], { type: 'stdio' }>
    const program = spec.args[0]!
    servers.push({ id: added.id, spec } as MarketServer)
    const target = path.dirname(program)

    refuse.when = onlyNew(target)
    await expect(install('two')).rejects.toThrow('EPERM')
    expect(await readFile(program, 'utf8')).toBe('one')
    refuse.when = (_, to) => to === target
    await expect(install('two')).rejects.toThrow('kept at')
    await service.flush()

    refuse.when = () => false
    await make().sweep()
    expect(await readFile(program, 'utf8')).toBe('one')
    expect(await readdir(path.dirname(target))).toEqual(['1.0.0'])
    await service.sweep()
    await install('two')
    expect(await readFile(program, 'utf8')).toBe('two')
    expect(await readdir(path.dirname(target))).toEqual(['1.0.0'])
  })

  it('keeps the changes to a theme when a sync of them fails, and finds them later', async () => {
    const dir = path.join(root, 'themes')
    const tweaksDir = path.join(root, 'theme-tweaks')
    const sourcesFile = path.join(root, 'theme-sources.json')
    const pluginFile = path.join(root, 'plugin-themes.json')
    const store = new ThemeStore(
      await readThemeFolder(dir),
      await readThemeSources(sourcesFile),
      await readPluginThemes(pluginFile),
      BUILTIN_THEME_ID,
      { dir, tweaksDir, sourcesFile, pluginFile, select: () => {}, changed: () => {} },
    )
    const themeId = BUILTIN_THEME_ID
    const apply = (cssText: string) =>
      store.applySyncedThemeTweak({ kind: 'tweak', themeId, tweak: emptyThemeTweak(), cssText })
    const css = async () => (await readThemeTweaksFolder(tweaksDir)).get(themeId)?.cssText
    expect(await apply('.a { color: red; }')).toEqual({ applied: true })
    const first = await css()
    expect(first).toContain('red')

    refuse.when = onlyNew(path.join(tweaksDir, themeId))
    await expect(apply('.a { color: blue; }')).rejects.toThrow('EPERM')
    expect(await css()).toBe(first)
    refuse.when = (_, to) => to === path.join(tweaksDir, themeId)
    await expect(apply('.a { color: blue; }')).rejects.toThrow('kept at')
    refuse.when = () => false
    expect(await css()).toBe(first)
    expect(await readdir(tweaksDir)).toEqual([themeId])

    await folder(replacedPath(path.join(dir, 'made-up')), 'theme')
    await readThemeFolder(dir)
    expect(await readdir(dir)).toEqual(['made-up'])
  })
})
