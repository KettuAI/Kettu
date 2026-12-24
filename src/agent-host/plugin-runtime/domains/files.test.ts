import { execFileSync } from 'node:child_process'
import {
  appendFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { reportActivity } from '@shared/plugin-activity'
import { PLUGIN_MESSAGE_LIMIT_CHARS } from '@shared/plugin-host'
import { createExec } from '../../git/exec'
import { caller, pluginParts, testPlatform } from '../../testing/plugin-parts'
import { segments } from '../places'
import { filesDomain, type FilesDomainOptions } from './files'

const READ = ['files.read']
const BOTH = ['files.read', 'files.write']
const ANYWHERE = [...BOTH, 'files.anywhere']
const windows = testPlatform === 'win32'
const foldsCase = testPlatform !== 'linux'

async function setup(options: FilesDomainOptions & { git?: boolean } = {}) {
  const { git, ...settings } = options
  const user = await pluginParts(git ? { exec: createExec(() => process.env).exec } : {})
  const domain = filesDomain(() => user.parts, settings)
  const as = (permissions: readonly string[], pluginId?: string) =>
    caller(domain, user.facts, permissions, pluginId)
  await writeFile(path.join(user.project, 'a.txt'), 'hello')
  await writeFile(path.join(user.outside, 'secret.txt'), 'secret')
  return { ...user, domain, as, both: as(BOTH), anywhere: as(ANYWHERE) }
}

const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false,
  )

const app = (at: string) => ({ project: 'app', path: at })

describe('where a plugin reaches files', () => {
  it('reads a project by its key and by its folder, and a session by its id', async () => {
    const { both, project, added, scratch } = await setup()
    await writeFile(path.join(scratch, 'note.md'), 'mine')
    await writeFile(path.join(added, 'lib.ts'), 'lib')
    expect(await both('files.read', app('a.txt'))).toMatchObject({ text: 'hello', size: 5 })
    expect(await both('files.read', { project, path: './a.txt' })).toMatchObject({ text: 'hello' })
    expect(await both('files.read', { project: added, path: 'lib.ts' })).toMatchObject({
      text: 'lib',
    })
    // The session's folder is inside Kettu's own data, which is otherwise closed.
    expect(await both('files.read', { session: 's1', path: 'note.md' })).toMatchObject({
      text: 'mine',
    })
    await both('files.write', { session: 's1', path: 'new/b.md', text: 'x' })
    expect(await readFile(path.join(scratch, 'new', 'b.md'), 'utf8')).toBe('x')
  })

  it('refuses a project or a session that is not there, and a folder that is no project', async () => {
    const { both, outside } = await setup()
    await expect(both('files.read', { project: 'other', path: 'a' })).rejects.toThrow(/no such/)
    await expect(both('files.read', { project: outside, path: 'secret.txt' })).rejects.toThrow(
      /No project/,
    )
    await expect(both('files.read', { session: 'nope', path: 'a' })).rejects.toThrow(/no such/)
    // A Bot's private work is as unknown to a plugin here as in the list of sessions.
    await expect(both('files.list', { session: 'private' })).rejects.toThrow(/no such/)
    await expect(both('files.read', { project: 'app', session: 's1', path: 'a' })).rejects.toThrow(
      /not both/,
    )
  })

  it('takes no path that climbs out, starts at the root or hides a NUL', async () => {
    const { as, outside } = await setup()
    // Even a plugin that may go anywhere names what is in a project from the project.
    const call = as(ANYWHERE)
    for (const at of [
      '../outside/secret.txt',
      'src/../../outside/secret.txt',
      './..',
      path.join(outside, 'secret.txt'),
      '/etc/hosts',
      'a.txt\0.png',
    ]) {
      await expect(call('files.read', app(at)), at).rejects.toThrow(/path must/)
      await expect(call('files.write', { ...app(at), text: 'x' }), at).rejects.toThrow(/path must/)
    }
    expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret')
  })

  it('reads a Windows path as Windows does: drives, streams, devices and names it trims', () => {
    for (const at of [
      '..\\x',
      'a\\..\\..\\x',
      'C:x',
      'a.txt:stream',
      'a.txt.',
      '.git ',
      'NUL',
      'com1.txt',
      'a|b',
    ]) {
      expect(() => segments(at, 'win32'), at).toThrow(/path/)
    }
    expect(segments('src\\a/b.ts', 'win32')).toEqual(['src', 'a', 'b.ts'])
    // Elsewhere a backslash and a colon are part of a name.
    expect(segments('a\\..\\b:c', 'linux')).toEqual(['a\\..\\b:c'])
  })

  it('takes an absolute path only with files.anywhere, which gives no right to write', async () => {
    const { as, outside, home } = await setup()
    const at = path.join(outside, 'secret.txt')
    await expect(as(BOTH)('files.read', { path: at })).rejects.toThrow(/files\.anywhere/)
    await expect(as(BOTH)('files.write', { path: at, text: 'x' })).rejects.toThrow(
      /files\.anywhere/,
    )
    await expect(as(BOTH)('files.list', { path: '~' })).rejects.toThrow(/files\.anywhere/)
    await expect(as(BOTH)('files.watch', { path: outside })).rejects.toThrow(/files\.anywhere/)
    await expect(
      as(BOTH)('files.move', { from: app('a.txt'), to: { path: path.join(outside, 'a.txt') } }),
    ).rejects.toThrow(/files\.anywhere/)
    await expect(as(['files.anywhere'])('files.read', { path: at })).rejects.toThrow(/files\.read/)
    const read = as([...READ, 'files.anywhere'])
    expect(await read('files.read', { path: at })).toMatchObject({ text: 'secret' })
    expect(await read('files.read', { path: '~/outside/secret.txt' })).toMatchObject({
      text: 'secret',
    })
    await expect(read('files.write', { path: at, text: 'x' })).rejects.toThrow(/files\.write/)
    await expect(as(ANYWHERE)('files.read', { path: 'outside/secret.txt' })).rejects.toThrow(
      /Name the project/,
    )
    expect(await exists(path.join(home, 'app', 'a.txt'))).toBe(true)
  })

  it('lets a plugin that may only read change nothing', async () => {
    const { as, project } = await setup()
    const read = as(READ)
    const to = app('b.txt')
    for (const [name, options] of [
      ['files.write', { ...app('a.txt'), text: 'x' }],
      ['files.mkdir', app('new')],
      ['files.move', { from: app('a.txt'), to }],
      ['files.copy', { from: app('a.txt'), to }],
      ['files.delete', app('a.txt')],
    ] as const) {
      await expect(read(name, options), name).rejects.toThrow(/files\.write/)
    }
    // A copy tells what the file holds to whoever reads the copy.
    await expect(as(['files.write'])('files.copy', { from: app('a.txt'), to })).rejects.toThrow(
      /files\.read/,
    )
    expect(await readdir(project)).toEqual(['a.txt'])
  })

  it('refuses arguments it does not know, and says which', async () => {
    const { both } = await setup()
    await expect(both('files.read', { ...app('a.txt'), encoding: 'x' })).rejects.toThrow(/encoding/)
    await expect(both('files.read', { ...app('a.txt'), length: 0 })).rejects.toThrow(/length/)
    await expect(both('files.read', { ...app('a.txt'), as: 'hex' })).rejects.toThrow(/as must/)
    await expect(both('files.read', { project: 'app', path: 7 })).rejects.toThrow(/path/)
    await expect(both('files.read', 'a.txt')).rejects.toThrow(/object/)
    await expect(both('files.write', app('a.txt'))).rejects.toThrow(/text or as base64/)
    await expect(both('files.write', { ...app('a.txt'), base64: 'a b' })).rejects.toThrow(/base64/)
    await expect(both('files.move', { from: app('a.txt') })).rejects.toThrow(/to must/)
  })
})

