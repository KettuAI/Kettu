// What Kettu and OpenCode's server say to each other: sessions, turns, the requests that wait for
// the user, and what a dropped event stream leaves to catch up on. The server here is scripted,
// and sends the events OpenCode 2.3.2 sent for the same work.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import {
  AgentRequestError,
  RewindPointMissingError,
  type McpServer,
  type PermissionAnswer,
} from '../connection'
import type { HostedContext } from '../driver'
import {
  OpenCodeConnection,
  formElicitation,
  mcpConfig,
  mentionedSkillIds,
  parseCommand,
  promptInput,
  questionAnswer,
} from './connection'
import { OpenCodeFolders } from './folders'
import type { FormInfo, MessageInfo, ServerEvent } from './protocol'
import { ServerError, type RunningServer, type ServerApi } from './server'
import { CWD, FakeServer, MODEL, TestThread, recorded, rootOf, storedMessages } from './testing'

const SES = 'ses_1'

/** A recorded stream as the session `sessionId` and its subagents would send it. */
function as(events: readonly ServerEvent[], sessionId: string): ServerEvent[] {
  const root = rootOf(events)
  return JSON.parse(JSON.stringify(events).replaceAll(root, sessionId)) as ServerEvent[]
}

interface Setup {
  server: FakeServer
  connection: OpenCodeConnection
  traffic: unknown[]
  log: string[]
}

const open: OpenCodeConnection[] = []

async function connect(
  server = new FakeServer(),
  options: { platform?: Platform; offerRetryMs?: number; handoffMs?: number } = {},
): Promise<Setup> {
  const traffic: unknown[] = []
  const log: string[] = []
  const context = {
    def: { id: 'opencode', name: 'OpenCode' },
    ...(options.platform ? { platform: options.platform } : {}),
    hooks: {
      traffic: (_direction: string, message: unknown) => traffic.push(message),
      account: () => {},
      ignored: () => {},
      log: (_level: string, message: string) => log.push(message),
    },
  } as unknown as HostedContext
  const running: RunningServer = {
    api: server.api,
    version: '2.3.2',
    exited: new Promise(() => {}),
    stop: () => {},
  }
  const connection = new OpenCodeConnection(context, async () => running, {
    ...(options.offerRetryMs !== undefined ? { offerRetryMs: options.offerRetryMs } : {}),
    ...(options.handoffMs !== undefined ? { handoffMs: options.handoffMs } : {}),
  })
  open.push(connection)
  await connection.initialize('0.0.0')
  return { server, connection, traffic, log }
}

async function session(setup: Setup, options = {}): Promise<{ id: string; thread: TestThread }> {
  const { sessionId } = await setup.connection.newSession(CWD, options)
  const thread = new TestThread(sessionId)
  setup.connection.register(sessionId, thread)
  return { id: sessionId, thread }
}

const text = (value: string) => [{ type: 'text' as const, text: value }]
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  for (const connection of open.splice(0)) connection.close()
})

