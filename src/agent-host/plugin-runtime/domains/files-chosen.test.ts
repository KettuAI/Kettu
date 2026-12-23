// What the user chose in a plugin's own folder and file settings, as a place for its file calls.

import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { PluginContents, PluginSetting } from '@shared/plugins'
import type { PluginsService } from '../../plugins/service'
import { chosenOf, keepChosen, keepValue, reachOf } from '../../plugins/setting-targets'
import type { PluginRecord } from '../../plugins/store'
import { caller, pluginParts, testPlatform } from '../../testing/plugin-parts'
import { filesDomain } from './files'

const READ = ['files.read']
const BOTH = ['files.read', 'files.write']
const windows = testPlatform === 'win32'

const SETTINGS: PluginSetting[] = [
  { key: 'notes', type: 'folder', title: 'Notes' },
  { key: 'words', type: 'file', title: 'Words' },
  { key: 'plain', type: 'string', title: 'A text' },
  { key: 'preset', type: 'folder', title: 'Preset', default: '~/outside' },
]

async function setup() {
  const user = await pluginParts()
  const { home, outside } = user
  const record = {
    values: {},
    contents: { settings: SETTINGS } as unknown as PluginContents,
  } as PluginRecord
  user.parts.plugins = {
    chosen: (id: string, key: string) => chosenOf(id === 'p' ? record : undefined, key, home),
  } as PluginsService
  const domain = filesDomain(() => user.parts, { watch: { debounceMs: 20 } })
  /** The user picks something on the plugin's page. */
  const choose = async (key: string, value: string) => {
    const setting = SETTINGS.find((item) => item.key === key)!
    const targets = {
      homeDir: home,
      platform: testPlatform,
      hasAgent: () => true,
      hasProvider: () => true,
    }
    await keepChosen(record, setting, value, targets)
    keepValue(record, setting, value)
    await domain.changed!('p', 'settings')
  }
  const notes = path.join(outside, 'notes')
  await mkdir(path.join(notes, 'old'), { recursive: true })
  await writeFile(path.join(notes, 'a.md'), 'first line')
  await writeFile(path.join(outside, 'secret.txt'), 'secret')
  await writeFile(path.join(outside, 'words.txt'), 'one')
  const as = (permissions: readonly string[], pluginId?: string) =>
    caller(domain, user.facts, permissions, pluginId)
  return { ...user, record, domain, notes, choose, as, both: as(BOTH) }
}

const at = (path_?: string) => ({
  setting: 'notes',
  ...(path_ === undefined ? {} : { path: path_ }),
})

