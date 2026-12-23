// The Cline connection against a stand-in for its host process that replays what the real one
// sent (@cline/sdk 0.2.0), and the pieces it converts Kettu's prompts, servers and answers with.

import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import type {
  ConnectionHooks,
  PermissionAnswer,
  PermissionRequest,
  SessionTarget,
} from '../connection'
import { AgentRequestError, RewindPointMissingError } from '../connection'
import type { HostedContext, HostedSpawnOptions } from '../driver'
import { newTurnScope } from '../session-updates'
import {
  ClineConnection,
  ClineSdkUnavailable,
  mcpServers,
  promptParts,
  questionAnswer,
  sdkEntry,
} from './connection'
import recorded from './fixtures/recorded.json'
import { CONFIG } from './options'
import { ERROR, METHOD } from './protocol'

type Wire = [string, unknown]
type TurnName = keyof typeof recorded.turns

interface Rpc {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
}

/** The host process as a pair of streams, which answers as the recording says. */
function fakeHost(
  options: {
    hello?: 'fail' | 'ok'
    signedOut?: boolean
    missing?: 'none' | 'unread'
    helloReply?: () => unknown
    signInReply?: () => unknown
  } = {},
) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    exitCode: null as number | null,
    signalCode: null,
    kill: () => {
      child.exitCode = 0
      child.emit('exit', 0)
      return true
    },
  })
  const requests: Rpc[] = []
  const answers = new Map<number, (result: unknown) => void>()
  let nextId = 1000
  const post = (message: unknown): void => void stdout.write(`${JSON.stringify(message)}\n`)
  const ask = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve) => {
      const id = nextId++
      answers.set(id, resolve)
      post({ jsonrpc: '2.0', id, method, params })
    })
  let settings = { ...recorded.opened.settings }
  const prompted = new Set<string>()
  const turn = async (sessionId: string, text: string): Promise<unknown> => {
    const name = text.replace(/^KP /, '').replace(/ /g, '-') as TurnName
    const script = recorded.turns[name] as (typeof recorded.turns)[TurnName] | undefined
    // A turn nobody recorded never ends, as one that still runs.
    if (!script) return new Promise(() => {})
    for (const [kind, data] of script.wire as Wire[]) {
      if (kind === 'event')
        post({ jsonrpc: '2.0', method: METHOD.event, params: { sessionId, event: data } })
      else if (kind === 'approval' || kind === 'question') {
        asked.push(await ask(kind, { sessionId, ...(data as object) }))
      }
    }
    return script.result
  }
  const asked: unknown[] = []
  createInterface({ input: stdin }).on('line', (line) => {
    const message = JSON.parse(line) as Rpc
    if (message.method === undefined) {
      answers.get(message.id!)?.(message.result)
      answers.delete(message.id!)
      return
    }
    requests.push(message)
    const reply = (result: unknown): void => post({ jsonrpc: '2.0', id: message.id, result })
    const fail = (code: number, text: string): void =>
      post({ jsonrpc: '2.0', id: message.id, error: { code, message: text } })
    const params = message.params ?? {}
    switch (message.method) {
      case METHOD.hello:
        if (options.hello === 'fail') child.kill()
        else reply(options.helloReply ? options.helloReply() : recorded.hello)
        break
      case METHOD.signIn:
        reply(options.signInReply ? options.signInReply() : { providers: recorded.hello.providers })
        break
      case METHOD.open:
        if (options.signedOut)
          fail(ERROR.authRequired, 'Sign in to Cline before starting a session')
        else
          reply({
            ...recorded.opened,
            settings,
            stored: params.resume === true,
            missing: options.missing,
          })
        break
      case METHOD.prompt:
        prompted.add(params.sessionId as string)
        void turn(params.sessionId as string, params.text as string).then(reply)
        break
      case METHOD.compact: {
        // The notices Cline's SDK (0.2.0 and 0.2.1) sends for a compaction by hand.
        const sessionId = params.sessionId as string
        const empty = !prompted.has(sessionId)
        if (!empty) {
          for (const [message, reason, phase] of [
            ['compacting', 'manual_compaction', 'started'],
            ['compacted', 'manual_compaction', 'completed'],
            ['compaction-budget-adjusted', 'compaction_budget_emergency', undefined],
          ]) {
            const metadata = { kind: reason, reason, phase }
            const event = {
              type: 'notice',
              noticeType: 'status',
              message,
              reason,
              metadata,
            }
            post({ jsonrpc: '2.0', method: METHOD.event, params: { sessionId, event } })
          }
        }
        reply({ finishReason: 'completed', empty })
        break
      }
      case METHOD.set:
        settings = { ...settings, ...(params.settings as object) }
        reply({ settings, models: recorded.opened.models })
        break
      case METHOD.rewind: {
        const ref = params.ref as string | null
        if (ref === 'missing') {
          post({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: ERROR.failed, message: 'missing', data: { reason: 'noPoint' } },
          })
        } else if (ref === 'compacted') {
          post({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: ERROR.failed, message: 'compacted', data: { reason: 'compacted' } },
          })
        } else if (ref === '1') {
          reply({ sessionId: '' })
        } else {
          reply({ sessionId: 'rewound_cline_session' })
        }
        break
      }
      default:
        reply({})
    }
  })
  return { child: child as unknown as ChildProcess, requests, asked, ask }
}

