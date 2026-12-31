// What starts or resumes work on a paired computer and gets no answer: a Bot's work that goes on
// there (#10479), and a task the user delegates there (#10480). Two hosts over the real bridges,
// where only the answer is lost: one session works on it, and what came of it is found.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent, HostMethod, HostParams } from '@shared/agent-host'
import type { BotRemoteAnswer, BotRemoteCall, BotRequest } from '@shared/bots'
import type { HostBridgeAnswer, HostBridgeCall, RemoteDispatchParams } from '@shared/host-dispatch'
import type { FromPort } from '@shared/port-rpc'
import type { HostStatus } from '@shared/remote/hosts'
import { botRemoteSessionUpdateEvent, handleBotRemoteCall } from '../../main/bot-remote-dispatch'
import { handleHostBridgeCall } from '../../main/host-bridge'
import { BotStorage } from '../bots/storage'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 60_000 })

const WAIT = { timeout: 15_000, interval: 30 }
const THERE = 'host-there'
const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

/**
 * What happens to a call: its answer is lost with the link, it never arrives, neither comes back
 * nor fails, or it is refused.
 */
type Fate = 'lost' | 'dropped' | 'hangs' | 'refused'

async function setup(version = '0.1.102') {
  const there = await startTestHost({ fakeAs: ['claude-code'] })
  hosts.push(there)
  const far = there.connect()
  await far.request('projects.add', { path: there.project })

  const open = new Set([THERE])
  const connection = { state: 'online', features: ['session-scope', 'session-authorized-root'] }
  const paired = [
    { id: THERE, name: THERE, platform: process.platform, version, connection },
  ] as unknown as HostStatus[]
  const calls: (BotRemoteCall | HostBridgeCall)[] = []
  const fates: Fate[] = []
  let arrived = 0
  // Nothing that happens there is heard of from the call on whose answer is lost.
  let heard = true

  /** Runs while that computer is asked whether a message had arrived. */
  let whenAsked = async (): Promise<void> => {}
  const callHost = async (_id: string, method: string, params: unknown): Promise<unknown> => {
    const answer = await far.request(method as HostMethod, params as HostParams<HostMethod>)
    if (method === 'sessions.checkSend') await whenAsked()
    return answer
  }
  const through = async <T>(
    call: BotRemoteCall | HostBridgeCall,
    pass: () => Promise<T>,
    failed: (fate: 'lost' | 'refused') => T,
  ): Promise<T> => {
    if (!['create_session', 'send_session', 'dispatch_session'].includes(call.kind)) return pass()
    calls.push(structuredClone(call))
    const fate = fates.shift()
    if (fate === 'refused') return failed('refused')
    if (fate) heard = false
    if (fate !== 'dropped') {
      const answer = await pass()
      arrived++
      if (!fate) return answer
    }
    open.clear()
    return fate === 'hangs' ? new Promise(() => {}) : failed('lost')
  }

  const folder = await tempFolder('kettu-lost-answers-')
  let here!: TestHost
  const startHere = async () => {
    here = await startTestHost({
      userDataPath: folder,
      fakeAs: ['claude-code'],
      hostBridge: (call) =>
        through<HostBridgeAnswer>(
          call,
          () => handleHostBridgeCall({ call, hosts: paired, openHostIds: open, callHost }),
          (fate) =>
            fate === 'lost'
              ? { ok: false, code: 'offline', message: 'Timed out.', remoteCode: 'timeout' }
              : { ok: false, code: 'failed', message: 'No.' },
        ),
      botRemote: (call) =>
        through<BotRemoteAnswer>(
          call,
          () =>
            handleBotRemoteCall({
              call,
              hosts: paired,
              openHostIds: open,
              callHost,
              getAccountContext: async () => ({ hostId: 'host-here', accessToken: null }),
            }),
          (fate) =>
            fate === 'lost'
              ? { ok: false, code: 'timeout', message: 'Timed out.' }
              : { ok: false, code: 'failed', message: 'No.' },
        ),
    })
    hosts.push(here)
    return here.connect()
  }
  let window = await startHere()
  const send = far.send.bind(far)
  far.send = (message: FromPort<HostEvent>) => {
    send(message)
    if (!heard || message.type !== 'event') return
    if (message.event.type !== 'session.summary') return
    const { summary } = message.event
    here.host.hostBridgeEvent({ kind: 'session_update', hostId: THERE, summary })
    here.host.botRemoteEvent(botRemoteSessionUpdateEvent(THERE, summary))
  }

  const sessions = () => far.request('sessions.list', {})
  return {
    there,
    far,
    fates,
    calls,
    folder,
    sessions,
    whenAsked: (run: () => Promise<void>) => {
      whenAsked = run
    },
    project: () => here.project,
    window: () => window,
    arrived: (count: number) => vi.waitFor(() => expect(arrived).toBe(count), WAIT),
    /** The prompts a session there was sent. */
    prompts: async (sessionId: string) => {
      const { entries } = await far.request('sessions.snapshot', { sessionId })
      return entries.filter((item) => item.kind === 'user').length
    },
    /** `turns` turns of the session there ended, which nobody here may hear of. */
    idleThere: (sessionId: string, prompts: number) =>
      vi.waitFor(async () => {
        const { entries } = await far.request('sessions.snapshot', { sessionId })
        expect(entries.filter((item) => item.kind === 'user')).toHaveLength(prompts)
        expect(entries.filter((item) => item.kind === 'turn_end')).toHaveLength(prompts)
        const summary = (await sessions()).find(({ id }) => id === sessionId)!
        expect(summary.status).toBe('ready')
      }, WAIT),
    online: () => {
      open.add(THERE)
      heard = true
      here.host.hostBridgeEvent({ kind: 'host_online', hostId: THERE, hostName: THERE })
      here.host.botRemoteEvent({ kind: 'host_online', hostId: THERE, hostName: THERE })
    },
    /** This computer's Kettu ends and starts again, with the link back when it does. */
    restart: async (between?: () => Promise<void>) => {
      await here.stop()
      hosts.splice(hosts.indexOf(here), 1)
      await between?.()
      open.add(THERE)
      heard = true
      window = await startHere()
    },
  }
}

