// What a broken model stream leaves in a Codex session (#6090): Codex drops the item it was writing
// and writes it anew, so the half of it leaves the thread, the stored one too, and nothing else does.
// The order of the first two cases is what Codex 0.179.0 sent against a model server that hung up.

import { rm } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { FakeAppServer, turn } from '../testing/fake-app-server'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

type Step = (at: { threadId: string; turnId: string }) => [method: string, params: object]

const starts =
  (type: string, id: string, fields: object = { text: '' }): Step =>
  (at) => ['item/started', { ...at, item: { type, id, ...fields } }]
const ends =
  (type: string, id: string, fields: object): Step =>
  (at) => ['item/completed', { ...at, item: { type, id, ...fields } }]
const writes =
  (itemId: string, delta: string): Step =>
  (at) => ['item/agentMessage/delta', { ...at, itemId, delta }]
const thinks =
  (itemId: string, delta: string): Step =>
  (at) => ['item/reasoning/summaryTextDelta', { ...at, itemId, summaryIndex: 0, delta }]
const plans =
  (itemId: string, delta: string): Step =>
  (at) => ['item/plan/delta', { ...at, itemId, delta }]
const reconnects =
  (message = 'Reconnecting... 1/3'): Step =>
  (at) => [
    'error',
    { ...at, willRetry: true, error: { message, codexErrorInfo: null, additionalDetails: null } },
  ]

const half = (id: string): Step[] => [
  starts('agentMessage', id),
  writes(id, 'The answer '),
  writes(id, 'is half'),
]
const whole = (id: string): Step[] => [
  starts('agentMessage', id),
  writes(id, 'The answer '),
  writes(id, 'is whole.'),
  ends('agentMessage', id, { text: 'The answer is whole.' }),
]
const command = {
  command: 'ls',
  cwd: '/project',
  commandActions: [],
  aggregatedOutput: null,
  exitCode: null,
}
const ran = { ...command, status: 'completed', aggregatedOutput: 'a', exitCode: 0 }
const thought = { summary: [], content: [] }

const CASES: Record<string, { steps: Step[]; fails?: true; left: string[] }> = {
  'a stream Codex says it lost': {
    steps: [...half('m1'), reconnects(), ...whole('m2')],
    left: ['agent: The answer is whole.'],
  },
  'a WebSocket whose first loss Codex keeps to itself': {
    steps: [...half('m1'), ...whole('m2')],
    left: ['agent: The answer is whole.'],
  },
  'a stream lost again and again': {
    steps: [
      ...half('m1'),
      reconnects(),
      ...half('m2'),
      reconnects('Reconnecting... 2/3'),
      reconnects('Reconnecting... waiting for network'),
      ...whole('m3'),
    ],
    left: ['agent: The answer is whole.'],
  },
  'a stream that never comes back': {
    steps: [...half('m1'), reconnects()],
    fails: true,
    left: ['agent: The answer is half'],
  },
  'a stream lost after work that is done': {
    steps: [
      ...whole('m1'),
      starts('commandExecution', 'c1', { ...command, status: 'inProgress' }),
      ends('commandExecution', 'c1', ran),
      starts('reasoning', 'r1', thought),
      thinks('r1', 'Half a thou'),
      reconnects(),
      starts('reasoning', 'r2', thought),
      thinks('r2', 'A thought'),
      ends('reasoning', 'r2', { summary: ['A thought'], content: [] }),
      ...whole('m2'),
    ],
    left: [
      'agent: The answer is whole.',
      'tool: completed',
      'thought: A thought',
      'agent: The answer is whole.',
    ],
  },
  'a lost stream the model goes on from with a tool': {
    steps: [
      ...half('m1'),
      starts('commandExecution', 'c1', { ...command, status: 'inProgress' }),
      ends('commandExecution', 'c1', ran),
      ...whole('m2'),
    ],
    left: ['tool: completed', 'agent: The answer is whole.'],
  },
  'a plan that starts over under its id': {
    steps: [
      starts('plan', 'p1'),
      plans('p1', '# Half'),
      starts('plan', 'p1'),
      plans('p1', '# Whole'),
      ends('plan', 'p1', { text: '# Whole' }),
    ],
    left: ['tool: completed # Whole'],
  },
  // Nothing is lost in these: what is open side by side stays.
  'a tool that starts beside the message': {
    steps: [
      starts('agentMessage', 'm1'),
      writes('m1', 'The answer '),
      starts('commandExecution', 'c1', { ...command, status: 'inProgress' }),
      writes('m1', 'is whole.'),
      ends('commandExecution', 'c1', ran),
      ends('agentMessage', 'm1', { text: 'The answer is whole.' }),
    ],
    left: ['agent: The answer is whole.', 'tool: completed'],
  },
  'a plan inside the message': {
    steps: [
      starts('agentMessage', 'm1'),
      writes('m1', 'Here it is.'),
      starts('plan', 'p1'),
      plans('p1', '# Whole'),
      ends('plan', 'p1', { text: '# Whole' }),
      ends('agentMessage', 'm1', { text: 'Here it is.' }),
    ],
    left: ['agent: Here it is.', 'tool: completed # Whole'],
  },
  'messages a provider writes over each other': {
    steps: [
      starts('agentMessage', 'm1'),
      writes('m1', 'One'),
      starts('agentMessage', 'm2'),
      ends('agentMessage', 'm1', { text: 'One.' }),
      starts('agentMessage', 'm2'),
      ends('agentMessage', 'm2', { text: 'Two.' }),
    ],
    left: ['agent: One.', 'agent: Two.'],
  },
}

