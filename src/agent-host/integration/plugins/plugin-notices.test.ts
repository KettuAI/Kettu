// What a real plugin's notification channel is told of a Routine's run, and what only it is told.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { PluginChannelNotice } from '@shared/plugin-channels'
import { FakeAppServer, turn } from '../../testing/fake-app-server'
import { startTestHost, type TestHost } from '../../testing/harness'
import { tempFolder } from '../../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const KEY = `sk-${'a1'.repeat(16)}`
const ANSWER = `Two are late\n\n- Task 1\n- Task 2 with ${KEY}`
const SCRIPT = `kettu.on('channel.notice', (notice) => console.log('TOLD ' + JSON.stringify(notice)))`

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function install(host: TestHost, name: string, permissions: string[]): Promise<string> {
  const folder = path.join(await tempFolder('kettu-plugin-notices-'), name)
  await mkdir(path.join(folder, 'sh.kettu'), { recursive: true })
  await writeFile(
    path.join(folder, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name,
      version: '1.0.0',
      extensions: {
        'sh.kettu': {
          format: 1,
          script: './sh.kettu/main.js',
          api: 1,
          permissions,
          channels: [{ id: 'chat', title: { en: 'Chat' } }],
        },
      },
    }),
  )
  await writeFile(path.join(folder, 'sh.kettu', 'main.js'), SCRIPT)
  const window = host.connect()
  const plan = await window.request('plugins.inspect', { source: { kind: 'local', path: folder } })
  const { id } = await window.request('plugins.install', { token: plan.token })
  await window.request('plugins.setChannelKinds', {
    pluginId: id,
    channel: 'chat',
    kinds: ['routines'],
  })
  return id
}

it('gives a channel the whole result, and everything else a line', async () => {
  const server = new FakeAppServer()
  server.on('turn/start', ({ threadId }, self) => {
    const turnId = self.nextTurnId()
    setTimeout(() => {
      const item = { type: 'agentMessage', id: 'reply-1', text: ANSWER }
      self.notify('item/completed', { threadId, turnId, item })
      self.notify('turn/completed', { threadId, turn: turn(turnId, 'completed') })
    }, 20)
    return { turn: turn(turnId) }
  })
  const host = await startTestHost({ pluginHost: true, fakeAppServer: server })
  hosts.push(host)
  const reads = await install(host, 'reads', ['sessions.content'])
  const plain = await install(host, 'plain', ['system.notify'])
  const window = host.connect()
  await window.request('projects.add', { path: host.project })
  const routine = await window.request('routines.create', {
    name: 'Morning check',
    prompt: 'What is due?',
    agentId: 'codex',
    projectPath: host.project,
    options: [],
    trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
    scope: { level: 'read', web: false },
    timeLimitMinutes: 60,
  } as never)
  await window.request('routines.runNow', { routineId: routine.id })

  const told = (pluginId: string) =>
    vi.waitFor(
      () => {
        const line = host.pluginLogs.find(
          (each) => each.startsWith(`${pluginId} `) && each.includes('TOLD '),
        )
        if (!line) throw new Error('Not told yet')
        return JSON.parse(line.slice(line.indexOf('TOLD ') + 5)) as PluginChannelNotice
      },
      { timeout: 20_000, interval: 50 },
    )
  expect(await told(reads)).toMatchObject({
    kind: 'routines',
    title: 'Morning check',
    text: 'Two are late',
    fullText: ANSWER.replace(KEY, '<redacted>'),
  })
  const little = await told(plain)
  expect(little).not.toHaveProperty('text')
  expect(little).not.toHaveProperty('fullText')

  // Main shows the system notice and passes it on to phones, so it has the line alone.
  const notices = host.sent.filter((message) => message.type === 'host:attention')
  expect(notices).toMatchObject([{ kind: 'routine-ended', body: 'Two are late' }])
  expect(JSON.stringify(notices)).not.toContain('Task 1')
})