function context(host: ReturnType<typeof fakeHost>, spawned: HostedSpawnOptions[] = []) {
  const logs: string[] = []
  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: (account) => logs.push(`account ${account.kind} ${account.label}`),
    authState: (state) => logs.push(`auth ${state}`),
    ignored: () => {},
    log: (_level, message) => logs.push(message),
  }
  const ctx = {
    def: { id: 'cline', name: 'Cline' },
    hooks,
    spec: {
      command: '/usr/bin/node',
      args: ['/data/harnesses/cline/3.0.74/node_modules/cline/bin/cline', '--acp'],
      env: { CLINE_NO_AUTO_UPDATE: '1' },
      shell: false,
      display: { command: 'node', args: [], env: {} },
    },
    env: { HOME: '/home/u' },
    nodeRuntime: { command: '/app/kettu', env: { ELECTRON_RUN_AS_NODE: '1' } },
    clineHostPath: '/app/out/cline-host.js',
    spawn: (options: HostedSpawnOptions) => {
      spawned.push(options)
      return host.child
    },
  } as unknown as HostedContext
  return { ctx, logs }
}

/** A session's thread, as the host keeps it, answering each card with `answer`. */
function target(
  answer: (request: PermissionRequest) => PermissionAnswer | Promise<PermissionAnswer>,
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'cline',
      projectPath: '/work/app',
      acpSessionId: '',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const scope = newTurnScope()
  const cards: PermissionRequest[] = []
  let n = 0
  const sessionTarget: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 1_000 + n,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async (request) => {
      thread = applyPatches(thread, request.output.patches)
      cards.push(request)
      return answer(request)
    },
    send: () => {},
    startMode: () => null,
  }
  return {
    target: sessionTarget,
    cards,
    entries: (): ThreadEntry[] => threadEntries(thread),
    commands: () => thread.session.commands,
  }
}

async function started(host = fakeHost()) {
  const spawned: HostedSpawnOptions[] = []
  const { ctx, logs } = context(host, spawned)
  const connection = new ClineConnection(ctx)
  const init = await connection.initialize()
  return { connection, init, host, spawned, logs }
}

