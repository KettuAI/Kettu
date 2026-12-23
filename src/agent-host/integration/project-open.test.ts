// A folder that is an extra one of a project whose own folder is gone, as it is opened again.

import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startTestHost, type TestHost, type TestHostOptions } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []
let host: TestHost
let window: ReturnType<TestHost['connect']>
let exited = false
let root: string
let lost: string
let extra: string

async function start(options: TestHostOptions = {}): Promise<void> {
  exited = false
  host = await startTestHost({
    onTerminalCall: () => ({ error: { code: 'unavailable', message: 'No terminal host' } }),
    onExit: () => (exited = true),
    ...options,
  })
  hosts.push(host)
  window = host.connect()
}

const list = () => window.request('projects.list', undefined)
const checkOpen = (folder: string) => window.request('projects.checkOpen', { path: folder })

async function makeProject(name: string, folders: string[]): Promise<string> {
  await mkdir(path.join(root, name), { recursive: true })
  const { path: own } = await window.request('projects.add', { path: path.join(root, name) })
  await window.request('projects.update', { path: own, folders: [own, ...folders] })
  return own
}

beforeEach(async () => {
  // Not the host's own folder, which it would delete when it stops.
  await start({ userDataPath: await tempFolder('kettu-open-') })
  root = path.dirname((await window.request('projects.add', { path: host.project })).path)
  extra = path.join(root, 'Extra')
  await mkdir(extra)
  lost = await makeProject('lost', [extra])
})

afterEach(async () => {
  for (const item of hosts.splice(0)) await item.stop()
})

it('asks nothing while the project has its folder, or for any other folder', async () => {
  expect(await checkOpen(extra)).toEqual({ lost: null })
  expect(await window.request('projects.add', { path: extra, asNew: true })).toMatchObject({
    path: lost,
  })
  await rm(lost, { recursive: true })
  expect(await checkOpen(host.project)).toEqual({ lost: null })
  await expect(checkOpen(path.join(root, 'nowhere'))).rejects.toMatchObject({
    code: 'invalid_params',
  })
})

it('names the project that lost its folder, however the folder is written', async () => {
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: lost,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: 'hello' }],
  })
  await window.until(() => window.summary(id)?.status === 'ready')
  await rm(lost, { recursive: true })
  await symlink(extra, path.join(root, 'link'), 'junction')
  const written = [extra, `${extra}${path.sep}`, path.join(root, 'link')]
  // These disks ignore case as a rule.
  if (process.platform !== 'linux') written.push(path.join(root, 'eXTRA'))
  await list()
  await vi.waitFor(async () =>
    expect((await list()).find((project) => project.path === lost)?.missing).toBe(true),
  )
  const before = await list()
  for (const folder of written) {
    expect(await checkOpen(folder)).toMatchObject({
      lost: {
        path: lost,
        name: 'lost',
        archived: false,
        others: [],
        check: { to: extra, refusal: null, counts: { sessions: 1 } },
      },
    })
  }
  // Asking changes nothing, so neither does a dialog that is cancelled.
  expect(await list()).toEqual(before)
})

it('opens the folder as a new project and leaves the old one as it is', async () => {
  await rm(lost, { recursive: true })
  const opened = await window.request('projects.add', { path: extra, asNew: true })
  expect(opened).toMatchObject({ path: extra, name: 'Extra', missing: false })
  const old = (await list()).find((project) => project.path === lost)
  expect(old).toMatchObject({ name: 'lost', folders: [lost, extra] })
  // It is the new project's from now on, and the old one can still be edited.
  expect(await checkOpen(extra)).toEqual({ lost: null })
  expect(await window.request('projects.add', { path: extra })).toMatchObject({ path: extra })
  await window.request('projects.update', { path: lost, name: 'Kept', folders: [lost, extra] })
  expect((await list()).find((project) => project.path === lost)?.name).toBe('Kept')
})

it('opens the old project for a client that cannot ask, as it always did', async () => {
  await rm(lost, { recursive: true })
  expect(await window.request('projects.add', { path: extra })).toMatchObject({ path: lost })
  expect((await list()).some((project) => project.path === extra)).toBe(false)
})

it('moves the project there without touching a file, and lists the folder once', async () => {
  // The project's folder was renamed to the one that is already its extra folder.
  await rm(extra, { recursive: true })
  await rename(lost, extra)
  await mkdir(path.join(extra, 'src'))
  const { lost: found } = await checkOpen(extra)
  await window.request('projects.changeFolder', { path: found!.path, to: found!.check.to })
  await vi.waitFor(() => expect(exited).toBe(true), { timeout: 20_000 })
  await start({ userDataPath: host.dir, projectDir: host.project })
  const moved = (await list()).filter(({ path: own, folders }) =>
    [own, ...(folders ?? [])].includes(extra),
  )
  expect(moved).toHaveLength(1)
  expect(moved[0]).toMatchObject({ path: extra, missing: false })
  expect(moved[0]).not.toHaveProperty('folders')
  expect((await list()).some((project) => project.path === lost)).toBe(false)
  expect(await readdir(extra)).toEqual(['src'])
  await expect(readdir(lost)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await checkOpen(extra)).toEqual({ lost: null })
})

it('offers one of two projects that lost theirs, and opens one that did not', async () => {
  // No request makes two projects share a folder, but a stored list may have it.
  await host.stop()
  const file = path.join(host.dir, 'state', 'projects.json')
  const stored = JSON.parse(await readFile(file, 'utf8')) as {
    projects: { path: string; name: string; lastOpenedAt: number; folders?: string[] }[]
  }
  const first = stored.projects.find((project) => project.path === lost)!
  const second = path.join(root, 'second')
  stored.projects.push({
    ...first,
    path: second,
    name: 'second',
    lastOpenedAt: first.lastOpenedAt + 1,
  })
  await writeFile(file, JSON.stringify(stored))
  await rm(lost, { recursive: true })
  await mkdir(second)
  await start({ userDataPath: host.dir, projectDir: host.project })

  expect(await checkOpen(extra)).toEqual({ lost: null })
  expect(await window.request('projects.add', { path: extra })).toMatchObject({ path: second })
  await rm(second, { recursive: true })
  expect(await checkOpen(extra)).toMatchObject({
    lost: { path: second, others: ['lost'], check: { refusal: null } },
  })
})