describe('starting', () => {
  it('says what the server path can do, steering and forks at a message among it', async () => {
    const server = new FakeServer()
    const connection = new OpenCodeConnection(
      { hooks: {} } as unknown as HostedContext,
      async () => ({
        api: server.api,
        version: '2.3.2',
        exited: new Promise(() => {}),
        stop: () => {},
      }),
    )
    open.push(connection)
    expect(connection.accountApi).toBeUndefined()
    const init = await connection.initialize('0.0.0')
    expect(connection.accountApi).toBe(server.api)
    expect(init).toMatchObject({ name: 'OpenCode', version: '2.3.2' })
    expect(init.capabilities).toMatchObject({
      loadSession: true,
      resumeSession: true,
      forkSession: true,
      forkAtMessage: true,
      steering: true,
      ownTitles: 'sent',
      mcpHttp: true,
      // An edit from a message goes back through OpenCode's revert, which takes the files too.
      rewind: true,
      rewindFiles: true,
    })
    // The stream is open before anything is sent, since it replays nothing.
    expect(server.streams).toBe(1)
    connection.close()
    expect(connection.accountApi).toBeUndefined()
  })

  it('closes once the server exits', async () => {
    let exit = (): void => {}
    const server = new FakeServer()
    const connection = new OpenCodeConnection(
      { hooks: {} } as unknown as HostedContext,
      async () => ({
        api: server.api,
        version: '2.3.2',
        exited: new Promise<void>((resolve) => (exit = resolve)),
        stop: () => {},
      }),
    )
    await connection.initialize('0.0.0')
    exit()
    await connection.closed
    expect(connection.isClosed).toBe(true)
  })

  it('rejects initialize promptly when the server exits before server.connected arrives', async () => {
    let exit = (): void => {}
    let streamSignal: AbortSignal | undefined
    let startSignal: AbortSignal | undefined
    const stop = vi.fn()
    const silentApi: ServerApi = {
      request: async () => undefined as never,
      events: (_onEvent, signal) =>
        new Promise<void>((resolve) => {
          streamSignal = signal
          signal.addEventListener('abort', () => resolve(), { once: true })
        }),
    }
    const connection = new OpenCodeConnection(
      {
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async (_context, signal) => {
        startSignal = signal
        return {
          api: silentApi,
          version: '2.3.2',
          exited: new Promise<void>((resolve) => (exit = resolve)),
          stop,
        }
      },
    )
    open.push(connection)
    const init = connection.initialize('0.0.0')
    await settle()
    exit()

    await expect(init).rejects.toMatchObject({
      kind: 'closed',
      message: 'OpenCode stopped',
    })
    await connection.closed
    expect(connection.isClosed).toBe(true)
    expect(streamSignal?.aborted).toBe(true)
    expect(stop).toHaveBeenCalledOnce()
    // Server crashed on its own, so startSignal stays unaborted for crash diagnostics.
    expect(startSignal?.aborted).toBe(false)
  })

  it('rejects initialize when close() is called before server.connected or while starting', async () => {
    let streamSignal: AbortSignal | undefined
    const stop = vi.fn()
    const silentApi: ServerApi = {
      request: async () => undefined as never,
      events: (_onEvent, signal) =>
        new Promise<void>((resolve) => {
          streamSignal = signal
          signal.addEventListener('abort', () => resolve(), { once: true })
        }),
    }
    const connection = new OpenCodeConnection(
      {
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async () => ({
        api: silentApi,
        version: '2.3.2',
        exited: new Promise(() => {}),
        stop,
      }),
    )
    open.push(connection)
    const init = connection.initialize('0.0.0')
    await settle()
    connection.close()

    await expect(init).rejects.toMatchObject({
      kind: 'closed',
      message: 'OpenCode stopped',
    })
    expect(streamSignal?.aborted).toBe(true)
    expect(stop).toHaveBeenCalledOnce()

    // Also handles close() while start() is still pending and stops a late-resolving server.
    let resolveLate!: (server: RunningServer) => void
    const lateStop = vi.fn()
    const pending = new OpenCodeConnection(
      {
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      () =>
        new Promise<RunningServer>((resolve) => {
          resolveLate = resolve
        }),
    )
    open.push(pending)
    const pendingInit = pending.initialize('0.0.0')
    await settle()
    pending.close()
    await expect(pendingInit).rejects.toMatchObject({
      kind: 'closed',
      message: 'OpenCode stopped',
    })
    resolveLate({
      api: silentApi,
      version: '2.3.2',
      exited: new Promise(() => {}),
      stop: lateStop,
    })
    await settle()
    expect(lateStop).toHaveBeenCalledOnce()
  })

  it('rejects initialize when the caller AbortSignal aborts before server.connected arrives', async () => {
    let streamSignal: AbortSignal | undefined
    let startSignal: AbortSignal | undefined
    const stop = vi.fn()
    const silentApi: ServerApi = {
      request: async () => undefined as never,
      events: (_onEvent, signal) =>
        new Promise<void>((resolve) => {
          streamSignal = signal
          signal.addEventListener('abort', () => resolve(), { once: true })
        }),
    }
    const connection = new OpenCodeConnection(
      {
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async (_context, signal) => {
        startSignal = signal
        return {
          api: silentApi,
          version: '2.3.2',
          exited: new Promise(() => {}),
          stop,
        }
      },
    )
    open.push(connection)
    const abort = new AbortController()
    const reason = new Error('startup cancelled')
    const init = connection.initialize('0.0.0', abort.signal)
    await settle()
    abort.abort(reason)

    await expect(init).rejects.toBe(reason)
    await connection.closed
    expect(connection.isClosed).toBe(true)
    expect(startSignal?.aborted).toBe(true)
    expect(streamSignal?.aborted).toBe(true)
    expect(stop).toHaveBeenCalledOnce()

    // Already-aborted signal rejects without spawning a server.
    const start = vi.fn()
    const preAborted = new AbortController()
    preAborted.abort(new Error('already aborted'))
    const skipped = new OpenCodeConnection(
      {
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      start,
    )
    open.push(skipped)
    await expect(skipped.initialize('0.0.0', preAborted.signal)).rejects.toThrow('already aborted')
    expect(start).not.toHaveBeenCalled()
    expect(skipped.isClosed).toBe(true)
  })

  it('rejects initialize on stream startup timeout and stops the hung server', async () => {
    let streamSignal: AbortSignal | undefined
    let startSignal: AbortSignal | undefined
    const stop = vi.fn()
    const silentApi: ServerApi = {
      request: async () => undefined as never,
      events: (_onEvent, signal) =>
        new Promise<void>((resolve) => {
          streamSignal = signal
          signal.addEventListener('abort', () => resolve(), { once: true })
        }),
    }
    const connection = new OpenCodeConnection(
      {
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async (_context, signal) => {
        startSignal = signal
        return {
          api: silentApi,
          version: '2.3.2',
          exited: new Promise(() => {}),
          stop,
        }
      },
      { streamWaitMs: 30 },
    )
    open.push(connection)

    await expect(connection.initialize('0.0.0')).rejects.toMatchObject({
      kind: 'agent_error',
    })
    await connection.closed
    expect(connection.isClosed).toBe(true)
    expect(startSignal?.aborted).toBe(true)
    expect(streamSignal?.aborted).toBe(true)
    expect(stop).toHaveBeenCalledOnce()
  })

  it('releases OpenCodeFolders opening lock and recovers after trusted server early exit or timeout', async () => {
    let trustedAttempts = 0
    const heldServer = new FakeServer()
    const stops: ReturnType<typeof vi.fn>[] = []
    const folders = new OpenCodeFolders(
      {
        def: { id: 'opencode', name: 'OpenCode' },
        env: { PATH: '/usr/bin' },
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async (given) => {
        const stop = vi.fn()
        stops.push(stop)
        if (given.env.OPENCODE_DISABLE_PROJECT_CONFIG === '1') {
          return {
            api: heldServer.api,
            version: '2.3.2',
            exited: new Promise(() => {}),
            stop,
          }
        }
        trustedAttempts++
        if (trustedAttempts === 1) {
          // First trusted attempt: process exits right after /api/info, before server.connected.
          let exit = (): void => {}
          const exited = new Promise<void>((resolve) => (exit = resolve))
          const silentApi: ServerApi = {
            request: async () => undefined as never,
            events: (_onEvent, signal) =>
              new Promise<void>((resolve) => {
                signal.addEventListener('abort', () => resolve(), { once: true })
                queueMicrotask(exit)
              }),
          }
          return { api: silentApi, version: '2.3.2', exited, stop }
        }
        if (trustedAttempts === 2) {
          // Second trusted attempt: process stays alive but SSE never emits server.connected.
          const silentApi: ServerApi = {
            request: async () => undefined as never,
            events: (_onEvent, signal) =>
              new Promise<void>((resolve) => {
                signal.addEventListener('abort', () => resolve(), { once: true })
              }),
          }
          return { api: silentApi, version: '2.3.2', exited: new Promise(() => {}), stop }
        }
        const healthyServer = new FakeServer()
        return {
          api: healthyServer.api,
          version: '2.3.2',
          exited: new Promise(() => {}),
          stop,
        }
      },
      { streamWaitMs: 30 },
    )

    try {
      await folders.initialize('0.0.0')
      expect(folders.accountApi).toBe(heldServer.api)

      // Attempt 1 (early exit): concurrent trusted callers both reject, held stays alive.
      const [firstA, firstB] = await Promise.all([
        folders.newSession(CWD, { projectTrusted: true }).catch((error: unknown) => error),
        folders.newSession(CWD, { projectTrusted: true }).catch((error: unknown) => error),
      ])
      expect(firstA).toBeInstanceOf(AgentRequestError)
      expect(firstB).toBeInstanceOf(AgentRequestError)
      expect(folders.isClosed).toBe(false)
      expect(stops[1]).toHaveBeenCalledOnce()

      // Attempt 2 (stream timeout): rejects cleanly and stops the hung server.
      await expect(folders.newSession(CWD, { projectTrusted: true })).rejects.toMatchObject({
        kind: 'agent_error',
      })
      expect(folders.isClosed).toBe(false)
      expect(stops[2]).toHaveBeenCalledOnce()

      // Attempt 3 (recovery): opening lock was released, so the next trusted session succeeds.
      const recovered = await folders.newSession(CWD, { projectTrusted: true })
      expect(recovered.sessionId).toBe('ses_1')
      expect(trustedAttempts).toBe(3)
      expect(folders.accountApi).toBe(heldServer.api)
    } finally {
      folders.close()
    }
    expect(folders.accountApi).toBeUndefined()
  })

  it('rejects a prompt waiting for a dropped event stream immediately when close() is called', async () => {
    const server = new FakeServer()
    let dropAndHold = false
    const baseApi = server.api
    const flakyApi: ServerApi = {
      request: baseApi.request.bind(baseApi),
      events: (onEvent, signal) => {
        if (!dropAndHold) return baseApi.events(onEvent, signal)
        return new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }
    const connection = new OpenCodeConnection(
      {
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async () => ({
        api: flakyApi,
        version: '2.3.2',
        exited: new Promise(() => {}),
        stop: () => {},
      }),
      { streamWaitMs: 30_000 },
    )
    open.push(connection)
    await connection.initialize('0.0.0')
    const { sessionId } = await connection.newSession(CWD)
    dropAndHold = true
    server.drop()
    await settle()

    const startedAt = Date.now()
    const waitingPrompt = connection.prompt(sessionId, text('hello while down'))
    await settle()
    connection.close()

    await expect(waitingPrompt).rejects.toMatchObject({
      kind: 'closed',
      message: 'OpenCode stopped',
    })
    expect(Date.now() - startedAt).toBeLessThan(2_000)
  })
})

describe('options', () => {
  it('lists a folder’s options without making a session, under the ids ACP gave them', async () => {
    const setup = await connect()
    const { sessionId, config } = await setup.connection.newSession(CWD, { hidden: 'options' })
    expect(setup.server.posts(/^\/api\/session$/)).toEqual([])
    expect(config.map((option) => [option.id, option.category, option.value])).toEqual([
      ['model', 'model', 'deepseek/deepseek-flash'],
      ['effort', 'thought_level', 'default'],
      ['mode', 'mode', 'build'],
    ])
    expect(config[0]!.choices).toEqual([
      { value: 'deepseek/deepseek-flash', name: 'deepseek/DeepSeek Flash' },
      { value: 'openai/gpt', name: 'openai/GPT' },
    ])
    expect(config[1]!.choices!.map((choice) => choice.value)).toEqual(['low', 'high', 'default'])
    expect(config[2]!.choices!.map((choice) => choice.value)).toEqual(['build', 'plan'])
    await setup.connection.removeHidden(sessionId, () => {})
    expect(setup.server.posts(/./)).toEqual([])
  })

  it('asks again while the server is still loading the folder', async () => {
    const setup = await connect()
    let tries = 0
    setup.server.on('GET', /^\/api\/agent\?/, () => {
      if (tries++ < 2) {
        throw new ServerError(503, null, 'Location plugins did not finish activating')
      }
      return { data: [{ id: 'build', name: 'Build', mode: 'primary' }] }
    })
    const { config } = await setup.connection.newSession(CWD, { hidden: 'options' })
    expect(tries).toBe(3)
    expect(config.at(-1)).toMatchObject({ id: 'mode', value: 'build' })
  }, 10_000)

  it('never keeps or records a provider’s settings', async () => {
    const setup = await connect()
    await session(setup)
    expect(JSON.stringify(setup.traffic)).not.toContain('sk-never-kept')
  })

  it('switches the model, keeping an effort the new model also has', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    await setup.connection.setConfigOption(id, 'effort', 'high')
    const config = await setup.connection.setConfigOption(id, 'model', 'openai/gpt')
    expect(setup.server.posts(/\/model$/).map((sent) => sent.body)).toEqual([
      { model: { ...MODEL, variant: 'high' } },
      { model: { id: 'gpt', providerID: 'openai', variant: 'high' } },
    ])
    expect(config.map((option) => option.value)).toEqual(['openai/gpt', 'high', 'build'])
    await setup.connection.setConfigOption(id, 'effort', 'default')
    expect(setup.server.posts(/\/model$/).at(-1)!.body).toEqual({
      model: { id: 'gpt', providerID: 'openai' },
    })
    await setup.connection.setMode(id, 'plan')
    expect(setup.server.posts(/\/agent$/).map((sent) => sent.body)).toEqual([{ agent: 'plan' }])
  })

  it('refuses a value the folder does not offer, which the server would take', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    await expect(setup.connection.setConfigOption(id, 'model', 'nope/nope')).rejects.toThrow(
      'No model nope/nope',
    )
    await expect(setup.connection.setConfigOption(id, 'effort', 'max')).rejects.toThrow()
    await expect(setup.connection.setConfigOption(id, 'mode', 'explore')).rejects.toThrow()
    expect(setup.server.posts(/\/(model|agent)$/)).toEqual([])
  })

  it('shows a choice OpenCode reports, and the session’s commands', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    expect(thread.state.session.commands.map((command) => command.name)).toEqual([
      'review',
      'compact',
    ])
    setup.server.push({
      type: 'session.model.selected',
      data: { sessionID: id, model: { id: 'gpt', providerID: 'openai', variant: 'high' } },
    })
    expect(thread.state.session.config.map((option) => option.value)).toEqual([
      'openai/gpt',
      'high',
      'build',
    ])
  })

  it('lists each command name once, the first OpenCode sent', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/command\?/, () => ({
      data: [
        { name: 'review', description: 'Review' },
        { name: 'ship', description: 'Ship' },
        { name: 'review', description: 'Review, from a plugin' },
        { name: 'compact', description: 'Compact' },
      ],
    }))
    const { thread } = await session(setup)
    expect(thread.state.session.commands).toEqual([
      { name: 'review', description: 'Review' },
      { name: 'ship', description: 'Ship' },
      { name: 'compact', description: expect.any(String) },
    ])
  })

  it('lists OpenCode skills as stackable slash commands without duplicating commands', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/skill\?/, () => ({
      data: [
        {
          id: 'aws',
          name: 'AWS',
          description: 'AWS\n  observability ',
          path: '/home/u/.agents/skills/aws/SKILL.md',
          content: 'skill-body-never-logged',
        },
        { id: 'review', name: 'review', description: 'Shadowed by /api/command' },
        { id: 'compact', name: 'compact', description: 'Shadowed by compact' },
        { id: 'aws', name: 'aws', description: 'Duplicate skill' },
        { id: 'bad skill', name: 'bad', description: 'Whitespace id ignored' },
        { id: '', name: 'empty', description: 'Empty id ignored' },
        { id: 'security-audit', name: 'security-audit' },
      ],
    }))
    const { thread } = await session(setup)
    expect(thread.state.session.commands).toEqual([
      { name: 'review', description: 'review' },
      { name: 'compact', description: expect.any(String) },
      { name: 'aws', description: 'AWS observability', kind: 'skill' },
      { name: 'security-audit', description: '', kind: 'skill' },
    ])
    expect(JSON.stringify(setup.traffic)).not.toContain('skill-body-never-logged')
  })

  it('keeps listing commands when /api/skill is unavailable', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/skill\?/, () => {
      throw new ServerError(404, null, 'Not Found')
    })
    const { thread } = await session(setup)
    expect(thread.state.session.commands.map((command) => command.name)).toEqual([
      'review',
      'compact',
    ])
  })

  it('republishes session commands when OpenCode emits skill.updated', async () => {
    const setup = await connect()
    let phase = 1
    setup.server.on('GET', /^\/api\/skill\?/, () => ({
      data:
        phase === 1
          ? [{ id: 'aws', name: 'aws', description: 'AWS' }]
          : [
              { id: 'aws', name: 'aws', description: 'AWS' },
              { id: 'code-review', name: 'code-review', description: 'Review changes' },
            ],
    }))
    const { thread } = await session(setup)
    expect(thread.state.session.commands.map((command) => command.name)).toEqual([
      'review',
      'compact',
      'aws',
    ])
    phase = 2
    setup.server.push({
      type: 'skill.updated',
      location: { directory: CWD },
      data: {},
    })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(thread.state.session.commands).toEqual([
      { name: 'review', description: 'review' },
      { name: 'compact', description: expect.any(String) },
      { name: 'aws', description: 'AWS', kind: 'skill' },
      { name: 'code-review', description: 'Review changes', kind: 'skill' },
    ])
  })

  it('waits for cold-folder plugins to activate so custom provider models are offered and selectable', async () => {
    const setup = await connect(new FakeServer(), { offerRetryMs: 5 })
    let pluginPolls = 0
    const settled = (): boolean => pluginPolls >= 3
    setup.server.on('GET', /^\/api\/plugin\?/, () => {
      pluginPolls++
      return { data: settled() ? [{ id: 'opencode.config.provider' }] : [] }
    })
    setup.server.on('GET', /^\/api\/model\?/, () => ({
      data: settled()
        ? [
            { ...MODEL, name: 'DeepSeek Flash', variants: [{ id: 'low' }, { id: 'high' }] },
            { id: 'my-model', providerID: 'custom-provider', name: '', variants: [{ id: 'high' }] },
          ]
        : [{ ...MODEL, name: 'DeepSeek Flash' }],
    }))

    const { sessionId, config } = await setup.connection.newSession(CWD)
    expect(pluginPolls).toBe(3)
    const model = config.find((option) => option.id === 'model')
    expect(model?.choices).toContainEqual({
      value: 'custom-provider/my-model',
      name: 'custom-provider/my-model',
    })

    const next = await setup.connection.setConfigOption(
      sessionId,
      'model',
      'custom-provider/my-model',
    )
    expect(next.find((option) => option.id === 'model')?.value).toBe('custom-provider/my-model')
    expect(setup.server.posts(/\/model$/).map((sent) => sent.body)).toEqual([
      { model: { id: 'my-model', providerID: 'custom-provider' } },
    ])
  })

  it('re-reads models and defaultModel when a cold folder settles without a plugin endpoint', async () => {
    const setup = await connect(new FakeServer(), { offerRetryMs: 5 })
    let agentReads = 0
    let modelReads = 0
    let defaultReads = 0
    setup.server.on('GET', /^\/api\/agent\?/, () => {
      agentReads++
      return {
        data: agentReads < 3 ? [] : [{ id: 'build', name: 'Build', mode: 'primary' }],
      }
    })
    setup.server.on('GET', /^\/api\/model\?/, () => {
      modelReads++
      return {
        data:
          modelReads < 3
            ? []
            : [
                { ...MODEL, name: 'DeepSeek Flash' },
                { id: 'my-model', providerID: 'custom-provider', name: 'My Model' },
              ],
      }
    })
    setup.server.on('GET', /^\/api\/model\/default/, () => {
      defaultReads++
      if (defaultReads === 1) {
        throw new ServerError(503, null, 'Location plugins did not finish activating')
      }
      return { data: { id: 'my-model', providerID: 'custom-provider' } }
    })

    const { config } = await setup.connection.newSession(CWD)
    expect(agentReads).toBe(3)
    expect(modelReads).toBe(3)
    expect(config.find((option) => option.id === 'model')).toMatchObject({
      value: 'custom-provider/my-model',
      choices: expect.arrayContaining([
        { value: 'custom-provider/my-model', name: 'custom-provider/My Model' },
      ]),
    })
  })

  it('forwards canonical_id and family from /api/model onto model choices without leaking provider settings', async () => {
    const setup = await connect(new FakeServer(), { offerRetryMs: 5 })
    setup.server.on('GET', /^\/api\/model\?/, () => ({
      data: [
        {
          id: 'mimo-v2.6-flash-free',
          providerID: 'opencode',
          name: 'MiMo-V2.6-Flash Free',
          canonical_id: 'xiaomi/mimo-v2.6-flash',
          family: 'mimo-flash-free',
          apiKey: 'secret-should-be-stripped',
        },
        {
          id: 'big-pickle',
          providerID: 'opencode',
          name: 'Big Pickle',
          family: 'big-pickle',
        },
      ],
    }))

    const { config } = await setup.connection.newSession(CWD)
    const modelOption = config.find((option) => option.id === 'model')
    expect(modelOption?.choices).toEqual([
      {
        value: 'opencode/big-pickle',
        name: 'opencode/Big Pickle',
        family: 'big-pickle',
      },
      {
        value: 'opencode/mimo-v2.6-flash-free',
        name: 'opencode/MiMo-V2.6-Flash Free',
        canonicalId: 'xiaomi/mimo-v2.6-flash',
        family: 'mimo-flash-free',
      },
    ])
  })

  it('refreshes a cached folder offer once when switching to a newly added custom model', async () => {
    const setup = await connect(new FakeServer(), { offerRetryMs: 5 })
    let hasCustom = false
    setup.server.on('GET', /^\/api\/model\?/, () => ({
      data: hasCustom
        ? [
            { ...MODEL, name: 'DeepSeek Flash' },
            { id: 'my-model', providerID: 'custom-provider', name: 'My Model' },
          ]
        : [{ ...MODEL, name: 'DeepSeek Flash' }],
    }))

    const { id } = await session(setup)
    hasCustom = true
    const next = await setup.connection.setConfigOption(id, 'model', 'custom-provider/my-model')
    expect(next.find((option) => option.id === 'model')?.value).toBe('custom-provider/my-model')
    expect(setup.server.posts(/\/model$/).map((sent) => sent.body)).toEqual([
      { model: { id: 'my-model', providerID: 'custom-provider' } },
    ])
  })

  it('moves a session only when its project got another folder', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/session\/ses_moved$/, () => ({
      data: {
        id: 'ses_moved',
        time: { created: 1, updated: 2 },
        location: { directory: '/old/app' },
        title: 'Moved',
      },
    }))
    const resume = async (folderMoved: boolean): Promise<void> => {
      setup.connection.register('ses_moved', new TestThread('ses_moved'))
      await setup.connection.resumeSession('ses_moved', '/new/app', { folderMoved })
    }
    await resume(false)
    expect(setup.server.posts(/\/move$/)).toEqual([])
    await resume(true)
    expect(setup.server.posts(/\/move$/)).toMatchObject([
      { path: '/api/session/ses_moved/move', body: { directory: '/new/app' } },
    ])
  })

  it('invalidates Windows folder offers across case/slash variants and drops stale in-flight reads', async () => {
    const winCwd = 'C:\\work\\app'
    const setup = await connect(new FakeServer(), { platform: 'win32', offerRetryMs: 5 })
    let phase = 1
    let releaseFirstModelRead = (): void => {}
    let modelCalls = 0
    setup.server.on('POST', /^\/api\/session$/, () => ({
      data: {
        id: 'ses_win_1',
        time: { created: 1, updated: 2 },
        location: { directory: winCwd },
        title: 'Win',
      },
    }))
    setup.server.on('POST', /^\/api\/session\/ses_win_1\/fork$/, () => ({
      data: {
        id: 'ses_win_fork',
        time: { created: 1, updated: 2 },
        location: { directory: 'c:/work/app/' },
        title: 'Fork',
      },
    }))
    setup.server.on('GET', /^\/api\/model\?/, async () => {
      modelCalls++
      if (modelCalls === 1) {
        return { data: [{ ...MODEL, name: 'DeepSeek Flash' }] }
      }
      if (modelCalls === 2) {
        await new Promise<void>((resolve) => (releaseFirstModelRead = resolve))
        return { data: [{ ...MODEL, name: 'DeepSeek Flash' }] }
      }
      return {
        data:
          phase >= 2
            ? [
                { ...MODEL, name: 'DeepSeek Flash' },
                { id: 'my-model', providerID: 'custom-provider', name: 'My Model' },
              ]
            : [{ ...MODEL, name: 'DeepSeek Flash' }],
      }
    })

    const opened = await setup.connection.newSession(winCwd)
    const thread = new TestThread(opened.sessionId)
    setup.connection.register(opened.sessionId, thread)

    // Forking into the same Windows folder spelled with different case/slashes does not move it.
    await setup.connection.forkSession(opened.sessionId, winCwd)
    expect(setup.server.posts(/\/move$/)).toEqual([])

    // Start a fresh options read that stalls, then invalidate with a Windows-variant directory path.
    const inFlight = setup.connection.newSession(winCwd, { hidden: 'options' })
    await settle()
    phase = 2
    setup.server.push({
      type: 'provider.updated',
      location: { directory: 'c:/work/app/' },
      data: {},
    })
    releaseFirstModelRead()
    const listed = await inFlight
    expect(listed.config.find((option) => option.id === 'model')?.choices).toContainEqual({
      value: 'custom-provider/my-model',
      name: 'custom-provider/My Model',
    })

    // Wait for the debounced republish to push the updated model list to the open Windows session.
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(
      thread.state.session.config.find((option) => option.id === 'model')?.choices,
    ).toContainEqual({
      value: 'custom-provider/my-model',
      name: 'custom-provider/My Model',
    })
  })

  it('restores a custom provider model and variants when resuming or loading on a cold folder', async () => {
    const setup = await connect(new FakeServer(), { offerRetryMs: 5 })
    let pluginPolls = 0
    setup.server.on('GET', /^\/api\/plugin\?/, () => {
      pluginPolls++
      return { data: pluginPolls >= 2 ? [{ id: 'opencode.config.provider' }] : [] }
    })
    setup.server.on('GET', /^\/api\/model\?/, () => ({
      data:
        pluginPolls >= 2
          ? [
              { ...MODEL, name: 'DeepSeek Flash' },
              {
                id: 'my-model',
                providerID: 'custom-provider',
                name: 'My Model',
                variants: [{ id: 'low' }, { id: 'high' }],
              },
            ]
          : [],
    }))
    setup.server.on('GET', /^\/api\/session\/ses_1$/, () => ({
      data: {
        ...setup.server.info(SES),
        model: { id: 'my-model', providerID: 'custom-provider', variant: 'high' },
      },
    }))

    const resumed = await setup.connection.resumeSession(SES, CWD)
    expect(resumed.config.find((option) => option.id === 'model')).toMatchObject({
      value: 'custom-provider/my-model',
      choices: expect.arrayContaining([
        { value: 'custom-provider/my-model', name: 'custom-provider/My Model' },
      ]),
    })
    expect(resumed.config.find((option) => option.id === 'effort')).toMatchObject({
      value: 'high',
    })

    const loaded = await setup.connection.loadSession(SES, CWD)
    expect(loaded.config.find((option) => option.id === 'model')?.value).toBe(
      'custom-provider/my-model',
    )
    expect(loaded.config.find((option) => option.id === 'effort')?.value).toBe('high')
  })
})

