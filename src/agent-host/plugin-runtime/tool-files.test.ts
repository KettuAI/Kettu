import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { pluginParts, type PluginParts } from '../testing/plugin-parts'
import { placeEngine } from './place-engine'
import { checkArguments, type ToolArgumentsDeps } from './tool-arguments'
import { ToolFiles, type CallPlace } from './tool-files'

const ANYWHERE = ['files.read', 'files.anywhere']
const CLOSED = 'is not open to plugins'

let user: PluginParts
let at: CallPlace

beforeEach(async () => {
  user = await pluginParts()
  at = { project: user.project }
  const files: Record<string, string> = {
    'app/logo.png': 'picture',
    'app/docs/notes.md': 'notes',
    'app/.git/config': 'url = https://me:token@example.com/app',
    'outside/skill/SKILL.md': 'skill',
    '.ssh/id_ed25519': 'key',
    'data/settings.json': '{}',
  }
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(user.home, file)), { recursive: true })
    await writeFile(path.join(user.home, file), text)
  }
})

const run = (
  name: string,
  input: Record<string, unknown>,
  permissions: readonly string[] = ANYWHERE,
  place: CallPlace = at,
) =>
  checkArguments({ pluginId: 'p', permissions }, name, input, place, {
    files: new ToolFiles(() => placeEngine(() => user.parts)),
    defaultAgent: () => 'claude-code',
    ceiling: async () => 3,
  } as unknown as ToolArgumentsDeps)

const source = async (file: string, place: CallPlace = at): Promise<unknown> => {
  const input = { title: 'x', files: [{ path: 'a', source: file }] }
  const { files } = await run('create_artifact', input, ['files.read'], place)
  return (files as { source: string }[])[0]!.source
}
const upload = async (file: string, place: CallPlace = at): Promise<unknown> =>
  ((await run('browser_upload_file', { paths: [file] }, ANYWHERE, place)).paths as string[])[0]
const readRoot = async (folder: string, permissions?: readonly string[]): Promise<unknown> =>
  (
    (await run('create_routine', { prompt: 'x', readRoots: [folder] }, permissions))
      .readRoots as string[]
  )[0]

describe('the files a plugin names to Kettu’s own tools', () => {
  it('go into an artifact from the folder the call works in, and nowhere else', async () => {
    expect(await source('logo.png')).toBe('logo.png')
    expect(await source(path.join(user.project, 'docs', 'notes.md'))).toBe(
      path.join('docs', 'notes.md'),
    )
    await writeFile(path.join(user.scratch, 'out.txt'), 'x')
    expect(await source('out.txt', { session: 's1' })).toBe('out.txt')
    // A folder the user added to the project is another one.
    await writeFile(path.join(user.added, 'a.txt'), 'x')
    await symlink(path.join(user.added, 'a.txt'), path.join(user.project, 'added.txt'))
    await symlink(path.join(user.home, '.ssh'), path.join(user.project, 'linked'))
    for (const file of [
      '.git/config',
      'linked/id_ed25519',
      'added.txt',
      '../outside/skill/SKILL.md',
      path.join(user.outside, 'skill', 'SKILL.md'),
      path.join(user.home, '.ssh', 'id_ed25519'),
    ]) {
      await expect(source(file), file).rejects.toThrow()
    }
    await expect(source('out.txt', { session: 'private' })).rejects.toThrow('no such session')
  })

  it('go to a web page from anywhere but where keys and sign-ins are', async () => {
    expect(await upload('logo.png')).toBe(path.join(user.project, 'logo.png'))
    const outside = path.join(user.outside, 'skill', 'SKILL.md')
    expect(await upload(outside, null)).toBe(outside)
    expect(await upload('~/outside/skill/SKILL.md', null)).toBe(outside)
    await symlink(path.join(user.home, '.ssh', 'id_ed25519'), path.join(user.outside, 'key'))
    for (const file of [
      '~/.ssh/id_ed25519',
      path.join(user.outside, 'key'),
      path.join(user.data, 'settings.json'),
    ]) {
      await expect(upload(file), file).rejects.toThrow(CLOSED)
    }
    await expect(upload('docs')).rejects.toThrow('is not a file')
  })

  it('are read by a Routine only as a whole that is open', async () => {
    const docs = path.join(user.project, 'docs')
    expect(await readRoot(docs, ['files.read'])).toBe(docs)
    await expect(readRoot(user.outside, ['files.read'])).rejects.toThrow('files.anywhere')
    expect(await readRoot(user.outside)).toBe(user.outside)
    expect(await readRoot('~/outside/skill')).toBe(path.join(user.outside, 'skill'))
    for (const folder of [user.home, '~', '~/.ssh', user.data]) {
      await expect(readRoot(folder), folder).rejects.toThrow(CLOSED)
    }
    await expect(readRoot('docs')).rejects.toThrow('is not an absolute path')
  })
})
