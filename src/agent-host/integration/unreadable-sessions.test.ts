// A session that did not read costs nothing else (#9639): a real host on one data folder, whose
// session list is damaged between two starts.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionsFile } from '../storage'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function start(userDataPath: string): Promise<TestHost> {
  const host = await startTestHost({ userDataPath })
  hosts.push(host)
  return host
}

/** A data folder with two sessions that were written in, each with an open inbox item. */
async function twoSessions() {
  const dir = await tempFolder('kettu-unreadable-sessions-')
  const host = await start(dir)
  const window = host.connect()
  const ids: string[] = []
  for (const text of ['first', 'second']) {
    const { id } = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    await window.open(id)
    await window.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text }] })
    await window.untilEntry(id, (entry) => entry.kind === 'agent')
    await window.untilStatus(id, 'ready')
    host.host.agentInbox.add({
      kind: 'report',
      sessionId: id,
      projectPath: host.project,
      agentId: 'fake-agent',
      title: `Look at ${text}`,
      taskTitle: text,
    })
    ids.push(id)
  }
  await host.stop()
  const [damaged, whole] = ids as [string, string]
  return { dir, damaged, whole, file: path.join(dir, 'state', 'sessions.json') }
}

async function facts(host: TestHost) {
  const window = host.connect()
  const { items } = await window.request('agentInbox.list', { status: 'open' })
  return {
    window,
    listed: (await window.request('sessions.list', {})).map(({ id }) => id),
    inbox: items.map(({ sessionId }) => sessionId).sort(),
  }
}

it('keeps the other sessions, and the inbox item and thread of the damaged one', async () => {
  const { dir, damaged, whole, file } = await twoSessions()
  const original = await readFile(file, 'utf8')
  const list = JSON.parse(original) as SessionsFile
  const broken = {
    ...list,
    sessions: list.sessions.map((s) => (s.id === damaged ? { ...s, title: 5 } : s)),
  }
  await writeFile(file, JSON.stringify(broken))
  // One the damaged session may still name.
  const prefix = path.join(dir, 'state', 'prompt-prefixes', `${'b'.repeat(64)}.json`)
  await mkdir(path.dirname(prefix), { recursive: true })
  await writeFile(prefix, '{}')

  const { window, listed, inbox } = await facts(await start(dir))
  expect(listed).toEqual([whole])
  expect(inbox).toEqual([damaged, whole].sort())
  const notices = await window.request('sessions.unreadable', {})
  expect(notices).toMatchObject([{ kind: 'sessions', entries: 1 }])
  expect(await readFile(notices[0]!.copy, 'utf8')).toBe(JSON.stringify(broken))
  const seen = notices.map(({ id }) => id)
  expect(await window.request('sessions.unreadable', { seen })).toEqual([])
  await hosts.pop()!.stop()

  const later = await facts(await start(dir))
  expect(later.inbox).toEqual([damaged, whole].sort())
  expect(await later.window.request('sessions.unreadable', {})).toEqual([])
  expect(await readFile(prefix, 'utf8')).toBe('{}')
  await hosts.pop()!.stop()

  // With the session back in the list, what was said in it is there.
  await writeFile(file, original)
  const back = await facts(await start(dir))
  expect(back.listed.sort()).toEqual([damaged, whole].sort())
  await back.window.open(damaged)
  expect(JSON.stringify(back.window.entries(damaged))).toContain('first')
})

it('keeps the inbox items and threads when the list is not JSON', async () => {
  const { dir, damaged, whole, file } = await twoSessions()
  const original = await readFile(file, 'utf8')
  await writeFile(file, original.slice(0, 40))
  for (let run = 0; run < 2; run++) {
    const { window, listed, inbox } = await facts(await start(dir))
    expect(listed).toEqual([])
    expect(inbox).toEqual([damaged, whole].sort())
    expect(await window.request('sessions.unreadable', {})).toMatchObject([
      { kind: 'sessions', entries: null },
    ])
    // Writes the list, which reads well at the next start.
    await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: hosts[0]!.project,
    })
    await hosts.pop()!.stop()
    if (run === 0) await writeFile(file, JSON.stringify({ version: 1, sessions: [] }))
  }
  await writeFile(file, original)
  const { window } = await facts(await start(dir))
  await window.open(whole)
  expect(JSON.stringify(window.entries(whole))).toContain('second')
})
