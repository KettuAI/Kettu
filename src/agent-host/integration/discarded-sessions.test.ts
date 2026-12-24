// A session New session opened and never sent leaves every client, not just the window it was for.

import { afterEach, expect, it, vi } from 'vitest'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/** The sessions a client was told of as listed ones, which a prepared session never is. */
const listed = (port: TestPort): string[] =>
  port.events.flatMap((event) =>
    event.type === 'session.summary' && !event.summary.prepared ? [event.summary.id] : [],
  )

const removed = (port: TestPort): string[] =>
  port.events.flatMap((event) => (event.type === 'session.removed' ? [event.sessionId] : []))

it('tells every client when unsent sessions are discarded, ten in a row', async () => {
  const host = await startTestHost({ sessionTimings: { flushMs: 0 } })
  hosts.push(host)
  const window = host.connect()
  const other = host.connect()
  const ids: string[] = []
  for (let i = 0; i < 10; i++) {
    const { id } = await window.request('sessions.prepare', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    ids.push(id)
    // Every other time the next one opens before the last is gone, as on a quick switch.
    const gone = window.request('sessions.discard', { sessionId: id })
    if (i % 2 === 0) await gone
  }
  await vi.waitFor(() => {
    expect(removed(window)).toEqual(expect.arrayContaining(ids))
    expect(removed(other)).toEqual(expect.arrayContaining(ids))
  })
  expect(listed(window)).toEqual([])
  expect(listed(other)).toEqual([])
  expect(await other.request('sessions.list', undefined)).toEqual([])
})
