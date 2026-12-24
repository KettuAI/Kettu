// A workflow step on a paired computer whose start got no answer (#10431): it is sent again with
// the same request id, so that computer works on it in one session and the task goes on from there.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, HostMethod, HostParams } from '@shared/agent-host'
import type { HostBridgeAnswer, HostBridgeCall, RemoteSessionInspect } from '@shared/host-dispatch'
import type { FromPort } from '@shared/port-rpc'
import type { HostStatus } from '@shared/remote/hosts'
import { handleHostBridgeCall } from '../../main/host-bridge'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const WAIT = { timeout: 10_000, interval: 30 }
const THERE = 'host-there'
const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

const flow = (project: string) => `format: 1
name: Build there
steps:
  - id: build
    name: Build
    prompt: Build it.
    host: ${THERE}
    project: ${JSON.stringify(project)}
    outcomes:
      - name: Built
        to: check
  - id: check
    name: Check
    by: you
    prompt: Is it good?
    outcomes:
      - name: Good
        end: done
      - name: Again
        to: build
`

type Launch = Extract<HostBridgeCall, { kind: 'create_session' | 'send_session' }>
/** What happens to a launch: its answer is lost with the link, never comes, or is a refusal. */
type Fate = 'lost' | 'hangs' | 'refused' | 'unreached'

async function setup() {
  const there = await startTestHost({ fakeAs: ['claude-code'] })
  hosts.push(there)
  const far = there.connect()
  await far.request('projects.add', { path: there.project })

  const open = new Set([THERE])
  const paired = [
    { id: THERE, name: THERE, platform: process.platform, connection: { state: 'connected' } },
  ] as unknown as HostStatus[]
  const launches: Launch[] = []
  const fates: Fate[] = []
  let arrived = 0
  let inspected = 0
  // The fake agent writes no report of its own.
  let report: object = { outcome: 'Built', note: 'Did it.' }

  const callHost = async (_id: string, method: string, params: unknown): Promise<unknown> => {
    const result = await far.request(method as HostMethod, params as HostParams<HostMethod>)
    if (method !== 'sessions.toolInspect') return result
    inspected++
    const lastReply = '```kettu-step-report\n' + JSON.stringify(report) + '\n```'
    return { ...(result as RemoteSessionInspect), lastReply }
  }
  const bridge = async (call: HostBridgeCall): Promise<HostBridgeAnswer> => {
    const pass = () => handleHostBridgeCall({ call, hosts: paired, openHostIds: open, callHost })
    if (call.kind !== 'create_session' && call.kind !== 'send_session') return pass()
    launches.push(structuredClone(call))
    const fate = fates.shift()
    if (fate === 'refused') return { ok: false, code: 'failed', message: 'No.' }
    if (fate === 'unreached') {
      open.clear()
      return pass()
    }
    const answer = await pass()
    arrived++
    if (!fate) return answer
    open.clear()
    if (fate === 'hangs') return new Promise(() => {})
    return { ok: false, code: 'offline', message: 'Timed out.', remoteCode: 'timeout' }
  }

  const folder = await tempFolder('kettu-launch-here-')
  let here!: TestHost
  const startHere = async () => {
    here = await startTestHost({
      userDataPath: folder,
      fakeAs: ['claude-code'],
      hostBridge: bridge,
    })
    hosts.push(here)
    return here.connect()
  }
  let window = await startHere()
  const send = far.send.bind(far)
  far.send = (message: FromPort<HostEvent>) => {
    send(message)
    if (!open.has(THERE) || message.type !== 'event') return
    if (message.event.type !== 'session.summary') return
    const { summary } = message.event
    here.host.hostBridgeEvent({ kind: 'session_update', hostId: THERE, summary })
  }

  await window.request('projects.add', { path: here.project })
  const text = flow(there.project)
  const { entry } = await window.request('workflows.save', { text, approve: true })
  const start = async () => {
    const task = await window.request('tasks.start', {
      projectPath: here.project,
      workflowId: entry.id,
      text: 'Fix the login bug',
      agentId: 'claude-code',
      options: {},
      worktree: false,
    })
    return task.id
  }
  const view = (taskId: string) => window.request('tasks.get', { taskId })
  return {
    fates,
    launches,
    start,
    view,
    request: () => window,
    there: far,
    reports: (next: object) => {
      report = next
    },
    inspected: () => inspected,
    arrived: (count: number) => vi.waitFor(() => expect(arrived).toBe(count), WAIT),
    sessions: () => far.request('sessions.list', {}),
    /** The prompts the one session there was sent. */
    prompts: async () => {
      const [session] = await far.request('sessions.list', {})
      const { entries } = await far.request('sessions.snapshot', { sessionId: session!.id })
      return entries.filter((item) => item.kind === 'user').map((item) => JSON.stringify(item))
    },
    /** The turn there ends while nobody here hears of it. */
    idleThere: () =>
      vi.waitFor(async () => {
        const all = await far.request('sessions.list', {})
        expect(all.length).toBeGreaterThan(0)
        for (const session of all) {
          expect(session.status).toBe('ready')
          expect(session.lastTurn).toBeTruthy()
        }
      }, WAIT),
    waits: (taskId: string) =>
      vi.waitFor(async () => {
        expect(JSON.stringify(await view(taskId))).toContain('host_offline')
      }, WAIT),
    online: () => {
      open.add(THERE)
      here.host.hostBridgeEvent({ kind: 'host_online', hostId: THERE, hostName: THERE })
    },
    /** This computer's Kettu ends and starts again, with the link back when it does. */
    restart: async () => {
      await here.stop()
      hosts.splice(hosts.indexOf(here), 1)
      open.add(THERE)
      window = await startHere()
    },
    /** The task came to the person's step for the `n`th time. */
    asks: (taskId: string, n = 1) =>
      vi.waitFor(async () => {
        const rounds = (await view(taskId)).rounds.filter((round) => round.stepId === 'check')
        expect(rounds).toHaveLength(n)
        expect(rounds.at(-1)!.state).toBe('person')
        return rounds.at(-1)!.id
      }, WAIT),
  }
}

