import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { startTestHost, type TestHost } from '../testing/harness'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const prompt = [{ type: 'text' as const, text: 'Fix the login' }]

it('starts one session for a start sent again, as when its answer was lost', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  const start = { agentId: 'fake-agent', projectPath: host.project, prompt } as const
  const sessions = () => window.request('sessions.list', {})

  // Again while the first is still starting, then from a window opened since.
  const [first, again] = await Promise.all([
    window.request('sessions.create', { ...start, requestId: 'm1' }),
    window.request('sessions.create', { ...start, requestId: 'm1' }),
  ])
  expect(again.id).toBe(first.id)
  const late = await host.connect().request('sessions.create', { ...start, requestId: 'm1' })
  expect(late.id).toBe(first.id)
  expect(await sessions()).toHaveLength(1)
  await window.open(first.id)
  await window.untilStatus(first.id, 'ready')
  const { entries } = await window.request('sessions.snapshot', { sessionId: first.id })
  expect(entries.filter((entry) => entry.kind === 'user')).toHaveLength(1)

  // The same words as another message are another start.
  const other = await window.request('sessions.create', { ...start, requestId: 'm2' })
  expect(other.id).not.toBe(first.id)
  expect(await sessions()).toHaveLength(2)
})

it('tries again after a start that failed', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  const projectPath = join(host.project, 'later')
  const start = { agentId: 'fake-agent', projectPath, prompt, requestId: 'm1' } as const
  await expect(window.request('sessions.create', start)).rejects.toThrow()
  await mkdir(projectPath)
  const session = await window.request('sessions.create', start)
  expect(await window.request('sessions.list', {})).toMatchObject([{ id: session.id }])
})
