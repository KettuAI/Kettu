// A request to another computer whose answer was lost and that is sent again, also to a host that
// restarted in between (#10368): it runs once and is answered as the first was.

import { afterEach, expect, it, vi } from 'vitest'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

async function start(userDataPath: string) {
  const host = await startTestHost({
    userDataPath,
    fakeAs: ['claude-code'],
    // The modes a Bot's levels name.
    agentEnv: { FAKE_AGENT_EXTRA_MODES: 'default,acceptEdits,bypassPermissions' },
  })
  hosts.push(host)
  return { host, window: host.connect() }
}

const WORKFLOW = `format: 1
name: Fix a bug
steps:
  - id: fix
    name: Fix
    prompt: Fix it.
    outcomes:
      - name: Fixed
        end: done
`

const ORIGIN = { sessionId: 'origin', title: 'Origin', hostId: 'other', hostName: 'Other' }
const BOT = {
  id: 'bot-other',
  name: 'Ops',
  avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
  level: 'commands' as const,
}

interface Place {
  project: string
  sessionId: string
  botId: string
  workflowId: string
}

async function place({ host, window }: Awaited<ReturnType<typeof start>>): Promise<Place> {
  await window.request('projects.add', { path: host.project })
  const { id: sessionId } = await window.request('sessions.create', {
    agentId: 'claude-code',
    projectPath: host.project,
  })
  await window.open(sessionId)
  await window.untilStatus(sessionId, 'ready')
  const bot = await window.request('bots.create', {
    name: 'Dev',
    handle: 'dev',
    agentId: 'claude-code',
  })
  const { entry } = await window.request('workflows.save', { text: WORKFLOW, approve: true })
  return { project: host.project, sessionId, botId: bot.id, workflowId: entry.id }
}

/** How often `text` stands as a message in the session, sent or waiting. */
async function said(window: TestPort, sessionId: string, text: string): Promise<number> {
  const { entries, session } = await window.request('sessions.open', { sessionId })
  const users = entries.filter((entry) => entry.kind === 'user')
  // One that a restart cut off stands in both, under one id.
  const saying = [...users, ...session.queue].filter((item) => JSON.stringify(item).includes(text))
  return new Set(saying.map(({ id }) => id)).size
}

interface Path {
  send(window: TestPort, at: Place, requestId: string): Promise<unknown>
  /** What stays the same in a repeat's answer. */
  answer(result: unknown): unknown
  ran(window: TestPort, at: Place): Promise<number>
}

const same = (result: unknown): unknown => result
const idOf = (result: unknown): unknown => (result as { id: string }).id

const PATHS: Record<string, Path> = {
  'bots.handoff': {
    send: (window, { botId, sessionId }, requestId) =>
      window.request('bots.handoff', { botId, sessionId, text: 'Hand this on', requestId }),
    answer: same,
    ran: async (window, { sessionId }) =>
      (await window.request('sessions.open', { sessionId })).entries.filter(
        (entry) => entry.kind === 'bot_handoff',
      ).length,
  },
  'sessions.sideAsk': {
    send: (window, { sessionId }, requestId) =>
      window.request('sessions.sideAsk', { sessionId, question: 'Why so?', requestId }),
    answer: same,
    ran: async (window, { sessionId }) => {
      const { sideChat } = (await window.request('sessions.open', { sessionId })).session
      return (sideChat?.entries.length ?? 0) + (sideChat?.queue?.length ?? 0)
    },
  },
  'tasks.start': {
    send: (window, { project, workflowId }, requestId) =>
      window.request('tasks.start', {
        projectPath: project,
        workflowId,
        text: 'Fix the login bug',
        agentId: 'claude-code',
        options: {},
        worktree: false,
        requestId,
      }),
    answer: idOf,
    ran: async (window) => (await window.request('tasks.list', undefined)).length,
  },
  'sessions.create': {
    send: (window, { project }, requestId) =>
      window.request('sessions.create', {
        agentId: 'claude-code',
        projectPath: project,
        prompt: [{ type: 'text', text: 'Begin here' }],
        requestId,
      }),
    answer: idOf,
    ran: async (window, { sessionId, project }) =>
      (await window.request('sessions.list', { projectPath: project })).filter(
        ({ id, origin }) => id !== sessionId && origin === 'user',
      ).length,
  },
  'sessions.toolSend': {
    send: (window, { sessionId }, requestId) =>
      window.request('sessions.toolSend', {
        sessionId,
        text: 'From a session',
        from: ORIGIN,
        requestId,
      }),
    answer: same,
    ran: (window, { sessionId }) => said(window, sessionId, 'From a session'),
  },
  'sessions.botSend': {
    send: (window, { sessionId }, requestId) =>
      window.request('sessions.botSend', {
        sessionId,
        text: 'From a Bot',
        from: { ...ORIGIN, bot: BOT },
        requestId,
      }),
    answer: same,
    ran: (window, { sessionId }) => said(window, sessionId, 'From a Bot'),
  },
}

it.each(Object.entries(PATHS))('runs %s once however often it is sent', async (_name, path) => {
  const folder = await tempFolder('kettu-retried-')
  const first = await start(folder)
  const at = await place(first)
  const answer = path.answer(await path.send(first.window, at, 'r1'))
  expect(await path.ran(first.window, at)).toBe(1)
  expect(path.answer(await path.send(first.window, at, 'r1'))).toEqual(answer)
  expect(await path.ran(first.window, at)).toBe(1)
  await first.host.stop()

  const second = await start(folder)
  expect(path.answer(await path.send(second.window, at, 'r1'))).toEqual(answer)
  expect(await path.ran(second.window, at)).toBe(1)
  // The same words sent on purpose are another one.
  await path.send(second.window, at, 'r2')
  await vi.waitFor(async () => expect(await path.ran(second.window, at)).toBe(2), 10_000)
})

it('starts a session or a task anew when the one it made was deleted', async () => {
  const host = await start(await tempFolder('kettu-retried-'))
  const at = await place(host)
  const { window } = host
  const session = await PATHS['sessions.create']!.send(window, at, 'r1')
  await window.request('sessions.delete', { sessionId: idOf(session) as string })
  expect(idOf(await PATHS['sessions.create']!.send(window, at, 'r1'))).not.toBe(idOf(session))
  const task = await PATHS['tasks.start']!.send(window, at, 'r1')
  await window.request('tasks.cancel', { taskId: idOf(task) as string })
  await window.request('tasks.delete', { taskId: idOf(task) as string })
  expect(idOf(await PATHS['tasks.start']!.send(window, at, 'r1'))).not.toBe(idOf(task))
})