describe('a folder or a file the user chose', () => {
  it('opens to the file calls with no wider permission, and by the name of its setting', async () => {
    const { both, notes, choose, facts, outside } = await setup()
    await choose('notes', notes)
    expect(await both('files.read', at('a.md'))).toMatchObject({ path: 'a.md', text: 'first line' })
    await both('files.write', { ...at('new/b.md'), text: 'line two' })
    expect(await readFile(path.join(notes, 'new', 'b.md'), 'utf8')).toBe('line two')
    expect(await both('files.list', { ...at(), recursive: true })).toMatchObject({
      entries: [{ path: 'a.md' }, { path: 'new/b.md' }, { path: 'old', kind: 'folder' }],
    })
    expect(await both('files.search', { ...at(), query: 'TWO' })).toMatchObject({
      matches: [{ path: 'new/b.md', line: 1 }],
    })
    await both('files.copy', { from: at('a.md'), to: { project: 'app', path: 'a.md' } })
    await both('files.move', { from: at('a.md'), to: at('old/a.md') })
    await both('files.delete', at('new'))
    expect((await readdir(notes)).sort()).toEqual(['old'])
    await expect(both('files.delete', at())).rejects.toThrow(/must name/)
    expect(facts.map(({ target }) => target)).toContain('notes/new/b.md')

    await choose('words', path.join(outside, 'words.txt'))
    const words = { setting: 'words' }
    expect(await both('files.read', words)).toMatchObject({ path: 'words.txt', text: 'one' })
    await both('files.write', { ...words, text: 'two' })
    expect(await both('files.read', { ...words, path: 'words.txt' })).toMatchObject({ text: 'two' })
    // Nothing beside it, and it may be made again once it is gone.
    await expect(both('files.read', { ...words, path: 'secret.txt' })).rejects.toThrow(/leave path/)
    await expect(both('files.list', words)).rejects.toThrow(/not a folder/)
    await both('files.delete', words)
    expect(await both('files.stat', words)).toBeNull()
    await both('files.write', { ...words, text: 'three' })
    expect(await readFile(path.join(outside, 'words.txt'), 'utf8')).toBe('three')
  })

  it('takes the same permissions as a project does', async () => {
    const { as, notes, choose } = await setup()
    await choose('notes', notes)
    await expect(as([])('files.read', at('a.md'))).rejects.toThrow(/files\.read/)
    await expect(as(READ)('files.write', { ...at('a.md'), text: 'x' })).rejects.toThrow(
      /files\.write/,
    )
    await expect(as(['files.write'])('files.read', at('a.md'))).rejects.toThrow(/files\.read/)
    expect(await readFile(path.join(notes, 'a.md'), 'utf8')).toBe('first line')
  })

  it('is what the setting holds now, chosen by the user, and nothing else', async () => {
    const { both, as, notes, outside, choose, record } = await setup()
    await expect(both('files.list', at())).rejects.toThrow(/chosen no folder/)
    // A default is the author's, and so is a path that came into the setting another way.
    await expect(both('files.list', { setting: 'preset' })).rejects.toThrow(/did not choose/)
    record.values.notes = notes
    await expect(both('files.list', at())).rejects.toThrow(/did not choose/)
    record.values.plain = notes
    await expect(both('files.list', { setting: 'plain' })).rejects.toThrow(/no folder or file/)
    await expect(both('files.list', { setting: 'constructor' })).rejects.toThrow(
      /no folder or file/,
    )

    await choose('notes', notes)
    await choose('preset', path.join(outside, 'notes'))
    expect(reachOf(record)).toEqual({ notes: 'open', preset: 'open' })
    await expect(as(BOTH, 'q')('files.list', at())).rejects.toThrow(/no folder or file/)
    await expect(both('files.list', { ...at(), project: 'app' })).rejects.toThrow(/only one/)
    for (const out of ['../secret.txt', 'old/../../secret.txt', path.join(outside, 'secret.txt')]) {
      await expect(both('files.read', at(out)), out).rejects.toThrow(/path must/)
    }

    const other = path.join(outside, 'other')
    await mkdir(other)
    await choose('notes', other)
    await expect(both('files.read', at('a.md'))).rejects.toThrow(/nothing at/)
    await choose('notes', '')
    await expect(both('files.list', at())).rejects.toThrow(/chosen no folder/)
  })

  it('gives nothing for the home folder, one around it or a disk', async () => {
    const { both, home, choose, record } = await setup()
    for (const wide of [home, '~', path.dirname(home), path.parse(home).root]) {
      await choose('notes', wide)
      expect(reachOf(record), wide).toEqual({ notes: 'nothing', preset: 'unchosen' })
      await expect(both('files.list', at()), wide).rejects.toThrow(/opens nothing/)
      await expect(both('files.write', { ...at('x.txt'), text: 'x' }), wide).rejects.toThrow(
        /opens nothing/,
      )
    }
    expect(await readdir(home)).not.toContain('x.txt')
  })

  it('leaves what is closed anywhere closed, whatever was chosen', async () => {
    const { both, home, data, scratch, project, choose } = await setup()
    const put = async (...names: string[]) => {
      const file = path.join(home, ...names)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, 'key')
      return file
    }
    const key = await put('.ssh', 'id_ed25519')
    await put('.config', 'gh', 'hosts.yml')
    await put('.config', 'app', 'mine.txt')
    await put('app', '.git', 'config')
    await put('data', 'state', 'settings.json')
    // The plugin's own program, in place and before.
    const installed = ['data', 'marketplace', 'kettu-plugins']
    const program = await put(...installed, 'p', 'p-0123456789ab', 'pulse')
    await put(...installed, '.programs', 'waiting', 'pulse')
    for (const [folder, file] of [
      [path.dirname(key), 'id_ed25519'],
      [data, 'state/settings.json'],
      [data, 'marketplace/kettu-plugins/p/p-0123456789ab/pulse'],
      [path.dirname(program), 'pulse'],
      [path.join(home, ...installed), '.programs/waiting/pulse'],
      // A session's own folder is open to the session, not as a choice.
      [scratch, 'note.md'],
      [path.join(project, '.git'), 'config'],
      [path.join(home, '.config'), 'gh/hosts.yml'],
    ] as const) {
      await choose('notes', folder)
      await expect(both('files.read', at(file)), file).rejects.toThrow(/not open|only the git/)
      await expect(both('files.write', { ...at(file), text: 'x' }), file).rejects.toThrow(
        /not open|only the git/,
      )
    }
    expect(await both('files.read', at('app/mine.txt'))).toMatchObject({ text: 'key' })
    const { entries } = await both<{ entries: { path: string }[] }>('files.list', {
      ...at(),
      recursive: true,
    })
    expect(entries.map((entry) => entry.path)).toEqual(['app/mine.txt'])
    for (const file of [key, program]) {
      await choose('words', file)
      await expect(both('files.read', { setting: 'words' }), file).rejects.toThrow(/not open/)
      const write = both('files.write', { setting: 'words', text: 'x' })
      await expect(write, file).rejects.toThrow(/not open/)
      expect(await readFile(file, 'utf8')).toBe('key')
    }
  })

  it('stops watching once the setting holds something else', async () => {
    const { both, notes, outside, choose, told } = await setup()
    await choose('notes', notes)
    const { watch } = await both('files.watch', at())
    await writeFile(path.join(notes, 'b.md'), 'x')
    await vi.waitFor(() =>
      expect(told[0]).toMatchObject({
        name: 'files.changed',
        payload: { watch, setting: 'notes', paths: ['b.md'] },
      }),
    )
    // Another setting changes nothing about it.
    await choose('words', path.join(outside, 'words.txt'))
    await choose('notes', outside)
    expect(await both('files.unwatch', { watch })).toEqual({ stopped: false })
  })
})