describe('what Kettu adds to a session', () => {
  const KETTU: McpServer = {
    type: 'http',
    name: 'kettu',
    url: 'http://127.0.0.1:9/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer folder-token' }],
    prompt: 'Use Kettu’s tools.',
  }

  it('adds its MCP servers to the folder once, and keeps their tokens out of the records', async () => {
    const setup = await connect()
    await session(setup, { mcpServers: [KETTU] })
    await session(setup, { mcpServers: [KETTU] })
    const puts = setup.server.posts(/\/api\/experimental\/mcp\//)
    expect(puts).toHaveLength(1)
    expect(puts[0]).toMatchObject({
      method: 'PUT',
      path: '/api/experimental/mcp/kettu?location%5Bdirectory%5D=%2Fwork%2Fapp',
      body: {
        config: {
          type: 'remote',
          url: KETTU.url,
          headers: { Authorization: 'Bearer folder-token' },
          oauth: false,
        },
      },
    })
    expect(JSON.stringify(setup.traffic)).not.toContain('folder-token')
  })

  it('adds a server again once what it is given changes', async () => {
    const setup = await connect()
    await session(setup, { mcpServers: [KETTU] })
    await session(setup, {
      mcpServers: [{ ...KETTU, headers: [{ name: 'Authorization', value: 'Bearer other' }] }],
    })
    expect(setup.server.posts(/\/api\/experimental\/mcp\//)).toHaveLength(2)
  })

  it('同目录 token 不变但工具修订请求头变化时重新挂载 kettu MCP 以刷新工具列表 (#4271)', async () => {
    const setup = await connect()
    await session(setup, { mcpServers: [KETTU] })
    await session(setup, {
      mcpServers: [
        {
          ...KETTU,
          headers: [...KETTU.headers, { name: 'X-Kettu-Tools-Revision', value: '1' }],
        },
      ],
    })
    const puts = setup.server.posts(/\/api\/experimental\/mcp\//)
    expect(puts).toHaveLength(2)
    expect(puts[1]).toMatchObject({
      method: 'PUT',
      body: {
        config: {
          headers: {
            Authorization: 'Bearer folder-token',
            'X-Kettu-Tools-Revision': '1',
          },
        },
      },
    })
    expect(JSON.stringify(setup.traffic)).not.toContain('folder-token')
  })

  it('reuses the mounted kettu MCP entry across Windows path casing variants and session close/reopen (#6422)', async () => {
    const setup = await connect(new FakeServer(), { platform: 'win32' })
    const first = await setup.connection.newSession('C:\\Work\\DemoRepo', {
      mcpServers: [KETTU],
    })
    await setup.connection.closeSession(first.sessionId)
    await setup.connection.newSession('c:/work/demorepo/', {
      mcpServers: [KETTU],
    })
    expect(setup.server.posts(/\/api\/experimental\/mcp\//)).toHaveLength(1)
  })

  it('names each kind of server as OpenCode configures it', () => {
    expect(
      mcpConfig({
        type: 'stdio',
        name: 'files',
        command: 'node',
        args: ['server.js'],
        env: [{ name: 'KEY', value: 'v' }],
      }),
    ).toEqual({ type: 'local', command: ['node', 'server.js'], environment: { KEY: 'v' } })
    expect(mcpConfig({ type: 'sse', name: 'old', url: 'http://x', headers: [] })).toBeNull()
  })

  it('puts its guide and memory in the session’s own instructions', async () => {
    const setup = await connect()
    const { id } = await session(setup, {
      mcpServers: [KETTU],
      memory: { text: '<kettu-memory>index</kettu-memory>' },
    })
    expect(setup.connection.ownInstructions).toBe(true)
    expect(setup.server.posts(/\/instructions\/entries\//)).toEqual([
      {
        method: 'PUT',
        path: `/api/experimental/session/${id}/instructions/entries/kettu`,
        body: { value: 'Use Kettu’s tools.\n\n<kettu-memory>index</kettu-memory>' },
      },
    ])
  })

  it('leaves instructions that have not changed alone when a session opens again', async () => {
    const setup = await connect()
    const value = 'Use Kettu’s tools.'
    setup.server.on('GET', /\/instructions\/entries$/, () => ({ data: [{ key: 'kettu', value }] }))
    await setup.connection.resumeSession(SES, CWD, { mcpServers: [KETTU] })
    expect(setup.server.posts(/\/instructions\/entries\//)).toEqual([])
    await setup.connection.resumeSession(SES, CWD, {
      mcpServers: [KETTU],
      memory: { text: 'new' },
    })
    expect(setup.server.posts(/\/instructions\/entries\//)).toHaveLength(1)
  })

  it('sends them ahead of the next prompt when the instructions cannot take them', async () => {
    const setup = await connect()
    setup.server.on('PUT', /\/instructions\/entries\//, () => {
      throw new ServerError(404, null, 'Not Found')
    })
    const { id } = await session(setup, { memory: { text: 'MEMORY' } })
    void setup.connection.prompt(id, text('hello')).catch(() => {})
    await settle()
    expect(setup.server.posts(/\/prompt$/)[0]!.body).toEqual({
      text: '<kettu-guide>\nMEMORY\n</kettu-guide>\n\nhello',
    })
  })

  it('adds nothing to a session it opens for itself', async () => {
    const setup = await connect()
    await setup.connection.newSession(CWD, {
      hidden: 'titles',
      mcpServers: [KETTU],
      memory: { text: 'MEMORY' },
    })
    expect(setup.server.posts(/mcp|instructions/)).toEqual([])
  })
})

describe('a turn', () => {
  it('ends when OpenCode’s loop does, with the tokens of each model it ran on', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    setup.server.on('POST', /\/prompt$/, () => {
      queueMicrotask(() => setup.server.push(...as(recorded('turn'), id)))
      return { data: {} }
    })
    const result = await setup.connection.prompt(id, text('Read note.txt'))
    expect(setup.server.posts(/\/prompt$/)[0]!.body).toEqual({ text: 'Read note.txt' })
    expect(result).toEqual({
      stopReason: 'end_turn',
      tokens: {
        total: 12446 + 49 + 256 + 119 + 47 + 38 + 12672,
        input: 12446 + 119,
        output: 49 + 47,
        thought: 38,
        cacheRead: 256 + 12672,
        cacheWrite: 0,
      },
      models: [{ model: 'deepseek/deepseek-flash', tokens: expect.any(Object) }],
    })
    expect(thread.lines.at(-1)).toMatch(/^agent 我快速想了一下/)
    expect(thread.state.session.usage?.size).toBe(1000)
  })

  it('fails with OpenCode’s own words', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    setup.server.on('POST', /\/prompt$/, () => {
      queueMicrotask(() => setup.server.push(...as(recorded('failed'), id)))
      return { data: {} }
    })
    const error = await setup.connection.prompt(id, text('hi')).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AgentRequestError)
    expect(error).toMatchObject({
      kind: 'agent_error',
      message: 'Model unavailable: deepseek/does-not-exist',
      data: { type: 'provider.no-route' },
    })
  })

  it('ends as cancelled when the user stops it', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    const events = as(recorded('interrupt'), id)
    const failed = events.findIndex((event) => event.type === 'session.tool.failed')
    setup.server.on('POST', /\/prompt$/, () => {
      queueMicrotask(() => setup.server.push(...events.slice(0, failed)))
      return { data: {} }
    })
    setup.server.on('POST', /\/interrupt$/, () => {
      queueMicrotask(() => setup.server.push(...events.slice(failed)))
      return { interrupted: true }
    })
    const turn = setup.connection.prompt(id, text('sleep'))
    await settle()
    await setup.connection.cancel(id)
    expect((await turn).stopReason).toBe('cancelled')
  })

  it('stops a prompt OpenCode took but had not started once it starts', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    setup.server.on('POST', /\/interrupt$/, () => ({ interrupted: false }))
    setup.server.on('GET', /\/inbox$/, () => ({ data: [{ id: 'msg_1', type: 'user' }] }))
    void setup.connection.prompt(id, text('hi')).catch(() => {})
    await settle()
    await setup.connection.cancel(id)
    expect(setup.server.posts(/\/interrupt$/)).toHaveLength(1)
    setup.server.push({ type: 'session.execution.started', data: { sessionID: id } })
    expect(setup.server.posts(/\/interrupt$/)).toHaveLength(2)
  })

  it('refuses a second prompt while one runs, which the host queues itself', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    void setup.connection.prompt(id, text('one')).catch(() => {})
    await settle()
    await expect(setup.connection.prompt(id, text('two'))).rejects.toThrow('already running')
  })

  it('fails every turn that runs when the connection closes', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    const turn = setup.connection.prompt(id, text('one'))
    await settle()
    setup.connection.close()
    await expect(turn).rejects.toMatchObject({ kind: 'closed' })
  })

  it('runs a slash command through its own request, and anything else as a message', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    const run = async (prompt: string): Promise<void> => {
      void setup.connection.prompt(id, text(prompt)).catch(() => {})
      await settle()
      setup.server.push(
        { type: 'session.execution.started', data: { sessionID: id } },
        { type: 'session.execution.succeeded', data: { sessionID: id } },
      )
      await settle()
    }
    await run('/compact')
    await run('/review the last commit')
    await run('/unknown thing')
    expect(
      setup.server.posts(/\/(compact|command|prompt)$/).map((sent) => [sent.path, sent.body]),
    ).toEqual([
      [`/api/session/${id}/compact`, {}],
      [`/api/session/${id}/command`, { name: 'review', text: 'the last commit' }],
      [`/api/session/${id}/prompt`, { text: '/unknown thing' }],
    ])
    expect(parseCommand('/review')).toEqual({ name: 'review', text: '' })
    expect(parseCommand('a /review')).toBeNull()
  })

  it('attaches referenced OpenCode skills to prompts and commands while respecting command precedence', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/skill\?/, () => ({
      data: [
        { id: 'aws', name: 'AWS', description: 'AWS observability' },
        { id: 'code-review', name: 'code-review', description: 'Review code' },
        { id: 'security-audit', name: 'security-audit', description: 'Audit security' },
        { id: 'review', name: 'review', description: 'Shadowed by /api/command' },
      ],
    }))
    const { id } = await session(setup)
    const run = async (blocks: Parameters<OpenCodeConnection['prompt']>[1]): Promise<void> => {
      void setup.connection.prompt(id, blocks).catch(() => {})
      await settle()
      setup.server.push(
        { type: 'session.execution.started', data: { sessionID: id } },
        { type: 'session.execution.succeeded', data: { sessionID: id } },
      )
      await settle()
    }
    await run(text('/aws check the logs'))
    await run(text('/code-review Inspect auth and apply /security-audit checks'))
    await run([
      { type: 'text', text: 'Check /aws screenshot' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    ])
    await run(text('/review check auth with /security-audit'))
    await run(text('Check /work/app/aws/config.ts and https://example.com/aws'))
    expect(setup.server.posts(/\/(command|prompt)$/).map((sent) => [sent.path, sent.body])).toEqual(
      [
        [`/api/session/${id}/prompt`, { text: '/aws check the logs', skills: [{ id: 'aws' }] }],
        [
          `/api/session/${id}/prompt`,
          {
            text: '/code-review Inspect auth and apply /security-audit checks',
            skills: [{ id: 'code-review' }, { id: 'security-audit' }],
          },
        ],
        [
          `/api/session/${id}/prompt`,
          {
            text: 'Check /aws screenshot',
            files: [
              { uri: 'data:image/png;base64,AAAA', name: 'image.png', source: { type: 'inline' } },
            ],
            skills: [{ id: 'aws' }],
          },
        ],
        [
          `/api/session/${id}/command`,
          {
            name: 'review',
            text: 'check auth with /security-audit',
            skills: [{ id: 'security-audit' }],
          },
        ],
        [
          `/api/session/${id}/prompt`,
          { text: 'Check /work/app/aws/config.ts and https://example.com/aws' },
        ],
      ],
    )
    expect(
      mentionedSkillIds(
        'Please use /code-review and /code and /review and /compact',
        [{ id: 'code' }, { id: 'code-review' }, { id: 'review' }, { id: 'compact' }],
        [{ name: 'review' }],
      ),
    ).toEqual(['code-review', 'code'])
  })

  it('drops a skill removed since the offer was cached when OpenCode rejects it as missing', async () => {
    const setup = await connect()
    let hasAws = true
    setup.server.on('GET', /^\/api\/skill\?/, () => ({
      data: hasAws
        ? [
            { id: 'aws', name: 'aws', description: 'AWS' },
            { id: 'lint', name: 'lint', description: 'Lint' },
          ]
        : [{ id: 'lint', name: 'lint', description: 'Lint' }],
    }))
    const { id } = await session(setup)
    hasAws = false
    let tries = 0
    setup.server.on('POST', /\/prompt$/, () => {
      if (tries++ === 0) throw new ServerError(404, 'SkillNotFoundError', 'Skill not found: aws')
      return { data: {} }
    })
    void setup.connection.prompt(id, text('/aws and /lint')).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(setup.server.posts(/\/prompt$/).map((sent) => sent.body)).toEqual([
      { text: '/aws and /lint', skills: [{ id: 'aws' }, { id: 'lint' }] },
      { text: '/aws and /lint', skills: [{ id: 'lint' }] },
    ])
  })

  it('does not attach skills from hidden sessions or prepended Kettu instructions', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/skill\?/, () => ({
      data: [{ id: 'aws', name: 'aws', description: 'AWS' }],
    }))
    setup.server.on('PUT', /\/instructions\/entries\//, () => {
      throw new ServerError(404, null, 'Not Found')
    })
    const hidden = await setup.connection.newSession(CWD, { hidden: 'titles' })
    void setup.connection.prompt(hidden.sessionId, text('Title for: /aws logs')).catch(() => {})
    const { id } = await session(setup, { memory: { text: 'Mention /aws in memory' } })
    void setup.connection.prompt(id, text('hello')).catch(() => {})
    await settle()
    expect(setup.server.posts(/\/prompt$/).map((sent) => sent.body)).toEqual([
      { text: 'Title for: /aws logs' },
      { text: '<kettu-guide>\nMention /aws in memory\n</kettu-guide>\n\nhello' },
    ])
  })
})

