import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import { inspectLocalPath } from '../marketplace/inspect'
import { SkillCopies } from '../marketplace/skill-copies'
import { pluginSource } from '../validate/marketplace'
import { pluginId } from './plugin-id'
import { PluginsService, type PluginsDeps } from './service'
import { emptyPluginsFile, parsePluginsFile } from './store'

const APP = '0.3.0'

let root: string
let unpacked: string
let copies: SkillCopies
let saved: ReturnType<typeof emptyPluginsFile>
/** Makes the next change of the settings fail, as a full disk would. */
let failing: boolean
let plugins: PluginsService

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-plugin-zip-'))
  unpacked = path.join(root, 'user-data', 'marketplace', 'unpacked')
  copies = new SkillCopies(unpacked, () => {})
  saved = emptyPluginsFile()
  failing = false
  plugins = new PluginsService({
    userDataPath: path.join(root, 'user-data'),
    file: {
      load: () => Promise.resolve(structuredClone(saved)),
      save: (value: typeof saved) => void (saved = structuredClone(value)),
      flush: () => Promise.resolve(),
    },
    log: () => {},
    appVersion: APP,
    settings: () => Promise.resolve({ skills: [], servers: [] }),
    editSettings: () => (failing ? Promise.reject(new Error('no space')) : Promise.resolve()),
    workflows: { remove: () => Promise.resolve(), changed: () => {} },
    changed: () => {},
    unpacked: copies,
  } as unknown as PluginsDeps)
})

afterEach(async () => {
  await copies.clear()
  await rm(root, { recursive: true, force: true })
})

type Entry = string | { link: string } | { program: string }

function pluginFiles(version: string, own: Record<string, unknown> = {}): Record<string, Entry> {
  return {
    'plugin.json': JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'yolo-work',
      version,
      extensions: {
        'sh.kettu': {
          format: 1,
          api: 1,
          script: './main.js',
          permissions: ['network:api.example.com'],
          ...own,
        },
      },
    }),
    'main.js': `// ${version}`,
    'bin/tool': { program: 'binary' },
  }
}

const under = (folder: string, files: Record<string, Entry>): Record<string, Entry> =>
  Object.fromEntries(Object.entries(files).map(([name, data]) => [`${folder}/${name}`, data]))

async function zip(name: string, files: Record<string, Entry>): Promise<string> {
  const archive = new JSZip()
  for (const [file, data] of Object.entries(files)) {
    if (typeof data === 'string') archive.file(file, data, { unixPermissions: 0o100644 })
    else if ('link' in data) archive.file(file, data.link, { unixPermissions: 0o120777 })
    else archive.file(file, data.program, { unixPermissions: 0o100755 })
  }
  const target = path.join(root, name)
  await writeFile(target, await archive.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }))
  return target
}

/** Puts `to` in the place of `from`, of the same length, in an archive's raw headers. */
async function renameEntry(archive: string, from: string, to: string): Promise<void> {
  const data = await readFile(archive)
  for (let at = data.indexOf(from); at !== -1; at = data.indexOf(from, at + 1)) data.write(to, at)
  await writeFile(archive, data)
}

/** The folder the one plugin of an archive is installed from, as the Add dialog gets it. */
async function choose(archive: string): Promise<string> {
  const { items } = await inspectLocalPath(archive, APP, copies.keep)
  expect(items).toMatchObject([{ kind: 'agent-plugin', valid: true, unpackedFrom: archive }])
  return items[0]!.localPath!
}

async function add(archive: string) {
  const plan = await plugins.inspect({ kind: 'local', path: await choose(archive) })
  return { plan, plugin: await plugins.install(plan.token) }
}

const installedFile = async (id: string, file: string): Promise<string> =>
  readFile(path.join(plugins.root, id, saved.plugins[id]!.dir, file), 'utf8')

