import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'vitest'
import type { PluginViewSubject } from '@shared/plugin-slot-content'
import type { PluginActivityFact } from '../plugin-runtime/activity'
import { filesDomain } from '../plugin-runtime/domains/files'
import type { ViewClient } from '../plugin-runtime/views'
import { caller, pluginParts } from '../testing/plugin-parts'
import type { PluginHostParts } from './plugin-domains'
import { createPluginViews } from './plugin-views'

it('calls a file it previews what the file calls do', async () => {
  const user = await pluginParts()
  const { parts, project, added, scratch } = user
  const worktree = path.join(user.outside, 'fix-the-payroll-export')
  const shown: PluginActivityFact[] = []
  Object.assign(parts.plugins, {
    slots: () => [
      {
        slot: 'file.preview',
        id: 'csv',
        title: 'CSV',
        view: 'table',
        when: { extensions: ['csv'] },
      },
    ],
    views: () => [{ id: 'table', kind: 'list', title: 'Table' }],
    permissionsOf: () => [],
  })
  Object.assign(parts.sessions, {
    worktreeProject: (folder: string) => (folder === worktree ? project : null),
  })
  Object.assign(parts, {
    activity: { record: (_: string, fact: PluginActivityFact) => shown.push(fact) },
    settings: { locale: 'en' },
  } satisfies { [K in keyof PluginHostParts]?: unknown })
  const views = createPluginViews(() => parts, {
    client: { ask: async () => ({ answers: [{ rows: [] }], errors: [] }) } as unknown as ViewClient,
    images: { resolve: async () => null },
    inFolder: (folder, _session, read) => read(folder),
  })
  for (const folder of [project, added, scratch, worktree]) {
    await mkdir(path.join(folder, 'data'), { recursive: true })
    await writeFile(path.join(folder, 'data', 'a.csv'), 'a,b')
    await views.data(
      'p',
      'table',
      {},
      {
        about: { kind: 'file', entry: 'csv', projectPath: folder, path: 'data/a.csv' },
      },
    )
  }

  const read = caller(
    filesDomain(() => parts),
    user.facts,
    ['files.read'],
  )
  for (const place of [{ project }, { project: added }, { session: 's1' }]) {
    await read('files.read', { ...place, path: 'data/a.csv' })
  }
  Object.assign(parts.sessions, { sessionFolder: () => worktree })
  await read('files.read', { session: 's1', path: 'data/a.csv' })

  const names = (facts: PluginActivityFact[]) => facts.map(({ kind, target }) => [kind, target])
  expect(names(shown)).toEqual(names(user.facts))
  expect(names(shown)).toEqual([
    ['file-read', 'App/data/a.csv'],
    ['file-read', 'App: shared/data/a.csv'],
    ['file-read', `${path.basename(scratch)}/data/a.csv`],
    ['file-read', 'App/data/a.csv'],
  ])
})

it('says where a file is as the file calls take it, or not at all', async () => {
  const user = await pluginParts()
  const { parts, project, added, scratch } = user
  const worktree = path.join(user.outside, 'fix-the-payroll-export')
  const private_ = path.join(user.outside, 'private')
  const inside = path.join(project, 'packages', 'web')
  let permissions: string[] = []
  const task = path.join(user.outside, 'task-step')
  const folders: Record<string, string> = { s1: worktree, step: task, scratch, private: private_ }
  Object.assign(parts.plugins, {
    slots: () => [
      { slot: 'file.preview', id: 'csv', title: 'CSV', view: 'v', when: { extensions: ['csv'] } },
    ],
    views: () => [{ id: 'v', kind: 'list', title: 'Table' }],
    permissionsOf: () => permissions,
  })
  Object.assign(parts.sessions, {
    sessionFolder: (id: string) => folders[id] ?? null,
    worktreeProject: (folder: string) =>
      [worktree, task, private_].includes(folder) ? project : null,
    // The list of the sidebar, which leaves out what a task or a routine started.
    list: (owner: string) =>
      (owner === scratch ? ['scratch'] : ['private', 's1']).map((id) => ({ id })),
    pluginSessions: {
      knows: (id: string) => id !== 'private' && id in folders,
      within: (owner: string) =>
        (owner === scratch ? ['scratch'] : ['private', 'step', 's1']).map((id) => ({ id })),
    },
  })
  Object.assign(parts, {
    activity: { record: () => {} },
    settings: { locale: 'en' },
  } satisfies { [K in keyof PluginHostParts]?: unknown })
  const told: PluginViewSubject[] = []
  const views = createPluginViews(() => parts, {
    client: {
      activate: async () => {},
      hookReply: async (_id: string, _name: string, asked: { subject: PluginViewSubject }) => {
        told.push(asked.subject)
        return { answers: [{ rows: [] }], errors: [] }
      },
    } as unknown as ViewClient,
    images: { resolve: async () => null },
    inFolder: (folder, _session, read) => read(folder),
  })
  const read = caller(
    filesDomain(() => parts),
    [],
    ['files.read'],
  )
  const at = async (folder: string) => {
    await mkdir(path.join(folder, 'data'), { recursive: true })
    await writeFile(path.join(folder, 'data', 'a.csv'), folder)
    const about = { kind: 'file', entry: 'csv', projectPath: folder, path: 'data/a.csv' } as const
    await views.data('p', 'v', {}, { about })
    const file = told.pop()?.file
    expect(file).toMatchObject({ name: 'a.csv', path: 'data/a.csv', text: folder })
    // Handed on as it is, it reads the very file that was opened.
    const place = file?.at
    if (place) expect(await read('files.read', place)).toMatchObject({ text: folder })
    return place
  }

  expect(await at(project)).toEqual({ project: expect.any(String) as string, path: 'data/a.csv' })
  expect(await at(inside)).toMatchObject({ path: 'packages/web/data/a.csv' })
  expect(await at(worktree)).toEqual({ session: 's1', path: 'data/a.csv' })
  expect(await at(task)).toEqual({ session: 'step', path: 'data/a.csv' })
  expect(await at(scratch)).toEqual({ session: 'scratch', path: 'data/a.csv' })
  // A session plugins may not know of is not named, and nor is a folder by a path they may not see.
  expect(await at(private_)).toBeUndefined()
  expect(await at(added)).toBeUndefined()
  permissions = ['projects.paths']
  expect(await at(added)).toEqual({ project: added, path: 'data/a.csv' })
})