const hosts: TestHost[] = []
let dir: string | null = null

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  dir = null
})

async function start(server: FakeAppServer): Promise<{ host: TestHost; window: TestPort }> {
  dir ??= await tempFolder('kettu-lost-stream-')
  const host = await startTestHost({
    userDataPath: dir,
    fakeAppServer: server,
    sessionTimings: { checkpointMs: 10 },
  })
  hosts.push(host)
  return { host, window: host.connect() }
}

/** What the agent wrote and did, and what the user said meanwhile. */
function shown(entries: readonly ThreadEntry[]): string[] {
  return entries.flatMap((entry) => {
    if (entry.kind === 'agent' || entry.kind === 'thought') {
      expect(entry.streaming).toBe(false)
      return [`${entry.kind}: ${entry.markdown}`]
    }
    if (entry.kind === 'tool') {
      const [content] = entry.toolKind === 'switch_mode' ? entry.content : []
      return [`tool: ${entry.status}${content?.type === 'markdown' ? ` ${content.markdown}` : ''}`]
    }
    if (entry.kind === 'user' && entry.steered) return ['steered']
    return []
  })
}

function appServer() {
  const server = new FakeAppServer()
  const turns: { threadId: string; turnId: string }[] = []
  server.on('turn/start', (params, self) => {
    const turnId = self.nextTurnId()
    // The hidden session that writes the title asks too.
    const [first] = params.input as { text?: string }[]
    if (first?.text === 'go') turns.push({ threadId: params.threadId as string, turnId })
    return { turn: turn(turnId) }
  })
  return { server, turns }
}

async function ask(window: TestPort, projectPath: string, turns: readonly object[]) {
  const { id } = await window.request('sessions.create', { agentId: 'codex', projectPath })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const before = turns.length
  await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'go' }],
  })
  await vi.waitFor(() => expect(turns.length).toBe(before + 1))
  return id
}

it('keeps only what Codex keeps, in the thread and after a restart', async () => {
  const { server, turns } = appServer()
  const { host, window } = await start(server)
  const ids = new Map<string, string>()
  for (const [name, { steps, fails, left }] of Object.entries(CASES)) {
    const id = await ask(window, host.project, turns)
    ids.set(name, id)
    const at = turns.at(-1)!
    server.notify('turn/started', { threadId: at.threadId, turn: turn(at.turnId) })
    for (const step of steps) server.notify(...step(at))
    server.notify('turn/completed', {
      threadId: at.threadId,
      turn: fails
        ? turn(at.turnId, 'failed', {
            message: 'stream disconnected before completion',
            codexErrorInfo: null,
            additionalDetails: null,
          })
        : turn(at.turnId, 'completed'),
    })
    await window.untilStatus(id, 'ready')
    expect.soft(shown(window.entries(id)), name).toEqual(left)
  }
  await host.stop()
  hosts.splice(0)

  const { window: reopened } = await start(appServer().server)
  for (const [name, id] of ids) {
    expect(shown((await reopened.open(id)).entries), name).toEqual(CASES[name]!.left)
  }
})

it('keeps the half in sight while Codex reconnects, and a message sent meanwhile for good', async () => {
  const { server, turns } = appServer()
  const { host, window } = await start(server)
  const id = await ask(window, host.project, turns)
  const at = turns.at(-1)!
  const play = (steps: Step[]) => steps.forEach((step) => server.notify(...step(at)))
  server.notify('turn/started', { threadId: at.threadId, turn: turn(at.turnId) })
  play([...half('m1'), reconnects()])
  await window.until(() => window.thread(id).session.modelWait?.attempt === 1)
  expect(window.entries(id)).toContainEqual(
    expect.objectContaining({ kind: 'agent', markdown: 'The answer is half', streaming: true }),
  )

  const queued = await window.request('sessions.queue', {
    sessionId: id,
    content: [{ type: 'text', text: 'and this' }],
  })
  await window.request('sessions.steer', { sessionId: id, itemId: queued.itemId! })
  await window.untilEntry(id, (entry) => entry.kind === 'user' && entry.steered === true)
  play(whole('m2'))
  server.notify('turn/completed', { threadId: at.threadId, turn: turn(at.turnId, 'completed') })
  await window.untilStatus(id, 'ready')
  expect(shown(window.entries(id))).toEqual(['steered', 'agent: The answer is whole.'])
})
