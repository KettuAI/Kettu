// A device that read the session list from one start of the host asks the next start for what
// changed since: the revisions of two starts must never be compared, or the device keeps a list
// that misses what happened in between.

import { afterEach, describe, expect, it } from 'vitest'
import type { SessionListDelta } from '@shared/agent-host'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

type Window = ReturnType<TestHost['connect']>

async function changes(window: Window, since: number): Promise<SessionListDelta> {
  return (await window.request('sessions.list', { since })) as unknown as SessionListDelta
}

describe('sessions.list since a revision of an earlier start of the host', () => {
  it('answers with the whole list, however many changes the new start has counted', async () => {
    const userDataPath = await tempFolder('kettu-list-restart-')
    const first = await startTestHost({ userDataPath })
    hosts.push(first)
    const before = first.connect()
    const create = { agentId: 'fake-agent' as const, projectPath: first.project }
    const renamed = await before.request('sessions.create', create)
    const archived = await before.request('sessions.create', create)
    const deleted = await before.request('sessions.create', create)
    const known = await changes(before, 0)
    expect(known.full).toBe(true)
    // On one start of the host, nothing more than what changed.
    await before.request('sessions.rename', { sessionId: renamed.id, title: 'Before' })
    const next = await changes(before, known.revision)
    expect(next.full).toBe(false)
    expect(next.changed.map((summary) => summary.id)).toEqual([renamed.id])
    await first.stop()
    hosts.splice(0)

    const second = await startTestHost({ userDataPath })
    hosts.push(second)
    const after = second.connect()
    await after.request('sessions.rename', { sessionId: renamed.id, title: 'After' })
    await after.request('sessions.archive', { sessionId: archived.id })
    await after.request('sessions.delete', { sessionId: deleted.id })
    // The new start counts past the revision the device holds.
    const other = await after.request('sessions.create', create)
    for (let i = 0; i < 60; i++) {
      await after.request('sessions.rename', { sessionId: other.id, title: `Busy ${i}` })
    }

    const answer = await changes(after, next.revision)
    expect(answer.full).toBe(true)
    const byId = new Map(answer.changed.map((summary) => [summary.id, summary]))
    expect(byId.get(renamed.id)?.title).toBe('After')
    expect(byId.get(archived.id)?.archivedAt).not.toBeNull()
    expect(byId.has(deleted.id)).toBe(false)
  })
})
