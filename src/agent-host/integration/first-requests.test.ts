// What a window asks while the host still starts, here with workflow tasks that are slow to load.

import { afterEach, expect, it, vi } from 'vitest'
import type { HostToMain } from '@shared/host-control'
import type { AgentHost } from '../host'
import { startTestHost, TestPort, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'
import { inThreadWorker } from '../testing/thread-worker'
import type { ThreadWorker, ThreadWorkerFactory } from '../threads/store'

const NO_READER: ThreadWorker = {
  postMessage: () => {},
  onMessage: () => {},
  onExit: () => {},
  terminate: async () => {},
}

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

it('shows the last session before the host has started, and waits with what needs more', async () => {
  const userDataPath = await tempFolder('kettu-first-requests-')
  const before = await startTestHost({ userDataPath })
  const window = before.connect()
  const create = { agentId: 'fake-agent' as const, projectPath: before.project }
  const last = await window.request('sessions.create', create)
  await window.open(last.id)
  await window.request('sessions.prompt', {
    sessionId: last.id,
    content: [{ type: 'text', text: 'hello' }],
  })
  await window.untilEntry(last.id, (entry) => entry.kind === 'turn_end')
  const entries = window.entries(last.id).map(({ id }) => id)
  const empty = await window.request('sessions.create', create)
  await before.stop()

  const tasks = Promise.withResolvers<void>()
  const slow: ThreadWorkerFactory = (data) => {
    // The writer reads as well then, and a read it holds keeps no other from it.
    if (data.reader) return NO_READER
    const worker = inThreadWorker(data)
    return {
      ...worker,
      postMessage: (request) => {
        if (request.op !== 'task') worker.postMessage(request)
        else void tasks.promise.then(() => worker.postMessage(request))
      },
    }
  }
  const sent: HostToMain['type'][] = []
  let host: AgentHost | null = null
  const starting = startTestHost({
    userDataPath,
    isDesktopApp: true,
    threadWorker: slow,
    onCreated: (created) => (host = created),
    onSent: ({ type }) => sent.push(type),
  })
  await vi.waitFor(() => expect(sent).toContain('host:early'), { timeout: 8_000 })

  const early = new TestPort()
  host!.connect(early)
  expect((await early.request('projects.list', undefined)).map(({ path }) => path)).toEqual([
    last.projectPath,
  ])
  const listed = await early.request('sessions.list', { excludeArchived: true })
  expect(listed.map(({ id }) => id).sort()).toEqual([last.id, empty.id].sort())
  const shown = await early.request('sessions.open', { sessionId: last.id })
  expect(shown.entries.map(({ id }) => id)).toEqual(entries)

  // One with nothing stored loads from its agent, for which the whole host is there first.
  let opened = false
  const opening = early.request('sessions.open', { sessionId: empty.id }).then(() => {
    opened = true
  })
  await early.request('sessions.archivedStats', undefined)
  expect(opened).toBe(false)
  expect(sent).not.toContain('host:ready')

  tasks.resolve()
  hosts.push(await starting)
  await opening
  expect(sent).toContain('host:ready')
})