describe('Cline connection', () => {
  it("runs the SDK's process on Kettu's own runtime, from the installed package", async () => {
    const { init, spawned, logs } = await started()
    expect(spawned[0]).toMatchObject({
      command: '/app/kettu',
      // The variables that only start the process are named, for it to drop before the SDK loads.
      args: [
        '/app/out/cline-host.js',
        '/data/harnesses/cline/3.0.74/node_modules/@cline/sdk/dist/index.js',
        'ELECTRON_RUN_AS_NODE',
        'NODE_COMPILE_CACHE',
      ],
    })
    expect(spawned[0]!.env).toMatchObject({
      HOME: '/home/u',
      // The launch's own variables, such as the one that keeps Cline from updating itself.
      CLINE_NO_AUTO_UPDATE: '1',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_COMPILE_CACHE: '/data/harnesses/cline/3.0.74/node_modules/.cache/kettu-compile',
    })
    expect(init.capabilities).toMatchObject({
      resumeSession: true,
      loadSession: false,
      authStatus: true,
      steering: true,
      rewind: true,
      mcpHttp: true,
      mcpStdio: true,
      prompt: { image: true, embeddedContext: false },
    })
    expect(init.capabilities.rewindFiles).toBeUndefined()
    // The providers Cline signs in to with a page are the sign-in methods.
    expect(init.authMethods.map((method) => method.id)).toEqual([
      'cline',
      'cline-pass',
      'openai-codex',
    ])
    expect(logs).toContain('auth authenticated')
    expect(logs).toContain('account api_key OpenAI Compatible')
  })

  it('says the SDK is unavailable when its process ends before answering', async () => {
    const { ctx } = context(fakeHost({ hello: 'fail' }))
    await expect(new ClineConnection(ctx).initialize()).rejects.toBeInstanceOf(ClineSdkUnavailable)
  })

  it('says so too without a runtime or a host script to run', async () => {
    const { ctx } = context(fakeHost())
    const connection = new ClineConnection({ ...ctx, clineHostPath: null })
    await expect(connection.initialize()).rejects.toBeInstanceOf(ClineSdkUnavailable)
  })

  it('opens a session with its options under the ids its ACP mode gave them', async () => {
    const { connection, host } = await started()
    const opened = await connection.newSession('/work/app', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:1/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer t' }],
          autoAllow: ['set_plan'],
          prompt: 'Use set_plan.',
        },
      ],
      memory: { text: 'Memory index.' },
    })
    expect(opened.sessionId).toMatch(/^\d+_[0-9a-f]{8}_kettu$/)
    expect(opened.config.map((option) => [option.id, option.value])).toEqual([
      [CONFIG.mode, 'act'],
      [CONFIG.model, 'gpt-4o'],
      [CONFIG.autoApprove, false],
    ])
    const open = host.requests.find((request) => request.method === METHOD.open)!
    expect(open.params).toMatchObject({
      resume: false,
      instructions: 'Use set_plan.\n\nMemory index.',
      mcpServers: [
        {
          name: 'kettu',
          type: 'streamableHttp',
          headers: { Authorization: 'Bearer t' },
          autoAllow: ['set_plan'],
        },
      ],
    })
  })

  it("keeps Kettu's paragraphs out of the instructions of a session that takes them ahead", async () => {
    const { connection, host } = await started()
    await connection.resumeSession('1_cli', '/work/app', {
      promptAhead: true,
      memory: { text: 'Memory index.' },
    })
    const open = host.requests.find((request) => request.method === METHOD.open)!
    expect(open.params).toMatchObject({ sessionId: '1_cli', resume: true, instructions: null })
  })

  it('does not open a session Cline lacks as a new one once its project got another folder', async () => {
    const missing = async (why: 'none' | 'unread', folderMoved: boolean): Promise<unknown> => {
      const { connection } = await started(fakeHost({ missing: why }))
      return connection
        .resumeSession('1_cli', '/work/app', { folderMoved })
        .catch((e: unknown) => e)
    }
    expect(await missing('none', true)).toMatchObject({
      kind: 'agent_error',
      code: ERROR.noSession,
    })
    expect(await missing('unread', true)).toMatchObject({ kind: 'agent_error', code: null })
    expect(await missing('none', false)).toHaveProperty('config')
  })

  it('asks for a sign-in when Cline has none', async () => {
    const { connection } = await started(fakeHost({ signedOut: true }))
    await expect(connection.newSession('/work/app')).rejects.toMatchObject({
      kind: 'auth_required',
    })
  })

  it('runs a turn: the card for a command, its answer, the row and the result', async () => {
    const { connection, host } = await started()
    const { sessionId } = await connection.newSession('/work/app')
    const thread = target(() => ({ optionId: 'allow-always' }))
    connection.register(sessionId, thread.target)
    const result = await connection.prompt(sessionId, [{ type: 'text', text: 'KP shell' }])
    expect(result).toMatchObject({
      stopReason: 'end_turn',
      tokens: { input: 2409, output: 60, total: 2469 },
      models: [{ model: 'gpt-4o' }],
    })
    expect(thread.cards).toHaveLength(1)
    expect(thread.cards[0]).toMatchObject({
      toolCallId: 'call_4',
      toolEntryId: 't:call_4',
      options: [{ kind: 'allow_once' }, { kind: 'allow_always' }, { kind: 'reject_once' }],
    })
    expect(host.asked).toEqual([{ approved: true, always: true }])
    expect(thread.entries().find((entry) => entry.kind === 'tool')).toMatchObject({
      title: 'echo probe-shell && ls',
      status: 'completed',
    })
  })

  it('answers a denied card as a refusal', async () => {
    const { connection, host } = await started()
    const { sessionId } = await connection.newSession('/work/app')
    connection.register(sessionId, target(() => ({ optionId: 'reject' })).target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'KP shell denied' }])
    expect(host.asked).toEqual([{ approved: false }])
  })

  it('asks a question in a card and returns the answer as text', async () => {
    const { connection, host } = await started()
    const { sessionId } = await connection.newSession('/work/app')
    const thread = target(() => ({ answers: [{ question: 0, choices: [0], text: 'or teal' }] }))
    connection.register(sessionId, thread.target)
    await connection.prompt(sessionId, [{ type: 'text', text: 'KP ask' }])
    expect(thread.cards[0]).toMatchObject({
      toolCallId: 'call_12',
      questions: [{ question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }],
    })
    expect(host.asked).toEqual([{ answer: 'Red\nor teal' }])
  })

  it('reads a stopped turn as cancelled', async () => {
    const { connection } = await started()
    const { sessionId } = await connection.newSession('/work/app')
    connection.register(sessionId, target(() => 'cancelled').target)
    const result = await connection.prompt(sessionId, [{ type: 'text', text: 'KP slow' }])
    expect(result.stopReason).toBe('cancelled')
  })

  it('changes an option through the process and returns the options as they are then', async () => {
    const { connection, host } = await started()
    const { sessionId } = await connection.newSession('/work/app')
    const config = await connection.setConfigOption(sessionId, CONFIG.mode, 'plan')
    expect(config.find((option) => option.id === CONFIG.mode)?.value).toBe('plan')
    expect(host.requests.at(-1)).toMatchObject({
      method: METHOD.set,
      params: { sessionId, settings: { mode: 'plan' } },
    })
    await expect(connection.setConfigOption(sessionId, CONFIG.mode, 'yolo')).rejects.toBeInstanceOf(
      AgentRequestError,
    )
  })

  it('offers /compact and runs it apart from a turn, as one divider', async () => {
    const { connection, host } = await started()
    const { sessionId } = await connection.newSession('/work/app')
    const thread = target(() => ({ optionId: 'allow-once' }))
    connection.register(sessionId, thread.target)
    expect(thread.commands().map((command) => command.name)).toEqual(['compact'])
    const compact = () => connection.prompt(sessionId, [{ type: 'text', text: '/compact' }])
    expect(await compact()).toEqual({ stopReason: 'end_turn', tokens: null, models: [] })
    expect(thread.entries()).toMatchObject([{ kind: 'notice', severity: 'info' }])
    await connection.prompt(sessionId, [{ type: 'text', text: 'KP think' }])
    const before = thread.entries().length
    await compact()
    expect(thread.entries().slice(before)).toMatchObject([
      { kind: 'compaction', status: 'completed' },
    ])
    expect(host.requests.filter((request) => request.method === METHOD.prompt)).toHaveLength(1)
    expect(host.requests.filter((request) => request.method === METHOD.compact)).toHaveLength(2)
  })

  it('rewinds through the SDK host process and maps rewind refusal reasons', async () => {
    const { connection, host } = await started()
    const cut = await connection.rewindSession('s1', '/work/app', {
      ref: '2',
      text: 'second',
      occurrence: 1,
    })
    expect(cut).toEqual({ sessionId: 'rewound_cline_session' })
    expect(host.requests.at(-1)).toMatchObject({
      method: METHOD.rewind,
      params: { sessionId: 's1', cwd: '/work/app', ref: '2', text: 'second', occurrence: 1 },
    })
    expect(
      await connection.rewindSession('s1', '/work/app', { ref: '1', text: 'first', occurrence: 1 }),
    ).toEqual({ sessionId: '' })
    await expect(
      connection.rewindSession('s1', '/work/app', {
        ref: 'missing',
        text: 'gone',
        occurrence: 1,
      }),
    ).rejects.toBeInstanceOf(RewindPointMissingError)
    const compactedErr = await connection
      .rewindSession('s1', '/work/app', {
        ref: 'compacted',
        text: 'folded',
        occurrence: 1,
      })
      .catch((error: unknown) => error)
    expect(compactedErr).toBeInstanceOf(AgentRequestError)
    expect(compactedErr).not.toBeInstanceOf(RewindPointMissingError)
  })

  it('closes when its process ends, failing the turn that ran', async () => {
    const host = fakeHost()
    const { connection } = await started(host)
    const { sessionId } = await connection.newSession('/work/app')
    const turn = connection.prompt(sessionId, [{ type: 'text', text: 'KP unknown' }])
    host.child.kill()
    await expect(turn).rejects.toMatchObject({ kind: 'closed' })
    await connection.closed
    expect(connection.isClosed).toBe(true)
  })

  it('reuses the initial hello on first readAuthStatus and reloads providers afterwards', async () => {
    let signedIn = false
    const host = fakeHost({
      helloReply: () => ({
        core: recorded.hello.core,
        provider: signedIn ? 'cline' : null,
        providers: [
          { id: 'cline', name: 'Cline', ready: signedIn, oauth: true },
          { id: 'openai-codex', name: 'OpenAI Codex', ready: false, oauth: true },
        ],
      }),
      signInReply: () => {
        signedIn = true
        return {
          providers: [
            { id: 'cline', name: 'Cline', ready: true, oauth: true },
            { id: 'openai-codex', name: 'OpenAI Codex', ready: false, oauth: true },
          ],
        }
      },
    })
    const { connection, logs } = await started(host)
    const helloCount = () => host.requests.filter((r) => r.method === METHOD.hello).length

    expect(helloCount()).toBe(1)
    expect(logs).toContain('auth unauthenticated')

    // 初始化后紧跟的首次 readAuthStatus 应直接复用初始结果，避免冗余 hello 请求。
    await connection.readAuthStatus()
    expect(helloCount()).toBe(1)

    // 模拟外部登录写入凭据，后续 readAuthStatus 应发送 hello 并重新上报已登录账号。
    signedIn = true
    await connection.readAuthStatus()
    expect(helloCount()).toBe(2)
    expect(logs.at(-2)).toBe('auth authenticated')
    expect(logs.at(-1)).toBe('account account Cline')

    // authenticate 成功后紧跟的首次 readAuthStatus 同样复用结果。
    signedIn = false
    await connection.authenticate('cline')
    await connection.readAuthStatus()
    expect(helloCount()).toBe(2)
  })

  it('reports refreshed account state when opening a session', async () => {
    const host = fakeHost()
    const { connection, logs } = await started(host)
    const before = logs.length
    await connection.newSession('/work/app')
    expect(logs.slice(before)).toEqual(['auth authenticated', 'account api_key OpenAI Compatible'])
  })

  it('opens a session on a model API with it in the request, and leaves the Agent’s account as it was', async () => {
    const host = fakeHost()
    const { connection, logs } = await started(host)
    const before = logs.length
    const modelApi = {
      providerId: 'openai-compatible' as const,
      name: 'Example',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-test-key-0123456789',
      headers: {},
      model: 'api-a',
      models: [{ id: 'api-a', name: 'API A', reasoning: false, images: true }],
    }
    await connection.newSession('/work/app', {
      providerLaunch: { env: {}, clineProvider: modelApi },
    })

    const open = host.requests.find((request) => request.method === METHOD.open)!
    expect(open.params).toMatchObject({ modelApi })
    expect(logs.slice(before)).toEqual([])
  })

  it('enforces PLUG-7 checkPermissionPlugin on autoApproved preflights without double-invoking interactive approvals and stays cancel-safe (#6227)', async () => {
    const host = fakeHost()
    const { connection } = await started(host)
    const { sessionId } = await connection.newSession('/work/app')

    let pluginCalls = 0
    let pluginHandler: (
      request: PermissionRequest,
      signal: AbortSignal,
    ) => Promise<PermissionAnswer | null> = async () => null

    const thread = target(() => ({ optionId: 'allow-once' }))
    const targetWithPlugins: SessionTarget = {
      ...thread.target,
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async (request, signal) => {
        pluginCalls++
        return pluginHandler(request, signal)
      },
    }
    connection.register(sessionId, targetWithPlugins)

    // 1. Prompt forwards hasPermissionPlugins: true to cline-host; interactive approval invokes
    //    requestPermission only (never checkPermissionPlugin directly, avoiding double invocation).
    await connection.prompt(sessionId, [{ type: 'text', text: 'KP shell' }])
    const promptReq = host.requests.find((request) => request.method === METHOD.prompt)!
    expect(promptReq.params).toMatchObject({ hasPermissionPlugins: true })
    expect(thread.cards).toHaveLength(1)
    expect(pluginCalls).toBe(0)

    // 2. autoApproved preflight runs checkPermissionPlugin and denies when plugin blocks.
    pluginHandler = async () => ({ optionId: 'reject', note: 'Denied by Guard: blocked' })
    const deniedRes = await host.ask(METHOD.approval, {
      sessionId,
      toolCallId: 'call_auto_deny',
      toolName: 'run_commands',
      input: { command: 'rm -rf /' },
      autoApproved: true,
    })
    expect(deniedRes).toEqual({ approved: false, reason: 'Denied by Guard: blocked' })
    expect(pluginCalls).toBe(1)
    expect(thread.cards).toHaveLength(1)

    // 3. Non-denying plugin allows autoApproved preflight without showing a card.
    pluginHandler = async () => null
    const allowedRes = await host.ask(METHOD.approval, {
      sessionId,
      toolCallId: 'call_auto_ok',
      toolName: 'run_commands',
      input: { command: 'echo ok' },
      autoApproved: true,
    })
    expect(allowedRes).toEqual({ approved: true })
    expect(pluginCalls).toBe(2)
    expect(thread.cards).toHaveLength(1)

    // 4. Closing the session while async plugin preflight is in flight aborts and never approves.
    let resolveDeferred!: (value: PermissionAnswer | null) => void
    let aborted = false
    pluginHandler = (_request, signal) =>
      new Promise<PermissionAnswer | null>((resolve) => {
        resolveDeferred = resolve
        signal.addEventListener('abort', () => {
          aborted = true
          resolve(null)
        })
      })
    const inFlight = host.ask(METHOD.approval, {
      sessionId,
      toolCallId: 'call_auto_cancel',
      toolName: 'run_commands',
      input: { command: 'echo late' },
      autoApproved: true,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(pluginCalls).toBe(3)
    await connection.closeSession(sessionId)
    expect(aborted).toBe(true)
    resolveDeferred(null)
    expect(await inFlight).toEqual({ approved: false })
  })
})

