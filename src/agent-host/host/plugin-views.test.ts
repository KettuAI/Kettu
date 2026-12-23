import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'vitest'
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