describe('a plugin in a .zip', () => {
  it('asks and installs what its folder does, without development mode', async () => {
    const folder = path.join(root, 'folder')
    for (const [name, data] of Object.entries(pluginFiles('1.0.0'))) {
      const target = path.join(folder, name)
      await mkdir(path.dirname(target), { recursive: true })
      const program = typeof data === 'object' && 'program' in data
      await writeFile(target, program ? data.program : (data as string), {
        mode: program ? 0o755 : 0o644,
      })
    }
    const ofFolder = await plugins.inspect({ kind: 'local', path: folder })
    const archive = await zip('yolo-work-1.0.0.zip', under('yolo-work', pluginFiles('1.0.0')))
    const { plan, plugin } = await add(archive)
    expect(plan).toEqual({ ...ofFolder, token: plan.token, source: plan.source })
    expect(plan.contents.permissions).toEqual(['network:api.example.com'])
    expect(plan.source).toEqual({ kind: 'local', path: archive, zip: 'yolo-work' })
    expect(plugin).toMatchObject({ development: false, enabled: true, source: plan.source })
    expect(await installedFile(plugin.id, 'main.js')).toBe('// 1.0.0')
    if (process.platform !== 'win32') {
      const dir = path.join(plugins.root, plugin.id, saved.plugins[plugin.id]!.dir)
      expect((await stat(path.join(dir, 'bin', 'tool'))).mode & 0o111).not.toBe(0)
    }
    // Nothing of the unpacked copy stays behind once it was read.
    expect(await readdir(unpacked)).toEqual([])
    await expect(plugins.reload(plugin.id)).rejects.toThrow()
    await rm(archive)
    expect((await plugins.checkUpdates())[0]).toMatchObject({ id: plugin.id, updateError: null })
    expect(parsePluginsFile(JSON.parse(JSON.stringify(saved)))).toMatchObject({
      plugins: { [plugin.id]: { development: false, source: plan.source } },
    })
  })

  it('is updated by a new .zip of it under any name, and left alone by one that fails', async () => {
    const { plugin } = await add(await zip('yolo-work-1.0.0.zip', pluginFiles('1.0.0')))
    const newer = await zip('download (2).zip', pluginFiles('1.1.0'))
    const plan = await plugins.inspect({ kind: 'local', path: await choose(newer) })
    expect(plan.replaces).toBe(plugin.id)
    failing = true
    await expect(plugins.install(plan.token)).rejects.toThrow('no space')
    expect(await plugins.list()).toMatchObject([
      { id: plugin.id, contents: { version: '1.0.0' }, source: plugin.source },
    ])
    expect(await installedFile(plugin.id, 'main.js')).toBe('// 1.0.0')
    failing = false
    const updated = (await add(newer)).plugin
    expect(updated).toMatchObject({
      id: plugin.id,
      contents: { version: '1.1.0' },
      source: { kind: 'local', path: newer, zip: 'yolo-work' },
    })
    expect(await installedFile(plugin.id, 'main.js')).toBe('// 1.1.0')
    expect(await plugins.list()).toHaveLength(1)
  })

  it('installs what was checked, and checks its copy again', async () => {
    const archive = await zip('yolo-work.zip', pluginFiles('1.0.0'))
    const first = await choose(archive)
    await zip('yolo-work.zip', pluginFiles('9.9.9', { permissions: ['tools'] }))
    const plan = await plugins.inspect({ kind: 'local', path: first })
    expect(plan.contents).toMatchObject({ version: '1.0.0' })
    // Read once, a copy is gone: what comes next is checked as a new archive.
    await expect(plugins.inspect({ kind: 'local', path: first })).rejects.toThrow('.zip')

    const changed = await choose(archive)
    await writeFile(path.join(changed, 'plugin.json'), '{}')
    await expect(plugins.inspect({ kind: 'local', path: changed })).rejects.toThrow()
    const linked = await choose(archive)
    await symlink(root, path.join(linked, 'more'), 'junction')
    await expect(plugins.inspect({ kind: 'local', path: linked })).rejects.toThrow('link')
    expect(await plugins.list()).toEqual([])
  })

  it('says why at the check when it cannot be installed', async () => {
    const check = async (archive: string) => inspectLocalPath(archive, APP, copies.keep)
    const problem = async (archive: string) => {
      const { items } = await check(archive)
      expect(items.map((item) => [item.kind, item.valid])).toEqual([['agent-plugin', false]])
      return items[0]!.problem
    }
    const several = {
      ...under('one', pluginFiles('1.0.0')),
      ...under('two', pluginFiles('1.0.0')),
    }
    expect(await problem(await zip('several.zip', several))).toMatch(/2 plugins.*one, two/)
    const nested = { 'README.md': 'Hi', ...under('one', pluginFiles('1.0.0')) }
    expect(await problem(await zip('nested.zip', nested))).toMatch(/plugin\.json.*folder one/)
    const byPath = pluginFiles('1.0.0', {
      native: { programs: [{ platform: 'darwin-arm64', path: './bin/tool' }] },
    })
    expect(await problem(await zip('by-path.zip', byPath))).not.toBeNull()
    const none = await check(await zip('none.zip', { 'main.js': '', 'README.md': '' }))
    expect(none).toMatchObject({ items: [], problem: expect.stringContaining('plugin.json') })

    const linked = { ...pluginFiles('1.0.0'), 'sh.kettu/data': { link: '/etc' } }
    await expect(check(await zip('linked.zip', linked))).rejects.toThrow(/symlink/)
    const bomb = new JSZip()
    bomb.file('plugin.json', pluginFiles('1.0.0')['plugin.json'] as string)
    bomb.file('big', '0'.repeat(THEME_PACKAGE_MAX_BYTES + 1))
    const target = path.join(root, 'huge.zip')
    await writeFile(
      target,
      await bomb.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
    )
    await expect(check(target)).rejects.toThrow(/exceeds/)
    expect(await readdir(unpacked).catch(() => [])).toEqual([])
  })

  it.each(['../evil.js', '..\\evil.js', 'C:\\evil.js', 'C:/evilx.js', '\\\\srv\\e.js'])(
    'refuses the path %s at the check',
    async (name) => {
      const plain = 'x'.repeat(name.length)
      const archive = await zip('outside.zip', { ...pluginFiles('1.0.0'), [plain]: 'boom' })
      await renameEntry(archive, plain, name)
      await expect(inspectLocalPath(archive, APP, copies.keep)).rejects.toThrow(/unsafe path/)
    },
  )

  it('is the same plugin wherever its .zip was on Windows', () => {
    const source = (file: string) => ({ kind: 'local', path: file, zip: 'yolo-work' }) as const
    const first = pluginId(source('C:\\Users\\bea\\Downloads\\yolo-work-0.1.0.zip'), 'win32')
    expect(pluginId(source('D:\\yolo-work-0.2.0.zip'), 'win32')).toBe(first)
    expect(pluginId({ kind: 'local', path: 'D:\\yolo-work-0.2.0.zip' }, 'win32')).not.toBe(first)
    // Only the host says that a folder came from an archive, never the request.
    expect(pluginSource(source('C:\\kettu\\unpacked\\1'), 'win32')).toEqual({
      kind: 'local',
      path: 'C:\\kettu\\unpacked\\1',
    })
  })
})