describe('a command that starts no turn', () => {
  const refuse = (setup: Setup, tag: string, message: string): void =>
    setup.server.on('POST', /\/command$/, () => {
      throw new ServerError(tag === 'CommandNotFoundError' ? 404 : 500, tag, message)
    })

  it('shows what the command answered as the reply, and ends its turn', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    refuse(setup, 'CommandExecutionError', 'No goal is set.')
    expect(await setup.connection.prompt(id, text('/review clear'))).toEqual({
      stopReason: 'end_turn',
      tokens: null,
      models: [],
    })
    expect(thread.lines).toEqual(['agent No goal is set.'])
    expect(thread.effects.filter((effect) => effect.kind === 'agentTurn')).toEqual([])
    // The session takes its next prompt.
    void setup.connection.prompt(id, text('hello')).catch(() => {})
    await settle()
    expect(setup.server.posts(/\/prompt$/)).toHaveLength(1)
  })

  it('ends the turn of a command that took effect without one', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    expect((await setup.connection.prompt(id, text('/review clear'))).stopReason).toBe('end_turn')
    expect(thread.lines).toEqual([])
    expect(setup.server.sent.slice(-2).map((sent) => sent.path)).toEqual([
      `/api/session/${id}/inbox`,
      '/api/session/active',
    ])
  })

  it('waits for the turn a command starts, also one that has not begun yet', async () => {
    for (const waits of ['inbox', 'active'] as const) {
      const setup = await connect()
      const { id } = await session(setup)
      if (waits === 'inbox') {
        setup.server.on('GET', /\/inbox$/, () => ({ data: [{ id: 'msg_1', type: 'user' }] }))
      } else {
        setup.server.on('GET', /^\/api\/session\/active$/, () => ({ data: { [id]: {} } }))
      }
      let done = false
      const turn = setup.connection.prompt(id, text('/review')).then((result) => {
        done = true
        return result
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(done).toBe(false)
      setup.server.push(
        { type: 'session.execution.started', data: { sessionID: id } },
        { type: 'session.execution.succeeded', data: { sessionID: id } },
      )
      expect((await turn).stopReason).toBe('end_turn')
    }
  })

  it('sends a command the folder no longer has as the user’s words', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    refuse(setup, 'CommandNotFoundError', 'Command not found: review')
    void setup.connection.prompt(id, text('/review now')).catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(setup.server.posts(/\/prompt$/).map((sent) => sent.body)).toEqual([
      { text: '/review now' },
    ])
  })

  it('fails the turn for any other failure of the command', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    refuse(setup, 'UnknownError', 'Unexpected server error.')
    await expect(setup.connection.prompt(id, text('/review'))).rejects.toThrow(
      'Unexpected server error.',
    )
  })

  it('stops a prompt still on its way once OpenCode starts it', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    let admit = (): void => {}
    setup.server.on(
      'POST',
      /\/prompt$/,
      () => new Promise((resolve) => (admit = () => resolve({ data: {} }))),
    )
    setup.server.on('POST', /\/interrupt$/, () => ({ interrupted: false }))
    const turn = setup.connection.prompt(id, text('hi'))
    await settle()
    await setup.connection.cancel(id)
    admit()
    await settle()
    setup.server.on('POST', /\/interrupt$/, () => {
      queueMicrotask(() =>
        setup.server.push({ type: 'session.execution.interrupted', data: { sessionID: id } }),
      )
      return { interrupted: true }
    })
    setup.server.push({ type: 'session.execution.started', data: { sessionID: id } })
    expect((await turn).stopReason).toBe('cancelled')
    expect(setup.server.posts(/\/interrupt$/)).toHaveLength(2)
  })

  it('lets Stop end a turn nothing runs for', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    setup.server.on('POST', /\/interrupt$/, () => ({ interrupted: false }))
    const turn = setup.connection.prompt(id, text('hi'))
    await settle()
    await setup.connection.cancel(id)
    expect((await turn).stopReason).toBe('cancelled')
  })

  it('cancels a prompt awaiting event-stream reconnection without sending it (#7114)', async () => {
    const setup = await connect()
    const { id } = await session(setup)

    // Drop the SSE stream so prompt() blocks in streaming() while reconnect backs off.
    setup.server.drop()
    await settle()

    const turn = setup.connection.prompt(id, text('cancelled before stream returns'))
    await expect(setup.connection.prompt(id, text('second'))).rejects.toThrow('already running')
    await setup.connection.cancel(id)

    expect(await turn).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })
    expect(setup.server.posts(/\/prompt$/)).toEqual([])
    expect(setup.server.posts(/\/interrupt$/)).toEqual([])

    // Wait for reconnect and confirm the cancelled prompt was never sent and a new turn works.
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(setup.server.posts(/\/prompt$/)).toEqual([])

    setup.server.on('POST', /\/prompt$/, () => {
      queueMicrotask(() =>
        setup.server.push(
          { type: 'session.execution.started', data: { sessionID: id } },
          { type: 'session.execution.succeeded', data: { sessionID: id } },
        ),
      )
      return { data: {} }
    })
    expect((await setup.connection.prompt(id, text('fresh prompt'))).stopReason).toBe('end_turn')
    expect(setup.server.posts(/\/prompt$/).map((sent) => sent.body)).toEqual([
      { text: 'fresh prompt' },
    ])
  })

  it('cancels a prompt while preparing folder offers before posting /prompt (#7114)', async () => {
    const setup = await connect()
    const { id } = await session(setup)

    let releaseOffer = (): void => {}
    setup.connection.invalidateOffers(CWD)
    setup.server.on('GET', /^\/api\/model\?/, async () => {
      await new Promise<void>((resolve) => {
        releaseOffer = resolve
      })
      return { data: [{ ...MODEL, name: 'DeepSeek Flash' }] }
    })
    setup.server.on('POST', /\/interrupt$/, () => ({ interrupted: false }))

    // Slash text triggers offer() inside send() before POST /prompt.
    const turn = setup.connection.prompt(id, text('apply /unknown-skill'))
    await settle()
    await setup.connection.cancel(id)
    releaseOffer()

    expect(await turn).toEqual({ stopReason: 'cancelled', tokens: null, models: [] })
    expect(setup.server.posts(/\/(prompt|command|compact)$/)).toEqual([])
  })

  it('rejects a prompt waiting on stream reconnection when the connection closes (#7114)', async () => {
    const setup = await connect()
    const { id } = await session(setup)

    setup.server.drop()
    await settle()

    const turn = setup.connection.prompt(id, text('closed while reconnecting'))
    setup.connection.close()
    await expect(turn).rejects.toMatchObject({ kind: 'closed' })
    expect(setup.server.posts(/\/prompt$/)).toEqual([])
  })
})

describe('steering', () => {
  it('sends a message into the running turn, and asks for a prompt when none runs', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    expect(await setup.connection.steer(id, text('now?'))).toBe('promptRequired')
    void setup.connection.prompt(id, text('work')).catch(() => {})
    await settle()
    setup.server.push({ type: 'session.execution.started', data: { sessionID: id } })
    expect(await setup.connection.steer(id, text('also this'))).toBe('injected')
    expect(setup.server.posts(/\/prompt$/).at(-1)!.body).toEqual({
      text: 'also this',
      delivery: 'steer',
    })
    // A command is a turn of its own.
    expect(await setup.connection.steer(id, text('/compact'))).toBe('promptRequired')
  })

  it('attaches inline skills when steering a running turn', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/skill\?/, () => ({
      data: [{ id: 'aws', name: 'aws', description: 'AWS' }],
    }))
    const { id } = await session(setup)
    void setup.connection.prompt(id, text('work')).catch(() => {})
    await settle()
    setup.server.push({ type: 'session.execution.started', data: { sessionID: id } })
    expect(await setup.connection.steer(id, text('also apply /aws'))).toBe('injected')
    expect(setup.server.posts(/\/prompt$/).at(-1)!.body).toEqual({
      text: 'also apply /aws',
      skills: [{ id: 'aws' }],
      delivery: 'steer',
    })
  })
})

describe('what a prompt carries', () => {
  const size = async (file: string): Promise<number | null> =>
    file.endsWith('huge.bin') ? 50_000_000 : file.endsWith('gone.txt') ? null : 10

  it('sends images and embedded text inline, and a file or folder by its address', async () => {
    const input = await promptInput(
      [
        { type: 'text', text: 'Look: ' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        {
          type: 'resource',
          resource: { uri: 'file:///work/app/paste.txt', mimeType: 'text/plain', text: 'hi' },
        },
        { type: 'resource_link', uri: 'file:///work/app/src', name: 'src' },
      ],
      size,
    )
    expect(input).toEqual({
      text: 'Look: ',
      files: [
        { uri: 'data:image/png;base64,AAAA', name: 'image.png', source: { type: 'inline' } },
        { uri: 'data:text/plain;base64,aGk=', name: 'paste.txt', source: { type: 'inline' } },
        { uri: 'file:///work/app/src', name: 'src' },
      ],
    })
  })

  it('names what OpenCode cannot attach in the text, for the agent to open itself', async () => {
    const input = await promptInput(
      [
        { type: 'text', text: 'See' },
        { type: 'resource_link', uri: 'https://example.com/page', name: 'page' },
        { type: 'resource_link', uri: 'file:///work/app/huge.bin', name: 'huge.bin' },
        { type: 'resource_link', uri: 'file:///work/app/gone.txt', name: 'gone.txt' },
      ],
      size,
    )
    expect(input).toEqual({
      text: 'See\n\n@https://example.com/page\n@/work/app/huge.bin\n@/work/app/gone.txt',
      files: [],
    })
  })

  it('sends a linked file OpenCode cannot read as its path instead', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    let tries = 0
    setup.server.on('POST', /\/prompt$/, () => {
      if (tries++ === 0)
        throw new ServerError(400, 'InvalidRequestError', 'Unable to read attachment')
      return { data: {} }
    })
    void setup.connection
      .prompt(id, [
        { type: 'text', text: 'Read it' },
        { type: 'resource_link', uri: `file://${import.meta.filename}`, name: 'a.ts' },
      ])
      .catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 50))
    const bodies = setup.server.posts(/\/prompt$/).map((sent) => sent.body)
    expect(bodies).toEqual([
      { text: 'Read it', files: [{ uri: `file://${import.meta.filename}`, name: 'a.ts' }] },
      { text: `Read it\n\n@${import.meta.filename}` },
    ])
  })
})