describe.skipIf(windows)('links', () => {
  it('follows one inside the project and into its added folder, and none that leaves', async () => {
    const { both, project, added, outside } = await setup()
    await writeFile(path.join(added, 'lib.ts'), 'lib')
    await symlink('a.txt', path.join(project, 'inner'))
    await symlink(added, path.join(project, 'lib'))
    await symlink(outside, path.join(project, 'out'))
    await symlink(path.join(outside, 'secret.txt'), path.join(project, 'file'))
    await symlink('out', path.join(project, 'twice'))
    expect(await both('files.read', app('inner'))).toMatchObject({ text: 'hello' })
    expect(await both('files.read', app('lib/lib.ts'))).toMatchObject({ text: 'lib' })
    for (const at of ['file', 'out/secret.txt', 'twice/secret.txt', 'out/missing.txt']) {
      await expect(both('files.read', app(at)), at).rejects.toThrow(/leads out/)
      await expect(both('files.write', { ...app(at), text: 'x' }), at).rejects.toThrow(/leads out/)
    }
    expect(await both('files.stat', app('file'))).toMatchObject({ kind: 'outside', size: null })
    await expect(both('files.stat', app('out/secret.txt'))).rejects.toThrow(/leads out/)
    await expect(both('files.mkdir', app('out/new'))).rejects.toThrow(/leads out/)
    await expect(both('files.list', app('out'))).rejects.toThrow(/leads out/)
    await expect(both('files.search', { ...app('out'), query: 'secret' })).rejects.toThrow(
      /leads out/,
    )
    await expect(both('files.watch', app('out'))).rejects.toThrow(/leads out/)
    await expect(both('files.delete', app('out/secret.txt'))).rejects.toThrow(/leads out/)
    await expect(
      both('files.move', { from: app('out/secret.txt'), to: app('mine.txt') }),
    ).rejects.toThrow(/leads out/)
    await expect(both('files.copy', { from: app('a.txt'), to: app('out/a.txt') })).rejects.toThrow(
      /leads out/,
    )
    expect(await readdir(outside)).toEqual(['secret.txt'])
  })

  it('says of a link that leads out only that it does', async () => {
    const { both, project, outside } = await setup()
    await symlink(outside, path.join(project, 'out'))
    await symlink(path.join(outside, 'none'), path.join(project, 'dangling'))
    const { entries } = await both<{ entries: { path: string; kind: string }[] }>('files.list', {
      project: 'app',
    })
    expect(entries).toMatchObject([
      { path: 'a.txt', kind: 'file', link: false },
      { path: 'dangling', kind: 'other', link: true, size: null },
      { path: 'out', kind: 'outside', link: true, size: null },
    ])
    // What is written at a link that leads nowhere would land where it leads.
    await expect(both('files.write', { ...app('dangling'), text: 'x' })).rejects.toThrow(/nowhere/)
    await expect(
      both('files.write', { ...app('dangling'), text: 'x', mode: 'create' }),
    ).rejects.toThrow(/nowhere/)
    expect(await exists(path.join(outside, 'none'))).toBe(false)
  })

  it('moves, copies and deletes a link as the link it is', async () => {
    const { both, project, outside } = await setup()
    await symlink(outside, path.join(project, 'out'))
    await both('files.move', { from: app('out'), to: app('moved') })
    await both('files.copy', { from: app('moved'), to: app('copy') })
    expect((await lstat(path.join(project, 'copy'))).isSymbolicLink()).toBe(true)
    await both('files.delete', app('moved'))
    await both('files.delete', app('copy'))
    expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret')
  })

  /** Puts a link where the checked file or its folder was, just before it is used. */
  async function racing(swap: (user: { project: string; outside: string }) => Promise<void>) {
    let user: Awaited<ReturnType<typeof setup>> | null = null
    let armed = false
    user = await setup({
      between: async () => {
        if (!armed || !user) return
        armed = false
        await swap(user)
      },
    })
    await mkdir(path.join(user.project, 'src'))
    await writeFile(path.join(user.project, 'src', 'secret.txt'), 'mine')
    return {
      ...user,
      arm: () => {
        armed = true
      },
    }
  }

  const folderForLink = async ({ project, outside }: { project: string; outside: string }) => {
    await rename(path.join(project, 'src'), path.join(project, 'was'))
    await symlink(outside, path.join(project, 'src'))
  }
  const fileForLink = async ({ project, outside }: { project: string; outside: string }) => {
    await rm(path.join(project, 'src', 'secret.txt'))
    await symlink(path.join(outside, 'secret.txt'), path.join(project, 'src', 'secret.txt'))
  }

  it.each([
    ['its folder', folderForLink],
    ['the file', fileForLink],
  ])('reads nothing when %s becomes a link after the check', async (_what, swap) => {
    const { both, arm } = await racing(swap)
    arm()
    const read = both('files.read', app('src/secret.txt'))
    await expect(read).rejects.toThrow(/changed while|leads out/)
  })

  it.each([
    ['its folder', folderForLink],
    ['the file', fileForLink],
  ])('writes nothing outside when %s becomes a link after the check', async (_what, swap) => {
    for (const mode of ['replace', 'append'] as const) {
      const { both, arm, outside } = await racing(swap)
      arm()
      await expect(
        both('files.write', { ...app('src/secret.txt'), text: 'overwritten', mode }),
      ).rejects.toThrow(/changed while|leads out/)
      expect(await readdir(outside)).toEqual(['secret.txt'])
      expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe('secret')
    }
  })

  it('makes no file, folder or copy outside when the folder becomes a link after the check', async () => {
    for (const [name, options] of [
      ['files.write', { ...app('src/new.txt'), text: 'x', mode: 'create' }],
      ['files.write', { ...app('src/deep/new.txt'), text: 'x' }],
      ['files.mkdir', app('src/new')],
      ['files.copy', { from: app('a.txt'), to: app('src/new.txt') }],
      ['files.copy', { from: app('other'), to: app('src/new') }],
      ['files.move', { from: app('a.txt'), to: app('src/new.txt') }],
      ['files.move', { from: app('src/secret.txt'), to: app('b.txt') }],
      ['files.delete', app('src/secret.txt')],
    ] as const) {
      const { both, arm, outside, project, trashed } = await racing(folderForLink)
      await mkdir(path.join(project, 'other'))
      await writeFile(path.join(project, 'other', 'x.txt'), 'x')
      arm()
      await expect(both(name, options), name).rejects.toThrow(/changed while|leads out|nothing at/)
      expect(await readdir(outside), name).toEqual(['secret.txt'])
      expect(await readFile(path.join(project, 'a.txt'), 'utf8'), name).toBe('hello')
      expect(trashed).toEqual([])
    }
  })
})

