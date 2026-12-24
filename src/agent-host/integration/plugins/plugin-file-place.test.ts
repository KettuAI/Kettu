// A real plugin's file preview in a whole host: what it is told of the opened file, handed to
// `files.read` as it is, reads that very file, in the project, in a session's own worktree, and
// from a window on another computer.

import { execFileSync } from 'node:child_process'
import { realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { PortDevice } from '@shared/remote/device'
import { startTestHost, type TestHost, type TestPort } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const OTHER: PortDevice = { id: 'a'.repeat(32), name: 'Other computer', browser: true }

const SCRIPT = `
  kettu.on('view.data', async ({ subject }) => {
    const { at, path, size } = subject.file
    const { text } = await kettu.call('files.read', at)
    return { title: text, fields: [{ label: 'at', value: JSON.stringify({ at, path, size }) }] }
  })
`

function git(cwd: string, ...args: string[]): void {
  const names = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', [...names, ...args], { cwd, env })
}

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

it('reads the very file a preview was opened for', async () => {
  // The home folder of a test host is Kettu's data folder too, so what is open is outside it.
  const project = await realpath(await tempFolder('kettu-project-'))
  const host = await startTestHost({ pluginHost: true, projectDir: project })
  hosts.push(host)
  await writeFile(path.join(project, 'a.csv'), 'project')
  git(project, 'init', '-b', 'main')
  git(project, 'add', '.')
  git(project, 'commit', '-m', 'first')

  const dir = await tempFolder('kettu-file-place-')
  await writeFile(path.join(dir, 'main.js'), SCRIPT)
  const kettu = {
    format: 1,
    api: 1,
    script: './main.js',
    permissions: ['files.read'],
    views: [{ id: 'table', kind: 'detail', title: 'Table' }],
    slots: [
      {
        slot: 'file.preview',
        id: 'csv',
        title: 'Table',
        view: 'table',
        when: { extensions: ['csv'] },
      },
    ],
  }
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
      name: 'tables',
      displayName: 'Tables',
      version: '1.0.0',
      extensions: { 'sh.kettu': kettu },
    }),
  )
  const window = host.connect()
  await window.request('projects.add', { path: project })
  const plan = await window.request('plugins.inspect', { source: { kind: 'local', path: dir } })
  const { id: pluginId } = await window.request('plugins.install', { token: plan.token })

  const session = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: project,
    worktree: { base: 'HEAD' },
    prompt: [{ type: 'text', text: 'Hi' }],
  })
  const worktree = session.worktree!.path
  await writeFile(path.join(worktree, 'a.csv'), 'worktree')

  const open = async (port: TestPort, projectPath: string) => {
    const about = { kind: 'file', entry: 'csv', projectPath, path: 'a.csv' } as const
    const shown = await port.request('plugins.viewData', { pluginId, viewId: 'table', about })
    if (!shown.ok || shown.view.kind !== 'detail') throw new Error(JSON.stringify(shown))
    const { title, fields } = shown.view
    return { text: title, ...(JSON.parse(String(fields![0]!.value)) as object) }
  }
  const inProject = {
    text: 'project',
    at: { project: expect.any(String) as string, path: 'a.csv' },
    path: 'a.csv',
    size: 7,
  }
  const inWorktree = {
    text: 'worktree',
    at: { session: session.id, path: 'a.csv' },
    path: 'a.csv',
    size: 8,
  }
  expect(await open(window, project)).toEqual(inProject)
  expect(await open(window, worktree)).toEqual(inWorktree)
  // Another computer's window asks this host, which has the files and runs the script.
  const other = host.connect(OTHER)
  expect(await open(other, project)).toEqual(inProject)
  expect(await open(other, worktree)).toEqual(inWorktree)
})
