// A link out of a project, as the Files pane opens it: the user is told where it leads, nothing
// beyond it is read before its folder is added, and only the folder the user was shown is added.

import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestHost, type TestHost } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
const sandboxes: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const host of hosts.splice(0)) await host.stop()
  await Promise.all(sandboxes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** A folder link: a junction on Windows, where the type matters, and a symbolic link elsewhere. */
const linkFolder = (target: string, at: string) => symlink(target, at, 'junction')

async function setup() {
  const host = await startTestHost({})
  hosts.push(host)
  const window = host.connect()
  const added = await window.request('projects.add', { path: host.project })
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-linked-')))
  sandboxes.push(base)
  const outside = path.join(base, 'shared')
  await mkdir(path.join(outside, 'deep'), { recursive: true })
  await writeFile(path.join(outside, 'secret.txt'), 'outside-secret')
  const project = added.path
  const target = (at: string) =>
    window.request('files.linkTarget', { projectPath: project, path: at })
  const add = (folder: string, link: string, shown = folder) =>
    window.request('projects.update', {
      path: project,
      folders: [project, folder],
      folderLink: { projectPath: project, path: link, target: shown },
    })
  const folders = async () =>
    (await window.request('projects.list', undefined)).find((p) => p.path === project)?.folders
  return { window, project, base, outside, target, add, folders }
}

describe('a link out of a project (#9269)', () => {
  it('names the folder, reads nothing in it until it is added, then browses it', async () => {
    const { window, project, outside, target, add } = await setup()
    await linkFolder(outside, path.join(project, 'lib'))
    await linkFolder(path.join(project, 'lib'), path.join(project, 'chain'))

    const shown = { kind: 'outside', target: outside, add: { state: 'ok' } }
    expect(await target('lib')).toEqual({ ...shown, path: 'lib' })
    expect(await target('chain')).toEqual({ ...shown, path: 'chain' })
    // What lies beyond the link is not told apart: there or not, the answer is the link's.
    expect(await target('lib/deep')).toEqual({ ...shown, path: 'lib' })
    expect(await target('lib/no-such')).toEqual({ ...shown, path: 'lib' })

    const refused = { code: 'invalid_params', data: { reason: 'outside_project' } }
    await expect(
      window.request('files.listFolder', { projectPath: project, path: 'lib' }),
    ).rejects.toMatchObject(refused)
    await expect(
      window.request('files.read', { projectPath: project, path: 'lib/secret.txt' }),
    ).rejects.toMatchObject(refused)
    await expect(window.request('files.list', { projectPath: outside })).rejects.toThrow()
    await expect(
      window.request('files.linkTarget', { projectPath: outside, path: 'deep' }),
    ).rejects.toThrow()

    await add(outside, 'lib')
    const read = await window.request('files.read', { projectPath: outside, path: 'secret.txt' })
    expect(read).toMatchObject({ kind: 'text', text: 'outside-secret' })
    // The project's own boundary stays as it was.
    await expect(
      window.request('files.read', { projectPath: project, path: 'lib/secret.txt' }),
    ).rejects.toMatchObject(refused)
    expect(await target('lib')).toMatchObject({ add: { state: 'added', within: outside } })
  })

  it('opens a link that stays inside, and names no other target', async () => {
    const { window, project, base, outside, target } = await setup()
    await mkdir(path.join(project, 'src'))
    await writeFile(path.join(project, 'src/a.ts'), 'a')
    await linkFolder(path.join(project, 'src'), path.join(project, 'inner'))
    expect(await target('inner')).toEqual({ kind: 'inside' })
    expect(
      (await window.request('files.listFolder', { projectPath: project, path: 'inner' })).files,
    ).toEqual(['inner/a.ts'])

    await linkFolder(path.join(base, 'gone'), path.join(project, 'dangling'))
    expect(await target('dangling')).toEqual({ kind: 'missing' })
    if (process.platform !== 'win32') {
      await symlink(path.join(outside, 'secret.txt'), path.join(project, 'note.txt'))
      expect(await target('note.txt')).toEqual({ kind: 'file' })
      await symlink('loop-b', path.join(project, 'loop-a'))
      await symlink('loop-a', path.join(project, 'loop-b'))
      expect(await target('loop-a')).toEqual({ kind: 'loop' })
    }
    await expect(target('../shared')).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('adds nothing when the link or its target was changed after the user saw it', async () => {
    const { project, base, outside, target, add, folders } = await setup()
    const other = path.join(base, 'other')
    await mkdir(other)
    const link = path.join(project, 'lib')
    await linkFolder(outside, link)
    const changed = { code: 'conflict', data: { reason: 'link_changed' } }

    await rm(link)
    await linkFolder(other, link)
    await expect(add(outside, 'lib')).rejects.toMatchObject(changed)
    // Nor another folder than the one the link leads to.
    await expect(add(outside, 'lib', other)).rejects.toMatchObject(changed)
    expect(await target('lib')).toMatchObject({ target: other })

    // The target itself gives way to a link elsewhere.
    await rename(other, `${other}-moved`)
    await linkFolder(outside, other)
    await expect(add(other, 'lib')).rejects.toMatchObject(changed)
    expect((await folders()) ?? [project]).toEqual([project])
  })

  it('does not add a disk root or the home folder through a link', async () => {
    const { project, base, target, add, folders } = await setup()
    const home = path.join(base, 'home')
    await mkdir(home)
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', home)
    for (const [name, folder] of [
      ['root', path.parse(project).root],
      ['home', home],
    ] as const) {
      await linkFolder(folder, path.join(project, name))
      expect(await target(name)).toMatchObject({ target: folder, add: { state: 'restricted' } })
      await expect(add(folder, name)).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect((await folders()) ?? [project]).toEqual([project])
  })

  it("adds another project's folder through a link, and that project keeps it", async () => {
    const { window, project, outside, target, add, folders } = await setup()
    await window.request('projects.add', { path: outside })
    await linkFolder(outside, path.join(project, 'lib'))
    expect(await target('lib')).toMatchObject({ add: { state: 'ok' } })
    await add(outside, 'lib')
    expect(await folders()).toEqual([project, outside])
    expect((await window.request('projects.list', undefined)).map((p) => p.path)).toContain(outside)
  })
})