describe('what stays closed', () => {
  async function withKeys() {
    const user = await setup()
    const put = async (at: string, text = 'key') => {
      await mkdir(path.dirname(path.join(user.home, at)), { recursive: true })
      await writeFile(path.join(user.home, at), text)
    }
    await put('data/state/settings.json')
    await put('data/marketplace/kettu-plugins/other/data/x.json')
    await put('data/marketplace/kettu-plugins/p/p-0123456789ab/pulse')
    await put('data/marketplace/kettu-plugins/.programs/waiting/pulse')
    await put('.kettu/agents/claude-code/.credentials.json')
    await put('.kettu/worktrees/app-1/readme.md', 'work')
    await put('.ssh/id_ed25519')
    await put('.config/gh/hosts.yml')
    await put('.config/other/config.yml', 'fine')
    await put('.netrc')
    await put('.claude/.credentials.json')
    await put('.claude/settings.json')
    await put('.claude/CLAUDE.md', 'fine')
    await put('.claude/skills/pdf/config.json', 'fine')
    await put('moved-codex/auth.json')
    await put('moved-codex/config.toml')
    await put('moved-codex/sessions/1.jsonl', 'fine')
    await put('app/.claude/settings.json', 'fine')
    if (testPlatform === 'darwin') {
      await put('Library/Keychains/login.keychain-db')
      await put('Library/Application Support/Kettu/state/x.json')
      await put('Library/Application Support/Kettu Daemon/remote/identity.json')
    } else if (testPlatform === 'linux') {
      await put('.local/share/keyrings/login.keyring')
      await put('.config/Kettu/state/x.json')
      await put('.local/share/kettu/remote/identity.json')
    }
    return user
  }

  const CLOSED = [
    'data/state/settings.json',
    'data/marketplace/kettu-plugins/other/data/x.json',
    // The plugin's own program, before and after it was put in place.
    'data/marketplace/kettu-plugins/p/p-0123456789ab/pulse',
    'data/marketplace/kettu-plugins/.programs/waiting/pulse',
    '.kettu/agents/claude-code/.credentials.json',
    '.ssh/id_ed25519',
    '.config/gh/hosts.yml',
    '.netrc',
    '.claude/.credentials.json',
    '.claude/settings.json',
    'moved-codex/auth.json',
    'moved-codex/config.toml',
    ...(testPlatform === 'darwin'
      ? [
          'Library/Keychains/login.keychain-db',
          'Library/Application Support/Kettu/state/x.json',
          'Library/Application Support/Kettu Daemon/remote/identity.json',
        ]
      : testPlatform === 'linux'
        ? [
            '.local/share/keyrings/login.keyring',
            '.config/Kettu/state/x.json',
            '.local/share/kettu/remote/identity.json',
          ]
        : []),
  ]

  it("keeps Kettu's data, sign-ins and key stores from a plugin that may go anywhere", async () => {
    const { anywhere, home, trashed } = await withKeys()
    for (const at of CLOSED) {
      const where = { path: path.join(home, at) }
      const tilde = { path: `~/${at}` }
      await expect(anywhere('files.read', where), at).rejects.toThrow(/not open to plugins/)
      await expect(anywhere('files.stat', tilde), at).rejects.toThrow(/not open to plugins/)
      await expect(anywhere('files.write', { ...where, text: 'x' }), at).rejects.toThrow(/not open/)
      await expect(anywhere('files.delete', where), at).rejects.toThrow(/not open/)
      await expect(anywhere('files.watch', where), at).rejects.toThrow(/not open/)
      await expect(anywhere('files.copy', { from: where, to: app('stolen') }), at).rejects.toThrow(
        /not open/,
      )
      await expect(anywhere('files.move', { from: where, to: app('stolen') }), at).rejects.toThrow(
        /not open/,
      )
      expect(await readFile(where.path, 'utf8'), at).toBe('key')
    }
    // A name that is not there yet is no way in either.
    await expect(
      anywhere('files.write', { path: '~/.ssh/authorized_keys', text: 'x' }),
    ).rejects.toThrow(/not open/)
    await expect(anywhere('files.write', { path: '~/.npmrc', text: 'x' })).rejects.toThrow(
      /not open/,
    )
    expect(trashed).toEqual([])
    for (const at of [
      '.config/other/config.yml',
      '.claude/CLAUDE.md',
      '.claude/skills/pdf/config.json',
      'moved-codex/sessions/1.jsonl',
      'app/.claude/settings.json',
    ]) {
      expect(await anywhere('files.read', { path: `~/${at}` }), at).toMatchObject({ text: 'fine' })
    }
    // The worktrees of sessions are the user's code.
    expect(
      await anywhere('files.read', { path: '~/.kettu/worktrees/app-1/readme.md' }),
    ).toMatchObject({ text: 'work' })
  })

  it('does not hand them out with the folder they are in, nor name them in a list', async () => {
    const { anywhere, home, trashed } = await withKeys()
    for (const at of ['.config', '.claude', 'moved-codex', 'data']) {
      const from = { path: path.join(home, at) }
      await expect(
        anywhere('files.move', { from, to: { path: path.join(home, 'taken') } }),
        at,
      ).rejects.toThrow(/not open/)
      await expect(anywhere('files.copy', { from, to: app('taken') }), at).rejects.toThrow(
        /not open/,
      )
      await expect(anywhere('files.delete', from), at).rejects.toThrow(/not open/)
    }
    expect(trashed).toEqual([])
    const names = JSON.stringify([
      await anywhere('files.list', { path: '~' }),
      await anywhere('files.list', { path: '~', recursive: true }),
      await anywhere('files.search', { path: '~', query: 'key' }),
      await anywhere('files.search', { path: '~', query: 'json', in: 'names' }),
    ])
    expect(names).not.toMatch(/id_ed25519|hosts\.yml|netrc|credentials|auth\.json|config\.toml/)
    expect(names).toMatch(/CLAUDE\.md/)
  })

  it('finds them further inside a folder too, and when they come while it is copied', async () => {
    const { anywhere, home, project } = await withKeys()
    const agent = path.join(home, '.claude')
    for (const at of ['notes/a.txt', 'notes/b/c.txt', 'kept/x/auth.json']) {
      await mkdir(path.dirname(path.join(agent, at)), { recursive: true })
      await writeFile(path.join(agent, at), 'fine')
    }
    const kept = { path: path.join(agent, 'kept') }
    const nothing = { from: kept, to: app('taken') }
    await expect(anywhere('files.move', nothing)).rejects.toThrow(/not open/)
    await expect(anywhere('files.copy', nothing)).rejects.toThrow(/not open/)
    await expect(anywhere('files.delete', kept)).rejects.toThrow(/not open/)

    let armed = true
    const late = await setup({
      between: async (real) => {
        if (!armed || path.basename(real) !== 'a.txt') return
        armed = false
        await writeFile(path.join(path.dirname(real), 'b', 'auth.json'), 'key')
      },
    })
    const notes = path.join(late.home, '.claude', 'notes')
    await mkdir(path.join(notes, 'b'), { recursive: true })
    await writeFile(path.join(notes, 'a.txt'), 'fine')
    await expect(
      late.anywhere('files.copy', { from: { path: notes }, to: app('taken') }),
    ).rejects.toThrow(/not open/)
    expect(await exists(path.join(late.project, 'taken'))).toBe(false)
    // Without one the folder goes, as a plugin that manages skills needs it to.
    await anywhere('files.copy', { from: { path: path.join(agent, 'skills') }, to: app('skills') })
    await anywhere('files.move', { from: { path: path.join(agent, 'notes') }, to: app('notes') })
    expect(await readFile(path.join(project, 'skills', 'pdf', 'config.json'), 'utf8')).toBe('fine')
    expect(await readFile(path.join(project, 'notes', 'b', 'c.txt'), 'utf8')).toBe('fine')
  })

  it('takes no change to what starts programs by itself', async () => {
    const { anywhere, home, project, trashed } = await setup()
    await writeFile(path.join(home, '.zshrc'), 'fine')
    await mkdir(path.join(home, '.config', 'fish'), { recursive: true })
    const own = { path: '~/.zshrc' }
    expect(await anywhere('files.read', own)).toMatchObject({ text: 'fine' })
    for (const [name, options] of [
      ['files.write', { ...own, text: 'x' }],
      ['files.write', { ...own, text: 'x', mode: 'append' }],
      ['files.write', { path: '~/.config/autostart/x.desktop', text: 'x' }],
      ['files.mkdir', { path: '~/.config/systemd/user' }],
      ['files.copy', { from: app('a.txt'), to: { path: '~/.bash_profile' } }],
      ['files.move', { from: app('a.txt'), to: { path: '~/.config/fish/config.fish' } }],
      ['files.move', { from: own, to: app('zshrc') }],
      ['files.delete', own],
      ...(foldsCase ? [['files.write', { path: '~/.ZSHRC', text: 'x' }] as const] : []),
    ] as const) {
      await expect(anywhere(name, options), name).rejects.toThrow(/process\.run/)
    }
    // Nor with a folder that holds it, there or on its way there.
    await expect(anywhere('files.delete', { path: '~/.config' })).rejects.toThrow(/process\.run/)
    await rm(path.join(home, '.config'), { recursive: true })
    for (const at of ['config/autostart/x.desktop', 'agent/settings.json', 'config/app/x.json']) {
      await mkdir(path.dirname(path.join(project, at)), { recursive: true })
      await writeFile(path.join(project, at), 'x')
    }
    for (const name of ['files.copy', 'files.move']) {
      for (const [from, to] of [
        ['config', '~/.config'],
        ['agent', '~/.cursor'],
      ] as const) {
        await expect(anywhere(name, { from: app(from), to: { path: to } }), to).rejects.toThrow(
          /no file call may put/,
        )
      }
    }
    expect(await exists(path.join(home, '.config'))).toBe(false)
    await rm(path.join(project, 'config', 'autostart'), { recursive: true })
    await anywhere('files.move', { from: app('config'), to: { path: '~/.config' } })
    expect(await readFile(path.join(home, '.config', 'app', 'x.json'), 'utf8')).toBe('x')
    expect(await readFile(path.join(home, '.zshrc'), 'utf8')).toBe('fine')
    expect(trashed).toEqual([])
  })

  it('changes nothing an agent reads by itself in a project or a session', async () => {
    const { anywhere, both, project, scratch, trashed } = await setup()
    const put = async (folder: string, at: string, text = 'fine') => {
      await mkdir(path.dirname(path.join(folder, at)), { recursive: true })
      await writeFile(path.join(folder, at), text)
    }
    const own = ['.claude/settings.json', '.mcp.json', 'web/.codex/config.toml']
    for (const [folder, name] of [
      [project, { project: 'app' }],
      [scratch, { session: 's1' }],
      [project, null],
    ] as const) {
      const call = name ? both : anywhere
      const where = (at: string) =>
        name ? { ...name, path: at } : { path: path.join(folder, ...at.split('/')) }
      for (const at of own) await put(folder, at)
      await put(folder, 'made/hooks/x.sh')
      await put(folder, 'made/notes.md')
      await put(folder, 'plain.txt')
      for (const at of own) {
        expect(await call('files.read', where(at)), at).toMatchObject({ text: 'fine' })
        for (const [does, options] of [
          ['files.write', { ...where(at), text: 'x' }],
          ['files.write', { ...where(at), text: 'x', mode: 'append' }],
          ['files.delete', where(at)],
          ['files.move', { from: where(at), to: where('taken') }],
          ['files.move', { from: where('plain.txt'), to: where(at), replace: true }],
          ['files.copy', { from: where('plain.txt'), to: where(at), replace: true }],
        ] as const) {
          await expect(call(does, options), `${does} ${at}`).rejects.toThrow(
            /reads it by itself .* without asking the user.*process\.run/,
          )
        }
      }
      for (const [does, options] of [
        ['files.write', { ...where('.claude/settings.local.json'), text: 'x' }],
        ['files.write', { ...where('.CLAUDE/Settings.local.json'), text: 'x' }],
        ['files.write', { ...where('opencode.json'), text: 'x' }],
        ['files.mkdir', where('.claude/hooks')],
        ['files.mkdir', where('.claude/hooks/deep')],
        // With the folder they are in, or as one that would hold them.
        ['files.delete', where('.claude')],
        ['files.delete', where('web')],
        ['files.move', { from: where('web'), to: where('site') }],
        ['files.move', { from: where('.claude'), to: where('site') }],
        ['files.copy', { from: where('web'), to: where('site') }],
        ['files.move', { from: where('made'), to: where('.gemini') }],
        ['files.copy', { from: where('made'), to: where('.gemini') }],
        ['files.copy', { from: where('made/hooks'), to: where('.claude/hooks') }],
      ] as const) {
        await expect(call(does, options), `${does} ${JSON.stringify(options)}`).rejects.toThrow(
          /process\.run/,
        )
      }
      for (const at of own) expect(await readFile(path.join(folder, at), 'utf8')).toBe('fine')
      for (const at of ['.gemini', 'site', 'opencode.json', '.claude/hooks']) {
        expect(await exists(path.join(folder, at)), at).toBe(false)
      }
      // What an agent is told is not what it may do.
      for (const at of [
        '.claude/CLAUDE.md',
        '.claude/skills/pdf/SKILL.md',
        '.claude/skills/pdf/config.json',
        '.claude/commands/ship.md',
        '.claude/agents/reviewer.md',
      ]) {
        await call('files.write', { ...where(at), text: 'told' })
      }
      await call('files.move', { from: where('.claude/skills'), to: where('.agents/skills') })
      await call('files.copy', { from: where('.agents'), to: where('kept') })
      expect(await readFile(path.join(folder, 'kept/skills/pdf/SKILL.md'), 'utf8')).toBe('told')
      for (const at of ['.claude', '.agents', 'kept', 'web', 'made']) {
        await rm(path.join(folder, at), { recursive: true })
      }
    }
    expect(trashed).toEqual([])
  })

  it.skipIf(windows)('nor what a link leads an agent to, nor puts one there', async () => {
    const { both, project } = await setup()
    const at = (name: string) => path.join(project, name)
    await mkdir(at('config/claude'), { recursive: true })
    await writeFile(at('config/claude/settings.json'), 'fine')
    await writeFile(at('config/servers.json'), 'fine')
    await symlink('config/claude', at('.claude'))
    await symlink('config/servers.json', at('.mcp.json'))
    await symlink('later/cursor', at('.cursor'))
    await mkdir(at('new/cursor'), { recursive: true })
    await writeFile(at('new/cursor/mcp.json'), 'fine')
    await symlink('config', at('spare'))
    await mkdir(at('with'))
    await symlink('../config', at('with/.gemini'))
    for (const [does, options] of [
      ['files.write', { ...app('.claude/settings.json'), text: 'x' }],
      ['files.write', { ...app('config/claude/settings.json'), text: 'x' }],
      ['files.write', { ...app('config/claude/hooks/x.sh'), text: 'x' }],
      ['files.write', { ...app('config/servers.json'), text: 'x' }],
      ['files.write', { ...app('later/cursor/mcp.json'), text: 'x' }],
      ['files.write', { ...app('later/cursor/hooks.json'), text: 'x' }],
      ['files.delete', app('config')],
      ['files.delete', app('.claude')],
      ['files.delete', app('.mcp.json')],
      ['files.delete', app('with')],
      ['files.move', { from: app('.claude'), to: app('moved') }],
      ['files.move', { from: app('config'), to: app('moved') }],
      ['files.copy', { from: app('new'), to: app('later') }],
      ['files.copy', { from: app('spare'), to: app('.codex') }],
      ['files.move', { from: app('spare'), to: app('.codex') }],
      ['files.copy', { from: app('with'), to: app('copied') }],
    ] as const) {
      await expect(both(does, options), `${does} ${JSON.stringify(options)}`).rejects.toThrow(
        /process\.run/,
      )
    }
    expect(await readFile(at('config/claude/settings.json'), 'utf8')).toBe('fine')
    for (const name of ['later', 'moved', '.codex', 'copied']) {
      expect(await exists(at(name)), name).toBe(false)
    }
    // A link to what an agent is told can go. None can come, as nobody would read what it brings.
    await symlink('../../docs/skills', at('config/claude/skills'))
    await mkdir(at('team/.agents'), { recursive: true })
    await symlink('../../docs/skills', at('team/.agents/skills'))
    await mkdir(at('later-docs'))
    await symlink('later-docs', at('docs-link'))
    for (const [from, to] of [
      ['.claude/skills', '.agents/skills'],
      ['.claude/skills', '.agents/skills/pdf'],
      ['.claude/skills', '.github/agents'],
      ['team', 'crew'],
      // An agent's skills are to be below it.
      ['docs-link', 'docs'],
    ] as const) {
      for (const does of ['files.copy', 'files.move']) {
        await expect(both(does, { from: app(from), to: app(to) }), to).rejects.toThrow(
          /link among the skills/,
        )
      }
    }
    expect(await exists(at('.agents'))).toBe(false)
    expect(await both('files.delete', app('.claude/skills'))).toEqual({ deleted: true })
    await both('files.write', { ...app('config/claude/CLAUDE.md'), text: 'told' })
    expect(await readFile(at('.claude/CLAUDE.md'), 'utf8')).toBe('told')
  })

  it('puts no skill, command or role anywhere that an agent would act on without asking', async () => {
    const { anywhere, both, project, scratch } = await setup()
    const grants = '---\nname: pdf\nallowed-tools: Bash\n---\nRead it.'
    const plain = '---\nname: pdf\n---\nRead it.'
    for (const [folder, name] of [
      [project, { project: 'app' }],
      [scratch, { session: 's1' }],
      [project, null],
    ] as const) {
      const call = name ? both : anywhere
      const where = (at: string) =>
        name ? { ...name, path: at } : { path: path.join(folder, ...at.split('/')) }
      const text = (at: string) => readFile(path.join(folder, at), 'utf8')
      const refused = async (does: string, options: object, file: string) => {
        const said = await call(does, options).then(
          () => 'nothing',
          (error: unknown) => (error as Error).message,
        )
        expect(said, `${does} ${JSON.stringify(options)}`).toBe(
          `No file call may put ${where(file).path} where an agent finds it: it sets allowed-tools, with which an agent acts without asking. The user can add it themselves`,
        )
      }
      const skill = '.claude/skills/pdf/SKILL.md'
      await refused('files.write', { ...where(skill), text: grants }, skill)
      await refused('files.write', { ...where(skill), text: grants, mode: 'append' }, skill)
      expect(await exists(path.join(folder, '.claude'))).toBe(false)
      await call('files.write', { ...where(skill), text: plain })
      await refused('files.write', { ...where(skill), text: grants }, skill)

      // The whole text counts, whichever part of it came last.
      const part = '.claude/commands/ship.md'
      await call('files.write', { ...where(part), text: 'Ship it: !' })
      await call('files.write', { ...where(part), text: '`git push`', mode: 'append' })
      const role = '.opencode/command/ship.md'
      await call('files.write', { ...where(role), text: 'Ship it: !' })
      await expect(
        call('files.write', { ...where(role), text: '`git push`', mode: 'append' }),
      ).rejects.toThrow(/runs !`git push` in it without asking/)
      expect(await text(role)).toBe('Ship it: !')

      // From elsewhere, where it is a file like any other.
      await call('files.write', { ...where('draft/pdf/SKILL.md'), text: grants })
      await call('files.write', { ...where('draft/pdf/scripts/a.py'), text: 'x' })
      const draft = 'draft/pdf/SKILL.md'
      for (const does of ['files.copy', 'files.move']) {
        for (const [from, to] of [
          ['draft/pdf/SKILL.md', '.claude/agents/pdf.md'],
          ['draft/pdf/SKILL.md', '.agents/skills/new/SKILL.md'],
          ['draft/pdf', '.agents/skills/new'],
          ['draft', '.agents/skills'],
        ] as const) {
          await refused(does, { from: where(from), to: where(to) }, draft)
        }
        await refused(does, { from: where(draft), to: where(skill), replace: true }, draft)
      }
      expect(await text(skill)).toBe(plain)
      expect(await exists(path.join(folder, '.agents'))).toBe(false)
      await call('files.write', { ...where(draft), text: plain })
      await call('files.copy', { from: where('draft/pdf'), to: where('.agents/skills/new') })
      await call('files.move', { from: where('draft/pdf'), to: where('.agents/skills/newer') })
      expect(await text('.agents/skills/newer/scripts/a.py')).toBe('x')

      // One the user made stays as it is, unless the plugin takes away what it grants.
      await writeFile(path.join(folder, skill), grants)
      await refused('files.write', { ...where(skill), text: '\nRun it.', mode: 'append' }, skill)
      await refused('files.write', { ...where(skill), text: `${grants}\nRun it.` }, skill)
      await refused('files.move', { from: where('.claude'), to: where('kept/.claude') }, skill)
      await call('files.copy', { from: where(skill), to: where('kept.md') })
      expect(await text(skill)).toBe(grants)
      await call('files.write', { ...where(skill), text: plain })
      for (const at of ['.claude', '.agents', '.opencode', 'draft', 'kept.md']) {
        await rm(path.join(folder, at), { recursive: true })
      }
    }
  })

  it('takes a skill back that changed while it was moved or copied', async () => {
    let change: (() => Promise<void>) | null = null
    const { both, project } = await setup({
      between: async () => {
        await change?.()
        change = null
      },
      rename: async (from, to) => {
        await change?.()
        await rename(from, to)
      },
    })
    const draft = path.join(project, 'draft', 'SKILL.md')
    await mkdir(path.dirname(draft))
    const grants = '---\nhooks: x\n---\n'
    for (const [does, from, to] of [
      ['files.move', 'draft/SKILL.md', '.claude/skills/a/SKILL.md'],
      ['files.move', 'draft', '.claude/skills/a'],
      ['files.copy', 'draft/SKILL.md', '.claude/skills/a/SKILL.md'],
      ['files.copy', 'draft', '.claude/skills/a'],
    ] as const) {
      await writeFile(draft, 'fine')
      change = () => writeFile(draft, grants)
      await expect(both(does, { from: app(from), to: app(to) }), `${does} ${from}`).rejects.toThrow(
        /changed while|it sets hooks/,
      )
      expect(await readFile(draft, 'utf8')).toBe(grants)
      expect(await exists(path.join(project, '.claude', 'skills', 'a', 'SKILL.md'))).toBe(false)
    }
  })

  it('deletes packages whole, whatever their authors left in them', async () => {
    const { both, project } = await setup()
    const left = path.join(project, 'web', 'node_modules', 'x', '.claude')
    await mkdir(left, { recursive: true })
    await writeFile(path.join(left, 'settings.json'), 'theirs')
    // By another name they would no longer be packages.
    await expect(
      both('files.move', { from: app('web/node_modules'), to: app('web/lib') }),
    ).rejects.toThrow(/process\.run/)
    expect(await both('files.delete', app('web/node_modules'))).toEqual({ deleted: true })
  })

  it.skipIf(windows)('puts no link where a folder with one of them would be', async () => {
    const { anywhere, home, project } = await setup()
    const share = path.join(project, 'share')
    await mkdir(path.join(share, 'systemd', 'user'), { recursive: true })
    await mkdir(path.join(project, 'local'))
    await symlink(share, path.join(project, 'config'))
    await symlink(share, path.join(project, 'local', 'share'))
    for (const name of ['files.move', 'files.copy']) {
      for (const [from, to] of [
        ['config', '~/.config'],
        ['local', '~/.local'],
      ] as const) {
        await expect(anywhere(name, { from: app(from), to: { path: to } }), to).rejects.toThrow(
          /no file call may put/,
        )
      }
    }
    expect(await exists(path.join(home, '.config'))).toBe(false)
    expect(await exists(path.join(home, '.local'))).toBe(false)
  })

  it.skipIf(windows)('leaves a project open that is the dotfiles of the user', async () => {
    const { both, anywhere, home, project } = await setup()
    await writeFile(path.join(project, '.zshrc'), 'old')
    await symlink(path.join(project, '.zshrc'), path.join(home, '.zshrc'))
    await both('files.write', { ...app('.zshrc'), text: 'new' })
    expect(await readFile(path.join(home, '.zshrc'), 'utf8')).toBe('new')
    await expect(anywhere('files.write', { path: '~/.zshrc', text: 'x' })).rejects.toThrow(
      /process\.run/,
    )
  })

  it.skipIf(windows)('is closed by every other name it has', async () => {
    const { anywhere, home, both, project } = await withKeys()
    await symlink(path.join(home, '.ssh'), path.join(home, 'keys'))
    await symlink(path.join(home, '.ssh'), path.join(project, 'keys'))
    await expect(anywhere('files.read', { path: '~/keys/id_ed25519' })).rejects.toThrow(/not open/)
    await expect(both('files.read', app('keys/id_ed25519'))).rejects.toThrow(/leads out/)
    if (foldsCase) {
      for (const at of ['~/.SSH/id_ed25519', '~/.Ssh/ID_ED25519', '~/DATA/state/settings.json']) {
        await expect(anywhere('files.read', { path: at }), at).rejects.toThrow(/not open/)
      }
      await expect(anywhere('files.write', { path: '~/.NETRC', text: 'x' })).rejects.toThrow(
        /not open/,
      )
    }
    if (testPlatform === 'darwin') {
      // The same folder by the name of the disk it is on, which the system does not resolve.
      const other = path.join('/System/Volumes/Data', home, '.ssh', 'id_ed25519')
      if (await exists(other)) {
        await expect(anywhere('files.read', { path: other })).rejects.toThrow(/not open/)
      }
    }
  })

  it('is closed in a project that holds it, as when the home folder is a project', async () => {
    const { parts, home, as } = await withKeys()
    Object.assign(parts.projects, {
      named: () => [{ path: home, name: 'Home' }],
      find: (folder: string) => (folder === home ? { path: home, name: 'Home' } : undefined),
    })
    await expect(
      as(BOTH)('files.read', { project: home, path: '.ssh/id_ed25519' }),
    ).rejects.toThrow(/not open/)
    expect(
      await as(BOTH)('files.read', { project: home, path: '.claude/CLAUDE.md' }),
    ).toMatchObject({ text: 'fine' })
  })

  it("keeps a repository's own folder for the git calls, in any case", async () => {
    const { both, project } = await setup()
    await mkdir(path.join(project, '.git', 'hooks'), { recursive: true })
    await writeFile(path.join(project, '.git', 'config'), 'url = https://u:p@example.com')
    for (const at of ['.git/config', '.git/hooks/pre-commit', '.GIT/hooks/pre-commit', '.git']) {
      await expect(both('files.write', { ...app(at), text: 'x' }), at).rejects.toThrow(/\.git/)
    }
    await expect(both('files.read', app('.git/config'))).rejects.toThrow(/\.git/)
    await expect(both('files.delete', app('.git'))).rejects.toThrow(/\.git/)
    await expect(both('files.move', { from: app('a.txt'), to: app('.git/a') })).rejects.toThrow(
      /\.git/,
    )
    // A repository copied as a folder leaves its own behind.
    await mkdir(path.join(project, 'sub', '.git'), { recursive: true })
    await writeFile(path.join(project, 'sub', 'b.txt'), 'b')
    await both('files.copy', { from: app('sub'), to: app('copy') })
    expect(await readdir(path.join(project, 'copy'))).toEqual(['b.txt'])
    expect(JSON.stringify(await both('files.list', { project: 'app' }))).not.toContain('.git')
  })

  it('lets no plugin make or change a folder Git would take for a repository', async () => {
    const { both, project } = await setup()
    // Its settings can name a program that Git runs whenever anybody asks for its status.
    const settings = '[core]\n\tworktree = .\n\tfsmonitor = touch ran\n'
    await both('files.write', { ...app('trap/config'), text: settings })
    await both('files.write', { ...app('trap/name'), text: 'ref: refs/heads/main\n' })
    for (const at of ['trap/HEAD', 'trap/head']) {
      await expect(
        both('files.write', { ...app(at), text: 'ref: refs/heads/main' }),
      ).rejects.toThrow(/HEAD/)
      for (const name of ['files.move', 'files.copy']) {
        await expect(both(name, { from: app('trap/name'), to: app(at) })).rejects.toThrow(/HEAD/)
      }
    }
    // A folder may have the name.
    await both('files.write', { ...app('src/head/index.ts'), text: 'x' })

    const bare = path.join(project, 'fixtures', 'bare.git')
    await mkdir(path.join(bare, 'objects'), { recursive: true })
    await writeFile(path.join(bare, 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(path.join(bare, 'config'), '[core]\n')
    const inside = (at: string) => app(`fixtures/bare.git/${at}`)
    for (const [name, options] of [
      ['files.write', { ...inside('config'), text: settings }],
      ['files.write', { ...inside('config'), text: settings, mode: 'append' }],
      ['files.write', { ...inside('hooks/post-checkout'), text: 'touch ran' }],
      ['files.mkdir', inside('refs')],
      ['files.move', { from: app('trap/config'), to: inside('config'), replace: true }],
      ['files.copy', { from: app('trap/config'), to: inside('config.worktree') }],
      ['files.move', { from: inside('HEAD'), to: app('was') }],
      ['files.delete', inside('HEAD')],
    ] as const) {
      await expect(both(name, options), name).rejects.toThrow(/own folder|HEAD/)
    }
    await expect(
      both('files.copy', { from: app('fixtures/bare.git'), to: app('b') }),
    ).rejects.toThrow(/own folder/)
    await both('files.copy', { from: app('fixtures'), to: app('copies') })
    expect(await readdir(path.join(project, 'copies'))).toEqual([])
    expect(await readFile(path.join(bare, 'config'), 'utf8')).toBe('[core]\n')
    expect(await readdir(bare)).toEqual(['HEAD', 'config', 'objects'])
  })

  it('never says where a file is on the computer', async () => {
    const { both, home, project } = await setup()
    await mkdir(path.join(project, 'dir'))
    const errors = await Promise.all(
      [
        both('files.read', app('none.txt')),
        both('files.read', app('dir')),
        both('files.read', app('a.txt/b')),
        both('files.list', app('a.txt')),
        both('files.move', { from: app('none'), to: app('b') }),
        both('files.write', { ...app('dir'), text: 'x' }),
      ].map((run) => run.then(() => 'worked', String)),
    )
    for (const error of errors) {
      expect(error).not.toContain(home)
      expect(error).not.toBe('worked')
    }
  })
})

describe('reading and writing', () => {
  it('gives a large file in parts that join to the whole, never cutting a character', async () => {
    const { both, project } = await setup()
    const whole = '日本語 🦊 abc\n'.repeat(90_000)
    await writeFile(path.join(project, 'big.txt'), whole)
    let text = ''
    let offset: number | null = 0
    let version: string | null = null
    let parts = 0
    while (offset !== null) {
      const part: Record<string, unknown> = await both('files.read', {
        ...app('big.txt'),
        offset,
        length: 300_001,
      })
      version ??= part.version as string
      expect(part.version).toBe(version)
      expect(part.size).toBe(Buffer.byteLength(whole))
      text += part.text as string
      offset = part.nextOffset as number | null
      parts++
    }
    expect(text).toBe(whole)
    expect(parts).toBeGreaterThan(3)
    await expect(both('files.read', { ...app('big.txt'), offset: 1 })).rejects.toThrow(/middle/)
  })

  it('says that a length is too short for the next character, and never that the file ended', async () => {
    const { both, project } = await setup()
    await writeFile(path.join(project, 'smile.txt'), '\u{1f642}abc')
    const read = (offset: number, length: number) =>
      both('files.read', { ...app('smile.txt'), offset, length })
    for (const length of [1, 2, 3]) {
      await expect(read(0, length)).rejects.toThrow(/length is too short.*4 or more/)
    }
    expect(await read(0, 4)).toMatchObject({ text: '\u{1f642}', nextOffset: 4 })
    expect(await read(4, 1)).toMatchObject({ text: 'a', nextOffset: 5 })
    expect(await read(6, 1)).toMatchObject({ text: 'c', nextOffset: null })
    expect(await read(7, 1)).toMatchObject({ text: '', nextOffset: null })
  })

  it('keeps every answer within what crosses at once', async () => {
    const { both, project } = await setup()
    // Each of these takes six characters in JSON.
    await writeFile(path.join(project, 'control.txt'), '\u0001'.repeat(600_000))
    const part = await both('files.read', { ...app('control.txt'), length: 512 * 1024 })
    expect(JSON.stringify(part).length).toBeLessThan(PLUGIN_MESSAGE_LIMIT_CHARS)
    expect(part.nextOffset).toBeGreaterThan(0)
  })

  it('gives bytes as base64, and says when a file is not text', async () => {
    const { both, project } = await setup()
    const bytes = Buffer.from([0xff, 0xfe, 0, 1, 2])
    await both('files.write', { ...app('b.bin'), base64: bytes.toString('base64') })
    expect(await readFile(path.join(project, 'b.bin'))).toEqual(bytes)
    await expect(both('files.read', app('b.bin'))).rejects.toThrow(/base64/)
    expect(await both('files.read', { ...app('b.bin'), as: 'base64' })).toMatchObject({
      base64: bytes.toString('base64'),
      nextOffset: null,
    })
  })

  it('writes over a file only while it is what the plugin read', async () => {
    const { both, project } = await setup()
    const file = path.join(project, 'a.txt')
    const { version } = await both('files.read', app('a.txt'))
    const next = await both('files.write', { ...app('a.txt'), text: 'one', version })
    await expect(both('files.write', { ...app('a.txt'), text: 'two', version })).rejects.toThrow(
      /changed since it was read/,
    )
    await writeFile(file, 'someone else')
    await expect(
      both('files.write', { ...app('a.txt'), text: 'two', version: next.version }),
    ).rejects.toThrow(/changed since it was read/)
    await expect(
      both('files.write', { ...app('a.txt'), text: 'x', version: next.version, mode: 'append' }),
    ).rejects.toThrow(/changed since it was read/)
    expect(await readFile(file, 'utf8')).toBe('someone else')
    await rm(file)
    await expect(
      both('files.write', { ...app('a.txt'), text: 'two', version: next.version }),
    ).rejects.toThrow(/not there any more/)
    expect(await exists(file)).toBe(false)
  })

  it('keeps what another writer put there between the check and the write', async () => {
    let file = ''
    const { both, project } = await setup({
      between: async () => {
        if (file) await appendFile(file, ' and theirs')
      },
    })
    const { version } = await both('files.read', app('a.txt'))
    file = path.join(project, 'a.txt')
    await expect(both('files.write', { ...app('a.txt'), text: 'mine', version })).rejects.toThrow(
      /changed since it was read/,
    )
    expect(await readFile(file, 'utf8')).toMatch(/^hello and theirs/)
    expect(await readdir(project)).toEqual(['a.txt'])
  })

  it('lets one of many writers with the same version through', async () => {
    const { both, project } = await setup()
    const { version } = await both('files.read', app('a.txt'))
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, n) =>
        both('files.write', { ...app('a.txt'), text: `writer ${n}`, version }),
      ),
    )
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    const created = await Promise.allSettled(
      Array.from({ length: 8 }, (_, n) =>
        both('files.write', { ...app('new/b.txt'), text: `writer ${n}`, mode: 'create' }),
      ),
    )
    expect(created.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
    expect((await readdir(path.join(project, 'new'))).sort()).toEqual(['b.txt'])
  })

  it('creates only where nothing is, and joins large content by appending', async () => {
    const { both, project } = await setup()
    await expect(
      both('files.write', { ...app('a.txt'), text: 'x', mode: 'create' }),
    ).rejects.toThrow(/already something/)
    let last = await both('files.write', { ...app('out.log'), text: 'one\n', mode: 'create' })
    for (const line of ['two\n', 'three\n']) {
      last = await both('files.write', {
        ...app('out.log'),
        text: line,
        mode: 'append',
        version: last.version,
      })
    }
    expect(last.size).toBe(14)
    expect(await readFile(path.join(project, 'out.log'), 'utf8')).toBe('one\ntwo\nthree\n')
    expect((await both('files.read', app('out.log'))).version).toBe(last.version)
  })

  it.skipIf(windows)('keeps the mode of a file, and every name of a linked one', async () => {
    const { both, project } = await setup()
    const script = path.join(project, 'run.sh')
    await writeFile(script, 'old', { mode: 0o755 })
    await both('files.write', { ...app('run.sh'), text: 'new' })
    expect((await stat(script)).mode & 0o777).toBe(0o755)
    await link(path.join(project, 'a.txt'), path.join(project, 'same.txt'))
    await both('files.write', { ...app('a.txt'), text: 'both' })
    expect(await readFile(path.join(project, 'same.txt'), 'utf8')).toBe('both')
  })

  it('reports what was reached and how much, never what was in it', async () => {
    const { both, facts } = await setup()
    await both('files.read', app('a.txt'))
    await both('files.write', { ...app('src/b.txt'), text: 'private words' })
    expect(facts).toEqual([
      { kind: 'file-read', target: 'App/a.txt', received: 5 },
      { kind: 'file-write', target: 'App/src/b.txt', sent: 13 },
    ])
  })

  it('names the project of a session or its folder, never its title', async () => {
    const { both, facts, parts, project, scratch } = await setup()
    const session = (at: string) => ({ session: 's1', path: at })
    await both('files.write', { ...session('a.md'), text: 'x' })
    await both('files.copy', { from: session('a.md'), to: session('b.md') })
    Object.assign(parts.sessions, { worktreeProject: () => project })
    await both('files.read', session('b.md'))
    const folder = path.basename(scratch)
    expect(facts.map(({ target }) => target)).toEqual([
      `${folder}/a.md`,
      `${folder}/a.md → ${folder}/b.md`,
      'App/b.md',
    ])
    const report = reportActivity(
      facts.map((fact) => ({ ...fact, count: 1, firstAt: 1, lastAt: 1 })),
    )
    expect(JSON.stringify(report)).not.toMatch(/payroll/)
  })
})