describe('permission requests', () => {
  const start = async (answer: TestThread['answer']) => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    thread.answer = answer
    const events = as(recorded('permission'), id)
    const asked = events.findIndex((event) => event.type === 'permission.asked')
    void setup.connection.prompt(id, text('run echo')).catch(() => {})
    await settle()
    setup.server.push(...events.slice(0, asked + 1))
    await settle()
    return { setup, id, thread }
  }

  it('asks on the call’s own row, with once, always for what OpenCode would save, and deny', async () => {
    const { setup, id, thread } = await start(() => ({ optionId: 'allow-always' }))
    expect(thread.asked[0]).toMatchObject({
      toolCallId: 'call_82300251e25b4459a6e980c4',
      toolEntryId: 't:call_82300251e25b4459a6e980c4',
      options: [
        { id: 'allow-once', kind: 'allow_once' },
        { id: 'allow-always', kind: 'allow_always', name: 'Always allow `echo *`' },
        { id: 'reject', kind: 'reject_once' },
      ],
    })
    expect(setup.server.posts(/\/permission\//)).toEqual([
      {
        method: 'POST',
        path: `/api/session/${id}/permission/per_1f47a368b001qWrmUbRm0YyF8E/reply`,
        body: { decision: 'always' },
      },
    ])
  })

  it('offers always only for a command that later words cannot turn into a write', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    thread.answer = () => ({ optionId: 'reject' })
    const offered = async (action: string, save: string[]) => {
      setup.server.push({
        type: 'permission.asked',
        data: { id: `per_${thread.asked.length}`, sessionID: id, action, resources: ['x'], save },
      })
      await settle()
      return thread.asked.at(-1)!.options.some((option) => option.kind === 'allow_always')
    }
    expect(await offered('shell', ['git status *'])).toBe(true)
    expect(await offered('shell', ['pnpm test *', 'git diff *'])).toBe(false)
    expect(await offered('shell', ['git stash show *'])).toBe(false)
    expect(await offered('shell', ['git add -f .env'])).toBe(false)
    expect(await offered('shell', ['awk *'])).toBe(false)
    expect(await offered('shell', ['*'])).toBe(false)
    expect(await offered('edit', ['*'])).toBe(true)
    expect(thread.asked).toHaveLength(7)
  })

  it('answers once, and denies with what the user wrote', async () => {
    const once = await start(() => ({ optionId: 'allow-once' }))
    expect(once.setup.server.posts(/\/permission\//)[0]!.body).toEqual({ decision: 'once' })
    const denied = await start(() => ({ optionId: 'reject', note: ' use ls instead ' }))
    expect(denied.setup.server.posts(/\/permission\//)[0]!.body).toEqual({
      decision: 'reject',
      message: 'use ls instead',
    })
    const dismissed = await start(() => 'cancelled')
    expect(dismissed.setup.server.posts(/\/permission\//)[0]!.body).toEqual({ decision: 'reject' })
  })

  it('takes the card back once the request is answered elsewhere or its turn ends', async () => {
    const { setup, id, thread } = await start(() => new Promise(() => {}))
    expect(thread.asked).toHaveLength(1)
    setup.server.push({ type: 'session.execution.interrupted', data: { sessionID: id } })
    await settle()
    expect(setup.server.posts(/\/permission\//)).toEqual([])
  })

  it('never approves for a session no thread shows', async () => {
    const setup = await connect()
    const { sessionId } = await setup.connection.newSession(CWD, { hidden: 'titles' })
    setup.server.push({
      type: 'permission.asked',
      data: { id: 'per_1', sessionID: sessionId, action: 'shell', resources: ['rm -rf /'] },
    })
    await settle()
    expect(setup.server.posts(/\/permission\//).map((sent) => sent.body)).toEqual([
      { decision: 'reject' },
    ])
  })
})

describe('questions', () => {
  const form = (): FormInfo =>
    (
      recorded('question').find((event) => event.type === 'form.created')!.data as {
        form: FormInfo
      }
    ).form

  it('asks a question form as one card on the call that asked', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    thread.answer = () => ({
      answers: [
        { question: 0, choices: [1] },
        { question: 1, choices: [0, 2], text: ' plum ' },
      ],
    })
    const events = as(recorded('question'), id)
    const created = events.findIndex((event) => event.type === 'form.created')
    void setup.connection.prompt(id, text('ask me')).catch(() => {})
    await settle()
    setup.server.push(...events.slice(0, created + 1))
    await settle()
    expect(thread.asked[0]).toMatchObject({
      toolEntryId: 't:call_90c9742ed55449c28df3d7f9',
      questions: [
        {
          header: 'Favorite color',
          question: 'Which color do you prefer?',
          multiSelect: false,
          allowsText: true,
          options: [
            { label: 'Red', description: 'Warm, bold tone' },
            { label: 'Green' },
            { label: 'Blue' },
          ],
        },
        { header: 'Favorite fruits', multiSelect: true },
      ],
    })
    expect(setup.server.posts(/\/form\//)).toEqual([
      {
        method: 'POST',
        path: `/api/session/${id}/form/frm_1f47b7f0400177aOnxjwvTtH2R/reply`,
        body: { answer: { q0: 'Green', q1: ['Apple', 'Kiwi', 'plum'] } },
      },
    ])
  })

  it('cancels the form when the card is dismissed or left without an answer', async () => {
    const dismissals: PermissionAnswer[] = ['cancelled', { answers: [] }]
    for (const answer of dismissals) {
      const setup = await connect()
      const { id, thread } = await session(setup)
      thread.answer = () => answer
      setup.server.push({ type: 'form.created', data: { form: { ...form(), sessionID: id } } })
      await settle()
      expect(setup.server.posts(/\/form\//)).toEqual([
        {
          method: 'DELETE',
          path: `/api/session/${id}/form/frm_1f47b7f0400177aOnxjwvTtH2R`,
          body: undefined,
        },
      ])
    }
  })

  it('answers the first question from a client that only picks an option', () => {
    expect(questionAnswer(form(), { optionId: 'answer:2' })).toEqual({ q0: 'Blue' })
    expect(questionAnswer(form(), { optionId: 'other' })).toBeNull()
  })

  it('shows any other form as fields to fill in, or a page to open', () => {
    const fields: FormInfo = {
      id: 'frm_1',
      sessionID: SES,
      title: 'Linear',
      fields: [
        { key: 'team', type: 'string', title: 'Team', required: true },
        { key: 'size', type: 'integer', minimum: 1 },
        { key: 'kind', type: 'string', options: [{ value: 'bug', label: 'Bug' }] },
        { key: 'secret', type: 'string', hidden: true },
      ],
    }
    expect(formElicitation(fields)).toEqual({
      kind: 'form',
      server: 'Linear',
      message: '',
      fields: [
        { key: 'team', title: 'Team', required: true, type: 'text' },
        { key: 'size', title: 'size', required: false, type: 'number', integer: true, minimum: 1 },
        {
          key: 'kind',
          title: 'kind',
          required: false,
          type: 'choice',
          choices: [{ value: 'bug', label: 'Bug' }],
        },
      ],
    })
    expect(
      formElicitation({
        ...fields,
        fields: [
          {
            key: 'page',
            type: 'external',
            url: 'https://example.com/auth',
            description: 'Sign in',
          },
        ],
      }),
    ).toEqual({
      kind: 'url',
      server: 'Linear',
      message: 'Sign in',
      url: 'https://example.com/auth',
    })
  })
})

describe('subagents', () => {
  it('shows a session OpenCode starts under one of Kettu’s as that session’s subagent', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    const events = as(recorded('subagent'), id)
    const child = 'ses_e0b81a6cfffeyRXjU50Wxzf0f7'
    void setup.connection.prompt(id, text('use a subagent'))
    await settle()
    const created = events.findIndex(
      (event) => event.type === 'session.created' && event !== events[0],
    )
    setup.server.push(...events.slice(1, created + 2))
    expect(thread.effects.filter((effect) => effect.kind === 'subagent')).toEqual([
      {
        kind: 'subagent',
        sessionId: child,
        title: 'Read note.txt content',
        canCancel: true,
        state: { kind: 'running' },
      },
      { kind: 'subagent', sessionId: child, description: 'explore' },
    ])
    expect(setup.connection.rootOf(child)).toBe(id)

    // Its own events wait for the thread the host gives it.
    setup.server.push(...events.slice(created + 2))
    const own = new TestThread(child)
    setup.connection.register(child, own)
    expect(own.lines.filter((line) => line.startsWith('tool'))).toEqual([
      "tool completed read Read file 'note.txt'",
      'tool completed execute od -c /work/app/note.txt && ls -l /work/app/note.txt',
    ])
    expect(thread.effects.filter((effect) => effect.kind === 'subagent').at(-1)).toEqual({
      kind: 'subagent',
      sessionId: child,
      state: {
        kind: 'idle',
        stopReason: 'end_turn',
        error: null,
        tokens: expect.objectContaining({ output: 49 + 68 + 60, thought: 73 }),
      },
    })
  })

  it('shows the turn OpenCode starts itself when the subagent reports', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    const turn = setup.connection.prompt(id, text('use a subagent'))
    await settle()
    setup.server.push(...as(recorded('subagent'), id).slice(1))
    expect((await turn).stopReason).toBe('end_turn')
    const turns = thread.effects.flatMap((effect) => (effect.kind === 'agentTurn' ? [effect] : []))
    expect(turns.map((effect) => effect.phase)).toEqual(['started', 'ended'])
    expect(turns[1]).toMatchObject({ result: { stopReason: 'end_turn' } })
  })

  it('ends a prompt that crosses such a turn together with it', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    setup.server.push({ type: 'session.execution.started', data: { sessionID: id } })
    const turn = setup.connection.prompt(id, text('and this'))
    await settle()
    setup.server.push({ type: 'session.execution.succeeded', data: { sessionID: id } })
    expect((await turn).stopReason).toBe('end_turn')
    expect(
      thread.effects.flatMap((effect) => (effect.kind === 'agentTurn' ? [effect.phase] : [])),
    ).toEqual(['started', 'joined'])
  })

  it('多子代理最后一个完成时通过交接保活与 session.inbox.enqueued 消除 0ms 释放竞态并可靠回流主窗口 (#4378)', async () => {
    const setup = await connect(new FakeServer(), { handoffMs: 200 })
    const { id, thread } = await session(setup)

    // 模拟宿主会话层状态与挂起的 releaseAfterIdle 0ms 释放定时器：任一时刻只要 holdReason 变 null 就立即拆连。
    const workingChildren = new Set<string>()
    let background = false
    let agentTurnActive = false
    let promptTurnActive = true
    let releaseTimer: ReturnType<typeof setTimeout> | null = null
    let released = false
    const checkRelease = (): void => {
      if (releaseTimer) {
        clearTimeout(releaseTimer)
        releaseTimer = null
      }
      const held = promptTurnActive || agentTurnActive || background || workingChildren.size > 0
      if (held || released) return
      releaseTimer = setTimeout(() => {
        releaseTimer = null
        if (promptTurnActive || agentTurnActive || background || workingChildren.size > 0) return
        released = true
        void setup.connection.closeSession(id)
      }, 0)
    }
    const baseApply = thread.apply.bind(thread)
    thread.apply = (output) => {
      baseApply(output)
      for (const effect of output.effects) {
        if (effect.kind === 'backgroundRunning') background = effect.running
        else if (effect.kind === 'subagent' && effect.state) {
          if (effect.state.kind === 'running') workingChildren.add(effect.sessionId)
          else workingChildren.delete(effect.sessionId)
        } else if (effect.kind === 'agentTurn') {
          if (effect.phase === 'started') agentTurnActive = true
          else if (effect.phase === 'ended' || effect.phase === 'failed') agentTurnActive = false
        }
        checkRelease()
      }
    }

    const firstTurn = setup.connection.prompt(id, text('dispatch two subagents'))
    await settle()
    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: id } },
      {
        type: 'session.created',
        data: { sessionID: 'ses_child_1', parentID: id, title: 'Worker 1' },
      },
      { type: 'session.execution.started', data: { sessionID: 'ses_child_1' } },
      {
        type: 'session.created',
        data: { sessionID: 'ses_child_2', parentID: id, title: 'Worker 2' },
      },
      { type: 'session.execution.started', data: { sessionID: 'ses_child_2' } },
      { type: 'session.execution.succeeded', data: { sessionID: id } },
    )
    expect((await firstTurn).stopReason).toBe('end_turn')
    promptTurnActive = false
    checkRelease()
    expect(workingChildren.size).toBe(2)

    // 第一个子代理完成并回流总结。
    setup.server.push(
      { type: 'session.execution.succeeded', data: { sessionID: 'ses_child_1' } },
      {
        type: 'session.inbox.enqueued',
        data: {
          inboxID: 'msg_in_1',
          sessionID: id,
          item: {
            type: 'synthetic',
            payload: { metadata: { source: 'subagent', childID: 'ses_child_1' } },
          },
        },
      },
      { type: 'session.execution.started', data: { sessionID: id } },
      { type: 'session.inbox.delivered', data: { sessionID: id, inboxID: 'msg_in_1' } },
      {
        type: 'session.text.ended',
        data: { sessionID: id, assistantMessageID: 'msg_sum_1', ordinal: 0, text: 'Worker 1 done' },
      },
      { type: 'session.execution.succeeded', data: { sessionID: id } },
    )
    await settle()
    expect(released).toBe(false)

    // 最后一个子代理完成：刻意跨过宏任务 tick 才推送 session.inbox.enqueued，验证 0ms 释放定时器不会拆连。
    setup.server.push({ type: 'session.execution.succeeded', data: { sessionID: 'ses_child_2' } })
    expect(workingChildren.size).toBe(0)
    expect(background).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(released).toBe(false)

    // 收到 `<subagent>` 入队事件后立即进入 own turn 并解除 backgroundRunning，跨宏任务等待 execution.started 同样不会释放。
    setup.server.push({
      type: 'session.inbox.enqueued',
      data: {
        inboxID: 'msg_in_2',
        sessionID: id,
        item: {
          type: 'synthetic',
          payload: { metadata: { source: 'subagent', childID: 'ses_child_2' } },
        },
      },
    })
    expect(agentTurnActive).toBe(true)
    expect(background).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(released).toBe(false)

    // 主会话真正启动并输出最后一个子代理的最终总结，期间未误发任何 interrupt。
    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: id } },
      { type: 'session.inbox.delivered', data: { sessionID: id, inboxID: 'msg_in_2' } },
      {
        type: 'session.text.ended',
        data: {
          sessionID: id,
          assistantMessageID: 'msg_sum_2',
          ordinal: 0,
          text: 'All workers finished: Worker 2 summary',
        },
      },
      { type: 'session.execution.succeeded', data: { sessionID: id } },
    )
    expect(setup.server.posts(/\/interrupt$/)).toEqual([])
    expect(thread.lines).toContain('agent All workers finished: Worker 2 summary')
    expect(
      thread.effects.flatMap((effect) => (effect.kind === 'agentTurn' ? [effect.phase] : [])),
    ).toEqual(['started', 'ended', 'started', 'ended'])

    // 全部汇总真正结束后才允许挂起的 releaseAfterIdle 释放。
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(released).toBe(true)
  })

  it('子代理交接超时时按服务端 /inbox 与 /active 状态兜底唤醒或释放保活 (#4378)', async () => {
    // 场景 A：子代理结束后服务端既无 active 也无 inbox，超时后自动释放 backgroundRunning 避免永久卡住。
    const idleSetup = await connect(new FakeServer(), { handoffMs: 25 })
    const idleMain = await session(idleSetup)
    idleSetup.server.push(
      { type: 'session.created', data: { sessionID: 'ses_c_idle', parentID: idleMain.id } },
      { type: 'session.execution.started', data: { sessionID: 'ses_c_idle' } },
      { type: 'session.execution.succeeded', data: { sessionID: 'ses_c_idle' } },
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(
      idleMain.thread.effects
        .filter((effect) => effect.kind === 'backgroundRunning')
        .map((effect) => effect.running),
    ).toEqual([true, false])

    // 场景 B：SSE 漏掉 session.inbox.enqueued 但服务端 /inbox 存在待处理项，超时核验自动补开 own turn。
    const queuedSetup = await connect(new FakeServer(), { handoffMs: 25 })
    const queuedMain = await session(queuedSetup)
    queuedSetup.server.on('GET', /\/inbox$/, () => ({
      data: [{ id: 'msg_missed_subagent', type: 'synthetic' }],
    }))
    queuedSetup.server.push(
      { type: 'session.created', data: { sessionID: 'ses_c_missed', parentID: queuedMain.id } },
      { type: 'session.execution.started', data: { sessionID: 'ses_c_missed' } },
      { type: 'session.execution.succeeded', data: { sessionID: 'ses_c_missed' } },
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(
      queuedMain.thread.effects.flatMap((effect) =>
        effect.kind === 'agentTurn' ? [effect.phase] : [],
      ),
    ).toEqual(['started'])
    expect(
      queuedMain.thread.effects
        .filter((effect) => effect.kind === 'backgroundRunning')
        .map((effect) => effect.running),
    ).toEqual([true, false])
  })
})