describe("a Bot's work that goes on on another computer (#10479)", () => {
  /** Work whose session there has had a turn, and which was cut off and waits for the user. */
  async function cutOff(version?: string) {
    const h = await setup(version)
    const bot = await h.window().request('bots.create', {
      name: 'Dev',
      handle: 'dev',
      agentId: 'claude-code',
      grants: [
        { kind: 'computer', hostId: null, level: 'commands' },
        { kind: 'computer', hostId: THERE, level: 'commands' },
      ],
    })
    const { id: sessionId } = await h.far.request('sessions.create', {
      agentId: 'claude-code',
      projectPath: h.there.project,
      prompt: [{ type: 'text', text: 'Start on it' }],
    })
    await h.idleThere(sessionId, 1)
    const at = Date.now()
    const request: BotRequest = {
      id: 'req_cut',
      botId: bot.id,
      title: 'Cut work',
      prompt: 'Start on it',
      source: { kind: 'main' },
      targetHostId: THERE,
      targetHostName: THERE,
      targetPlatform: process.platform as BotRequest['targetPlatform'],
      projectPath: h.there.project,
      projectName: 'project',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      level: 'commands',
      worktree: false,
      branch: null,
      sessionId,
      status: 'waiting_user',
      interruptions: 4,
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      endedAt: null,
      archivedAt: null,
    }
    await h.restart(async () => {
      await new BotStorage(h.folder, () => {}).saveRequests([request])
    })
    const work = async () => {
      const { requests } = await h.window().request('bots.list', undefined)
      return requests.find(({ id }) => id === request.id)!
    }
    return {
      ...h,
      sessionId,
      requestId: request.id,
      work,
      resume: () => h.window().request('bots.retryPending', { requestId: request.id }),
      ids: () => h.calls.map((call) => ('requestId' in call ? call.requestId : undefined)),
      becomes: (status: BotRequest['status']) =>
        vi.waitFor(async () => expect((await work()).status).toBe(status), WAIT),
      /** It is done, by the one session there, which was asked to go on once. */
      doneOnce: async () => {
        await vi.waitFor(async () => expect((await work()).status).toBe('delivered'), WAIT)
        const done = await work()
        expect(done.sessionId).toBe(sessionId)
        expect(done.summary).toBeTruthy()
        expect(done.resume).toBeUndefined()
        expect(await h.sessions()).toHaveLength(1)
        expect(await h.prompts(sessionId)).toBe(2)
      },
    }
  }

  it('finds the turn that ended while the link was down', async () => {
    const h = await cutOff()
    h.fates.push('lost')
    expect((await h.resume()).status).toBe('running')
    await h.idleThere(h.sessionId, 2)
    h.online()
    await h.doneOnce()
    expect(h.calls).toHaveLength(1)
  })

  it.each(['lost', 'hangs'] as const)('and when this computer restarted (%s)', async (fate) => {
    const h = await cutOff()
    h.fates.push(fate)
    h.resume().catch(() => {})
    await h.arrived(1)
    await h.idleThere(h.sessionId, 2)
    await h.restart()
    await h.doneOnce()
  })

  it.each([false, true])(
    'sends one that never arrived again (restarted: %s)',
    async (restarted) => {
      const h = await cutOff()
      h.fates.push('dropped')
      await h.resume()
      if (restarted) await h.restart()
      else h.online()
      await h.doneOnce()
      expect(h.ids()).toEqual([expect.any(String), h.ids()[0]])
    },
  )

  it('is not sent again to work cancelled while that computer is asked for it', async () => {
    const h = await cutOff()
    h.fates.push('dropped')
    await h.resume()
    const asked = new Promise<void>((resolve) => {
      h.whenAsked(async () => {
        await h.window().request('bots.cancelRequest', { requestId: h.requestId })
        resolve()
      })
    })
    h.online()
    await asked
    // What was on its way there would be in the session by the time that computer answers this.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await h.prompts(h.sessionId)).toBe(1)
    expect(h.calls).toHaveLength(1)
    expect((await h.work()).status).toBe('cancelled')
  })

  it('leaves it to the user when that computer cannot tell a repeat', async () => {
    const h = await cutOff('0.1.101')
    h.fates.push('dropped')
    await h.resume()
    h.online()
    await h.becomes('waiting_user')
    const waits = await h.work()
    expect(waits.sessionId).toBe(h.sessionId)
    expect(waits.error).toContain('0.1.102')
    expect(await h.sessions()).toHaveLength(1)
    expect(await h.prompts(h.sessionId)).toBe(1)
    await h.resume()
    await h.doneOnce()
  })

  it('starts anew once its session is gone, or was refused the prompt', async () => {
    const gone = await cutOff()
    await gone.far.request('sessions.delete', { sessionId: gone.sessionId })
    await gone.resume()
    expect(gone.calls.map(({ kind }) => kind)).toEqual(['dispatch_session'])

    const refused = await cutOff()
    refused.fates.push('refused')
    await refused.resume()
    expect(refused.calls.map(({ kind }) => kind)).toEqual(['send_session', 'dispatch_session'])
    expect((await refused.work()).sessionId).not.toBe(refused.sessionId)
  })
})