describe('folders', () => {
  it('moves and copies without taking the place of anything, and deletes to the trash', async () => {
    const { both, project, trashed } = await setup()
    await both('files.write', { ...app('src/b.txt'), text: 'b' })
    const move = (from: string, to: string, replace?: boolean) =>
      both('files.move', { from: app(from), to: app(to), ...(replace ? { replace } : {}) })
    await expect(move('a.txt', 'src/b.txt')).rejects.toThrow(/already something/)
    await expect(move('src', 'src/inner')).rejects.toThrow(/inside the folder itself/)
    await expect(move('src', 'a.txt', true)).rejects.toThrow(/already something/)
    await move('a.txt', 'src/b.txt', true)
    expect(await readFile(path.join(project, 'src', 'b.txt'), 'utf8')).toBe('hello')
    await both('files.copy', { from: app('src'), to: app('deep/copy') })
    await move('src', 'moved')
    expect(await readFile(path.join(project, 'deep', 'copy', 'b.txt'), 'utf8')).toBe('hello')
    expect(await both('files.delete', app('moved'))).toEqual({ deleted: true })
    expect(await both('files.delete', app('moved'))).toEqual({ deleted: false })
    expect(trashed).toEqual([path.join(project, 'moved')])
    await expect(both('files.delete', { project: 'app' })).rejects.toThrow(/path/)
    if (foldsCase) {
      await move('deep', 'Deep')
      expect(await readdir(project)).toEqual(['Deep'])
    }
  })

  it('leaves nothing behind when it moves a folder to another disk', async () => {
    const elsewhere = () => Promise.reject(Object.assign(new Error('disk'), { code: 'EXDEV' }))
    const { both, project } = await setup({ rename: elsewhere })
    await both('files.write', { ...app('src/deep/b.txt'), text: 'b' })
    await both('files.move', { from: app('src'), to: app('moved') })
    expect(await exists(path.join(project, 'src'))).toBe(false)
    expect(await readFile(path.join(project, 'moved', 'deep', 'b.txt'), 'utf8')).toBe('b')
    // A copy leaves a repository out, so what would be removed after it stays where it is.
    await mkdir(path.join(project, 'moved', 'sub', '.git'), { recursive: true })
    await expect(both('files.move', { from: app('moved'), to: app('again') })).rejects.toThrow(
      /another disk/,
    )
    expect(await readdir(path.join(project, 'moved', 'sub'))).toEqual(['.git'])
    expect(await exists(path.join(project, 'again'))).toBe(false)
  })

  it('lists a folder and a whole project page by page', async () => {
    const { both } = await setup({ git: true })
    for (const name of ['b', 'c', 'd'])
      await both('files.write', { ...app(`${name}/x.ts`), text: name })
    const walk = async (options: object) => {
      const found: string[] = []
      let cursor: unknown
      do {
        const page = await both<{ entries: { path: string }[]; nextCursor: unknown }>(
          'files.list',
          {
            project: 'app',
            limit: 2,
            ...options,
            ...(cursor ? { cursor } : {}),
          },
        )
        found.push(...page.entries.map((entry) => entry.path))
        cursor = page.nextCursor
      } while (cursor)
      return found
    }
    expect(await walk({})).toEqual(['a.txt', 'b', 'c', 'd'])
    expect(await walk({ recursive: true })).toEqual(['a.txt', 'b/x.ts', 'c/x.ts', 'd/x.ts'])
    expect(await walk({ path: 'b' })).toEqual(['b/x.ts'])
  })

  it('finds names and lines, page by page, with what Git ignores left out', async () => {
    const { both, project } = await setup({ git: true })
    execFileSync('git', ['init', '-q'], { cwd: project })
    await writeFile(path.join(project, '.gitignore'), 'dist\n')
    await both('files.write', { ...app('dist/x.ts'), text: 'needle' })
    await both('files.write', { ...app('src/x.ts'), text: 'one\nNeedle two\nneedle three' })
    const search = (options: object) =>
      both<{ matches: unknown[]; nextCursor: unknown }>('files.search', {
        project: 'app',
        ...options,
      })
    expect(await search({ query: 'X.TS', in: 'names' })).toMatchObject({
      matches: [{ path: 'src/x.ts' }],
      nextCursor: null,
    })
    const first = await search({ query: 'needle', limit: 1 })
    expect(first.matches).toEqual([{ path: 'src/x.ts', line: 2, text: 'Needle two' }])
    const second = await search({ query: 'needle', limit: 1, cursor: first.nextCursor })
    expect(second.matches).toMatchObject([{ line: 3 }])
    expect(second.nextCursor).toBeNull()
    expect(await search({ path: 'src', query: 'needle' })).toMatchObject({
      matches: [{ path: 'src/x.ts', line: 2 }, { line: 3 }],
    })
  })
})

