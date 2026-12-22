// Archived Bot work stays until the user deletes it, whatever its age (#9615): a real host on one
// data folder with the fake agent, whose clock runs past the time an earlier version deleted it.

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { BotRequest } from '@shared/bots'
import { BotStorage } from '../bots/storage'
import type { SessionsFile } from '../storage'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const DAY_MS = 24 * 60 * 60 * 1000
const hosts: TestHost[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const host of hosts.splice(0)) await host.stop()
})

async function start(userDataPath: string): Promise<TestHost> {
  const host = await startTestHost({ userDataPath })
  hosts.push(host)
  return host
}

it('keeps archived Bot work of any age until the user deletes it', async () => {
  const dir = await tempFolder('kettu-bot-work-kept-')
  const first = await start(dir)
  const setup = first.connect()
  const bot = await setup.request('bots.create', {
    name: 'Helper',
    handle: 'helper',
    agentId: 'fake-agent',
    grants: [],
  })
  const create = () =>
    setup.request('sessions.create', { agentId: 'fake-agent', projectPath: first.project })
  const work = (await create()).id
  const child = (await create()).id
  for (const id of [work, child]) {
    await setup.open(id)
    await setup.request('sessions.prompt', {
      sessionId: id,
      content: [{ type: 'text', text: `kept text of ${id}` }],
    })
    await setup.untilEntry(id, (entry) => entry.kind === 'agent')
    await setup.untilStatus(id, 'ready')
  }
  await first.stop()

  const archivedAt = Date.now() - 40 * DAY_MS
  const sessionsPath = path.join(dir, 'state', 'sessions.json')
  const stored = JSON.parse(await readFile(sessionsPath, 'utf8')) as SessionsFile
  for (const record of stored.sessions) {
    if (record.id === work) {
      record.origin = 'bot_work'
      record.archivedAt = archivedAt
      record.bot = { botId: bot.id, botName: bot.name, role: 'work', visibility: 'project' }
    }
    if (record.id === child) Object.assign(record, { origin: 'subagent', parentId: work })
  }
  await writeFile(sessionsPath, JSON.stringify(stored))
  const request: BotRequest = {
    id: 'req_kept',
    botId: bot.id,
    title: 'Kept work',
    prompt: 'Work',
    source: { kind: 'main' },
    targetHostId: null,
    targetHostName: 'This computer',
    targetPlatform: 'darwin',
    projectPath: first.project,
    projectName: 'project',
    agentId: 'fake-agent',
    model: null,
    scope: { level: 'read', web: false },
    worktree: false,
    branch: null,
    sessionId: work,
    status: 'delivered',
    summary: null,
    error: null,
    dedupKey: null,
    createdAt: archivedAt,
    updatedAt: archivedAt,
    startedAt: archivedAt,
    endedAt: archivedAt,
    archivedAt,
  }
  await new BotStorage(dir, () => {}).saveRequests([request])

  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    shouldAdvanceTime: true,
  })
  const second = await start(dir)
  const window = second.connect()
  await vi.advanceTimersByTimeAsync(DAY_MS + 5 * 60_000)
  vi.useRealTimers()

  const ids = async () => (await window.request('sessions.list', {})).map(({ id }) => id)
  const requests = async () =>
    (await window.request('bots.list', undefined)).requests.map(({ id }) => id)
  expect(await ids()).toEqual(expect.arrayContaining([work, child]))
  expect(await requests()).toContain('req_kept')
  for (const id of [work, child]) {
    await window.open(id)
    expect(JSON.stringify(window.entries(id))).toContain(`kept text of ${id}`)
  }

  await window.request('sessions.delete', { sessionId: work })
  expect(await ids()).not.toEqual(expect.arrayContaining([work]))
  expect(await ids()).not.toEqual(expect.arrayContaining([child]))
  expect(await requests()).not.toContain('req_kept')
})
