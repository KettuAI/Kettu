// Two projects that have each other's folder: each keeps the sessions started from it.

import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

let host: TestHost
let window: ReturnType<TestHost['connect']>
let app: string
let lib: string

const projects = () => window.request('projects.list', undefined)
const sessions = async () =>
  new Map((await window.request('sessions.list', {})).map((item) => [item.id, item]))

beforeEach(async () => {
  host = await startTestHost({ userDataPath: await tempFolder('kettu-shared-') })
  window = host.connect()
  const root = path.dirname((await window.request('projects.add', { path: host.project })).path)
  const open = async (name: string) => {
    await mkdir(path.join(root, name))
    return (await window.request('projects.add', { path: path.join(root, name) })).path
  }
  app = await open('app')
  lib = await open('lib')
  await window.request('projects.update', { path: app, folders: [app, lib] })
  await window.request('projects.update', { path: lib, folders: [lib, app] })
})

afterEach(() => host.stop())

const create = (projectPath: string, projectOwner?: string) =>
  window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath,
    ...(projectOwner ? { projectOwner } : {}),
  })

it('keeps a session with the project it was started from, whichever folder it works in', async () => {
  const fromApp = await create(lib, app)
  expect(fromApp).toMatchObject({ projectPath: lib, projectOwner: app })
  expect([...fromApp.folders!].sort()).toEqual([app, lib].sort())
  // A folder's own project has it when no project is named, or one that does not have the folder.
  for (const session of [await create(lib), await create(lib, host.project)]) {
    expect(session.projectPath).toBe(lib)
    expect(session).not.toHaveProperty('projectOwner')
  }
  // Nor does it make the folder a project again.
  expect((await projects()).filter((project) => project.path === lib)).toHaveLength(1)
})

it('hands the prepared session to the project it was prepared for only', async () => {
  const prepare = (projectOwner?: string) =>
    window.request('sessions.prepare', {
      agentId: 'fake-agent',
      projectPath: lib,
      ...(projectOwner ? { projectOwner } : {}),
    })
  const prepared = await prepare(app)
  expect((await prepare(app)).id).toBe(prepared.id)
  const started = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: lib,
    projectOwner: app,
    preparedId: prepared.id,
  })
  expect(started).toMatchObject({ id: prepared.id, projectOwner: app })

  const next = await prepare(app)
  const own = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: lib,
    preparedId: next.id,
  })
  expect(own.id).not.toBe(next.id)
  expect(own).not.toHaveProperty('projectOwner')
})

it('removes a project with its own sessions and leaves those of the other', async () => {
  const fromApp = await create(lib, app)
  const fromLib = await create(lib)
  const inApp = await create(app, lib)
  await window.request('projects.remove', { path: app })
  const left = await sessions()
  expect(left.has(fromApp.id)).toBe(false)
  expect(left.has(fromLib.id)).toBe(true)
  expect(left.has(inApp.id)).toBe(true)
  expect((await projects()).find((project) => project.path === lib)?.folders).toEqual([lib, app])
})

it('drops only the reference when a folder is taken out, and its session stays', async () => {
  const fromApp = await create(lib, app)
  await window.request('projects.update', { path: app, folders: [app] })
  expect((await projects()).find((project) => project.path === lib)).toMatchObject({
    path: lib,
    missing: false,
  })
  expect((await sessions()).get(fromApp.id)).toMatchObject({ projectPath: lib })
})