describe('Cline conversions', () => {
  it('finds the SDK beside the installed package', () => {
    expect(sdkEntry('/d/cline/3.0.74/node_modules/cline/bin/cline')).toBe(
      '/d/cline/3.0.74/node_modules/@cline/sdk/dist/index.js',
    )
  })

  it('sends images as data URLs and linked files by path', () => {
    expect(
      promptParts(
        [
          { type: 'text', text: 'Look' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
          { type: 'resource_link', uri: 'file:///work/app/a%20b.txt', name: 'a b.txt' },
          { type: 'resource_link', uri: 'https://a.test/x', name: 'x' },
          {
            type: 'resource',
            resource: { uri: 'file:///work/app/c.txt', mimeType: 'text/plain', text: 'C' },
          },
        ],
        'linux',
      ),
    ).toEqual({
      text: 'Look\nhttps://a.test/x\n<file_content path="/work/app/c.txt">\nC\n</file_content>',
      images: ['data:image/png;base64,AAAA'],
      files: ['/work/app/a b.txt'],
    })
  })

  it('decodes Windows drive, encoded, and UNC file URIs without a leading slash (#7551)', () => {
    const encodedDrive = pathToFileURL('C:\\Users\\Alice\\my project\\中文 100% #1.ts', {
      windows: true,
    }).href
    const encodedUnc = pathToFileURL('\\\\fileserver\\shared docs\\文档 100%.wav', {
      windows: true,
    }).href

    expect(
      promptParts(
        [
          { type: 'resource_link', uri: 'file:///C:/Users/Alice/app.ts', name: 'app.ts' },
          { type: 'resource_link', uri: encodedDrive, name: '中文 100% #1.ts' },
          {
            type: 'audio',
            mimeType: 'audio/wav',
            data: '',
            uri: 'file:///c%3a/Users/Alice/clip%20%E9%9F%B3%E9%A2%91.wav',
          },
          { type: 'audio', mimeType: 'audio/wav', data: '' },
          {
            type: 'resource',
            resource: {
              uri: 'file://localhost/D:/my%20repo/%E6%96%87%E6%A1%A3.md',
              mimeType: 'text/markdown',
              text: 'hello',
            },
          },
          {
            type: 'resource',
            resource: {
              uri: 'FILE:///D:/data/archive%20100%25.bin',
              mimeType: 'application/octet-stream',
              blob: 'AAAA',
            },
          },
          {
            type: 'resource_link',
            uri: 'file://fileserver/shared%20docs/dir/spec%20%231.ts',
            name: 'spec #1.ts',
          },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: encodedUnc },
          {
            type: 'resource',
            resource: {
              uri: 'file://127.0.0.1/C$/Users/Alice/readme.txt',
              mimeType: 'text/plain',
              text: 'unc',
            },
          },
        ],
        'win32',
      ),
    ).toEqual({
      text: [
        '<file_content path="D:\\my repo\\文档.md">\nhello\n</file_content>',
        '<file_content path="\\\\127.0.0.1\\C$\\Users\\Alice\\readme.txt">\nunc\n</file_content>',
      ].join('\n'),
      images: [],
      files: [
        'C:\\Users\\Alice\\app.ts',
        'C:\\Users\\Alice\\my project\\中文 100% #1.ts',
        'c:\\Users\\Alice\\clip 音频.wav',
        'D:\\data\\archive 100%.bin',
        '\\\\fileserver\\shared docs\\dir\\spec #1.ts',
        '\\\\fileserver\\shared docs\\文档 100%.wav',
      ],
    })
  })

  it('decodes POSIX file URIs with spaces, CJK, percent-encoding, and localhost authority (#7551)', () => {
    const encodedPosix = pathToFileURL('/Users/alice/my project/中文 100% #1.ts', {
      windows: false,
    }).href

    expect(
      promptParts(
        [
          { type: 'resource_link', uri: encodedPosix, name: '中文 100% #1.ts' },
          {
            type: 'audio',
            mimeType: 'audio/wav',
            data: '',
            uri: 'file://localhost/work/app/audio%20%E9%9F%B3%E9%A2%91.wav',
          },
          {
            type: 'resource',
            resource: {
              uri: 'FILE:///work/app/notes%20100%25.md',
              mimeType: 'text/markdown',
              text: 'body',
            },
          },
          {
            type: 'resource',
            resource: {
              uri: 'file:///work/app/blob%20file.bin',
              mimeType: 'application/octet-stream',
              blob: 'AAAA',
            },
          },
        ],
        'darwin',
      ),
    ).toEqual({
      text: '<file_content path="/work/app/notes 100%.md">\nbody\n</file_content>',
      images: [],
      files: [
        '/Users/alice/my project/中文 100% #1.ts',
        '/work/app/audio 音频.wav',
        '/work/app/blob file.bin',
      ],
    })
  })

  it('falls back safely for non-file and invalid file URIs (#7551)', () => {
    expect(
      promptParts(
        [
          { type: 'resource_link', uri: 'https://example.com/a%20b.ts', name: 'a b.ts' },
          { type: 'resource_link', uri: 'C:\\Users\\Alice\\plain.ts', name: 'plain.ts' },
          { type: 'resource_link', uri: 'file:relative.txt', name: 'relative.txt' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///C:/Users/%E0%A4%A.wav' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///C:/Users/a%2Fb.wav' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///C:/Users/a%5Cb.wav' },
          { type: 'resource_link', uri: 'file:///work/app/posix-only.ts', name: 'posix-only.ts' },
          {
            type: 'resource',
            resource: {
              uri: 'file:///C:/Users/%E0%A4%A.md',
              mimeType: 'text/markdown',
              text: 'bad',
            },
          },
          {
            type: 'resource',
            resource: {
              uri: 'file:///C:/Users/a%2Fb.bin',
              mimeType: 'application/octet-stream',
              blob: 'AAAA',
            },
          },
        ],
        'win32',
      ),
    ).toEqual({
      text: [
        'https://example.com/a%20b.ts',
        'C:\\Users\\Alice\\plain.ts',
        'file:relative.txt',
        'file:///work/app/posix-only.ts',
        '<file_content path="file:///C:/Users/%E0%A4%A.md">\nbad\n</file_content>',
      ].join('\n'),
      images: [],
      files: [],
    })

    expect(
      promptParts(
        [
          { type: 'resource_link', uri: '/work/app/plain.ts', name: 'plain.ts' },
          { type: 'resource_link', uri: 'file:relative.txt', name: 'relative.txt' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///tmp/%E0%A4%A.wav' },
          { type: 'audio', mimeType: 'audio/wav', data: '', uri: 'file:///tmp/a%2Fb.wav' },
          {
            type: 'resource_link',
            uri: 'file://fileserver/share/remote.ts',
            name: 'remote.ts',
          },
          {
            type: 'resource',
            resource: {
              uri: 'file://fileserver/share/remote.md',
              mimeType: 'text/markdown',
              text: 'remote',
            },
          },
          {
            type: 'resource',
            resource: {
              uri: 'file:///tmp/%E0%A4%A.bin',
              mimeType: 'application/octet-stream',
              blob: 'AAAA',
            },
          },
        ],
        'linux',
      ),
    ).toEqual({
      text: [
        '/work/app/plain.ts',
        'file:relative.txt',
        'file://fileserver/share/remote.ts',
        '<file_content path="file://fileserver/share/remote.md">\nremote\n</file_content>',
      ].join('\n'),
      images: [],
      files: [],
    })
  })

  it('hands over each kind of MCP server in the transport the SDK names', () => {
    expect(
      mcpServers([
        { type: 'sse', name: 'old', url: 'http://a/sse', headers: [] },
        {
          type: 'stdio',
          name: 'local',
          command: 'npx',
          args: ['x'],
          env: [{ name: 'TOKEN', value: 's' }],
        },
      ]),
    ).toEqual([
      { name: 'old', type: 'sse', url: 'http://a/sse', headers: {}, autoAllow: [] },
      {
        name: 'local',
        type: 'stdio',
        command: 'npx',
        args: ['x'],
        env: { TOKEN: 's' },
        autoAllow: [],
      },
    ])
  })

  it('reads a question card answered by option id, by text alone, or dismissed', () => {
    expect(questionAnswer(['Red', 'Blue'], { optionId: 'answer:1' })).toBe('Blue')
    expect(
      questionAnswer(['Red', 'Blue'], { answers: [{ question: 0, choices: [], text: ' mauve ' }] }),
    ).toBe('mauve')
    expect(questionAnswer(['Red', 'Blue'], 'cancelled')).toBeNull()
    expect(questionAnswer(['Red', 'Blue'], { answers: [] })).toBeNull()
  })
})