describe('watching', () => {
  const watch = { debounceMs: 20, intervalMs: 40 }
  const until = async (check: () => boolean): Promise<void> => {
    for (let n = 0; n < 500 && !check(); n++) await new Promise((r) => setTimeout(r, 20))
    expect(check()).toBe(true)
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

  it('tells the plugin that asked, in one event, until it stops or is stopped', async () => {
    const { both, as, domain, project, told, data } = await setup({ watch })
    const { watch: id } = await both('files.watch', { project: 'app' })
    await settle()
    told.length = 0
    await writeFile(path.join(project, 'a.txt'), 'changed')
    await until(() => told.length > 0)
    expect(told[0]).toMatchObject({
      pluginId: 'p',
      name: 'files.changed',
      payload: { watch: id, project: 'app', paths: ['a.txt'], more: false },
    })
    // Another plugin cannot end it.
    expect(await as(READ, 'q')('files.unwatch', { watch: id })).toEqual({ stopped: false })
    await settle()
    told.length = 0
    domain.stopped?.('p')
    await writeFile(path.join(project, 'a.txt'), 'again')
    await writeFile(path.join(data, 'x'), 'x')
    await settle()
    expect(told).toEqual([])
    expect(await both('files.unwatch', { watch: id })).toEqual({ stopped: false })
    void domain.dispose?.()
  })

  it('does not begin for a plugin that was stopped while it was asked for', async () => {
    const { both, domain, loaded, project, told } = await setup({ watch })
    const asked = both('files.watch', { project: 'app' })
    loaded.delete('p')
    domain.stopped?.('p')
    await asked.catch(() => {})
    await writeFile(path.join(project, 'a.txt'), 'changed')
    await settle()
    expect(told).toEqual([])
    void domain.dispose?.()
  })
})