describe('sessions OpenCode has', () => {
  it('opens one again, and reads one that is gone as gone', async () => {
    const setup = await connect()
    const { config } = await setup.connection.resumeSession(SES, CWD, {})
    expect(config.map((option) => option.id)).toEqual(['model', 'effort', 'mode'])
    setup.server.on('GET', /^\/api\/session\/ses_gone$/, () => {
      throw new ServerError(404, 'SessionNotFoundError', 'Session not found: ses_gone')
    })
    await expect(setup.connection.resumeSession('ses_gone', CWD, {})).rejects.toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
  })

  it('replays the history of one Kettu has no thread for, page by page', async () => {
    const setup = await connect()
    const messages = storedMessages('tools')
    setup.server.on('GET', /\/message\?/, ({ path }) =>
      path.includes('cursor=next')
        ? { data: messages.slice(3), cursor: {} }
        : { data: messages.slice(0, 3), cursor: { next: 'next' } },
    )
    const thread = new TestThread(SES)
    thread.replaying = true
    setup.connection.register(SES, thread)
    await setup.connection.loadSession(SES, CWD, {})
    expect(thread.lines.filter((line) => line.startsWith('tool'))).toHaveLength(4)
    expect(thread.lines[0]).toMatch(/^user Do exactly this/)
    expect(
      setup.server.sent.filter((sent) => /\/message\?/.test(sent.path)).map((sent) => sent.path),
    ).toEqual([
      `/api/session/${SES}/message?order=asc&limit=100`,
      `/api/session/${SES}/message?cursor=next`,
    ])
  })

  it('replays a long history in slices, live events after it, and stops when told', async () => {
    const setup = await connect()
    const messages = Array.from({ length: 3_000 }, (_, i) => ({
      type: 'user' as const,
      id: `msg_${i}`,
      text: `Prompt ${i}`,
    }))
    setup.server.on('GET', /\/message\?/, () => ({ data: messages, cursor: {} }))
    const turnOfLoop = () => new Promise<void>((resolve) => setImmediate(resolve))
    const halfway = async (thread: TestThread): Promise<void> => {
      const until = Date.now() + 10_000
      while (thread.state.order.length === 0 && Date.now() < until) await turnOfLoop()
      expect(thread.state.order.length).toBeGreaterThan(0)
      expect(thread.state.order.length).toBeLessThan(3_000)
    }
    const thread = new TestThread(SES)
    thread.replaying = true
    setup.connection.register(SES, thread)
    const loading = setup.connection.loadSession(SES, CWD, {})
    await halfway(thread)
    setup.server.push({
      type: 'session.text.ended',
      data: { sessionID: SES, assistantMessageID: 'msg_live', ordinal: 0, text: 'Live reply' },
    })
    await loading
    thread.replaying = false
    await turnOfLoop()
    await turnOfLoop()
    expect(thread.state.order).toHaveLength(3_001)
    expect(thread.state.byId[thread.state.order.at(-1)!]).toMatchObject({ markdown: 'Live reply' })

    const stopped = new TestThread(SES)
    stopped.replaying = true
    setup.connection.register(SES, stopped)
    const abort = new AbortController()
    const again = setup.connection.loadSession(SES, CWD, { signal: abort.signal })
    again.catch(() => {})
    await halfway(stopped)
    abort.abort(new Error('stop'))
    await expect(again).rejects.toThrow('stop')
    expect(stopped.state.order.length).toBeLessThan(3_000)
  })

  it('lists a folder’s own sessions, not its subagents’ or the ones Kettu keeps hidden', async () => {
    const setup = await connect()
    const hidden = await setup.connection.newSession(CWD, { hidden: 'titles' })
    setup.server.on('GET', /^\/api\/session\?/, () => ({
      data: [
        { ...setup.server.info('ses_a'), title: 'A' },
        { ...setup.server.info('ses_child'), parentID: 'ses_a' },
        setup.server.info(hidden.sessionId),
      ],
      cursor: { next: 'more' },
    }))
    expect(await setup.connection.listSessions(CWD, null)).toEqual({
      sessions: [
        { sessionId: 'ses_a', title: 'A', updatedAt: '1970-01-01T00:00:00.002Z', cwd: CWD },
      ],
      // OpenCode names a next page even after the last one, so only a full page has more.
      nextCursor: null,
    })
    setup.server.on('GET', /^\/api\/session\?/, () => ({
      data: Array.from({ length: 100 }, (_, n) => setup.server.info(`ses_p${n}`)),
      cursor: { next: 'more' },
    }))
    expect((await setup.connection.listSessions(CWD, null)).nextCursor).toBe('more')
    expect(setup.server.sent.at(-1)!.path).toBe(
      '/api/session?directory=%2Fwork%2Fapp&parentID=null&limit=100',
    )
  })

  it('deletes a hidden session it made, and nothing for one that only listed options', async () => {
    const setup = await connect()
    const made = await setup.connection.newSession(CWD, { hidden: 'side' })
    await setup.connection.removeHidden(made.sessionId, () => {})
    expect(setup.server.posts(/^\/api\/session\/ses_1$/)).toEqual([
      { method: 'DELETE', path: '/api/session/ses_1', body: undefined },
    ])
  })
})

describe('stored sessions', () => {
  it('are read from the server that runs them, for what its own version wrote', async () => {
    const setup = await connect()
    setup.server.on('GET', /\/message\?cursor=older$/, () => ({ data: [], cursor: {} }))
    setup.server.on('GET', /\/message$/, () => ({
      data: [{ id: 'msg_2', type: 'idle' }],
      cursor: { next: 'older' },
    }))
    setup.server.on('GET', /\/message\/msg_2_4$/, () => ({ data: { id: 'msg_2_4' } }))
    const { stored } = setup.connection
    expect(await stored.messages(SES, null)).toEqual({
      messages: [{ id: 'msg_2', type: 'idle' }],
      next: 'older',
    })
    expect(await stored.messages(SES, 'older')).toEqual({ messages: [], next: null })
    expect(await stored.message(SES, 'msg_2_4')).toEqual({ id: 'msg_2_4' })
    expect(await stored.session(SES)).toMatchObject({ id: SES })
  })

  it('answer nothing for an id that is not one, or a session the server cannot read', async () => {
    const setup = await connect()
    const before = setup.server.sent.length
    expect(await setup.connection.stored.session('../config')).toBeNull()
    expect(await setup.connection.stored.message(SES, 'msg_1/../../x')).toBeNull()
    expect(await setup.connection.stored.messages(SES, 'a b')).toBeNull()
    expect(setup.server.sent.length).toBe(before)
    setup.server.on('GET', /^\/api\/session\/ses_gone$/, () => {
      throw new ServerError(404, 'SessionNotFoundError', 'Session not found')
    })
    expect(await setup.connection.stored.session('ses_gone')).toBeNull()
  })
})

describe('forks', () => {
  const HISTORY: MessageInfo[] = [
    { type: 'user', id: 'msg_u1', text: 'one' },
    { type: 'assistant', id: 'msg_a1', content: [{ type: 'text', text: 'First reply' }] },
    { type: 'idle', id: 'msg_i1', outcome: 'succeeded' },
    { type: 'user', id: 'msg_u2', text: 'two' },
    { type: 'assistant', id: 'msg_a2', content: [{ type: 'text', text: 'Second reply' }] },
    { type: 'idle', id: 'msg_i2', outcome: 'succeeded' },
  ]

  const forked = async (point?: { messageId: string; text: string; occurrence: number }) => {
    const setup = await connect()
    setup.server.on('GET', /\/message\?/, () => ({ data: HISTORY, cursor: {} }))
    setup.server.on('POST', /\/fork$/, () => ({ data: setup.server.info('ses_fork') }))
    const fork = await setup.connection.forkSession(SES, CWD, {}, point)
    return { fork, body: setup.server.posts(/\/fork$/)[0]!.body }
  }

  it('copies the whole session without a point', async () => {
    const { fork, body } = await forked()
    expect(fork.sessionId).toBe('ses_fork')
    expect(body).toEqual({})
  })

  it('ends a fork with the reply it is taken at: before the message after that turn', async () => {
    expect(
      (await forked({ messageId: 'msg_a1', text: 'First reply', occurrence: 1 })).body,
    ).toEqual({
      before: 'msg_u2',
    })
    // The latest reply has nothing after its turn, so the whole session is copied.
    expect((await forked({ messageId: 'msg_a2.1', text: 'x', occurrence: 1 })).body).toEqual({})
  })

  it('finds by its text a reply an earlier connection gave another id', async () => {
    const { body } = await forked({ messageId: 'acp-7', text: 'First reply', occurrence: 1 })
    expect(body).toEqual({ before: 'msg_u2' })
    await expect(forked({ messageId: 'acp-7', text: 'Never said', occurrence: 1 })).rejects.toThrow(
      'no longer has that reply',
    )
  })

  it('lowers effort on a hidden suggestion fork without mutating the parent session', async () => {
    const setup = await connect()
    const { id: parentId, thread: parentThread } = await session(setup)
    await setup.connection.setConfigOption(parentId, 'effort', 'high')
    const parentPostsBefore = setup.server.posts(
      new RegExp(`^/api/session/${parentId}/model$`),
    ).length

    setup.server.on('POST', /\/fork$/, () => ({
      data: {
        ...setup.server.info('ses_suggest_fork'),
        model: { id: MODEL.id, providerID: MODEL.providerID, variant: 'high' },
      },
    }))

    const fork = await setup.connection.forkSession(parentId, CWD, { hidden: 'suggest' })
    expect(fork.sessionId).toBe('ses_suggest_fork')
    expect(fork.config.find((o) => o.id === 'effort')?.value).toBe('high')

    const updated = await setup.connection.setConfigOption(fork.sessionId, 'effort', 'low')
    expect(updated.find((o) => o.id === 'effort')?.value).toBe('low')
    expect(setup.server.posts(/^\/api\/session\/ses_suggest_fork\/model$/)).toEqual([
      {
        method: 'POST',
        path: '/api/session/ses_suggest_fork/model',
        body: { model: { id: MODEL.id, providerID: MODEL.providerID, variant: 'low' } },
      },
    ])

    // Parent session receives no model mutation or config patch from the hidden suggestion fork.
    expect(setup.server.posts(new RegExp(`^/api/session/${parentId}/model$`))).toHaveLength(
      parentPostsBefore,
    )
    expect(parentThread.state.session.config).toEqual([])
    expect(parentThread.effects).toEqual([])

    await setup.connection.removeHidden(fork.sessionId, () => {})
    expect(setup.server.posts(/^\/api\/session\/ses_suggest_fork$/)).toEqual([
      { method: 'DELETE', path: '/api/session/ses_suggest_fork', body: undefined },
    ])
  })

  it('switches a forked session to providerLaunch.opencodeProviderEntry.modelRef without mutating its parent', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/model\?/, () => ({
      data: [
        {
          ...MODEL,
          name: 'DeepSeek Flash',
          variants: [{ id: 'low' }, { id: 'high' }],
          limit: { context: 1000 },
        },
        {
          id: 'model-a',
          providerID: 'kettu_provider_a',
          name: 'Model A',
          variants: [{ id: 'high' }],
          limit: { context: 32_000 },
        },
        {
          id: 'model-b',
          providerID: 'kettu_provider_b',
          name: 'Model B',
          variants: [{ id: 'low' }, { id: 'max' }],
          limit: { context: 64_000 },
        },
      ],
    }))
    const { id: parentId } = await session(setup)
    const parentPostsBefore = setup.server.posts(
      new RegExp(`^/api/session/${parentId}/model$`),
    ).length

    setup.server.on('POST', /\/fork$/, () => ({
      data: {
        ...setup.server.info('ses_side_fork'),
        agent: 'plan',
        model: { id: 'model-a', providerID: 'kettu_provider_a', variant: 'high' },
      },
    }))

    const targetRef = { providerID: 'kettu_provider_b', id: 'model-b' }
    const fork = await setup.connection.forkSession(parentId, CWD, {
      hidden: 'side',
      providerLaunch: {
        env: {},
        opencodeProviderEntry: {
          providerKey: 'kettu_provider_b',
          modelRef: targetRef,
          config: {},
        },
      },
    })

    expect(fork.sessionId).toBe('ses_side_fork')
    expect(setup.server.posts(/^\/api\/session\/ses_side_fork\/model$/)).toEqual([
      {
        method: 'POST',
        path: '/api/session/ses_side_fork/model',
        body: { model: targetRef },
      },
    ])
    expect(setup.server.posts(new RegExp(`^/api/session/${parentId}/model$`))).toHaveLength(
      parentPostsBefore,
    )

    const modelOpt = fork.config.find((o) => o.id === 'model')
    expect(modelOpt?.value).toBe('kettu_provider_b/model-b')
    expect(modelOpt?.choices?.map((c) => c.value)).toEqual(['deepseek/deepseek-flash'])
    const effortOpt = fork.config.find((o) => o.id === 'effort')
    expect(effortOpt?.value).toBe('default')
    expect(effortOpt?.choices?.map((c) => c.value)).toEqual(['low', 'max', 'default'])
    expect(fork.config.find((o) => o.id === 'mode')?.value).toBe('plan')

    const updated = await setup.connection.setConfigOption(fork.sessionId, 'effort', 'max')
    expect(updated.find((o) => o.id === 'effort')?.value).toBe('max')
    expect(setup.server.posts(/^\/api\/session\/ses_side_fork\/model$/).at(-1)).toEqual({
      method: 'POST',
      path: '/api/session/ses_side_fork/model',
      body: { model: { ...targetRef, variant: 'max' } },
    })
  })

  it('switches an official-model parent fork to the custom provider model on visible forks', async () => {
    const setup = await connect()
    setup.server.on('GET', /^\/api\/model\?/, () => ({
      data: [
        { ...MODEL, name: 'DeepSeek Flash', variants: [{ id: 'high' }] },
        { id: 'custom-reasoner', providerID: 'kettu_custom', name: 'Custom Reasoner' },
      ],
    }))
    setup.server.on('POST', /\/fork$/, () => ({
      data: {
        ...setup.server.info('ses_custom_fork'),
        model: { ...MODEL, variant: 'high' },
      },
    }))

    const targetRef = { providerID: 'kettu_custom', id: 'custom-reasoner' }
    const fork = await setup.connection.forkSession(SES, CWD, {
      providerLaunch: {
        env: {},
        opencodeProviderEntry: {
          providerKey: 'kettu_custom',
          modelRef: targetRef,
          config: {},
        },
      },
    })

    expect(setup.server.posts(/^\/api\/session\/ses_custom_fork\/model$/)).toEqual([
      {
        method: 'POST',
        path: '/api/session/ses_custom_fork/model',
        body: { model: targetRef },
      },
    ])
    expect(fork.config.find((o) => o.id === 'model')?.value).toBe('kettu_custom/custom-reasoner')
  })

  it('keeps the inherited or default model when forkSession has no opencodeProviderEntry modelRef', async () => {
    const setup = await connect()
    setup.server.on('POST', /\/fork$/, () => ({
      data: {
        ...setup.server.info('ses_inherited_fork'),
        model: { id: 'gpt', providerID: 'openai', variant: 'high' },
      },
    }))

    const inherited = await setup.connection.forkSession(SES, CWD, {})
    expect(setup.server.posts(/^\/api\/session\/ses_inherited_fork\/model$/)).toEqual([])
    expect(inherited.config.find((o) => o.id === 'model')?.value).toBe('openai/gpt')
    expect(inherited.config.find((o) => o.id === 'effort')?.value).toBe('high')

    setup.server.on('POST', /\/fork$/, () => ({
      data: setup.server.info('ses_default_fork'),
    }))

    const fallback = await setup.connection.forkSession(SES, CWD, {
      providerLaunch: { env: {} },
    })
    expect(setup.server.posts(/^\/api\/session\/ses_default_fork\/model$/)).toEqual([])
    expect(fallback.config.find((o) => o.id === 'model')?.value).toBe('deepseek/deepseek-flash')
  })

  it('keeps the forked session model and logs a warning if switching to providerLaunch modelRef fails', async () => {
    const setup = await connect()
    setup.server.on('POST', /\/fork$/, () => ({
      data: {
        ...setup.server.info('ses_failed_switch'),
        model: { id: 'gpt', providerID: 'openai', variant: 'high' },
      },
    }))
    setup.server.on('POST', /^\/api\/session\/ses_failed_switch\/model$/, () => {
      throw new ServerError(400, 'ModelNotFoundError', 'Unknown model')
    })

    const fork = await setup.connection.forkSession(SES, CWD, {
      hidden: 'side',
      providerLaunch: {
        env: {},
        opencodeProviderEntry: {
          providerKey: 'kettu_missing',
          modelRef: { providerID: 'kettu_missing', id: 'missing-model' },
          config: {},
        },
      },
    })

    expect(setup.server.posts(/^\/api\/session\/ses_failed_switch\/model$/)).toEqual([
      {
        method: 'POST',
        path: '/api/session/ses_failed_switch/model',
        body: { model: { providerID: 'kettu_missing', id: 'missing-model' } },
      },
    ])
    expect(fork.config.find((o) => o.id === 'model')?.value).toBe('openai/gpt')
    expect(fork.config.find((o) => o.id === 'effort')?.value).toBe('high')
    expect(setup.log.some((entry) => entry.includes('kettu_missing/missing-model'))).toBe(true)
  })
})