describe('a step on a paired computer whose start got no answer (#10431)', () => {
  it('goes on with the session made there once the link is back', async () => {
    const h = await setup()
    h.fates.push('lost')
    const task = await h.start()
    await h.waits(task)
    await h.idleThere()
    h.online()
    await h.asks(task)
    expect(await h.sessions()).toHaveLength(1)
    expect(await h.prompts()).toHaveLength(1)
    expect(h.launches.map(({ requestId }) => requestId)).toEqual(
      Array(2).fill(expect.any(String) as string),
    )
    expect(h.launches[1]!.requestId).toBe(h.launches[0]!.requestId)
  })

  it.each(['lost', 'hangs'] as const)(
    'goes on with it after this computer restarted meanwhile (%s)',
    async (fate) => {
      const h = await setup()
      h.fates.push(fate)
      const task = await h.start()
      await h.arrived(1)
      if (fate === 'lost') await h.waits(task)
      await h.idleThere()
      await h.restart()
      await h.asks(task)
      expect(await h.sessions()).toHaveLength(1)
      expect(await h.prompts()).toHaveLength(1)
    },
  )

  it.each([false, true])('sends another round once (restarted: %s)', async (restarted) => {
    const h = await setup()
    const task = await h.start()
    const roundId = await h.asks(task)
    h.fates.push('lost')
    await h.request().request('tasks.answer', { taskId: task, roundId, outcome: 'Again' })
    await h.waits(task)
    await h.idleThere()
    if (restarted) await h.restart()
    else h.online()
    await h.asks(task, 2)
    expect(h.launches.map(({ kind }) => kind)).toEqual([
      'create_session',
      'send_session',
      'send_session',
    ])
    expect(h.launches[2]!.requestId).toBe(h.launches[1]!.requestId)
    expect(h.launches[1]!.requestId).not.toBe(h.launches[0]!.requestId)
    expect(await h.sessions()).toHaveLength(1)
    expect(await h.prompts()).toHaveLength(2)
  })

  it('sends a note written meanwhile to the session made there', async () => {
    const h = await setup()
    h.fates.push('lost')
    const taskId = await h.start()
    await h.waits(taskId)
    await h.idleThere()
    await h.request().request('tasks.retry', { taskId, stepId: 'build', note: 'Use the new API' })
    h.online()
    await h.asks(taskId)
    expect(await h.sessions()).toHaveLength(1)
    const prompts = await h.prompts()
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).not.toContain('Use the new API')
    expect(prompts[1]).toContain('Use the new API')
  })

  it('starts anew after a refusal, and when that computer was never reached', async () => {
    const h = await setup()
    h.fates.push('unreached', 'refused')
    const taskId = await h.start()
    await h.waits(taskId)
    h.online()
    await vi.waitFor(async () => {
      expect((await h.view(taskId)).rounds.at(-1)!.state).toBe('stuck')
    }, WAIT)
    await h.request().request('tasks.retry', { taskId, stepId: 'build' })
    await h.asks(taskId)
    expect(new Set(h.launches.map(({ requestId }) => requestId)).size).toBe(3)
    expect(await h.sessions()).toHaveLength(1)
  })
})

describe('a step on a paired computer that waits for the user (#9780)', () => {
  it('waits through a restart here, and goes on with the answer given there', async () => {
    const h = await setup()
    h.reports({ waiting_for_user: 'May I publish 1.2?' })
    const taskId = await h.start()
    const waits = () =>
      vi.waitFor(async () => {
        expect((await h.view(taskId)).needs).toEqual([
          expect.objectContaining({ kind: 'asking', question: 'May I publish 1.2?' }),
        ])
      }, WAIT)
    await waits()
    await h.restart()
    await waits()
    expect(await h.prompts()).toHaveLength(1)
    h.reports({ outcome: 'Built', note: 'Did it.' })
    const [session] = await h.sessions()
    await h.there.request('sessions.prompt', {
      sessionId: session!.id,
      content: [{ type: 'text', text: 'Yes, publish it.' }],
    })
    await h.asks(taskId)
    expect(await h.prompts()).toHaveLength(2)
  })

  it('does not take a note on the task for the answer (#10625)', async () => {
    const h = await setup()
    h.reports({ waiting_for_user: 'May I publish 1.2?' })
    const taskId = await h.start()
    const question = async () => (await h.view(taskId)).rounds[0]!.question
    await vi.waitFor(async () => expect(await question()).toBe('May I publish 1.2?'), WAIT)
    h.reports({ outcome: 'Built', note: 'Did it.' })
    const heard = h.inspected()
    await h.request().request('tasks.note', { taskId, text: 'Mind the changelog' })
    await vi.waitFor(async () => expect(await h.prompts()).toHaveLength(2), WAIT)
    await h.idleThere()
    await vi.waitFor(() => expect(h.inspected()).toBeGreaterThan(heard), WAIT)
    const [session] = await h.sessions()
    expect(session!.userTurnAt ?? 0).toBeLessThan(session!.lastTurn!.endedAt)
    expect(await question()).toBe('May I publish 1.2?')
    await h.there.request('sessions.prompt', {
      sessionId: session!.id,
      content: [{ type: 'text', text: 'Yes, publish it.' }],
    })
    await h.asks(taskId)
    expect(await question()).toBeUndefined()
  })
})