describe('a task delegated to another computer (#10480)', () => {
  async function delegating() {
    const h = await setup()
    await h.window().request('projects.add', { path: h.project() })
    const origin = await h.window().request('sessions.create', {
      agentId: 'claude-code',
      projectPath: h.project(),
    })
    const cards = async () => {
      const { entries } = await h.window().request('sessions.snapshot', { sessionId: origin.id })
      return entries.filter((entry) => entry.kind === 'remote_delegation')
    }
    return {
      ...h,
      cards,
      delegate: (requestId: string, changed: Partial<RemoteDispatchParams> = {}) =>
        h.window().request('sessions.dispatchRemote', {
          originSessionId: origin.id,
          targetHostId: THERE,
          targetProjectPath: h.there.project,
          targetAgentId: 'claude-code',
          taskText: 'Fix the login bug',
          promptText: 'Fix the login bug',
          requestId,
          ...changed,
        }),
    }
  }

  it.each([false, true])('is started once (restarted: %s)', async (restarted) => {
    const h = await delegating()
    h.fates.push('lost')
    await expect(h.delegate('one')).rejects.toMatchObject({ code: 'timeout' })
    const [made] = await h.sessions()
    await h.idleThere(made!.id, 1)
    expect(await h.cards()).toHaveLength(0)
    if (restarted) await h.restart()
    else h.online()

    const result = await h.delegate('one')
    expect(result.summary.id).toBe(made!.id)
    expect(await h.sessions()).toHaveLength(1)
    expect(await h.prompts(made!.id)).toBe(1)
    // Its card, and what came of it, though that turn was over before.
    await vi.waitFor(async () => {
      expect(await h.cards()).toMatchObject([
        { targetSessionId: made!.id, phase: 'started' },
        { targetSessionId: made!.id, phase: 'report', outcome: 'completed' },
      ])
    }, WAIT)

    const again = await h.delegate('one')
    expect(again.delegationId).toBe(result.delegationId)
    expect(await h.cards()).toHaveLength(2)
    expect(await h.sessions()).toHaveLength(1)
  })

  it('starts another for another id', async () => {
    const h = await delegating()
    await h.delegate('one')
    await h.delegate('two', { taskText: 'Another', promptText: 'Another' })
    expect(await h.sessions()).toHaveLength(2)
  })
})