describe('edit from a message', () => {
  const HISTORY: MessageInfo[] = [
    { type: 'user', id: 'msg_u1', text: 'one' },
    { type: 'assistant', id: 'msg_a1', content: [{ type: 'text', text: 'First reply' }] },
    { type: 'user', id: 'msg_u2', text: '<kettu-guide>\nguide\n</kettu-guide>\n\ntwo' },
    { type: 'assistant', id: 'msg_a2', content: [{ type: 'text', text: 'Second reply' }] },
    { type: 'user', id: 'msg_u3', text: 'two' },
  ]
  const point = (ref: string | null, text: string, occurrence = 1) => ({ ref, text, occurrence })
  const changes = (setup: Setup) =>
    setup.server.posts(/\/revert/).map((sent) => [sent.method, sent.path, sent.body])

  it('hears the id OpenCode gives each prompt, for an edit to find it by', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    setup.server.on('POST', /\/prompt$/, () => {
      queueMicrotask(() => setup.server.push(...as(recorded('turn'), id)))
      return { data: { id: 'msg_u9', sessionID: id, type: 'user' } }
    })
    const heard: string[] = []
    await setup.connection.prompt(id, text('Read note.txt'), (ref) => heard.push(ref))
    expect(heard).toEqual(['msg_u9'])
  })

  it('stages the revert as the edit goes back, clears it for Put back and commits it', async () => {
    const setup = await connect()
    await setup.connection.stageRewind(SES, CWD, point('msg_u2', 'two'))
    await setup.connection.unstageRewind(SES)
    setup.server.on('GET', /^\/api\/session\/ses_1$/, () => ({
      data: { ...setup.server.info(SES), revert: { messageID: 'msg_u2' } },
    }))
    expect(await setup.connection.rewindSession(SES, CWD, point('msg_u2', 'two'))).toEqual({
      sessionId: SES,
    })
    expect(changes(setup)).toEqual([
      ['POST', `/api/session/${SES}/revert/stage`, { messageID: 'msg_u2', files: true }],
      ['DELETE', `/api/session/${SES}/revert`, undefined],
      ['POST', `/api/session/${SES}/revert/commit`, undefined],
    ])
  })

  it('finds by its text a message the session has under another id, or none', async () => {
    const setup = await connect()
    setup.server.on('GET', /\/message\?/, () => ({ data: HISTORY, cursor: {} }))
    setup.server.on('POST', /\/revert\/stage$/, ({ body }) => {
      if ((body as { messageID: string }).messageID !== 'msg_gone') return { data: body }
      throw new ServerError(404, 'MessageNotFoundError', 'Message not found')
    })
    // A prompt the guide went ahead of still holds the line.
    await setup.connection.stageRewind(SES, CWD, point('msg_gone', 'two', 2))
    await setup.connection.stageRewind(SES, CWD, point(null, 'two', 1))
    expect(changes(setup).map(([, , body]) => body)).toEqual([
      { messageID: 'msg_gone', files: true },
      { messageID: 'msg_u3', files: true },
      { messageID: 'msg_u2', files: true },
    ])
    const missingErr = await setup.connection
      .stageRewind(SES, CWD, point(null, 'never sent'))
      .catch((error: unknown) => error)
    expect(missingErr).toBeInstanceOf(RewindPointMissingError)
    expect(missingErr).toMatchObject({
      kind: 'agent_error',
      message: expect.stringMatching(/no longer/),
    })
  })

  it('stages a revert cleared elsewhere again without the files before it commits', async () => {
    const setup = await connect()
    await setup.connection.rewindSession(SES, CWD, point('msg_u2', 'two'))
    expect(changes(setup)).toEqual([
      ['POST', `/api/session/${SES}/revert/stage`, { messageID: 'msg_u2', files: false }],
      ['POST', `/api/session/${SES}/revert/commit`, undefined],
    ])
  })

  it('fails with OpenCode’s words when it is busy, staging nothing', async () => {
    const setup = await connect()
    setup.server.on('POST', /\/revert\/stage$/, () => {
      throw new ServerError(409, 'SessionBusyError', 'Session is busy')
    })
    await expect(
      setup.connection.stageRewind(SES, CWD, point('msg_u2', 'two')),
    ).rejects.toMatchObject({ kind: 'agent_error', message: 'Session is busy' })
  })
})