describe.skipIf(windows)('a link where the user chose', () => {
  it('opens what it led to then, and not what it is made to lead to later', async () => {
    const { both, notes, outside, home, choose } = await setup()
    const link = path.join(home, 'my-notes')
    await symlink(notes, link)
    await choose('notes', link)
    expect(await both('files.read', at('a.md'))).toMatchObject({ text: 'first line' })
    await symlink(path.join(outside, 'secret.txt'), path.join(notes, 'out'))
    await expect(both('files.read', at('out'))).rejects.toThrow(/leads out of the chosen folder/)
    await rm(link)
    await symlink(outside, link)
    await expect(both('files.read', at('secret.txt'))).rejects.toThrow(/somewhere else/)

    // The same when the folder itself, or the file, becomes a link.
    await choose('notes', notes)
    await rename(notes, path.join(outside, 'moved'))
    await symlink(outside, notes)
    await expect(both('files.read', at('secret.txt'))).rejects.toThrow(/somewhere else/)
    const words = path.join(outside, 'words.txt')
    await choose('words', words)
    await rm(words)
    await symlink(path.join(outside, 'secret.txt'), words)
    await expect(both('files.read', { setting: 'words' })).rejects.toThrow(/somewhere else/)
    await expect(both('files.write', { setting: 'words', text: 'x' })).rejects.toThrow(
      /somewhere else/,
    )
    expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret')
  })
})