describe('a dropped event stream', () => {
  it('reads what it missed once it is back, and ends a turn that ended meanwhile', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    const turn = setup.connection.prompt(id, text('Read note.txt'))
    await settle()
    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: id } },
      {
        type: 'session.text.delta',
        data: { sessionID: id, assistantMessageID: 'msg_a1', ordinal: 0, delta: 'Half a re' },
      },
    )
    expect(thread.lines).toEqual(['agent streaming Half a re'])

    setup.server.on('GET', /\/message\?/, () => ({
      // The latest page comes newest first.
      data: [
        { type: 'idle', id: 'msg_i1', outcome: 'succeeded' },
        {
          type: 'assistant',
          id: 'msg_a1',
          model: MODEL,
          content: [{ type: 'text', text: 'Half a reply, now whole.' }],
          finish: 'stop',
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 100, write: 0 } },
          time: { created: Date.now() + 1000, completed: Date.now() + 2000 },
        },
        { type: 'user', id: 'msg_u1', text: 'Read note.txt' },
        // Whole long before the stream dropped: the thread has it, here under another id.
        {
          type: 'assistant',
          id: 'msg_a0',
          content: [{ type: 'reasoning', text: 'An old thought' }],
          time: { created: 1_000, completed: 2_000 },
        },
      ],
      cursor: {},
    }))
    setup.server.drop()
    const result = await turn
    expect(setup.server.streams).toBe(2)
    expect(thread.lines).toEqual(['agent Half a reply, now whole.'])
    expect(result).toMatchObject({
      stopReason: 'end_turn',
      tokens: { input: 10, output: 5, cacheRead: 100 },
      models: [{ model: 'deepseek/deepseek-flash' }],
    })
  })

  it('asks again for what a session that still runs waits on', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    thread.answer = () => new Promise(() => {})
    void setup.connection.prompt(id, text('run echo')).catch(() => {})
    await settle()
    setup.server.push({ type: 'session.execution.started', data: { sessionID: id } })
    setup.server.on('GET', /^\/api\/session\/active$/, () => ({
      data: { [id]: { type: 'running' } },
    }))
    setup.server.on('GET', /\/permission$/, () => ({
      data: [
        { id: 'per_1', sessionID: id, action: 'shell', resources: ['echo hi'], save: ['echo *'] },
      ],
    }))
    setup.server.drop()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(thread.asked.map((request) => request.toolCallId)).toEqual(['per_1'])
    expect(thread.lines).toEqual(['tool in_progress other shell: echo hi'])
  })

  it('resync 结合 /inbox 收敛 session.turn 悬挂但 session.running 为 false 的主会话 (#4378)', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)

    // 收到 session.inbox.enqueued 后已开启 own turn（此时 session.running 仍为 false），随即 SSE 断流。
    setup.server.push({
      type: 'session.inbox.enqueued',
      data: {
        inboxID: 'msg_in_hang',
        sessionID: id,
        item: { type: 'synthetic', payload: { metadata: { source: 'subagent' } } },
      },
    })
    expect(
      thread.effects.flatMap((effect) => (effect.kind === 'agentTurn' ? [effect.phase] : [])),
    ).toEqual(['started'])

    // 断流期间服务端已完成总结并返回空闲（active 与 inbox 均空）。
    setup.server.on('GET', /\/message\?/, () => ({
      data: [
        { type: 'idle', id: 'msg_i_hang', outcome: 'succeeded' },
        {
          type: 'assistant',
          id: 'msg_a_hang',
          model: MODEL,
          content: [{ type: 'text', text: 'Recovered final summary.' }],
          finish: 'stop',
          time: { created: Date.now() + 100, completed: Date.now() + 200 },
        },
      ],
      cursor: {},
    }))
    setup.server.drop()
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(thread.lines).toEqual(['agent Recovered final summary.'])
    expect(
      thread.effects.flatMap((effect) => (effect.kind === 'agentTurn' ? [effect.phase] : [])),
    ).toEqual(['started', 'ended'])
  })

  it('resync 在 /inbox 仍有待处理消息时保留悬挂 turn 并可为断流期间入队的回流补开 own turn (#4378)', async () => {
    // 场景 A：session.turn 挂起且 session.running 为 false，重连时 /inbox 仍非空，不得提前结束 turn。
    const setupA = await connect()
    const sessionA = await session(setupA)
    setupA.server.on('GET', /\/inbox$/, () => ({
      data: [{ id: 'msg_pending', type: 'synthetic' }],
    }))
    setupA.server.push({
      type: 'session.inbox.enqueued',
      data: { inboxID: 'msg_pending', sessionID: sessionA.id, item: { type: 'synthetic' } },
    })
    setupA.server.drop()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(
      sessionA.thread.effects.flatMap((effect) =>
        effect.kind === 'agentTurn' ? [effect.phase] : [],
      ),
    ).toEqual(['started'])
    setupA.server.push(
      { type: 'session.execution.started', data: { sessionID: sessionA.id } },
      { type: 'session.execution.succeeded', data: { sessionID: sessionA.id } },
    )
    expect(
      sessionA.thread.effects.flatMap((effect) =>
        effect.kind === 'agentTurn' ? [effect.phase] : [],
      ),
    ).toEqual(['started', 'ended'])

    // 场景 B：断流前空闲无 turn，断流期间子代理回流刚刚进入 /inbox（尚未进入 active），重连后自动补开 own turn。
    const setupB = await connect()
    const sessionB = await session(setupB)
    setupB.server.on('GET', /\/inbox$/, () => ({
      data: [{ id: 'msg_sub_late', type: 'synthetic' }],
    }))
    setupB.server.drop()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(
      sessionB.thread.effects.flatMap((effect) =>
        effect.kind === 'agentTurn' ? [effect.phase] : [],
      ),
    ).toEqual(['started'])
  })

  it('returns collected text, token usage, model, and duration from collectWithUsage', async () => {
    const setup = await connect()
    const opened = await setup.connection.newSession(CWD, { hidden: 'suggest' })
    setup.server.on('POST', /\/prompt$/, () => {
      queueMicrotask(() => {
        setup.server.push(
          { type: 'session.execution.started', data: { sessionID: opened.sessionId } },
          {
            type: 'session.step.started',
            data: { sessionID: opened.sessionId, model: MODEL },
          },
          {
            type: 'session.text.ended',
            data: { sessionID: opened.sessionId, text: 'Check lint results' },
          },
          {
            type: 'session.step.ended',
            data: {
              sessionID: opened.sessionId,
              assistantMessageID: 'msg_suggest_1',
              finish: 'stop',
              tokens: {
                input: 150,
                output: 14,
                reasoning: 0,
                cache: { read: 1800, write: 50 },
              },
            },
          },
          { type: 'session.execution.succeeded', data: { sessionID: opened.sessionId } },
        )
      })
      return { ok: true }
    })

    const collected = await setup.connection.collectWithUsage(opened.sessionId, 'Suggest next')
    expect(collected.texts).toEqual(['Check lint results'])
    expect(collected.model).toBe(`${MODEL.providerID}/${MODEL.id}`)
    expect(collected.tokens).toEqual({
      total: 2014,
      input: 150,
      output: 14,
      thought: 0,
      cacheRead: 1800,
      cacheWrite: 50,
    })
    expect(collected.models).toEqual([
      {
        model: `${MODEL.providerID}/${MODEL.id}`,
        tokens: collected.tokens,
      },
    ])
    expect(collected.durationMs).toBeGreaterThanOrEqual(0)
    expect(collected.coldStartMs).toBeNull()
    await setup.connection.removeHidden(opened.sessionId, () => {})
  })

  it('drains buffered SSE assistant text deltas on abrupt server exit before rejecting the turn', async () => {
    let resolveExit = (): void => {}
    let deliverTail = (): void => {}
    let endStream = (): void => {}
    const server = new FakeServer()
    const baseApi = server.api
    const drainingApi = {
      request: baseApi.request.bind(baseApi),
      async events(onEvent: (event: ServerEvent) => void, signal: AbortSignal): Promise<void> {
        onEvent({ type: 'server.connected', data: {} })
        deliverTail = () => {
          onEvent({
            type: 'session.text.delta',
            data: {
              sessionID: SES,
              assistantMessageID: 'msg_abrupt_1',
              ordinal: 0,
              delta: 'Buffered final reply before exit',
            },
          })
          onEvent({
            type: 'session.text.ended',
            data: {
              sessionID: SES,
              assistantMessageID: 'msg_abrupt_1',
              ordinal: 0,
              text: 'Buffered final reply before exit',
            },
          })
        }
        await new Promise<void>((resolve) => {
          endStream = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }
    const connection = new OpenCodeConnection(
      {
        hooks: { traffic: () => {}, account: () => {}, ignored: () => {}, log: () => {} },
      } as unknown as HostedContext,
      async () => ({
        api: drainingApi,
        version: '2.3.2',
        exited: new Promise<void>((resolve) => {
          resolveExit = resolve
        }),
        stop: () => {},
      }),
      { exitDrainMs: 200 },
    )
    open.push(connection)
    await connection.initialize('0.0.0')

    server.on('POST', /^\/api\/session$/, () => ({
      data: { id: SES, location: { directory: CWD }, title: '' },
    }))
    server.on('POST', /\/prompt$/, () => ({ data: { id: 'usr_1' } }))
    const { sessionId } = await connection.newSession(CWD)
    const thread = new TestThread(sessionId)
    connection.register(sessionId, thread)

    const turnPromise = connection.prompt(sessionId, text('Explain WAL')).catch((e: unknown) => e)
    await settle()

    // Process exits first; the loopback SSE socket finishes delivering buffered text chunks 10ms later.
    expect(connection.accountApi).toBe(drainingApi)
    resolveExit()
    await Promise.resolve()
    expect(connection.isClosed).toBe(false)
    expect(connection.accountApi).toBeUndefined()
    setTimeout(() => {
      deliverTail()
      endStream()
    }, 10)

    const err = await turnPromise
    await connection.closed
    expect(err).toBeInstanceOf(AgentRequestError)
    const agents = thread.entries.filter((e) => e.kind === 'agent')
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({
      kind: 'agent',
      id: 'm:msg_abrupt_1',
      markdown: 'Buffered final reply before exit',
      streaming: false,
    })
  })

  it('reads persisted latest turn assistant replies with deterministic part keys for crash recovery', async () => {
    const setup = await connect()
    const s = await session(setup)
    const stored: MessageInfo[] = [
      { id: 'u_1', type: 'user', text: 'First question' },
      {
        id: 'a_1',
        type: 'assistant',
        content: [{ type: 'text', text: 'First answer' }],
        time: { created: 1000, completed: 1100 },
      },
      { id: 'u_2', type: 'user', text: 'Second question' },
      {
        id: 'a_2',
        type: 'assistant',
        content: [
          { type: 'reasoning', text: 'Thinking...' },
          { type: 'text', text: 'Part zero' },
          { type: 'text', text: '   ' },
          { type: 'text', text: 'Part two' },
        ],
        time: { created: 2000, completed: 2500 },
      },
    ]
    // OpenCode returns newest-first when queried with ?limit=N.
    setup.server.on('GET', /\/message\?limit=/, () => ({ data: [...stored].reverse() }))

    const replies = await setup.connection.readLatestTurnReplies(s.id)
    expect(replies).toEqual([
      {
        messageKey: 'a_2',
        markdown: 'Part zero',
        at: 2500,
        promptText: 'Second question',
      },
      {
        messageKey: 'a_2.2',
        markdown: 'Part two',
        at: 2500,
        promptText: 'Second question',
      },
    ])
  })
})

describe('forgetting an active turn', () => {
  it('settles an active prompt, releases leases, withdraws requests, and is idempotent on closeSession', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    let permissionSignal: AbortSignal | undefined
    const origRequestPermission = thread.requestPermission.bind(thread)
    thread.requestPermission = (request, signal) => {
      permissionSignal = signal
      return origRequestPermission(request, signal)
    }
    thread.answer = () => new Promise(() => {})

    const bridgeLease = { release: vi.fn() }
    const turn = (async () => {
      try {
        return await setup.connection.prompt(id, text('still running'))
      } finally {
        bridgeLease.release()
      }
    })()
    const outcome = turn.then(
      () => null,
      (error: unknown) => error,
    )
    await settle()
    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: id } },
      {
        type: 'permission.asked',
        data: { id: 'per_close_1', sessionID: id, action: 'shell', resources: ['ls'] },
      },
    )
    await settle()
    expect(permissionSignal?.aborted).toBe(false)

    // Concurrent and repeated closeSession calls stay idempotent.
    await Promise.all([setup.connection.closeSession(id), setup.connection.closeSession(id)])
    await setup.connection.closeSession(id)

    expect(await outcome).toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
    expect(bridgeLease.release).toHaveBeenCalledTimes(1)
    expect(setup.connection.has(id)).toBe(false)
    expect(permissionSignal?.aborted).toBe(true)

    // Late completion events after forget are ignored cleanly without double settling.
    setup.server.push(
      { type: 'session.execution.interrupted', data: { sessionID: id } },
      { type: 'session.execution.succeeded', data: { sessionID: id } },
    )
    await settle()
  })

  it('settles an active prompt on deleteSession, 404 delete, and session.deleted events', async () => {
    const setup = await connect()

    // 1. deleteSession succeeds without a preceding execution end event.
    const first = await session(setup)
    const firstOutcome = setup.connection.prompt(first.id, text('delete while running')).then(
      () => null,
      (error: unknown) => error,
    )
    await settle()
    setup.server.push({ type: 'session.execution.started', data: { sessionID: first.id } })
    await setup.connection.deleteSession(first.id)
    expect(await firstOutcome).toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
    expect(setup.connection.has(first.id)).toBe(false)

    // 2. deleteSession gets 404 SessionNotFoundError: still forgets the local session and settles turn.
    const second = await session(setup)
    const secondOutcome = setup.connection.prompt(second.id, text('already gone on server')).then(
      () => null,
      (error: unknown) => error,
    )
    await settle()
    setup.server.push({ type: 'session.execution.started', data: { sessionID: second.id } })
    setup.server.on('DELETE', new RegExp(`^/api/session/${second.id}$`), () => {
      throw new ServerError(404, 'SessionNotFoundError', `Session not found: ${second.id}`)
    })
    await expect(setup.connection.deleteSession(second.id)).rejects.toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
    expect(await secondOutcome).toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
    expect(setup.connection.has(second.id)).toBe(false)

    // 3. Server-initiated session.deleted event settles the active prompt; repeated forget is a no-op.
    const third = await session(setup)
    const thirdOutcome = setup.connection.prompt(third.id, text('deleted remotely')).then(
      () => null,
      (error: unknown) => error,
    )
    await settle()
    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: third.id } },
      { type: 'session.deleted', data: { sessionID: third.id } },
    )
    expect(await thirdOutcome).toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
    expect(setup.connection.has(third.id)).toBe(false)
    await setup.connection.closeSession(third.id)
    await setup.connection.deleteSession(third.id)
  })

  it('settles collectWithUsage on removeHidden so caller finally blocks release bridgeLease', async () => {
    const setup = await connect()
    const opened = await setup.connection.newSession(CWD, { hidden: 'titles' })
    const bridgeLease = { release: vi.fn() }
    let activityCalls = 0

    const run = (async () => {
      try {
        return await setup.connection.collectWithUsage(opened.sessionId, 'Summarize this', {
          onActivity: () => {
            activityCalls++
          },
        })
      } finally {
        bridgeLease.release()
      }
    })()
    const outcome = run.then(
      () => null,
      (error: unknown) => error,
    )

    await settle()
    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: opened.sessionId } },
      {
        type: 'session.text.delta',
        data: { sessionID: opened.sessionId, assistantMessageID: 'msg_1', ordinal: 0, delta: 'Hi' },
      },
    )
    expect(activityCalls).toBe(1)

    await setup.connection.removeHidden(opened.sessionId, () => {})
    // Repeating removeHidden is idempotent.
    await setup.connection.removeHidden(opened.sessionId, () => {})

    expect(await outcome).toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
    expect(bridgeLease.release).toHaveBeenCalledTimes(1)
    expect(setup.connection.has(opened.sessionId)).toBe(false)

    setup.server.push({
      type: 'session.text.delta',
      data: { sessionID: opened.sessionId, assistantMessageID: 'msg_1', ordinal: 0, delta: '!' },
    })
    expect(activityCalls).toBe(1)
  })

  it('settles prompt immediately without unhandled rejection if forgotten while send() is in flight', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    let rejectPost!: (error: Error) => void
    setup.server.on(
      'POST',
      new RegExp(`^/api/session/${id}/prompt$`),
      () =>
        new Promise((_resolve, reject) => {
          rejectPost = reject
        }),
    )

    const heard = vi.fn()
    const outcome = setup.connection.prompt(id, text('slow dispatch'), heard).then(
      () => null,
      (error: unknown) => error,
    )
    await settle()

    await setup.connection.closeSession(id)
    expect(await outcome).toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
    expect(heard).not.toHaveBeenCalled()

    // Rejecting the abandoned POST request afterward must not surface an unhandled rejection.
    rejectPost(new ServerError(404, 'SessionNotFoundError', `Session not found: ${id}`))
    await settle()
  })

  it('unblocks prompt if forgotten after turn already ended while POST /prompt is still pending', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    let resolvePost!: (value: unknown) => void
    setup.server.on(
      'POST',
      new RegExp(`^/api/session/${id}/prompt$`),
      () =>
        new Promise((resolve) => {
          resolvePost = resolve
        }),
    )

    const turn = setup.connection.prompt(id, text('finishes before http response'))
    await settle()
    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: id } },
      { type: 'session.execution.succeeded', data: { sessionID: id } },
    )
    await settle()

    await setup.connection.closeSession(id)
    expect((await turn).stopReason).toBe('end_turn')
    expect(setup.connection.has(id)).toBe(false)

    resolvePost({ data: {} })
    await settle()
  })

  it('keeps an already-finished turn resolved when closeSession runs afterward', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    const turn = setup.connection.prompt(id, text('already done'))
    await settle()
    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: id } },
      { type: 'session.execution.succeeded', data: { sessionID: id } },
    )

    expect((await turn).stopReason).toBe('end_turn')
    await setup.connection.closeSession(id)
    await setup.connection.closeSession(id)
    expect(setup.connection.has(id)).toBe(false)
  })

  it('rejects a prompt waiting on stream reconnection when closeSession forgets the session', async () => {
    const setup = await connect()
    const { id } = await session(setup)

    setup.server.drop()
    await settle()

    const outcome = setup.connection.prompt(id, text('closed while reconnecting')).then(
      () => null,
      (error: unknown) => error,
    )
    await setup.connection.closeSession(id)
    expect(await outcome).toMatchObject({
      kind: 'agent_error',
      code: -32002,
    })
    expect(setup.connection.has(id)).toBe(false)
    expect(setup.server.posts(/\/prompt$/)).toEqual([])
  })

  it('does not forget a newly resumed session when a stale closeSession interrupt resolves late', async () => {
    const setup = await connect()
    const { id } = await session(setup)
    let releaseInterrupt!: () => void
    setup.server.on(
      'POST',
      new RegExp(`^/api/session/${id}/interrupt$`),
      () =>
        new Promise((resolve) => {
          releaseInterrupt = () => resolve({ interrupted: true })
        }),
    )

    const firstOutcome = setup.connection.prompt(id, text('first run')).then(
      () => null,
      (error: unknown) => error,
    )
    await settle()
    setup.server.push({ type: 'session.execution.started', data: { sessionID: id } })

    const closing = setup.connection.closeSession(id)
    await settle()

    // The server deletes and Kettu resumes the same session id before the old interrupt returns.
    setup.server.push({ type: 'session.deleted', data: { sessionID: id } })
    expect(await firstOutcome).toMatchObject({ kind: 'agent_error', code: -32002 })
    expect(setup.connection.has(id)).toBe(false)

    await setup.connection.resumeSession(id, CWD)
    expect(setup.connection.has(id)).toBe(true)

    releaseInterrupt()
    await closing
    expect(setup.connection.has(id)).toBe(true)
  })

  it('fails an OpenCode-owned turn once even if the target re-entrantly closes the session', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    const baseApply = thread.apply.bind(thread)
    thread.apply = (output) => {
      baseApply(output)
      if (
        output.effects.some((effect) => effect.kind === 'agentTurn' && effect.phase === 'failed')
      ) {
        void setup.connection.closeSession(id)
      }
    }

    setup.server.push({ type: 'session.execution.started', data: { sessionID: id } })
    setup.server.push({ type: 'session.deleted', data: { sessionID: id } })
    await settle()

    expect(
      thread.effects.flatMap((effect) => (effect.kind === 'agentTurn' ? [effect.phase] : [])),
    ).toEqual(['started', 'failed'])
    expect(setup.connection.has(id)).toBe(false)
  })

  it('emits roundResumed when a steered inbox item delivers after a stop step, not after tool-calls', async () => {
    const setup = await connect()
    const { id, thread } = await session(setup)
    const prompt = setup.connection.prompt(id, text('Check status'))
    await settle()

    setup.server.push(
      { type: 'session.execution.started', data: { sessionID: id } },
      { type: 'session.step.started', data: { sessionID: id } },
      {
        type: 'session.step.ended',
        data: { sessionID: id, assistantMessageID: 'm1', finish: 'tool-calls' },
      },
      { type: 'session.inbox.delivered', data: { sessionID: id, inboxID: 'steer_mid_tool' } },
      { type: 'session.step.started', data: { sessionID: id } },
      {
        type: 'session.text.ended',
        data: { sessionID: id, assistantMessageID: 'm2', ordinal: 0, text: 'Complete reply.' },
      },
      {
        type: 'session.step.ended',
        data: { sessionID: id, assistantMessageID: 'm2', finish: 'stop' },
      },
      { type: 'session.inbox.delivered', data: { sessionID: id, inboxID: 'steer_after_reply' } },
      { type: 'session.execution.succeeded', data: { sessionID: id } },
    )
    await prompt

    expect(thread.effects.filter((effect) => effect.kind === 'roundResumed')).toEqual([
      { kind: 'roundResumed', background: false },
    ])
  })
})
