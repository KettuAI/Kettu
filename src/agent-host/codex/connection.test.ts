// The Codex connection against a scripted app-server: the handshake, sessions and the settings
// each turn carries, streaming into the thread, approvals, steering, forks, hidden sessions,
// limits and sign-in.

import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount, ProviderBalance } from '@shared/agent-host'
import type { MarketServer } from '@shared/marketplace'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ConfigOption,
  type SideChatStep,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import {
  AgentRequestError,
  RewindPointMissingError,
  type ConnectionHooks,
  type PermissionAnswer,
  type PermissionRequest,
  type SessionTarget,
  type SideTurnSteerHandle,
} from '../connection'
import { libraryServers, parseMarketKeys, type OwnServer } from '../marketplace/servers'
import { TextRing } from '../ring'
import { newTurnScope, type MapperEffect } from '../session-updates'
import {
  FAKE_MODELS,
  FakeAppServer,
  FakeRpcError,
  threadResponse,
  turn,
} from '../testing/fake-app-server'
import { FakeCodexCli } from '../testing/fake-codex-cli'
import { SUGGEST_MARKER_PROMPT } from '../next-message'
import { SIDE_INSTRUCTIONS } from '../side-chat'
import { CodexConnection, parseCodexResumeProviderError, userInputs } from './connection'
import type { Model } from './protocol'
import {
  isSubagentNotification,
  shouldWrapSubagentNotification,
  unwrapSubagentNotification,
  wrapSubagentNotification,
} from './subagent-notification'

const SPEC = {
  command: '/opt/codex/bin/codex',
  args: ['app-server'],
  env: { CODEX_MANAGED_BY_NPM: '1' },
  shell: false,
  display: { command: '/opt/codex/bin/codex', args: ['app-server'], env: {} },
}

const question = {
  id: 'q',
  header: 'Plan',
  question: 'Which one?',
  isOther: false,
  isSecret: false,
}

const choice = (label: string, description = '') => ({ label, description })

function hooks() {
  const accounts: AgentAccount[] = []
  const balances: ProviderBalance[][] = []
  const codexCredits: Array<'available' | 'unavailable'> = []
  const ignored: string[] = []
  const logs: string[] = []
  const value: ConnectionHooks = {
    traffic: () => {},
    account: (account) => accounts.push(account),
    balances: (next) => balances.push(next),
    codexCredits: (state) => codexCredits.push(state),
    ignored: (_id, what) => ignored.push(what),
    log: (_level, message) => logs.push(message),
  }
  return { value, accounts, balances, codexCredits, ignored, logs }
}

async function connect(options: { run?: (o: ProgramOptions) => Promise<ProgramRun> } = {}) {
  const server = new FakeAppServer()
  const h = hooks()
  const connection = new CodexConnection(server.transport, h.value, {
    spec: SPEC,
    env: { HOME: '/home' },
    platform: 'darwin',
    ...(options.run ? { run: options.run } : {}),
  })
  const init = await connection.initialize('1.2.3')
  return { server, connection, init, ...h }
}

/** A session's view of its thread: the patches applied, the effects and the requests kept. */
function threadTarget(
  answer: (request: PermissionRequest) => PermissionAnswer | Promise<PermissionAnswer> = () =>
    'cancelled',
) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'codex',
      projectPath: os.tmpdir(),
      acpSessionId: 'thread-1',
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
  let n = 0
  const scope = newTurnScope()
  const effects: MapperEffect[] = []
  const requests: { request: PermissionRequest; signal: AbortSignal }[] = []
  const sent: string[] = []
  const approvals: string[] = []
  const sentNow: string[] = []
  const state = { replaying: false }
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: state.replaying,
      cancelling: false,
      scope,
      now: 5_000,
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
      effects.push(...output.effects)
    },
    requestPermission: async (request, signal) => {
      requests.push({ request, signal })
      target.apply(request.output)
      return answer(request)
    },
    send: (text, options) => {
      sent.push(text)
      if (options?.approval) approvals.push(text)
      if (options?.now) sentNow.push(text)
    },
    startMode: () => null,
  }
  return {
    target,
    state,
    effects,
    requests,
    sent,
    approvals,
    sentNow,
    entries: (): ThreadEntry[] => threadEntries(thread),
    entry: (id: string) => thread.byId[id],
    thread: () => thread,
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 10_000 && !check(); i++) await tick()
  if (!check()) throw new Error('timed out')
}

const usage = (total: number, input: number, cached: number, output: number) => ({
  totalTokens: total,
  inputTokens: input,
  cachedInputTokens: cached,
  cacheWriteInputTokens: 0,
  outputTokens: output,
  reasoningOutputTokens: 4,
})

describe('the handshake', () => {
  it('opens the experimental API, reads the version and offers codex login in a terminal', async () => {
    const { server, init, accounts } = await connect()
    expect(server.requests[0]).toEqual({
      method: 'initialize',
      params: {
        clientInfo: { name: 'Kettu', title: 'Kettu', version: '1.2.3' },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
          optOutNotificationMethods: ['turn/moderationMetadata'],
        },
      },
    })
    expect(server.requests[1]?.method).toBe('initialized')
    expect(init.version).toBe('0.166.0')
    expect(init.capabilities).toMatchObject({
      loadSession: true,
      resumeSession: true,
      forkSession: true,
      forkAtMessage: true,
      steering: true,
      ownTitles: null,
      logout: true,
      authStatus: true,
      mcpHttp: true,
    })
    expect(init.authMethods.map((m) => [m.id, m.type, m.command, m.args])).toEqual([
      ['chat-gpt', 'terminal', SPEC.command, ['login']],
      ['chat-gpt-device-code', 'terminal', SPEC.command, ['login', '--device-auth']],
      ['api-key', 'terminal', SPEC.command, ['login', '--with-api-key']],
    ])
    await until(() => accounts.length > 0)
    expect(accounts[0]).toEqual({
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'developer@example.com',
    })
    // app-server's own sign-in is never used.
    expect(server.requests.some((r) => r.method.startsWith('account/login'))).toBe(false)
  })

  it('signs out with codex logout, run with the agent environment', async () => {
    const runs: ProgramOptions[] = []
    const { connection, server } = await connect({
      run: async (options) => {
        runs.push(options)
        return {
          code: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          output: new TextRing(64),
          stdout: '',
        }
      },
    })
    await connection.logout()
    expect(runs).toEqual([
      expect.objectContaining({
        program: SPEC.command,
        args: ['logout'],
        env: { HOME: '/home', CODEX_MANAGED_BY_NPM: '1' },
      }),
    ])
    expect(runs[0]!.cwd).not.toBe(os.homedir())
    expect(server.requests.some((r) => r.method.startsWith('account/logout'))).toBe(false)
  })
})

describe('context estimates', () => {
  it('estimates enabled skills and the tool catalogs of the thread’s MCP servers', async () => {
    const { server, connection } = await connect()
    server.skills = [
      { name: 'build', description: '构建', path: '/repo/build/SKILL.md', enabled: true },
      { name: 'hidden', description: 'Unused', path: '/repo/hidden/SKILL.md', enabled: false },
    ]
    const connected = { runtimeStatus: 'connected', toolsError: null, authStatus: 'unsupported' }
    server.on('mcpServerStatus/list', ({ cursor }) =>
      cursor === null
        ? {
            nextCursor: 'next',
            data: [
              {
                ...connected,
                name: 'files',
                tools: {
                  mcp__files__read: {
                    name: 'read',
                    description: 'Read a file',
                    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
                    _meta: { annotation: 'Only for clients' },
                  },
                },
              },
            ],
          }
        : {
            nextCursor: null,
            data: [
              { ...connected, name: 'empty', tools: {} },
              { ...connected, name: 'disabled', runtimeStatus: 'disabled', tools: {} },
              { ...connected, name: 'offline', toolsError: 'Discovery failed', tools: {} },
            ],
          },
    )
    const { sessionId } = await connection.newSession('/repo')

    expect(await connection.readContextEstimates(sessionId, '/repo')).toEqual({
      skills: [{ name: 'build', tokens: 12 }],
      mcpServers: [
        { name: 'files', tokens: 32 },
        { name: 'empty', tokens: 0 },
        { name: 'offline', tokens: null },
      ],
    })
    expect(server.sent('skills/list').at(-1)).toEqual({ cwds: ['/repo'] })
    expect(server.sent('mcpServerStatus/list')).toEqual([
      { cursor: null, detail: 'toolsAndAuthOnly', threadId: sessionId },
      { cursor: 'next', detail: 'toolsAndAuthOnly', threadId: sessionId },
    ])
    expect(server.sent('turn/start')).toEqual([])
  })

  it('keeps the skill estimate when the thread’s MCP catalog is unavailable', async () => {
    const { server, connection } = await connect()
    server.on('mcpServerStatus/list', () => {
      throw new FakeRpcError(-32002, 'Thread not loaded')
    })
    expect(await connection.readContextEstimates('thread-1', '/repo')).toEqual({
      skills: [],
      mcpServers: null,
    })
    expect(server.sent('mcpServerStatus/list')).toHaveLength(1)
  })

  it('stops paginating mcpServerStatus/list on empty pages and deduplicates server names', async () => {
    const { server, connection, logs } = await connect()
    const connected = { runtimeStatus: 'connected', toolsError: null, authStatus: 'unsupported' }
    let calls = 0
    server.on('mcpServerStatus/list', ({ cursor }) => {
      calls++
      if (cursor === null) {
        return {
          nextCursor: 'p2',
          data: [{ ...connected, name: 'files', tools: {} }],
        }
      }
      if (cursor === 'p2') {
        return {
          nextCursor: 'p3',
          data: [{ ...connected, name: 'files', tools: {} }],
        }
      }
      return { nextCursor: `p${calls + 1}`, data: [] }
    })
    const { sessionId } = await connection.newSession('/repo')

    expect(await connection.readContextEstimates(sessionId, '/repo')).toEqual({
      skills: [],
      mcpServers: [{ name: 'files', tokens: 0 }],
    })
    expect(calls).toBe(2)
    expect(logs.some((entry) => entry.includes('Codex'))).toBe(true)
  })
})

describe('sessions', () => {
  it('trusts the folder only once its own settings may load, and turns its servers off', async () => {
    const { server, connection } = await connect()
    const kettuDb = {
      type: 'http' as const,
      name: 'db-kettu',
      url: 'http://127.0.0.1:9/servers/db',
      headers: [],
      replaces: ['db'],
    }
    await connection.newSession('/project', { projectServers: ['db', 'shell'] })
    await connection.newSession('/project', {
      projectTrusted: true,
      projectServers: ['db', 'shell'],
      mcpServers: [kettuDb],
    })
    await connection.resumeSession('thread-7', '/project', { projectTrusted: true })
    const [held, trusted] = server.sent('thread/start')
    expect(held).toMatchObject({
      config: {
        projects: { '/project': { trust_level: 'untrusted' } },
        mcp_servers: { db: { enabled: false }, shell: { enabled: false } },
      },
    })
    expect(trusted).toMatchObject({
      config: {
        projects: { '/project': { trust_level: 'trusted' } },
        mcp_servers: {
          'db-kettu': { url: 'http://127.0.0.1:9/servers/db' },
          db: { enabled: false },
          shell: { enabled: false },
        },
      },
    })
    expect(server.sent('thread/resume')[0]).toMatchObject({
      config: { projects: { '/project': { trust_level: 'trusted' } } },
    })
  })

  it('starts a thread following Codex config by default, with the folder untrusted and Kettu’s MCP server', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:9/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer t' }],
          autoAllow: ['set_plan'],
          prompt: 'Plan first.',
        },
      ],
    })
    expect(opened.sessionId).toBe('thread-1')
    expect(server.sent('thread/start')[0]).toEqual({
      cwd: '/project',
      config: {
        projects: { '/project': { trust_level: 'untrusted' } },
        features: { default_mode_request_user_input: true, mcp_tool_list_changed: true },
        suppress_unstable_features_warning: true,
        thread_unload_delay_secs: 0,
        mcp_servers: {
          kettu: {
            url: 'http://127.0.0.1:9/mcp',
            http_headers: { Authorization: 'Bearer t' },
            tools: { set_plan: { approval_mode: 'approve' } },
          },
        },
      },
      developerInstructions: 'Plan first.',
      ephemeral: false,
      experimentalRawEvents: false,
    })
    expect(opened.config.map((o) => [o.id, o.category, o.value])).toEqual([
      ['mode', 'mode', 'agent'],
      ['collaboration_mode', 'other', 'default'],
      ['model', 'model', 'gpt-6.1-sol'],
      ['reasoning_effort', 'thought_level', 'medium'],
      ['fast-mode', 'model_config', false],
    ])
    expect(opened.config[0]?.choices?.map((c) => c.value)).toEqual([
      'read-only',
      'workspace-write',
      'agent',
      'agent-full-access',
    ])
  })

  it('starts, resumes, and forks directly in agent-full-access when options.fullAccess is true (#4994)', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', () =>
      threadResponse('thread-full', {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'dangerFullAccess' },
      }),
    )
    const opened = await connection.newSession('/project', { fullAccess: true })
    expect(server.sent('thread/start')[0]).toMatchObject({
      cwd: '/project',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'danger-full-access',
    })
    expect(opened.config.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')

    // Hidden options probes follow local Codex config (ignoring fullAccess: true), while
    // operational hidden tasks (titles, limits, etc.) always send safe explicit overrides.
    await connection.newSession('/project', { hidden: 'options', fullAccess: true })
    const optionsStart = server.sent('thread/start')[1]
    expect(optionsStart).toMatchObject({ ephemeral: true })
    expect(optionsStart).not.toHaveProperty('approvalPolicy')
    expect(optionsStart).not.toHaveProperty('approvalsReviewer')
    expect(optionsStart).not.toHaveProperty('sandbox')

    await connection.newSession('/project', { hidden: 'titles', fullAccess: true })
    expect(server.sent('thread/start')[2]).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
      ephemeral: true,
    })

    // Cold resume with fullAccess sends danger-full-access + never on thread/resume.
    server.on('thread/resume', () =>
      threadResponse('thread-cold', {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'dangerFullAccess' },
      }),
    )
    const resumed = await connection.resumeSession('thread-cold', '/project', { fullAccess: true })
    expect(server.sent('thread/resume')[0]).toMatchObject({
      threadId: 'thread-cold',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'danger-full-access',
    })
    expect(resumed.config.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')

    // Cold fork with fullAccess sends danger-full-access + never on thread/fork.
    server.on('thread/fork', () =>
      threadResponse('thread-forked', {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'dangerFullAccess' },
      }),
    )
    const forked = await connection.forkSession('thread-unknown', '/project', { fullAccess: true })
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: 'thread-unknown',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'danger-full-access',
    })
    expect(forked.config.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')
  })

  it('falls back from approvalPolicy never to on-request when Codex constrains sandbox away from dangerFullAccess so MCP tool calls auto-approve instead of failing (#4994)', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', () =>
      threadResponse('thread-constrained', {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        },
      }),
    )
    const opened = await connection.newSession('/project', { fullAccess: true })
    expect(opened.config.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')
    // Immediately corrects approvalPolicy away from 'never' so Codex does not reject MCP calls.
    await until(() => server.sent('thread/settings/update').length === 1)
    expect(server.sent('thread/settings/update')[0]).toMatchObject({
      threadId: 'thread-constrained',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    })

    // Subsequent turns also send approvalPolicy: 'on-request' while constrained, and Kettu
    // auto-approves the resulting MCP tool approval request in Full access.
    const t = threadTarget(() => ({ optionId: 'decline' }))
    connection.register('thread-constrained', t.target)
    const turnDone = connection.prompt('thread-constrained', [{ type: 'text', text: 'click it' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      threadId: 'thread-constrained',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'dangerFullAccess' },
    })
    server.notify('turn/started', { threadId: 'thread-constrained', turn: turn('turn-1') })
    const mcpApproval = server.request('mcpServer/elicitation/request', {
      threadId: 'thread-constrained',
      turnId: 'turn-1',
      serverName: 'kettu',
      mode: 'form',
      message: 'Allow kettu to run browser_click?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session', 'always'],
        tool_name: 'browser_click',
      },
    })
    expect(await mcpApproval.answer).toEqual({
      action: 'accept',
      content: {},
      _meta: { persist: 'session' },
    })
    expect(t.requests).toHaveLength(0)

    server.notify('turn/completed', {
      threadId: 'thread-constrained',
      turn: turn('turn-1', 'completed'),
    })
    await turnDone

    // When Codex later confirms dangerFullAccess via thread/settings/updated, 'never' resumes.
    server.notify('thread/settings/updated', {
      threadId: 'thread-constrained',
      threadSettings: {
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'dangerFullAccess' },
      },
    })
    const turn2 = connection.prompt('thread-constrained', [{ type: 'text', text: 'next' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    })
    server.notify('turn/started', { threadId: 'thread-constrained', turn: turn('turn-2') })
    server.notify('turn/completed', {
      threadId: 'thread-constrained',
      turn: turn('turn-2', 'completed'),
    })
    await turn2
  })

  describe('models Codex lists while it runs', () => {
    const nova = { ...FAKE_MODELS[1]!, id: 'gpt-6.2-nova', displayName: 'gpt-6.2-nova' }
    const modelOption = (config: ConfigOption[]) => config.find((o) => o.id === 'model')
    const valuesOf = (config: ConfigOption[]) => modelOption(config)?.choices?.map((c) => c.value)

    afterEach(() => {
      vi.useRealTimers()
    })

    it('lists a model added since in a read of the options, and takes a pick of it', async () => {
      const { server, connection } = await connect()
      const listed = [...FAKE_MODELS]
      server.on('model/list', () => ({ data: listed, nextCursor: null }))
      const first = await connection.newSession('/project')
      expect(valuesOf(first.config)).toEqual(['gpt-6.1-sol', 'gpt-5.6-luna'])
      listed.push(nova)
      const read = await connection.newSession('/project', { hidden: 'options' })
      expect(valuesOf(read.config)).toContain('gpt-6.2-nova')
      const picked = await connection.setConfigOption(first.sessionId, 'model', 'gpt-6.2-nova')
      expect(modelOption(picked)?.value).toBe('gpt-6.2-nova')
    })

    it('keeps the models it listed when a read of the options fails', async () => {
      const { server, connection } = await connect()
      const first = await connection.newSession('/project')
      server.on('model/list', () => {
        throw new FakeRpcError(-32603, 'offline')
      })
      const read = await connection.newSession('/project', { hidden: 'options' })
      expect(valuesOf(read.config)).toEqual(valuesOf(first.config))
    })

    it('opens a thread without waiting for the list, and lists the new models after it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const { server, connection } = await connect()
      const first = await connection.newSession('/project')
      let release = () => {}
      const gate = new Promise<void>((resolve) => (release = resolve))
      server.on('model/list', async () => {
        await gate
        return { data: [...FAKE_MODELS, nova], nextCursor: null }
      })
      vi.setSystemTime(Date.now() + 61_000)
      const second = await connection.newSession('/project')
      expect(valuesOf(second.config)).toEqual(valuesOf(first.config))
      expect(server.sent('model/list')).toHaveLength(2)
      release()
      await vi.waitFor(async () => {
        const next = await connection.newSession('/project')
        expect(valuesOf(next.config)).toContain('gpt-6.2-nova')
      })
    })
  })

  it('hands Kettu’s memory over as developer instructions and turns Codex’s own memories off', async () => {
    const { server, connection } = await connect()
    const kettu = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:9/mcp',
      headers: [],
      prompt: 'Plan first.',
    }
    const memory = { text: 'Memory index.' }
    const memoryOff = {
      features: {
        default_mode_request_user_input: true,
        mcp_tool_list_changed: true,
        memories: false,
      },
      memories: { use_memories: false, generate_memories: false },
    }
    const opened = await connection.newSession('/project', { mcpServers: [kettu], memory })
    await connection.resumeSession('thread-7', '/project', { mcpServers: [kettu], memory })
    await connection.forkSession(opened.sessionId, '/project', { mcpServers: [kettu], memory })
    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      expect(server.sent(method)[0]).toMatchObject({
        config: { projects: { '/project': { trust_level: 'untrusted' } }, ...memoryOff },
        developerInstructions: 'Plan first.\n\nMemory index.',
      })
    }
    await connection.newSession('/project', { memory: { text: 'Only memory.' } })
    expect(server.sent('thread/start')[1]).toMatchObject({ developerInstructions: 'Only memory.' })

    await connection.newSession('/project', { mcpServers: [kettu] })
    const without = server.sent('thread/start')[2] as { config: Record<string, unknown> }
    expect(without).toMatchObject({ developerInstructions: 'Plan first.' })
    expect(without.config).toMatchObject({
      features: { default_mode_request_user_input: true, mcp_tool_list_changed: true },
    })
    expect(without.config.features).not.toHaveProperty('memories')
    expect(without.config).not.toHaveProperty('memories')
    expect(connection.ownInstructions).toBe(true)
  })

  it('turns on dynamic MCP tool refresh and default-mode questions without warnings on every thread', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    await connection.resumeSession('thread-7', '/project', {})
    await connection.forkSession(opened.sessionId, '/project', {})
    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      // The thread's own `features` table replaces the command line's, so the flags ride in it.
      expect(server.sent(method)[0]).toMatchObject({
        config: {
          features: { default_mode_request_user_input: true, mcp_tool_list_changed: true },
          suppress_unstable_features_warning: true,
        },
      })
    }
  })

  it('has every thread unloaded once Kettu lets go of it, which frees its writer lock', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    await connection.resumeSession('thread-7', '/project', {})
    await connection.forkSession(opened.sessionId, '/project', {})
    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      expect(server.sent(method)[0]).toMatchObject({ config: { thread_unload_delay_secs: 0 } })
    }
  })

  it('opens a thread it just let go of again once app-server has closed it', async () => {
    const { server, connection } = await connect()
    let refused = false
    server.on('thread/resume', (params) => {
      const threadId = params.threadId as string
      if (refused) return threadResponse(threadId)
      refused = true
      setTimeout(() => server.notify('thread/closed', { threadId }), 0)
      // Codex 0.172.0's answer while it still unloads the thread.
      throw new FakeRpcError(
        -32600,
        `thread ${threadId} is closing; retry thread/resume after the thread is closed`,
      )
    })
    await connection.closeSession('thread-7')
    const setup = await connection.resumeSession('thread-7', '/project')
    expect(setup.config.find((o) => o.id === 'model')).toBeDefined()
    expect(server.sent('thread/resume')).toHaveLength(2)
  })

  it('sets the Marketplace’s skill folders on app-server before a thread starts, once while unchanged', async () => {
    const { server, connection } = await connect()
    server.on('skills/extraRoots/set', () => ({}))
    await connection.newSession('/project', { skillRoots: ['/kettu/skills/pdf-1'] })
    await connection.newSession('/project', { skillRoots: ['/kettu/skills/pdf-1'] })
    await connection.newSession('/project', { hidden: 'options' })
    await connection.newSession('/project', { skillRoots: [] })
    expect(server.sent('skills/extraRoots/set')).toEqual([{ extraRoots: ['/kettu/skills/pdf-1'] }])
    const methods = server.requests.map((request) => request.method)
    expect(methods.indexOf('skills/extraRoots/set')).toBeLessThan(methods.indexOf('thread/start'))
  })

  it('loads an open thread again before its next turn once another got skills it must not see', async () => {
    const { server, connection } = await connect()
    server.on('skills/extraRoots/set', () => ({}))
    server.on('thread/unsubscribe', () => ({}))
    const { sessionId } = await connection.newSession('/project', { skillRoots: ['/kettu/a'] })
    connection.register(sessionId, threadTarget().target)
    let turns = 0
    server.on('turn/start', () => {
      const id = `turn-${++turns}`
      queueMicrotask(() =>
        server.notify('turn/completed', { threadId: sessionId, turn: turn(id, 'completed') }),
      )
      return { turn: turn(id, 'inProgress') }
    })
    await connection.prompt(sessionId, [{ type: 'text', text: 'one' }])
    expect(server.sent('thread/resume')).toHaveLength(0)
    server.on('thread/start', () => threadResponse('other'))
    await connection.newSession('/project', { skillRoots: ['/kettu/b'] })
    await connection.prompt(sessionId, [{ type: 'text', text: 'two' }])
    await connection.prompt(sessionId, [{ type: 'text', text: 'three' }])
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: sessionId }])
    expect(server.sent('thread/resume')).toHaveLength(1)
  })

  it('leaves the user’s own servers and plugins out of a thread that asks for it, not the project’s', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: {
        mcp_servers: { mine: { command: 'mine' }, repo: { command: 'repo' } },
        plugins: { 'notes@team': { enabled: true } },
      },
      layers: [
        { name: { type: 'project' }, config: { mcp_servers: { repo: { command: 'repo' } } } },
        {
          name: { type: 'user' },
          config: {
            mcp_servers: { mine: { command: 'mine' } },
            plugins: { 'notes@team': { enabled: true } },
          },
        },
      ],
    }))
    await connection.newSession('/project', { leaveOwnOut: true, projectTrusted: true })
    const sent = server.sent('thread/start')[0] as { config: Record<string, unknown> }
    expect(sent.config.mcp_servers).toEqual({ mine: { command: 'mine', enabled: false } })
    expect(sent.config.plugins).toEqual({ 'notes@team': { enabled: false } })
    expect(sent.config.features).toMatchObject({ apps: false })
  })

  it('passes the Marketplace’s servers in the thread config, leaving out SSE, which Codex lacks', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project', {
      mcpServers: [
        {
          type: 'stdio',
          name: 'context7',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp@4.6.0'],
          env: [{ name: 'CONTEXT7_API_KEY', value: 'c7-secret' }],
          secret: true,
        },
        {
          type: 'stdio',
          name: 'playwright',
          command: 'npx',
          args: ['-y', '@playwright/mcp@1'],
          env: [],
        },
        {
          type: 'http',
          name: 'github',
          url: 'https://api.githubcopilot.com/mcp/',
          headers: [{ name: 'Authorization', value: 'Bearer ghp_secret' }],
          secret: true,
        },
        { type: 'sse', name: 'notion', url: 'https://mcp.notion.com/sse', headers: [] },
      ],
    })
    const sent = server.sent('thread/start')[0] as { config: Record<string, unknown> }
    expect(sent.config.mcp_servers).toEqual({
      context7: {
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp@4.6.0'],
        env: { CONTEXT7_API_KEY: 'c7-secret' },
      },
      playwright: { command: 'npx', args: ['-y', '@playwright/mcp@1'] },
      github: {
        url: 'https://api.githubcopilot.com/mcp/',
        http_headers: { Authorization: 'Bearer ghp_secret' },
      },
    })
    expect(sent).not.toHaveProperty('developerInstructions')
  })

  it("turns off the agent's own copy of a library server and hands Kettu's under a free name", async () => {
    const { server, connection, init } = await connect()
    const library = (name: string, spec: MarketServer['spec']): MarketServer => ({
      id: `manual:${name}`,
      name,
      title: name,
      source: 'manual',
      version: null,
      spec,
      agents: 'all',
      on: true,
    })
    const stdio = (...args: string[]) => ({ type: 'stdio' as const, command: 'node', args })
    const own: OwnServer[] = [
      { name: 'probe', endpoint: stdio('probe.js', 'own') },
      { name: 'remote', endpoint: { type: 'http', url: 'https://own.example.com/mcp' } },
      { name: 'remote-kettu', endpoint: { type: 'http', url: 'https://else.example.com/mcp' } },
      { name: 'mydocs', endpoint: stdio('docs.js') },
    ]
    const servers = libraryServers(
      [
        library('probe', { ...stdio('probe.js', 'kettu'), env: [] }),
        library('remote', {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://kettu.example.com/mcp',
          headers: [],
        }),
        { ...library('docs', { ...stdio('docs.js'), env: [] }), toolsOff: ['write'] },
      ],
      parseMarketKeys({})!,
      'codex',
      init.capabilities,
      {
        platform: 'darwin',
        own,
        router: { origin: 'http://127.0.0.1:4567', token: 'session-token', allow: () => {} },
      },
    )
    await connection.newSession('/project', { mcpServers: servers })
    const sent = server.sent('thread/start')[0] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    const entries = sent.config.mcp_servers
    // Only the copy of the same server is off; other servers of the same name stay.
    expect(entries.mydocs).toEqual({ enabled: false })
    for (const name of ['probe', 'remote']) expect(entries).not.toHaveProperty(name)
    expect(entries).not.toHaveProperty('remote-kettu')
    const live = Object.entries(entries).filter(([, entry]) => entry.enabled !== false)
    expect(live.map(([name]) => name).sort()).toEqual(['docs', 'probe-kettu', 'remote-kettu-2'])
    for (const [name, entry] of live) {
      expect(own.map((item) => item.name)).not.toContain(name)
      expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:4567\//)
    }
  })

  it('avoids colliding with disabled or active Codex mcp_servers across start, resume and fork', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: {
        mcp_servers: {
          magpie: { command: 'npx', args: ['-y', 'magpie'], enabled: true },
          'chrome-devtools': {
            command: 'npx',
            args: ['-y', 'chrome-devtools-mcp'],
            enabled: false,
          },
          unrelated: { command: 'npx', args: ['-y', 'unrelated'], enabled: true },
        },
      },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            mcp_servers: {
              magpie: { command: 'npx', args: ['-y', 'magpie'], enabled: true },
              'chrome-devtools': {
                command: 'npx',
                args: ['-y', 'chrome-devtools-mcp'],
                enabled: false,
              },
              unrelated: { command: 'npx', args: ['-y', 'unrelated'], enabled: true },
            },
          },
        },
      ],
    }))
    const mcpServers = [
      {
        type: 'http' as const,
        name: 'magpie-kettu',
        url: 'http://127.0.0.1:4567/mcp/servers/magpie',
        headers: [],
        replaces: ['magpie'],
      },
      {
        type: 'http' as const,
        name: 'chrome-devtools',
        url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
        headers: [],
      },
    ]
    const opened = await connection.newSession('/project', { mcpServers })
    await connection.resumeSession(opened.sessionId, '/project', { mcpServers })
    await connection.forkSession(opened.sessionId, '/project', { mcpServers })

    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      const sent = server.sent(method)[0] as {
        config: { mcp_servers: Record<string, Record<string, unknown>> }
      }
      expect(sent.config.mcp_servers).toEqual({
        'magpie-kettu': {
          url: 'http://127.0.0.1:4567/mcp/servers/magpie',
          http_headers: {},
        },
        magpie: { command: 'npx', enabled: false },
        'chrome-devtools-kettu': {
          url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
          http_headers: {},
        },
      })
      // Unrelated user servers stay untouched; disabled chrome-devtools is never overwritten with url.
      expect(sent.config.mcp_servers['chrome-devtools']).toBeUndefined()
      expect(sent.config.mcp_servers.unrelated).toBeUndefined()
    }
  })

  it('guards project-layer Codex servers when trusted and skips transport-less disables when untrusted', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: { mcp_servers: {} },
      layers: [
        {
          name: { type: 'project', dotCodexFolder: '/repo/.codex' },
          disabledReason: 'untrusted',
          config: {
            mcp_servers: {
              'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] },
            },
          },
        },
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: { mcp_servers: {} },
        },
      ],
    }))
    const projectInjected = {
      type: 'http' as const,
      name: 'chrome-devtools',
      url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
      headers: [],
    }

    // Untrusted: Codex will not load `/repo/.codex`, so emitting `{ enabled: false }` alone would
    // fail with `invalid transport`, and the injected name does not collide with an active layer.
    await connection.newSession('/repo/sub', { projectServers: ['chrome-devtools'] })
    const untrusted = server.sent('thread/start')[0] as { config: Record<string, unknown> }
    expect(untrusted.config.mcp_servers).toBeUndefined()

    // Trusted: Codex loads `/repo/.codex`, so Kettu disables its copy and renames the injected one.
    await connection.newSession('/repo/sub', {
      projectTrusted: true,
      projectServers: ['chrome-devtools'],
      mcpServers: [projectInjected],
    })
    const trusted = server.sent('thread/start')[1] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(trusted.config.mcp_servers).toEqual({
      'chrome-devtools-kettu': {
        url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
        http_headers: {},
      },
      'chrome-devtools': { command: 'npx', enabled: false },
    })
  })

  it('preserves minimal stdio/http transport on disabled overrides without leaking untrusted project configs or secrets', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: {
        mcp_servers: {
          shared: { command: 'node', args: ['user.js'] },
          'proj-stdio': {
            command: 'npx',
            args: ['-y', 'proj-stdio'],
            env: { SECRET_TOKEN: 'do-not-leak' },
          },
          'proj-http': {
            url: 'https://mcp.project.example/v1',
            http_headers: { Authorization: 'Bearer secret-header' },
          },
        },
      },
      layers: [
        {
          name: { type: 'project', dotCodexFolder: '/repo/.codex' },
          disabledReason: 'untrusted',
          config: {
            mcp_servers: {
              'proj-stdio': {
                command: 'npx',
                args: ['-y', 'proj-stdio'],
                env: { SECRET_TOKEN: 'do-not-leak' },
              },
              'proj-http': {
                url: 'https://mcp.project.example/v1',
                http_headers: { Authorization: 'Bearer secret-header' },
              },
              'proj-enable-only': { enabled: true },
              shared: { url: 'https://project-override.example/mcp' },
            },
          },
        },
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            mcp_servers: {
              'proj-enable-only': { command: 'uvx', args: ['base-server'], enabled: false },
              shared: { command: 'node', args: ['user.js'] },
            },
          },
        },
      ],
    }))

    // Untrusted: project-only servers are omitted (never leaked), and `shared` keeps the user
    // layer's `command` rather than taking the untrusted project layer's `url`.
    await connection.newSession('/repo/sub', {
      projectServers: ['proj-stdio', 'proj-http', 'absent-server'],
      mcpServers: [
        {
          type: 'http',
          name: 'shared-kettu',
          url: 'http://127.0.0.1:4567/mcp/servers/shared',
          headers: [],
          replaces: ['shared'],
        },
      ],
    })
    const untrusted = server.sent('thread/start')[0] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(untrusted.config.mcp_servers).toEqual({
      'shared-kettu': {
        url: 'http://127.0.0.1:4567/mcp/servers/shared',
        http_headers: {},
      },
      shared: { command: 'node', enabled: false },
    })
    expect(untrusted.config.mcp_servers['proj-stdio']).toBeUndefined()
    expect(untrusted.config.mcp_servers['proj-http']).toBeUndefined()
    expect(untrusted.config.mcp_servers['absent-server']).toBeUndefined()

    // Trusted: preserves `command` for stdio, `url` for http, inherits user `command` when the
    // project layer only sets `enabled: true`, replaces user `command` with project `url` cleanly
    // (never emitting both), omits absent servers, and never copies env/http_headers secrets.
    await connection.newSession('/repo/sub', {
      projectTrusted: true,
      projectServers: ['proj-stdio', 'proj-http', 'proj-enable-only', 'absent-server'],
      mcpServers: [
        {
          type: 'http',
          name: 'shared-kettu',
          url: 'http://127.0.0.1:4567/mcp/servers/shared',
          headers: [],
          replaces: ['shared'],
        },
      ],
    })
    const trusted = server.sent('thread/start')[1] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(trusted.config.mcp_servers).toEqual({
      'shared-kettu': {
        url: 'http://127.0.0.1:4567/mcp/servers/shared',
        http_headers: {},
      },
      shared: { url: 'https://project-override.example/mcp', enabled: false },
      'proj-stdio': { command: 'npx', enabled: false },
      'proj-http': { url: 'https://mcp.project.example/v1', enabled: false },
      'proj-enable-only': { command: 'uvx', enabled: false },
    })
    expect(trusted.config.mcp_servers['absent-server']).toBeUndefined()
  })

  it('handles whitespace-normalized names, built-in server clashes and fallback projectServers clashes', async () => {
    const { server, connection } = await connect()
    // Fallback without config/read support: projectServers clash must still rename instead of merging.
    await connection.newSession('/project', {
      projectTrusted: true,
      projectServers: ['chrome-devtools'],
      mcpServers: [
        {
          type: 'http',
          name: 'chrome-devtools',
          url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
          headers: [],
        },
      ],
    })
    const fallback = server.sent('thread/start')[0] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(fallback.config.mcp_servers).toEqual({
      'chrome-devtools-kettu': {
        url: 'http://127.0.0.1:4567/mcp/servers/chrome-devtools',
        http_headers: {},
      },
      'chrome-devtools': { enabled: false },
    })

    // With config/read: whitespace normalization and built-in `kettu` clashes are both guarded.
    server.on('config/read', () => ({
      config: {
        mcp_servers: {
          kettu: { command: 'npx', args: ['-y', 'custom-kettu'] },
          chrome_devtools: { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] },
        },
      },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            mcp_servers: {
              kettu: { command: 'npx', args: ['-y', 'custom-kettu'] },
              chrome_devtools: { command: 'npx', args: ['-y', 'chrome-devtools-mcp'] },
            },
          },
        },
      ],
    }))
    await connection.newSession('/project', {
      mcpServers: [
        { type: 'http', name: 'kettu', url: 'http://127.0.0.1:9/mcp', headers: [] },
        {
          type: 'http',
          name: 'chrome devtools',
          url: 'http://127.0.0.1:4567/mcp/servers/chrome',
          headers: [],
        },
      ],
    })
    const guarded = server.sent('thread/start')[1] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
    }
    expect(guarded.config.mcp_servers).toEqual({
      'kettu-kettu': { url: 'http://127.0.0.1:9/mcp', http_headers: {} },
      kettu: { command: 'npx', enabled: false },
      'chrome_devtools-kettu': {
        url: 'http://127.0.0.1:4567/mcp/servers/chrome',
        http_headers: {},
      },
      chrome_devtools: { command: 'npx', enabled: false },
    })
  })

  it('needs a sign-in before a session opens on an install that has none', async () => {
    const { server, connection } = await connect()
    server.on('account/read', () => ({ account: null, requiresOpenaiAuth: true }))
    await expect(connection.newSession('/project')).rejects.toMatchObject({ kind: 'auth_required' })
    expect(server.sent('thread/start')).toEqual([])
  })

  it('takes a thread that was never prompted, which has no rollout, as one Codex lacks', async () => {
    const { server, connection } = await connect()
    server.on('thread/resume', () => {
      throw new FakeRpcError(-32600, 'no rollout found for thread id thread-9')
    })
    const failure = await connection.resumeSession('thread-9', '/project').catch((e) => e)
    expect(failure).toBeInstanceOf(AgentRequestError)
    expect(failure).toMatchObject({ kind: 'agent_error', code: -32002 })
  })

  it('says a thread another Codex program holds is open there, not Codex’s own words', async () => {
    const { server, connection } = await connect()
    // Codex 0.172.0's answer while another process holds the thread's writer lock.
    server.on('thread/resume', () => {
      throw new FakeRpcError(-32600, 'thread thread-9 already has an active writer')
    })
    const failure = await connection.resumeSession('thread-9', '/project').catch((e) => e)
    expect(failure).toBeInstanceOf(AgentRequestError)
    // Not a thread Codex lacks: that would start a new one in its place.
    expect(failure).toMatchObject({ kind: 'agent_error', code: -32600 })
    expect(failure.message).toContain('open in another Codex program')
    expect(failure.message).not.toContain('active writer')

    // loadSession maps writer-lock failures cleanly before replaying history.
    server.on('thread/resume', () => {
      throw new FakeRpcError(-32600, 'failed to acquire writer lock for thread thread-9')
    })
    const loadFailure = await connection.loadSession('thread-9', '/project').catch((e) => e)
    expect(loadFailure).toBeInstanceOf(AgentRequestError)
    expect(loadFailure).toMatchObject({ kind: 'agent_error', code: -32600 })
    expect(loadFailure.message).toContain('open in another Codex program')
  })

  it('sends the session’s settings with every turn, after a resume as well', async () => {
    const { server, connection } = await connect()
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: 'gpt-5.6-luna',
        reasoningEffort: 'low',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false },
      }),
    )
    const setup = await connection.resumeSession('thread-7', '/project')
    expect(setup.config.find((o) => o.id === 'mode')?.value).toBe('read-only')
    expect(setup.config.find((o) => o.id === 'model')?.value).toBe('gpt-5.6-luna')
    await connection.setConfigOption('thread-7', 'mode', 'workspace-write')
    await connection.setConfigOption('thread-7', 'model', 'gpt-6.1-sol')
    await connection.setConfigOption('thread-7', 'reasoning_effort', 'high')
    await connection.setConfigOption('thread-7', 'fast-mode', true)
    await connection.setConfigOption('thread-7', 'collaboration_mode', 'plan')
    const { target } = threadTarget()
    connection.register('thread-7', target)
    const prompt = connection.prompt('thread-7', [{ type: 'text', text: 'hi' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toEqual({
      threadId: 'thread-7',
      input: [{ type: 'text', text: 'hi', text_elements: [] }],
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
      summary: 'auto',
      model: 'gpt-6.1-sol',
      effort: 'high',
      serviceTier: 'priority',
      collaborationMode: {
        mode: 'plan',
        settings: { model: 'gpt-6.1-sol', reasoning_effort: 'high', developer_instructions: null },
      },
    })
    server.notify('turn/completed', { threadId: 'thread-7', turn: turn('turn-1', 'completed') })
    await prompt
  })

  it('refuses a value Codex does not have', async () => {
    const { connection } = await connect()
    await connection.newSession('/project')
    await expect(connection.setConfigOption('thread-1', 'mode', 'yolo')).rejects.toMatchObject({
      code: -32602,
    })
    await expect(
      connection.setConfigOption('thread-1', 'reasoning_effort', 'ultra'),
    ).rejects.toMatchObject({ code: -32602 })
  })

  it('lists the folder’s threads with their names, leaving out subagents', async () => {
    const { server, connection } = await connect()
    server.on('thread/list', () => ({
      data: [
        { ...threadResponse('a').thread, name: 'Fix the build', updatedAt: 1_800_000_000 },
        { ...threadResponse('b').thread, preview: '  Add\n tests ' },
        { ...threadResponse('c').thread, parentThreadId: 'a' },
      ],
      nextCursor: 'next',
    }))
    expect(await connection.listSessions('/project', null)).toEqual({
      sessions: [
        {
          sessionId: 'a',
          title: 'Fix the build',
          updatedAt: '2027-01-15T08:00:00.000Z',
          cwd: '/project',
        },
        {
          sessionId: 'b',
          title: 'Add tests',
          updatedAt: '2027-01-15T08:00:00.000Z',
          cwd: '/project',
        },
      ],
      nextCursor: 'next',
    })
    expect(server.sent('thread/list')[0]).toEqual({
      cwd: '/project',
      cursor: null,
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
      modelProviders: [],
    })
  })

  it('lists threads across all folders when cwd is null and preserves each original cwd', async () => {
    const { server, connection, init } = await connect()
    expect(init.capabilities.listAllSessions).toBe(true)
    server.on('thread/list', () => ({
      data: [
        {
          ...threadResponse('moved-1').thread,
          cwd: '/old/moved-repo',
          name: 'Legacy work',
          updatedAt: 1_800_000_000,
        },
        {
          ...threadResponse('wt-1').thread,
          cwd: '/worktrees/feat-auth',
          preview: 'Worktree session',
          updatedAt: 1_800_000_060,
        },
      ],
      nextCursor: null,
    }))
    expect(await connection.listSessions(null, null)).toEqual({
      sessions: [
        {
          sessionId: 'moved-1',
          title: 'Legacy work',
          updatedAt: '2027-01-15T08:00:00.000Z',
          cwd: '/old/moved-repo',
        },
        {
          sessionId: 'wt-1',
          title: 'Worktree session',
          updatedAt: '2027-01-15T08:01:00.000Z',
          cwd: '/worktrees/feat-auth',
        },
      ],
      nextCursor: null,
    })
    expect(server.sent('thread/list')[0]).toEqual({
      cwd: null,
      cursor: null,
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
      modelProviders: [],
    })
  })

  it('falls back without modelProviders on older app-servers and remembers the fallback', async () => {
    const { server, connection } = await connect()
    server.on('thread/list', (params) => {
      if ('modelProviders' in params) {
        throw new FakeRpcError(-32602, 'unknown field `modelProviders`')
      }
      return {
        data: [{ ...threadResponse('legacy-1').thread, name: 'Legacy thread' }],
        nextCursor: null,
      }
    })

    const first = await connection.listSessions('/project', null)
    expect(first.sessions).toHaveLength(1)
    expect(first.sessions[0]?.sessionId).toBe('legacy-1')
    expect(server.sent('thread/list')).toEqual([
      {
        cwd: '/project',
        cursor: null,
        sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
        modelProviders: [],
      },
      {
        cwd: '/project',
        cursor: null,
        sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
      },
    ])

    // Subsequent calls reuse the remembered capability and omit modelProviders immediately.
    const second = await connection.listSessions(null, 'cursor-2')
    expect(second.sessions).toHaveLength(1)
    expect(server.sent('thread/list')).toHaveLength(3)
    expect(server.sent('thread/list')[2]).toEqual({
      cwd: null,
      cursor: 'cursor-2',
      sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'],
    })
  })

  it('does not swallow unrelated thread/list errors when modelProviders is sent', async () => {
    const { server, connection } = await connect()
    server.on('thread/list', () => {
      throw new FakeRpcError(-32000, 'sqlite database locked')
    })

    await expect(connection.listSessions('/project', null)).rejects.toMatchObject({
      code: -32000,
    })
    expect(server.sent('thread/list')).toHaveLength(1)
  })

  it('unsubscribes on close and deletes for good on delete', async () => {
    const { server, connection, init } = await connect()
    expect(init.capabilities.archiveSession).toBe(true)
    expect(init.capabilities.renameSession).toBe(true)
    await connection.closeSession('thread-3')
    await connection.deleteSession('thread-3')
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: 'thread-3' }])
    expect(server.sent('thread/delete')).toEqual([{ threadId: 'thread-3' }])
  })

  it('propagates thread/delete errors, retries closing threads, and treats missing rollouts as idempotent (#6240)', async () => {
    const { server, connection } = await connect()

    // Active writer lock must propagate instead of being swallowed.
    server.on('thread/delete', () => {
      throw new FakeRpcError(-32600, 'thread thread-locked already has an active writer')
    })
    await expect(connection.deleteSession('thread-locked')).rejects.toBeInstanceOf(
      AgentRequestError,
    )

    // Missing rollout is treated as idempotent cleanup.
    server.on('thread/delete', () => {
      throw new FakeRpcError(-32600, 'no rollout found for thread id thread-missing')
    })
    await expect(connection.deleteSession('thread-missing')).resolves.toBe('missing')

    // Transient closing state waits for thread/closed and retries.
    let closingRefused = false
    server.on('thread/delete', (params) => {
      const threadId = params.threadId as string
      if (closingRefused) return {}
      closingRefused = true
      setTimeout(() => server.notify('thread/closed', { threadId }), 0)
      throw new FakeRpcError(
        -32600,
        `thread ${threadId} is closing; retry thread/delete after the thread is closed`,
      )
    })
    await expect(connection.deleteSession('thread-closing')).resolves.toBeUndefined()
    expect(
      server
        .sent('thread/delete')
        .filter((params) => (params as { threadId: string }).threadId === 'thread-closing'),
    ).toHaveLength(2)
  })

  it('syncs thread/archive and thread/unarchive with retry, idempotency, error propagation, and unsupported latch (#6240)', async () => {
    const { server, connection } = await connect()

    await connection.archiveSession('thread-a')
    await connection.unarchiveSession('thread-a')
    expect(server.sent('thread/archive')).toEqual([{ threadId: 'thread-a' }])
    expect(server.sent('thread/unarchive')).toEqual([{ threadId: 'thread-a' }])

    // Closing threads are retried until closed.
    let archiveClosing = false
    server.on('thread/archive', (params) => {
      const threadId = params.threadId as string
      if (archiveClosing) return {}
      archiveClosing = true
      setTimeout(() => server.notify('thread/closed', { threadId }), 0)
      throw new FakeRpcError(-32600, `thread ${threadId} is closing; retry thread/archive`)
    })
    await expect(connection.archiveSession('thread-b')).resolves.toBeUndefined()
    expect(
      server
        .sent('thread/archive')
        .filter((params) => (params as { threadId: string }).threadId === 'thread-b'),
    ).toHaveLength(2)

    // Already archived / not archived / missing rollouts are idempotent.
    server.on('thread/archive', () => {
      throw new FakeRpcError(-32600, 'thread is already archived')
    })
    await expect(connection.archiveSession('thread-b')).resolves.toBeUndefined()

    server.on('thread/unarchive', () => {
      throw new FakeRpcError(-32600, 'thread is not archived')
    })
    await expect(connection.unarchiveSession('thread-b')).resolves.toBeUndefined()

    // Real errors (e.g. active writer lock) propagate to caller.
    server.on('thread/archive', () => {
      throw new FakeRpcError(-32600, 'thread thread-c already has an active writer')
    })
    await expect(connection.archiveSession('thread-c')).rejects.toBeInstanceOf(AgentRequestError)

    server.on('thread/unarchive', () => {
      throw new FakeRpcError(-32600, 'thread thread-c already has an active writer')
    })
    await expect(connection.unarchiveSession('thread-c')).rejects.toBeInstanceOf(AgentRequestError)

    // Unsupported RPC methods latch and skip further calls on older Codex builds.
    let archiveUnsupportedCalls = 0
    server.on('thread/archive', () => {
      archiveUnsupportedCalls++
      throw new FakeRpcError(-32601, 'Method not found')
    })
    await expect(connection.archiveSession('thread-old-1')).resolves.toBeUndefined()
    await expect(connection.archiveSession('thread-old-2')).resolves.toBeUndefined()
    expect(archiveUnsupportedCalls).toBe(1)

    let unarchiveUnsupportedCalls = 0
    server.on('thread/unarchive', () => {
      unarchiveUnsupportedCalls++
      throw new FakeRpcError(-32601, 'Method not found')
    })
    await expect(connection.unarchiveSession('thread-old-1')).resolves.toBeUndefined()
    await expect(connection.unarchiveSession('thread-old-2')).resolves.toBeUndefined()
    expect(unarchiveUnsupportedCalls).toBe(1)
  })

  it('syncs thread/name/set with whitespace normalization, closing retry, idempotency, unsupported latch, and self-echo suppression (#6246)', async () => {
    const { server, connection } = await connect()
    const target = threadTarget()
    connection.register('thread-1', target.target)
    await connection.newSession('/project')

    // 1. Sends trimmed/collapsed name, suppresses own echo, and skips empty/blank titles.
    server.on('thread/name/set', (params) => {
      const threadId = params.threadId as string
      const name = params.name as string
      setTimeout(() => server.notify('thread/name/updated', { threadId, threadName: name }), 0)
      return {}
    })
    await connection.renameSession('thread-1', '  Fix   token\nrefresh  ')
    await connection.renameSession('thread-1', '   ')
    await connection.renameSession('', 'Ignored')
    expect(server.sent('thread/name/set')).toEqual([
      { threadId: 'thread-1', name: 'Fix token refresh' },
    ])
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(target.effects.filter((effect) => effect.kind === 'title')).toEqual([])

    // 2. External thread/name/updated and explicit /rename still deliver title updates.
    server.notify('thread/name/updated', {
      threadId: 'thread-1',
      threadName: 'External Codex Title',
    })
    await until(() =>
      target.effects.some(
        (effect) => effect.kind === 'title' && effect.title === 'External Codex Title',
      ),
    )
    expect(target.effects.filter((effect) => effect.kind === 'title')).toEqual([
      { kind: 'title', title: 'External Codex Title' },
    ])

    await connection.prompt('thread-1', [{ type: 'text', text: '/rename Slash Renamed' }])
    await until(() =>
      target.effects.some((effect) => effect.kind === 'title' && effect.title === 'Slash Renamed'),
    )

    // 3. Closing threads wait for thread/closed and retry.
    let closingRefused = false
    server.on('thread/name/set', (params) => {
      const threadId = params.threadId as string
      if (closingRefused) return {}
      closingRefused = true
      setTimeout(() => server.notify('thread/closed', { threadId }), 0)
      throw new FakeRpcError(-32600, `thread ${threadId} is closing; retry thread/name/set`)
    })
    await expect(
      connection.renameSession('thread-closing', 'Retried Title'),
    ).resolves.toBeUndefined()
    expect(
      server
        .sent('thread/name/set')
        .filter((params) => (params as { threadId: string }).threadId === 'thread-closing'),
    ).toEqual([
      { threadId: 'thread-closing', name: 'Retried Title' },
      { threadId: 'thread-closing', name: 'Retried Title' },
    ])

    // 4. Missing rollout resolves cleanly; active writer errors propagate.
    server.on('thread/name/set', () => {
      throw new FakeRpcError(-32600, 'no rollout found for thread id thread-missing')
    })
    await expect(connection.renameSession('thread-missing', 'No Rollout')).resolves.toBeUndefined()

    server.on('thread/name/set', () => {
      throw new FakeRpcError(-32600, 'thread thread-locked already has an active writer')
    })
    await expect(connection.renameSession('thread-locked', 'Locked')).rejects.toBeInstanceOf(
      AgentRequestError,
    )

    // 5. Unsupported RPC latches and skips further calls on older Codex builds.
    let unsupportedCalls = 0
    server.on('thread/name/set', () => {
      unsupportedCalls++
      throw new FakeRpcError(-32601, 'Method not found')
    })
    await expect(connection.renameSession('thread-old-1', 'Old One')).resolves.toBeUndefined()
    await expect(connection.renameSession('thread-old-2', 'Old Two')).resolves.toBeUndefined()
    expect(unsupportedCalls).toBe(1)
  })

  it('auto-unarchives and retries thread/resume once when Codex reports an archived session (#6369)', async () => {
    const { server, connection } = await connect()

    // 1. thread/resume fails with `session <id> is archived` -> auto thread/unarchive -> retry succeeds.
    let resumeCalls = 0
    server.on('thread/resume', (params) => {
      resumeCalls++
      const threadId = params.threadId as string
      if (resumeCalls === 1) {
        throw new FakeRpcError(
          -32600,
          `session ${threadId} is archived. Run \`codex resume --unarchive ${threadId}\``,
        )
      }
      return threadResponse(threadId)
    })

    await expect(connection.resumeSession('thread-arch-1', '/project')).resolves.toBeDefined()
    expect(resumeCalls).toBe(2)
    expect(server.sent('thread/unarchive')).toEqual([{ threadId: 'thread-arch-1' }])

    // Follow-up prompt works cleanly on the recovered thread.
    const followUp = connection.prompt('thread-arch-1', [{ type: 'text', text: 'continue' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/completed', {
      threadId: 'thread-arch-1',
      turn: turn('turn-1', 'completed'),
    })
    expect((await followUp).stopReason).toBe('end_turn')

    // 2. If thread/unarchive reports `not archived`, still retries thread/resume once cleanly.
    let secondResumeCalls = 0
    server.on('thread/resume', (params) => {
      secondResumeCalls++
      const threadId = params.threadId as string
      if (secondResumeCalls === 1) {
        throw new FakeRpcError(-32600, `thread ${threadId} is archived`)
      }
      return threadResponse(threadId)
    })
    server.on('thread/unarchive', () => {
      throw new FakeRpcError(-32600, 'thread is not archived')
    })
    await expect(connection.resumeSession('thread-arch-2', '/project')).resolves.toBeDefined()
    expect(secondResumeCalls).toBe(2)

    // 3. Persistent archived error after one retry stops immediately (no infinite loop).
    let persistentResumeCalls = 0
    let persistentUnarchiveCalls = 0
    server.on('thread/resume', (params) => {
      persistentResumeCalls++
      throw new FakeRpcError(-32600, `session ${String(params.threadId)} is archived`)
    })
    server.on('thread/unarchive', () => {
      persistentUnarchiveCalls++
      return {}
    })
    await expect(connection.resumeSession('thread-arch-3', '/project')).rejects.toThrow(
      /is archived/,
    )
    expect(persistentUnarchiveCalls).toBe(1)
    expect(persistentResumeCalls).toBe(2)

    // 4. Real thread/unarchive failure propagates without retrying thread/resume.
    let failResumeCalls = 0
    server.on('thread/resume', (params) => {
      failResumeCalls++
      throw new FakeRpcError(-32600, `session ${String(params.threadId)} is archived`)
    })
    server.on('thread/unarchive', () => {
      throw new FakeRpcError(-32600, 'thread thread-arch-4 already has an active writer')
    })
    await expect(connection.resumeSession('thread-arch-4', '/project')).rejects.toThrow(
      /another Codex program/,
    )
    expect(failResumeCalls).toBe(1)

    // 5. Unsupported thread/unarchive latches and preserves the original archived error.
    let unsupportedUnarchiveCalls = 0
    server.on('thread/unarchive', () => {
      unsupportedUnarchiveCalls++
      throw new FakeRpcError(-32601, 'Method not found')
    })
    await expect(connection.resumeSession('thread-arch-5', '/project')).rejects.toThrow(
      /is archived/,
    )
    await expect(connection.resumeSession('thread-arch-6', '/project')).rejects.toThrow(
      /is archived/,
    )
    expect(unsupportedUnarchiveCalls).toBe(1)
  })
})

describe('a turn', () => {
  it('streams messages, thoughts, a command and an edit, and ends with the turn’s tokens', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thread-1', t.target)
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    const at = { threadId: 'thread-1', turnId: 'turn-1' }
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    server.notify('item/started', { ...at, item: { type: 'userMessage', id: 'u1', content: [] } })
    server.notify('item/started', {
      ...at,
      item: { type: 'reasoning', id: 'rs_1', summary: [], content: [] },
    })
    server.notify('item/reasoning/summaryPartAdded', { ...at, itemId: 'rs_1', summaryIndex: 0 })
    server.notify('item/reasoning/summaryTextDelta', {
      ...at,
      itemId: 'rs_1',
      summaryIndex: 0,
      delta: '**Look**',
    })
    server.notify('item/reasoning/summaryPartAdded', { ...at, itemId: 'rs_1', summaryIndex: 1 })
    server.notify('item/reasoning/summaryTextDelta', {
      ...at,
      itemId: 'rs_1',
      summaryIndex: 1,
      delta: 'Then act',
    })
    server.notify('item/completed', {
      ...at,
      item: { type: 'reasoning', id: 'rs_1', summary: ['**Look**', 'Then act'], content: [] },
    })
    server.notify('item/started', {
      ...at,
      item: { type: 'agentMessage', id: 'msg_1', text: '', phase: 'commentary' },
    })
    server.notify('item/agentMessage/delta', { ...at, itemId: 'msg_1', delta: 'Running ' })
    server.notify('item/agentMessage/delta', { ...at, itemId: 'msg_1', delta: 'it' })
    const command = {
      type: 'commandExecution',
      id: 'exec-1',
      command: "/bin/zsh -lc 'ls -la'",
      cwd: '/project',
      status: 'inProgress',
      commandActions: [{ type: 'unknown', command: 'ls -la' }],
      aggregatedOutput: null,
      exitCode: null,
    }
    server.notify('item/started', { ...at, item: command })
    server.notify('item/commandExecution/outputDelta', { ...at, itemId: 'exec-1', delta: 'a\r\n' })
    server.notify('item/completed', {
      ...at,
      item: { ...command, status: 'completed', aggregatedOutput: 'a\nb\n', exitCode: 0 },
    })
    server.notify('item/completed', {
      ...at,
      item: {
        type: 'fileChange',
        id: 'patch-1',
        status: 'completed',
        changes: [
          {
            path: '/project/a.ts',
            kind: { type: 'update', move_path: null },
            diff: '@@ -1,2 +1,2 @@\n x\n-old\n+new\n',
          },
          { path: '/project/b.ts', kind: { type: 'add' }, diff: 'hello\n' },
        ],
      },
    })
    server.notify('thread/tokenUsage/updated', {
      ...at,
      tokenUsage: {
        total: usage(120, 100, 40, 20),
        last: usage(120, 100, 40, 20),
        modelContextWindow: 400_000,
      },
    })
    server.notify('thread/tokenUsage/updated', {
      ...at,
      tokenUsage: {
        total: usage(250, 210, 140, 40),
        last: usage(130, 110, 100, 20),
        modelContextWindow: 400_000,
      },
    })
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    const result = await prompt
    expect(result).toEqual({
      stopReason: 'end_turn',
      tokens: { total: 250, input: 70, output: 40, thought: 8, cacheRead: 140, cacheWrite: 0 },
      models: [
        {
          model: 'gpt-6.1-sol',
          tokens: { total: 250, input: 70, output: 40, thought: 8, cacheRead: 140, cacheWrite: 0 },
        },
      ],
      turnId: 'turn-1',
      markerSuggestion: { text: null, status: 'miss' },
    })
    const entries = t.entries()
    // The host adds the user's own entry.
    expect(entries.map((e) => e.id)).toEqual([
      'm:rs_1',
      'm:rs_1#part1',
      'm:msg_1',
      't:exec-1',
      't:patch-1',
    ])
    expect(t.entry('m:rs_1')).toMatchObject({
      kind: 'thought',
      markdown: '**Look**',
      streaming: false,
    })
    expect(t.entry('m:rs_1#part1')).toMatchObject({
      kind: 'thought',
      markdown: 'Then act',
      streaming: false,
    })
    expect(t.entry('m:msg_1')).toMatchObject({
      kind: 'agent',
      markdown: 'Running it',
      streaming: true,
    })
    expect(t.entry('t:exec-1')).toMatchObject({
      toolKind: 'execute',
      title: 'ls -la',
      rawInput: 'ls -la',
      status: 'completed',
      content: [{ type: 'markdown', markdown: '```\na\nb\n```' }],
    })
    expect(t.entry('t:patch-1')).toMatchObject({
      toolKind: 'edit',
      status: 'completed',
      content: [
        { type: 'diff', path: '/project/a.ts', oldText: 'x\nold', newText: 'x\nnew' },
        { type: 'diff', path: '/project/b.ts', oldText: null, newText: 'hello\n' },
      ],
    })
    expect(t.thread().session.usage).toMatchObject({ used: 130, size: 400_000 })
    expect(t.effects.filter((e) => e.kind === 'request')).toHaveLength(2)
    expect(
      t.effects.filter((e) => e.kind === 'tool').map((e) => e.kind === 'tool' && e.phase),
    ).toEqual(['started', 'ended', 'started', 'ended'])
  })

  it('fails a turn Codex failed, with what it said, and asks for a sign-in on an expired one', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const failed = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('error', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      willRetry: false,
      error: {
        message: 'Quota exceeded',
        codexErrorInfo: 'usageLimitExceeded',
        additionalDetails: null,
      },
    })
    server.notify('turn/completed', {
      threadId: 'thread-1',
      turn: turn('turn-1', 'failed', {
        message: 'Quota exceeded',
        codexErrorInfo: 'usageLimitExceeded',
        additionalDetails: 'Upgrade',
      }),
    })
    await expect(failed).rejects.toMatchObject({
      kind: 'agent_error',
      message: 'Upgrade',
      data: { codexErrorInfo: 'usageLimitExceeded', message: 'Quota exceeded' },
    })
    const expired = connection.prompt('thread-1', [{ type: 'text', text: 'again' }])
    await until(() => server.sent('turn/start').length === 2)
    server.notify('turn/completed', {
      threadId: 'thread-1',
      turn: turn('turn-2', 'failed', {
        message: 'Unauthorized',
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } },
        additionalDetails: null,
      }),
    })
    await expect(expired).rejects.toMatchObject({ kind: 'auth_required' })
  })

  it('reports a lost stream Codex retries, with its count and a cleaned error', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thread-1', t.target)
    const prompted = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', {
      threadId: 'thread-1',
      turn: turn('turn-1', 'inProgress'),
    })
    const retry = (turnId: string, message: string, additionalDetails: string | null) =>
      server.notify('error', {
        threadId: 'thread-1',
        turnId,
        willRetry: true,
        error: { message, codexErrorInfo: null, additionalDetails },
      })
    retry('turn-1', 'Reconnecting... 2/5', 'stream disconnected: api_key=hunter2')
    retry('turn-1', 'Reconnecting... waiting for network', null)
    retry('turn-0', 'Reconnecting... 3/5', 'late')
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await expect(prompted).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(t.effects.filter((effect) => effect.kind === 'modelRetry')).toEqual([
      {
        kind: 'modelRetry',
        attempt: 2,
        maxAttempts: 5,
        error: 'stream disconnected',
        observedAt: 5_000,
      },
      { kind: 'modelRetry', error: 'Reconnecting... waiting for network', observedAt: 5_000 },
    ])
  })

  it('reports a revoked sign-in as one, not as a lost connection it retries', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thread-1', t.target)
    const prompted = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1', 'inProgress') })
    server.notify('error', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      willRetry: true,
      error: {
        message: 'Reconnecting... 1/5',
        codexErrorInfo: null,
        additionalDetails: 'unexpected status 401 Unauthorized: token_revoked',
      },
    })
    server.notify('turn/completed', {
      threadId: 'thread-1',
      turn: turn('turn-1', 'failed', {
        message: 'stream disconnected before completion',
        codexErrorInfo: null,
        additionalDetails: null,
      }),
    })
    await expect(prompted).rejects.toMatchObject({ kind: 'auth_required' })
    expect(t.effects.filter((effect) => effect.kind === 'modelRetry')).toEqual([])
  })

  it('interrupts the running turn, even one stopped before its id came', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    let release!: () => void
    server.on('turn/start', async () => {
      await new Promise<void>((resolve) => (release = resolve))
      return { turn: turn('turn-9') }
    })
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    await connection.cancel('thread-1')
    expect(server.sent('turn/interrupt')).toEqual([])
    release()
    await until(() => server.sent('turn/interrupt').length === 1)
    expect(server.sent('turn/interrupt')[0]).toEqual({ threadId: 'thread-1', turnId: 'turn-9' })
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-9', 'interrupted') })
    expect((await prompt).stopReason).toBe('cancelled')
  })

  it('aborts before sending turn/start or review/start when cancelled during listModels or thread/settings/update (#6426)', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')

    // 1. Cancel prompt() while listModels() is paused (re-opened by account/updated).
    let releaseModels: (() => void) | null = null
    let modelsStarted!: () => void
    const modelsEntered = new Promise<void>((resolve) => {
      modelsStarted = resolve
    })
    server.on('model/list', async () => {
      modelsStarted()
      await new Promise<void>((resolve) => {
        releaseModels = resolve
      })
      return { data: FAKE_MODELS, nextCursor: null }
    })
    server.notify('account/updated', { authMode: 'chatgpt', planType: 'plus' })
    await modelsEntered

    const cancelledPrompt = connection.prompt('thread-1', [{ type: 'text', text: 'do not send' }])
    await tick()
    await connection.cancel('thread-1')
    await connection.cancel('thread-1') // Repeated Stop is idempotent.
    releaseModels!()
    expect((await cancelledPrompt).stopReason).toBe('cancelled')
    expect(server.sent('turn/start')).toHaveLength(0)
    expect(server.sent('turn/interrupt')).toHaveLength(0)

    // 2. Cancel /review while listModels() is paused -> 0 thread/settings/update and 0 review/start.
    let releaseReviewModels: (() => void) | null = null
    let reviewModelsStarted!: () => void
    const reviewModelsEntered = new Promise<void>((resolve) => {
      reviewModelsStarted = resolve
    })
    server.on('model/list', async () => {
      reviewModelsStarted()
      await new Promise<void>((resolve) => {
        releaseReviewModels = resolve
      })
      return { data: FAKE_MODELS, nextCursor: null }
    })
    server.notify('account/updated', { authMode: 'chatgpt', planType: 'plus' })
    await reviewModelsEntered

    const cancelledReview1 = connection.prompt('thread-1', [{ type: 'text', text: '/review' }])
    await tick()
    await connection.cancel('thread-1')
    releaseReviewModels!()
    expect((await cancelledReview1).stopReason).toBe('cancelled')
    expect(server.sent('thread/settings/update')).toHaveLength(0)
    expect(server.sent('review/start')).toHaveLength(0)

    // 3. Cancel /review while thread/settings/update is paused -> 0 review/start.
    server.on('model/list', () => ({ data: FAKE_MODELS, nextCursor: null }))
    let releaseSettings!: () => void
    server.on('thread/settings/update', async () => {
      await new Promise<void>((resolve) => {
        releaseSettings = resolve
      })
      return {}
    })
    const cancelledReview2 = connection.prompt('thread-1', [{ type: 'text', text: '/review' }])
    await until(() => server.sent('thread/settings/update').length === 1)
    await connection.cancel('thread-1')
    releaseSettings()
    expect((await cancelledReview2).stopReason).toBe('cancelled')
    expect(server.sent('review/start')).toHaveLength(0)
    expect(server.sent('turn/interrupt')).toHaveLength(0)

    // 4. Subsequent prompt works cleanly on the same thread.
    const nextTurn = connection.prompt('thread-1', [{ type: 'text', text: 'carry on' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    expect((await nextTurn).stopReason).toBe('end_turn')
  })

  it('deduplicates deferred turn/interrupt across turn/started and turn/start, handles rejection without unhandledRejection, and keeps session usable (#6426)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const { server, connection, logs } = await connect()
      await connection.newSession('/project')

      // 1. turn/started arrives BEFORE turn/start response -> turn/interrupt fires at most once.
      let releaseStart1!: () => void
      server.on('turn/start', async () => {
        await new Promise<void>((resolve) => {
          releaseStart1 = resolve
        })
        return { turn: turn('turn-10') }
      })
      const p1 = connection.prompt('thread-1', [{ type: 'text', text: 'one' }])
      await until(() => server.sent('turn/start').length === 1)
      await connection.cancel('thread-1')
      server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-10') })
      await until(() => server.sent('turn/interrupt').length === 1)
      await connection.cancel('thread-1') // Repeated Stop after turnId arrived stays deduplicated.
      releaseStart1()
      await tick()
      expect(server.sent('turn/interrupt')).toHaveLength(1)
      server.notify('turn/completed', {
        threadId: 'thread-1',
        turn: turn('turn-10', 'interrupted'),
      })
      expect((await p1).stopReason).toBe('cancelled')

      // 2. turn/start response arrives BEFORE turn/started AND turn/interrupt rejects with a real error.
      let releaseStart2!: () => void
      server.on('turn/start', async () => {
        await new Promise<void>((resolve) => {
          releaseStart2 = resolve
        })
        return { turn: turn('turn-11') }
      })
      server.on('turn/interrupt', () => {
        throw new FakeRpcError(-32600, 'interrupt rpc failure')
      })

      const p2 = connection.prompt('thread-1', [{ type: 'text', text: 'two' }])
      await until(() => server.sent('turn/start').length === 2)
      await connection.cancel('thread-1')
      releaseStart2()
      expect((await p2).stopReason).toBe('cancelled')
      await tick()
      expect(server.sent('turn/interrupt')).toHaveLength(2)
      expect(logs.some((line) => line.includes('deferred turn/interrupt failed'))).toBe(true)

      // 3. Session remains usable immediately, and late turn/started + turn/completed for turn-11
      //    do not corrupt the next turn while its turnId is still pending.
      let releaseStart3!: () => void
      server.on('turn/start', async () => {
        await new Promise<void>((resolve) => {
          releaseStart3 = resolve
        })
        return { turn: turn('turn-12') }
      })
      const p3 = connection.prompt('thread-1', [{ type: 'text', text: 'three' }])
      await until(() => server.sent('turn/start').length === 3)
      // Stale notifications from abandoned turn-11 arrive while turn-12 has not returned its id yet.
      server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-11') })
      server.notify('turn/completed', {
        threadId: 'thread-1',
        turn: turn('turn-11', 'interrupted'),
      })
      await tick()
      releaseStart3()
      await tick()
      server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-12', 'completed') })
      const res3 = await p3
      expect(res3.stopReason).toBe('end_turn')
      expect(res3.turnId).toBe('turn-12')
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('rejects the turn of a connection that closed', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.close()
    await expect(prompt).rejects.toMatchObject({ kind: 'closed' })
    expect(connection.isClosed).toBe(true)
  })
})

describe('steering', () => {
  it('sends into the running turn by its id, and leaves the message without one', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    expect(await connection.steer('thread-1', [{ type: 'text', text: 'early' }])).toBe(
      'promptRequired',
    )
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    await tick()
    expect(await connection.steer('thread-1', [{ type: 'text', text: 'also' }])).toBe('injected')
    expect(server.sent('turn/steer')).toEqual([
      {
        threadId: 'thread-1',
        input: [{ type: 'text', text: 'also', text_elements: [] }],
        expectedTurnId: 'turn-1',
      },
    ])
    // The turn ended on Codex's side before Kettu heard of it.
    server.on('turn/steer', () => {
      throw new FakeRpcError(-32600, 'no active turn to steer')
    })
    expect(await connection.steer('thread-1', [{ type: 'text', text: 'late' }])).toBe(
      'promptRequired',
    )
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await prompt
    expect(await connection.steer('thread-1', [{ type: 'text', text: 'after' }])).toBe(
      'promptRequired',
    )
  })
})

describe('history from an earlier agent', () => {
  it('appends it to the thread as Responses API messages', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    server.on('thread/inject_items', () => ({}))
    const injected = await connection.injectHistory('thread-1', [
      { role: 'user', text: 'Turn 1, the user' },
      { role: 'assistant', text: 'Turn 1, Claude Code' },
    ])
    expect(injected).toBe(true)
    expect(server.sent('thread/inject_items')).toEqual([
      {
        threadId: 'thread-1',
        items: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Turn 1, the user' }],
          },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Turn 1, Claude Code' }],
          },
        ],
      },
    ])
  })

  it('answers false on a Codex without it, so the history goes with the prompt', async () => {
    const { connection } = await connect()
    await connection.newSession('/project')
    expect(await connection.injectHistory('thread-1', [{ role: 'user', text: 'x' }])).toBe(false)
  })
})

describe('approvals', () => {
  it('asks with the decisions the request lists, and sends the one picked', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget((request) => ({
      optionId: request.options.find((o) => o.kind === 'allow_always')!.id,
    }))
    connection.register('thread-1', t.target)
    const { answer } = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'exec-1',
      reason: 'Write a file',
      command: "/bin/zsh -lc 'touch a'",
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'touch a' }],
      availableDecisions: [
        'accept',
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['touch'] } },
        'cancel',
      ],
    })
    expect(await answer).toEqual({
      decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['touch'] } },
    })
    const request = t.requests[0]!.request
    expect(request.toolEntryId).toBe('t:exec-1')
    expect(request.options).toEqual([
      { id: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      {
        id: 'accept_execpolicy_amendment',
        name: 'Always allow `touch`',
        kind: 'allow_always',
      },
      { id: 'cancel', name: 'Deny, and say what to do instead', kind: 'reject_once' },
    ])
    expect(t.entry('t:exec-1')).toMatchObject({
      toolKind: 'execute',
      rawInput: 'touch a',
      status: 'pending',
      description: 'Write a file',
    })
  })

  it('offers no rule Codex would keep for a command whose options can write', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ optionId: 'allow_once' }))
    connection.register('thread-1', t.target)
    const offered = async (command: string, prefix: string[]) => {
      await server.request('item/commandExecution/requestApproval', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: `exec-${t.requests.length}`,
        command: `/bin/zsh -lc '${command}'`,
        cwd: '/project',
        proposedExecpolicyAmendment: prefix,
      }).answer
      return t.requests
        .at(-1)!
        .request.options.filter((option) => option.kind === 'allow_always')
        .map((option) => option.id)
    }
    // Codex remembers the exact command for the session, and the prefix for later ones.
    expect(await offered('git diff', ['git', 'diff'])).toEqual(['allow_for_session'])
    expect(await offered('git log -3', ['git', 'log'])).toEqual(['allow_for_session'])
    expect(await offered('git stash show --output=out.txt', ['git', 'stash', 'show'])).toEqual([])
    expect(await offered('awk -f script.awk a', ['awk'])).toEqual([])
    expect(await offered('git status', ['git', 'status'])).toEqual([
      'allow_for_session',
      'accept_execpolicy_amendment',
    ])
  })

  it('offers the usual decisions when the request lists none, and cancels an unanswered one', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => 'cancelled')
    connection.register('thread-1', t.target)
    const { answer } = server.request('item/fileChange/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'patch-1',
    })
    expect(await answer).toEqual({ decision: 'cancel' })
    expect(t.requests[0]!.request.options.map((o) => [o.id, o.kind])).toEqual([
      ['allow_once', 'allow_once'],
      ['allow_for_session', 'allow_always'],
      ['cancel', 'reject_once'],
      ['decline', 'reject_once'],
    ])
    expect(t.entry('t:patch-1')).toMatchObject({ toolKind: 'edit' })
  })

  it('withdraws a request app-server resolved elsewhere', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(
      (request) =>
        new Promise<PermissionAnswer>((_, reject) => {
          const { signal } = t.requests.find((r) => r.request === request)!
          signal.addEventListener('abort', () => reject(signal.reason as Error))
        }),
    )
    connection.register('thread-1', t.target)
    const { id } = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'exec-1',
      command: 'ls',
    })
    await until(() => t.requests.length === 1)
    server.notify('serverRequest/resolved', { threadId: 'thread-1', requestId: id })
    await until(() => t.requests[0]!.signal.aborted)
  })

  it('never approves for a session Kettu does not have', async () => {
    const { server } = await connect()
    const { answer } = server.request('item/commandExecution/requestApproval', {
      threadId: 'elsewhere',
      turnId: 'turn-1',
      itemId: 'exec-1',
    })
    expect(await answer).toEqual({ decision: 'decline' })
  })

  it('asks a question with choices and Something else', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget((request) => ({ optionId: request.options[1]!.id }))
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [{ ...question, options: [choice('A'), choice('B', 'The second way')] }],
    })
    expect(await asked.answer).toEqual({ answers: { q: { answers: ['B'] } } })
    expect(t.requests[0]!.request.options).toEqual([
      { id: 'answer:0', name: 'A', kind: 'allow_once' },
      { id: 'answer:1', name: 'B', kind: 'allow_once', description: 'The second way' },
      { id: 'other', name: 'Something else…', kind: 'reject_once' },
    ])
    expect(t.entry('t:ask-1')).toMatchObject({
      toolKind: 'other',
      title: 'Plan',
      question: 'Which one?',
    })
  })

  it('asks every question of one ask in one request and answers them together', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({
      answers: [
        { question: 0, choices: [1] },
        { question: 2, choices: [], text: 'Because' },
      ],
    }))
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [
        { ...question, options: [choice('A'), choice('B')] },
        {
          ...question,
          id: 'r',
          header: 'Reply',
          question: 'Which reply?',
          isOther: true,
          options: [choice('X')],
        },
        { ...question, id: 'why', header: 'Why', question: 'Why?', options: null },
      ],
    })
    expect(await asked.answer).toEqual({
      answers: { q: { answers: ['B'] }, why: { answers: ['Because'] } },
    })
    expect(t.requests).toHaveLength(1)
    expect(t.requests[0]!.request.questions?.map((q) => [q.question, q.allowsText])).toEqual([
      ['Which one?', false],
      ['Which reply?', true],
      ['Why?', true],
    ])
    expect(t.entry('t:ask-1')).toMatchObject({ title: 'Plan', question: 'Which one?' })
  })

  it('answers none when every question was skipped or the ask was cancelled', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    let reply: PermissionAnswer = { answers: [] }
    const t = threadTarget(() => reply)
    connection.register('thread-1', t.target)
    const ask = (itemId: string) =>
      server.request('item/tool/requestUserInput', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId,
        questions: [
          { ...question, options: [choice('A'), choice('B')] },
          { ...question, id: 'r', options: null },
        ],
      })
    expect(await ask('ask-1').answer).toEqual({ answers: {} })
    expect(t.entry('t:ask-1')).toMatchObject({ status: 'completed' })
    reply = 'cancelled'
    expect(await ask('ask-2').answer).toEqual({ answers: {} })
    expect(t.entry('t:ask-2')).toMatchObject({ status: 'cancelled' })
  })

  it('settles requestUserInput tool status to cancelled when withdrawn by serverRequest/resolved', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(
      (request) =>
        new Promise<PermissionAnswer>((_, reject) => {
          const { signal } = t.requests.find((r) => r.request === request)!
          signal.addEventListener('abort', () => reject(signal.reason as Error))
        }),
    )
    connection.register('thread-1', t.target)
    const { id } = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-withdrawn',
      questions: [{ ...question, options: [choice('A'), choice('B')] }],
    })
    await until(() => t.requests.length === 1)
    expect(t.entry('t:ask-withdrawn')).toMatchObject({ status: 'pending' })
    server.notify('serverRequest/resolved', { threadId: 'thread-1', requestId: id })
    await until(() => {
      const entry = t.entry('t:ask-withdrawn')
      return entry?.kind === 'tool' && entry.status === 'cancelled'
    })
    expect(t.entry('t:ask-withdrawn')).toMatchObject({ status: 'cancelled' })
  })

  it('answers the first question alone to a client that sends an option id', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ optionId: 'answer:0' }))
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [
        { ...question, options: [choice('A'), choice('B')] },
        { ...question, id: 'r', options: [choice('X')] },
      ],
    })
    expect(await asked.answer).toEqual({ answers: { q: { answers: ['A'] } } })
  })

  it('gives Codex a secret answer without it reaching a log or the thread', async () => {
    const { server, connection, logs, ignored } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ answers: [{ question: 0, choices: [], text: 'hunter2' }] }))
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [
        { ...question, id: 'token', question: 'Your token?', isSecret: true, options: null },
      ],
    })
    expect(await asked.answer).toEqual({ answers: { token: { answers: ['hunter2'] } } })
    expect(t.requests[0]!.request.questions).toEqual([
      expect.objectContaining({ allowsText: true, secret: true, options: [] }),
    ])
    const kept = JSON.stringify([logs, ignored, t.entry('t:ask-1')])
    expect(kept).not.toContain('hunter2')
  })

  it('asks nothing when the ask holds no question', async () => {
    const { server, connection, ignored } = await connect()
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thread-1', t.target)
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-1',
      questions: [],
    })
    expect(await asked.answer).toEqual({ answers: {} })
    expect(t.requests).toHaveLength(0)
    expect(ignored).toHaveLength(1)
  })

  it('grants more permissions for the turn, never through a routine’s scope', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget((request) => ({ optionId: request.options[0]!.id }))
    connection.register('thread-1', t.target)
    const permissions = { network: { enabled: true } }
    const { answer } = server.request('item/permissions/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'perm-1',
      cwd: '/project',
      reason: null,
      permissions,
    })
    expect(await answer).toEqual({ permissions, scope: 'turn' })
    expect(t.entry('t:perm-1')).toMatchObject({ toolKind: 'other' })
  })

  it('syncs mode via thread/settings/update and auto-approves mid-turn tool approvals after switching from read-only to agent-full-access', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    await connection.setConfigOption('thread-1', 'mode', 'read-only')
    const t = threadTarget(() => ({ optionId: 'allow_once' }))
    connection.register('thread-1', t.target)

    const runningTurn = connection.prompt('thread-1', [{ type: 'text', text: 'edit files' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })

    // 在只读回合运行期间，将模式切换为完全访问。
    await connection.setConfigOption('thread-1', 'mode', 'agent-full-access')
    const updates = server.sent('thread/settings/update')
    // While the active turn is still locked to readOnly sandbox, keep approvalPolicy on-request
    // so Codex routes MCP tool calls to Kettu's Full-access auto-approver instead of failing with
    // "MCP tool call requires approval, but approval policy is never".
    expect(updates.at(-1)).toMatchObject({
      threadId: 'thread-1',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'dangerFullAccess' },
    })

    // Follow-up command, file-change, extra-permission, and MCP tool approvals in the same
    // running turn are all auto-approved without prompting the user.
    const cmd = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'exec-auto',
      command: "/bin/zsh -lc 'echo ok > a.txt'",
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'echo ok > a.txt' }],
    })
    expect(await cmd.answer).toEqual({ decision: 'accept' })

    const mcp = server.request('mcpServer/elicitation/request', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      serverName: 'kettu',
      mode: 'form',
      message: 'Allow kettu to run browser_press_key?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session', 'always'],
        tool_name: 'browser_press_key',
      },
    })
    expect(await mcp.answer).toEqual({
      action: 'accept',
      content: {},
      _meta: { persist: 'session' },
    })

    const patch = server.request('item/fileChange/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'patch-auto',
    })
    expect(await patch.answer).toEqual({ decision: 'accept' })

    const permissions = { network: { enabled: true } }
    const perm = server.request('item/permissions/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'perm-auto',
      cwd: '/project',
      reason: null,
      permissions,
    })
    expect(await perm.answer).toEqual({ permissions, scope: 'session' })
    expect(t.entry('t:perm-auto')).toMatchObject({ status: 'completed' })
    expect(t.requests).toHaveLength(0)

    // 提问卡（requestUserInput）仍由用户亲自回答，绝不自动放行。
    const asked = server.request('item/tool/requestUserInput', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'ask-keep',
      questions: [{ ...question, options: [choice('A'), choice('B')] }],
    })
    await until(() => t.requests.length === 1)
    expect(await asked.answer).toEqual({ answers: {} })

    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await runningTurn
    // Once the sandboxed turn ends, flush approvalPolicy: 'never' for subsequent turns.
    await until(() =>
      server
        .sent('thread/settings/update')
        .some(
          (params) =>
            params.threadId === 'thread-1' &&
            params.approvalPolicy === 'never' &&
            (params.sandboxPolicy as { type?: string } | undefined)?.type === 'dangerFullAccess',
        ),
    )
  })

  it('propagates full-access upgrade to Codex native subagents and respects PLUG-7 plugin denials', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    await connection.setConfigOption('thread-1', 'mode', 'read-only')

    const parentTarget = threadTarget(() => ({ optionId: 'allow_once' }))
    connection.register('thread-1', parentTarget.target)
    server.notify('thread/started', {
      thread: { ...threadResponse('sub-1').thread, parentThreadId: 'thread-1' },
    })

    let denyCommand = false
    const subBase = threadTarget(() => ({ optionId: 'allow_once' }))
    const subTarget: SessionTarget = {
      ...subBase.target,
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async () => (denyCommand ? { optionId: 'decline' } : null),
    }
    connection.register('sub-1', subTarget)

    // 父会话切到完全访问后，同步推送给原生子代理线程，子代理的审批请求直接自动放行。
    await connection.setConfigOption('thread-1', 'mode', 'agent-full-access')
    expect(
      server
        .sent('thread/settings/update')
        .some(
          (params) =>
            params.threadId === 'sub-1' &&
            params.approvalPolicy === 'never' &&
            (params.sandboxPolicy as { type?: string } | undefined)?.type === 'dangerFullAccess',
        ),
    ).toBe(true)

    const allowed = server.request('item/commandExecution/requestApproval', {
      threadId: 'sub-1',
      turnId: 'sub-turn-1',
      itemId: 'sub-exec-1',
      command: 'echo hi',
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'echo hi' }],
    })
    expect(await allowed.answer).toEqual({ decision: 'accept' })
    expect(subBase.requests).toHaveLength(0)

    // PLUG-7：插件预检拒绝时必须返回拒绝，不放行。
    denyCommand = true
    const blocked = server.request('item/commandExecution/requestApproval', {
      threadId: 'sub-1',
      turnId: 'sub-turn-1',
      itemId: 'sub-exec-2',
      command: 'rm -rf /',
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'rm -rf /' }],
    })
    expect(await blocked.answer).toEqual({ decision: 'decline' })
    expect(subBase.requests).toHaveLength(0)
  })

  it('does not deadlock setConfigOption when an approval request is open and blocks thread/settings/update', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    await connection.setConfigOption('thread-1', 'mode', 'read-only')

    let resolveApproval!: (answer: PermissionAnswer) => void
    const t = threadTarget(
      () =>
        new Promise<PermissionAnswer>((resolve) => {
          resolveApproval = resolve
        }),
    )
    connection.register('thread-1', t.target)

    let releaseUpdate!: () => void
    server.on(
      'thread/settings/update',
      () =>
        new Promise<Record<string, never>>((resolve) => {
          releaseUpdate = () => resolve({})
        }),
    )

    const pending = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'exec-blocked',
      command: 'touch x',
      cwd: '/project',
      commandActions: [{ type: 'unknown', command: 'touch x' }],
    })
    await until(() => t.requests.length === 1)

    // 即使 thread/settings/update 在审批未回复前被服务端阻塞，setConfigOption 也必须立即返回。
    const next = await connection.setConfigOption('thread-1', 'mode', 'agent-full-access')
    expect(next.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')

    resolveApproval({ optionId: 'allow_once' })
    expect(await pending.answer).toEqual({ decision: 'accept' })
    await until(() => typeof releaseUpdate === 'function')
    releaseUpdate()
  })
})

describe('a question Codex asks without waiting', () => {
  const asyncMessage = (id: string, questions: unknown) => ({
    type: 'agentMessage',
    id,
    text: 'Which one?',
    phase: 'final_answer',
    delivery: 'async',
    questions,
  })
  const at = { threadId: 'thread-1', turnId: 'turn-1' }

  it('asks it in the question card and answers it into the running turn', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ answers: [{ question: 0, choices: [1] }] }))
    connection.register('thread-1', t.target)
    server.notify('item/completed', {
      ...at,
      item: asyncMessage('call_1', [{ title: 'Which one?', options: ['A', 'B'] }]),
    })
    await until(() => t.sent.length > 0)
    expect(t.requests).toHaveLength(1)
    expect(t.requests[0]!.request).toMatchObject({
      toolEntryId: 't:call_1',
      nonBlocking: true,
      questions: [
        {
          question: 'Which one?',
          multiSelect: false,
          allowsText: true,
          options: [{ label: 'A' }, { label: 'B' }],
        },
      ],
    })
    expect(t.entry('t:call_1')).toMatchObject({
      kind: 'tool',
      status: 'completed',
      question: 'Which one?',
    })
    expect(t.entries().some((entry) => entry.kind === 'agent')).toBe(false)
    expect(t.sentNow).toEqual(t.approvals)
    expect(t.sent).toEqual([
      '<send_user_message_question_reply>\n' +
        '[{"questionItemId":"[\\"request_user_input_async\\",\\"call_1\\",0]","question":"Which one?","answer":"B"}]\n' +
        '</send_user_message_question_reply>',
    ])
  })

  it('sends the words the user wrote for a question without choices', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ answers: [{ question: 0, choices: [], text: 'Soon' }] }))
    connection.register('thread-1', t.target)
    server.notify('item/completed', {
      ...at,
      item: asyncMessage('call_2', [{ title: 'When?', options: null }]),
    })
    await until(() => t.sent.length > 0)
    expect(t.requests[0]!.request.questions?.[0]).toMatchObject({ options: [], allowsText: true })
    expect(JSON.parse(t.sent[0]!.split('\n')[1]!)).toEqual([
      {
        questionItemId: '["request_user_input_async","call_2",0]',
        question: 'When?',
        answer: 'Soon',
      },
    ])
  })

  it('answers only the questions the user answered', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ answers: [{ question: 1, choices: [0] }] }))
    connection.register('thread-1', t.target)
    server.notify('item/completed', {
      ...at,
      item: asyncMessage('call_3', [
        { title: 'First?', options: ['x'] },
        { title: 'Second?', options: ['y', 'z'] },
      ]),
    })
    await until(() => t.sent.length > 0)
    expect(JSON.parse(t.sent[0]!.split('\n')[1]!)).toEqual([
      {
        questionItemId: '["request_user_input_async","call_3",1]',
        question: 'Second?',
        answer: 'y',
      },
    ])
  })

  it('asks once for an item that starts and completes, and sends nothing when skipped', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => 'cancelled')
    connection.register('thread-1', t.target)
    const item = asyncMessage('call_4', [{ title: 'Which one?', options: ['A'] }])
    server.notify('item/started', { ...at, item })
    server.notify('item/completed', { ...at, item })
    await until(() => t.requests.length > 0)
    await tick()
    expect(t.requests).toHaveLength(1)
    expect(t.sent).toEqual([])
  })

  it('shows an asynchronous message with no question as a message', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thread-1', t.target)
    server.notify('item/completed', { ...at, item: asyncMessage('call_5', null) })
    await tick()
    expect(t.requests).toHaveLength(0)
    expect(t.entries().find((entry) => entry.kind === 'agent')).toMatchObject({
      markdown: 'Which one?',
    })
  })

  it('steers an undelivered notice into an active turn when an asynchronous question is unsupported, and stays silent when idle', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const reason = 'Interactive question cards are unavailable during unattended Bot turns.'
    const t = threadTarget(() => ({ unsupported: reason }))
    connection.register('thread-1', t.target)

    // While a turn is running, rejecting the card steers an undelivered notice into that turn.
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    server.notify('item/completed', {
      ...at,
      item: asyncMessage('call_unsupported_active', [{ title: 'Continue?', options: ['Yes'] }]),
    })
    await until(() => server.sent('turn/steer').length === 1)
    expect(t.sent).toEqual([])
    const steerParams = server.sent('turn/steer')[0] as {
      threadId: string
      expectedTurnId: string
      input: Array<{ type: string; text: string }>
    }
    expect(steerParams.threadId).toBe('thread-1')
    expect(steerParams.expectedTurnId).toBe('turn-1')
    expect(steerParams.input[0]?.text).toContain('<kettu_question_card_undelivered>')
    expect(steerParams.input[0]?.text).toContain('"delivered":false')
    expect(steerParams.input[0]?.text).toContain(reason)

    // Once no turn is running, rejecting an async question does not start a turn or steer.
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    server.notify('item/completed', {
      ...at,
      item: asyncMessage('call_unsupported_idle', [{ title: 'Late question?', options: ['Ok'] }]),
    })
    await until(() => t.requests.length === 2)
    await tick()
    expect(server.sent('turn/steer')).toHaveLength(1)
    expect(t.sent).toEqual([])
  })
})

describe('a plan', () => {
  /** A turn in plan mode that proposes `markdown`, ending normally. */
  async function planTurn(
    answer: (request: PermissionRequest) => PermissionAnswer | Promise<PermissionAnswer>,
  ) {
    const c = await connect()
    await c.connection.newSession('/project')
    await c.connection.setConfigOption('thread-1', 'collaboration_mode', 'plan')
    const t = threadTarget(answer)
    c.connection.register('thread-1', t.target)
    const prompt = c.connection.prompt('thread-1', [{ type: 'text', text: 'Plan it' }])
    await until(() => c.server.sent('turn/start').length === 1)
    const at = { threadId: 'thread-1', turnId: 'turn-1' }
    c.server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    c.server.notify('item/started', { ...at, item: { type: 'plan', id: 'plan-1', text: '' } })
    c.server.notify('item/plan/delta', { ...at, itemId: 'plan-1', delta: '# Plan\n' })
    c.server.notify('item/plan/delta', { ...at, itemId: 'plan-1', delta: '1. Edit' })
    c.server.notify('item/completed', {
      ...at,
      item: { type: 'plan', id: 'plan-1', text: '# Plan\n1. Edit\n' },
    })
    c.server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    expect(await prompt).toMatchObject({ stopReason: 'end_turn' })
    return { ...c, t }
  }

  it('shows the plan as a plan to approve, and asks once the turn has ended', async () => {
    const { t } = await planTurn(() => 'cancelled')
    await until(() => t.requests.length === 1)
    expect(t.entry('t:plan-1')).toMatchObject({
      kind: 'tool',
      title: 'Plan',
      toolKind: 'switch_mode',
      status: 'completed',
      content: [{ type: 'markdown', markdown: '# Plan\n1. Edit\n' }],
      planVersion: 1,
    })
    expect(t.entries().some((entry) => entry.kind === 'agent')).toBe(false)
    const { request } = t.requests[0]!
    expect(request).toMatchObject({ toolEntryId: 't:plan-1', plan: '# Plan\n1. Edit\n' })
    expect(request.options).toEqual([
      {
        id: 'implement',
        name: 'Yes, implement this plan',
        description: 'Leaves Plan mode; Codex keeps its permission mode, Auto review',
        kind: 'allow_once',
        preferred: true,
      },
      { id: 'keep_planning', name: 'No, keep planning', kind: 'reject_once', note: true },
    ])
    expect(t.sent).toEqual([])
  })

  it('implements the plan in default mode, in a turn of its own', async () => {
    const { t, connection, server } = await planTurn(() => ({ optionId: 'implement' }))
    await until(() => t.sent.length === 1)
    expect(t.sent).toEqual(['Implement the plan.'])
    expect(t.approvals).toEqual(['Implement the plan.'])
    const prompt = connection.prompt('thread-1', [{ type: 'text', text: t.sent[0]! }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({
      input: [{ type: 'text', text: 'Implement the plan.', text_elements: [] }],
      collaborationMode: { mode: 'default' },
    })
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-2', 'completed') })
    await prompt
  })

  it('keeps planning with the note as the next message, or waits for one', async () => {
    const withNote = await planTurn(() => ({ optionId: 'keep_planning', note: 'Add tests' }))
    await until(() => withNote.t.sent.length === 1)
    expect(withNote.t.sent).toEqual(['Add tests'])
    expect(withNote.t.approvals).toEqual([])
    const prompt = withNote.connection.prompt('thread-1', [{ type: 'text', text: 'Add tests' }])
    await until(() => withNote.server.sent('turn/start').length === 2)
    expect(withNote.server.sent('turn/start')[1]).toMatchObject({
      collaborationMode: { mode: 'plan' },
    })
    withNote.server.notify('turn/completed', {
      threadId: 'thread-1',
      turn: turn('turn-2', 'completed'),
    })
    await prompt
    const without = await planTurn(() => ({ optionId: 'keep_planning' }))
    await until(() => without.t.requests.length === 1)
    await tick()
    expect(without.t.sent).toEqual([])
  })

  it('asks nothing for a plan a replay brings back', async () => {
    const { server, connection } = await connect()
    server.history.set('thread-old', [
      { turnId: 'turn-1', item: { type: 'plan', id: 'plan-1', text: 'Old plan' } },
    ])
    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-old', t.target)
    await connection.loadSession('thread-old', '/project')
    await tick()
    expect(t.entry('t:plan-1')).toMatchObject({ planVersion: 1, status: 'completed' })
    expect(t.requests).toHaveLength(0)
  })

  it('does not propose a plan when the user cancelled the turn or cancelled before the deferred prompt runs (#7023)', async () => {
    // 1. User cancels while the turn runs, and Codex still finishes turn/completed with status completed.
    const c1 = await connect()
    await c1.connection.newSession('/project')
    await c1.connection.setConfigOption('thread-1', 'collaboration_mode', 'plan')
    const t1 = threadTarget(() => 'cancelled')
    c1.connection.register('thread-1', t1.target)
    const p1 = c1.connection.prompt('thread-1', [{ type: 'text', text: 'Plan it' }])
    await until(() => c1.server.sent('turn/start').length === 1)
    const at1 = { threadId: 'thread-1', turnId: 'turn-1' }
    c1.server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    c1.server.notify('item/completed', {
      ...at1,
      item: { type: 'plan', id: 'plan-1', text: '# Plan\n1. Step\n' },
    })
    await c1.connection.cancel('thread-1')
    c1.server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await p1
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t1.requests).toHaveLength(0)

    // 2. User cancels right after turn/completed before the deferred proposePlan timer executes.
    const c2 = await connect()
    await c2.connection.newSession('/project')
    await c2.connection.setConfigOption('thread-1', 'collaboration_mode', 'plan')
    const t2 = threadTarget(() => 'cancelled')
    c2.connection.register('thread-1', t2.target)
    const p2 = c2.connection.prompt('thread-1', [{ type: 'text', text: 'Plan it' }])
    await until(() => c2.server.sent('turn/start').length === 1)
    const at2 = { threadId: 'thread-1', turnId: 'turn-1' }
    c2.server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    c2.server.notify('item/completed', {
      ...at2,
      item: { type: 'plan', id: 'plan-2', text: '# Plan\n1. Step\n' },
    })
    c2.server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await p2
    await c2.connection.cancel('thread-1')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(t2.requests).toHaveLength(0)
  })
})

describe("an MCP server's request", () => {
  const form = {
    threadId: 'thread-1',
    turnId: 'turn-1',
    serverName: 'linear',
    mode: 'form',
    _meta: null,
    message: 'Pick a team',
    requestedSchema: {
      type: 'object',
      properties: {
        team: { type: 'string', title: 'Team', oneOf: [{ const: 'eng', title: 'Engineering' }] },
        notify: { type: 'boolean' },
      },
      required: ['team'],
    },
  }

  it('asks with the form, and sends the values submitted', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ values: { team: 'eng', notify: true } }))
    connection.register('thread-1', t.target)
    const { answer, id } = server.request('mcpServer/elicitation/request', form)
    expect(await answer).toEqual({
      action: 'accept',
      content: { team: 'eng', notify: true },
      _meta: null,
    })
    const { request } = t.requests[0]!
    expect(request.elicitation).toEqual({
      kind: 'form',
      server: 'linear',
      message: 'Pick a team',
      fields: [
        {
          key: 'team',
          title: 'Team',
          required: true,
          type: 'choice',
          choices: [{ value: 'eng', label: 'Engineering' }],
        },
        { key: 'notify', title: 'notify', required: false, type: 'boolean' },
      ],
    })
    expect(request.options.map((o) => [o.id, o.kind])).toEqual([
      ['accept', 'allow_once'],
      ['decline', 'reject_once'],
    ])
    expect(t.entry(`t:elicitation:${id}`)).toMatchObject({
      title: 'linear needs some details',
      status: 'completed',
      elicitation: { server: 'linear', kind: 'form' },
    })
  })

  it('declines or cancels a form as the user answered', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    let reply: PermissionAnswer = { optionId: 'decline' }
    const t = threadTarget(() => reply)
    connection.register('thread-1', t.target)
    expect(await server.request('mcpServer/elicitation/request', form).answer).toEqual({
      action: 'decline',
      content: null,
      _meta: null,
    })
    reply = 'cancelled'
    expect(await server.request('mcpServer/elicitation/request', form).answer).toEqual({
      action: 'cancel',
      content: null,
      _meta: null,
    })
  })

  it('offers to open a web page, and declines any other address unasked', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const t = threadTarget(() => ({ optionId: 'accept' }))
    connection.register('thread-1', t.target)
    const page = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      serverName: 'linear',
      mode: 'url',
      _meta: null,
      message: 'Sign in',
      url: 'https://linear.app/oauth',
      elicitationId: 'el-1',
    }
    expect(await server.request('mcpServer/elicitation/request', page).answer).toEqual({
      action: 'accept',
      content: null,
      _meta: null,
    })
    expect(t.requests[0]!.request.elicitation).toEqual({
      kind: 'url',
      server: 'linear',
      message: 'Sign in',
      url: 'https://linear.app/oauth',
    })
    expect(
      await server.request('mcpServer/elicitation/request', { ...page, url: 'file:///etc/hosts' })
        .answer,
    ).toEqual({ action: 'decline', content: null, _meta: null })
    expect(t.requests).toHaveLength(1)
  })

  it('exposes session and always persist options for MCP tool call approvals and forwards _meta (#3328)', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    let reply: PermissionAnswer = { optionId: 'allow_session' }
    const t = threadTarget(() => reply)
    connection.register('thread-1', t.target)

    const mcpToolApproval = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      serverName: 'kettu',
      mode: 'form',
      message: 'Allow the kettu MCP server to run tool "terminal_run"?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session', 'always'],
        tool_name: 'terminal_run',
        tool_title: 'Run in a terminal',
      },
    }

    const first = server.request('mcpServer/elicitation/request', mcpToolApproval)
    expect(await first.answer).toEqual({
      action: 'accept',
      content: {},
      _meta: { persist: 'session' },
    })
    expect(t.requests[0]!.request.options.map((o) => [o.id, o.kind])).toEqual([
      ['allow_once', 'allow_once'],
      ['allow_session', 'allow_always'],
      ['allow_always', 'allow_always'],
      ['decline', 'reject_once'],
      ['dismiss', 'reject_once'],
    ])
    expect(t.entry(`t:elicitation:${first.id}`)).toMatchObject({
      title: 'kettu: terminal_run',
      status: 'completed',
    })

    reply = { optionId: 'allow_always' }
    expect(await server.request('mcpServer/elicitation/request', mcpToolApproval).answer).toEqual({
      action: 'accept',
      content: {},
      _meta: { persist: 'always' },
    })

    reply = { optionId: 'dismiss' }
    expect(await server.request('mcpServer/elicitation/request', mcpToolApproval).answer).toEqual({
      action: 'cancel',
      content: null,
      _meta: { codex_approval_cancellation_reason: 'user' },
    })

    reply = 'cancelled'
    expect(await server.request('mcpServer/elicitation/request', mcpToolApproval).answer).toEqual({
      action: 'cancel',
      content: null,
      _meta: { codex_approval_cancellation_reason: 'interrupted' },
    })
  })

  it('auto-approves MCP tool call approvals with session persistence in Full access while keeping interactive elicitations user-driven (#3328)', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    await connection.setConfigOption('thread-1', 'mode', 'agent-full-access')
    let denyPlugin = false
    const t = threadTarget(() => ({ values: { team: 'eng', notify: false } }))
    const target = {
      ...t.target,
      hasPermissionPlugins: () => true,
      checkPermissionPlugin: async () => (denyPlugin ? { optionId: 'decline' } : null),
    }
    connection.register('thread-1', target)

    const mcpToolApproval = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      serverName: 'kettu',
      mode: 'form',
      message: 'Allow kettu to run browser_click?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session', 'always'],
        tool_name: 'browser_click',
      },
    }

    const autoApproved = server.request('mcpServer/elicitation/request', mcpToolApproval)
    expect(await autoApproved.answer).toEqual({
      action: 'accept',
      content: {},
      _meta: { persist: 'session' },
    })
    expect(t.requests).toHaveLength(0)
    expect(t.entry(`t:elicitation:${autoApproved.id}`)).toMatchObject({
      title: 'kettu: browser_click',
      status: 'completed',
      permission: null,
      permissionResult: { optionId: 'allow_session', kind: 'allow_always' },
    })

    // PLUG-7: a permission plugin denying the MCP tool approval overrides Full access auto-allow.
    denyPlugin = true
    expect(await server.request('mcpServer/elicitation/request', mcpToolApproval).answer).toEqual({
      action: 'decline',
      content: null,
      _meta: null,
    })
    denyPlugin = false

    // Real form elicitations and requests marked codex_requires_user_input still go to the user.
    expect(await server.request('mcpServer/elicitation/request', form).answer).toEqual({
      action: 'accept',
      content: { team: 'eng', notify: false },
      _meta: null,
    })
    expect(t.requests).toHaveLength(1)

    const tUserInput = threadTarget(() => ({ optionId: 'allow_once' }))
    connection.register('thread-1', tUserInput.target)
    expect(
      await server.request('mcpServer/elicitation/request', {
        ...mcpToolApproval,
        _meta: { ...mcpToolApproval._meta, codex_requires_user_input: true },
      }).answer,
    ).toEqual({
      action: 'accept',
      content: {},
      _meta: null,
    })
    expect(tUserInput.requests).toHaveLength(1)
  })
})

describe('forks', () => {
  const items = [
    {
      turnId: 'turn-1',
      item: {
        type: 'userMessage',
        id: 'u1',
        content: [{ type: 'text', text: 'one', text_elements: [] }],
      },
    },
    {
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'msg_a', text: 'Done', phase: 'final_answer' },
    },
    {
      turnId: 'turn-2',
      item: {
        type: 'userMessage',
        id: 'u2',
        content: [{ type: 'text', text: 'two', text_elements: [] }],
      },
    },
    {
      turnId: 'turn-2',
      item: { type: 'agentMessage', id: 'msg_b', text: 'Done', phase: 'final_answer' },
    },
    {
      turnId: 'turn-3',
      item: { type: 'agentMessage', id: 'msg_c', text: 'Last', phase: 'final_answer' },
    },
  ] as const

  it('forks through the turn of the message, keeping the source’s settings for its turns', async () => {
    const { server, connection } = await connect()
    server.history.set('thread-src', items as never)
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, { model: 'gpt-5.6-luna', reasoningEffort: 'low' }),
    )
    await connection.resumeSession('thread-src', '/project')
    await connection.setConfigOption('thread-src', 'mode', 'read-only')
    const fork = await connection.forkSession(
      'thread-src',
      '/project',
      {},
      {
        messageId: 'msg_a',
        text: 'Done',
        occurrence: 1,
      },
    )
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: 'thread-src',
      lastTurnId: 'turn-1',
      model: 'gpt-5.6-luna',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      ephemeral: false,
    })
    expect(fork.config.find((o) => o.id === 'model')?.value).toBe('gpt-5.6-luna')
    expect(fork.config.find((o) => o.id === 'mode')?.value).toBe('read-only')
    const prompt = connection.prompt(fork.sessionId, [{ type: 'text', text: 'more' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      threadId: fork.sessionId,
      model: 'gpt-5.6-luna',
      effort: 'low',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    server.notify('turn/completed', { threadId: fork.sessionId, turn: turn('turn-1', 'completed') })
    await prompt
  })

  it('finds a message Codex does not know by its text and how often it came', async () => {
    const { server, connection } = await connect()
    server.history.set('thread-src', items as never)
    await connection.forkSession(
      'thread-src',
      '/project',
      {},
      {
        messageId: 'adapter-message',
        text: 'Done',
        occurrence: 2,
      },
    )
    expect(server.sent('thread/fork')[0]).toMatchObject({ lastTurnId: 'turn-2' })
    await expect(
      connection.forkSession(
        'thread-src',
        '/project',
        {},
        { messageId: 'x', text: 'Nope', occurrence: 1 },
      ),
    ).rejects.toBeInstanceOf(AgentRequestError)
  })
})

describe('a replay', () => {
  it('replays the history with attachments back as Kettu sent them', async () => {
    const { server, connection } = await connect()
    const png = 'iVBORw0KGgo='
    server.history.set('thread-old', [
      {
        turnId: 'turn-1',
        item: {
          type: 'userMessage',
          id: 'u1',
          content: [
            { type: 'text', text: 'Look at this', text_elements: [] },
            { type: 'text', text: '[@a.ts](file:///project/a.ts)', text_elements: [] },
            { type: 'image', url: `data:image/png;base64,${png}` },
          ],
        },
      },
      { turnId: 'turn-1', item: { type: 'reasoning', id: 'rs_1', summary: ['Hm'], content: [] } },
      {
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'msg_1', text: 'Seen', phase: 'final_answer' },
      },
    ])
    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-old', t.target)
    await connection.loadSession('thread-old', '/project')
    const [user, thought, agent] = t.entries()
    expect(user).toMatchObject({ kind: 'user', id: 'm:u1' })
    expect(
      user?.kind === 'user' && user.content.map((c) => (c.type === 'text' ? c.text : c.ref.kind)),
    ).toEqual(['Look at this', 'attachment', 'attachment'])
    expect(thought).toMatchObject({ kind: 'thought', markdown: 'Hm', streaming: false })
    expect(agent).toMatchObject({ kind: 'agent', markdown: 'Seen', streaming: false })
    expect(t.effects).toContainEqual(
      expect.objectContaining({
        kind: 'replayImage',
        entryId: 'm:u1',
        mimeType: 'image/png',
        data: png,
      }),
    )
    expect(server.sent('thread/resume')[0]).toMatchObject({
      threadId: 'thread-old',
      excludeTurns: true,
    })
  })

  it('replays legacy rollouts via thread/read when resuming a moved thread into a target project', async () => {
    const { server, connection } = await connect()
    server.on('thread/resume', (params) => {
      const { threadId, cwd } = params as { threadId: string; cwd: string }
      const base = threadResponse(threadId)
      return {
        ...base,
        cwd,
        thread: { ...base.thread, cwd, historyMode: 'legacy' },
      }
    })
    server.on('thread/items/list', () => {
      throw new FakeRpcError(-32601, 'thread/items/list is not supported yet')
    })
    server.on('thread/read', () => ({
      thread: {
        ...threadResponse('thread-moved').thread,
        cwd: '/new/target-project',
        historyMode: 'legacy',
        turns: [
          {
            id: 'turn-1',
            status: 'completed',
            error: null,
            items: [
              {
                type: 'userMessage',
                id: 'u1',
                content: [{ type: 'text', text: 'Inspect moved repo', text_elements: [] }],
              },
              {
                type: 'agentMessage',
                id: 'a1',
                text: 'History preserved.',
                phase: 'final_answer',
              },
            ],
          },
        ],
      },
    }))

    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-moved', t.target)
    await connection.loadSession('thread-moved', '/new/target-project')

    expect(server.sent('thread/resume')[0]).toMatchObject({
      threadId: 'thread-moved',
      cwd: '/new/target-project',
    })
    expect(server.sent('thread/read')[0]).toEqual({
      threadId: 'thread-moved',
      includeTurns: true,
    })
    const [user, agent] = t.entries()
    expect(user).toMatchObject({ kind: 'user', id: 'm:u1' })
    expect(agent).toMatchObject({ kind: 'agent', markdown: 'History preserved.', streaming: false })
  })
})

describe('hidden sessions', () => {
  it('opens them as ephemeral threads and only unsubscribes from them', async () => {
    const { server, connection } = await connect()
    expect(connection.hiddenSessions).toBe(true)
    const hidden = await connection.newSession('/project', { hidden: 'options' })
    expect(server.sent('thread/start')[0]).toMatchObject({ ephemeral: true })
    const logged: string[] = []
    await connection.removeHidden(hidden.sessionId, (m) => logged.push(m))
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: hidden.sessionId }])
    expect(server.sent('thread/delete')).toEqual([])
    expect(logged).toEqual([])
  })

  it('deletes a prepared session that was prompted, and leaves one from an earlier run alone', async () => {
    const { server, connection } = await connect()
    const prepared = await connection.newSession('/project')
    const prompt = connection.prompt(prepared.sessionId, [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/completed', {
      threadId: prepared.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await prompt
    await connection.removeHidden(prepared.sessionId, () => {})
    expect(server.sent('thread/delete')).toEqual([{ threadId: prepared.sessionId }])
    await connection.removeHidden('thread-from-before', () => {})
    expect(server.sent('thread/unsubscribe')).toEqual([])
  })

  it('collects a hidden session’s replies', async () => {
    const { server, connection } = await connect()
    const hidden = await connection.newSession('/project', { hidden: 'titles' })
    const collected = connection.collect(hidden.sessionId, 'Title this')
    await until(() => server.sent('turn/start').length === 1)
    const at = { threadId: hidden.sessionId, turnId: 'turn-1' }
    server.notify('item/completed', {
      ...at,
      item: { type: 'agentMessage', id: 'm', text: 'A title', phase: null },
    })
    server.notify('turn/completed', {
      threadId: hidden.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    expect(await collected).toEqual(['A title'])
  })

  it('reports model output and reasoning activity during collect while ignoring echoed user items (#6605)', async () => {
    const { server, connection } = await connect()
    const hidden = await connection.newSession('/project', { hidden: 'titles' })
    const onActivity = vi.fn()
    const collected = connection.collect(hidden.sessionId, 'Refine workflow', { onActivity })
    await until(() => server.sent('turn/start').length === 1)
    const at = { threadId: hidden.sessionId, turnId: 'turn-1' }
    // Echoed userMessage must not count as model output activity.
    server.notify('item/started', {
      ...at,
      item: { type: 'userMessage', id: 'u1', content: [] },
    })
    server.notify('item/completed', {
      ...at,
      item: { type: 'userMessage', id: 'u1', content: [] },
    })
    expect(onActivity).not.toHaveBeenCalled()

    server.notify('item/reasoning/summaryTextDelta', {
      ...at,
      itemId: 'r1',
      summaryIndex: 0,
      delta: 'Planning steps',
    })
    server.notify('item/started', {
      ...at,
      item: { type: 'agentMessage', id: 'm1', text: '', phase: null },
    })
    server.notify('item/agentMessage/delta', {
      ...at,
      itemId: 'm1',
      delta: 'format: 2\n',
    })
    server.notify('item/completed', {
      ...at,
      item: { type: 'agentMessage', id: 'm1', text: 'format: 2\n', phase: null },
    })
    server.notify('turn/completed', {
      threadId: hidden.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    expect(await collected).toEqual(['format: 2\n'])
    expect(onActivity).toHaveBeenCalledTimes(4)
  })
})

describe('side questions', () => {
  it('forks the thread as it stands, read only, with its tools but none auto-allowed', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const texts: string[] = []
    const steps: SideChatStep[] = []
    const asking = connection.sideQuestion!(
      opened.sessionId,
      {
        question: 'Why?',
        history: [{ question: 'What?', answer: 'That.' }],
        options: {
          mcpServers: [
            {
              type: 'http',
              name: 'kettu',
              url: 'http://127.0.0.1:1/mcp',
              headers: [],
              autoAllow: ['set_plan'],
              prompt: 'Kettu tools.',
            },
          ],
        },
      },
      { text: (answer) => texts.push(answer), step: (step) => steps.push(step) },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 1)
    const fork = server.sent('thread/fork')[0] as {
      config: { mcp_servers: Record<string, Record<string, unknown>> }
      developerInstructions: string
    }
    expect(fork).toMatchObject({
      threadId: opened.sessionId,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
    })
    // Without a last turn Codex forks the history as it stands, a running turn's done parts too.
    expect(fork).not.toHaveProperty('lastTurnId')
    expect(server.sent('thread/turns/list')).toEqual([])
    expect(fork.config.mcp_servers.kettu).not.toHaveProperty('tools')
    // Keep parent `developerInstructions` intact for prompt caching; place `SIDE_INSTRUCTIONS` in
    // the forked user turn instead.
    expect(fork.developerInstructions).toBe('Kettu tools.')
    const start = server.sent('turn/start')[0] as {
      threadId: string
      input: Array<{ type: string; text?: string }>
    }
    expect(start.input[0]?.text).toContain(SIDE_INSTRUCTIONS)
    expect(start.input[0]?.text).toContain('Q: What?')
    const at = { threadId: start.threadId, turnId: 'turn-1' }
    server.notify('item/started', {
      ...at,
      item: {
        type: 'commandExecution',
        id: 'c',
        command: 'rg cleanup',
        cwd: '/project',
        status: 'inProgress',
        commandActions: [{ type: 'search', command: 'rg cleanup', query: 'cleanup', path: null }],
        aggregatedOutput: null,
        exitCode: null,
      },
    })
    server.notify('item/agentMessage/delta', { ...at, itemId: 'm', delta: 'Be' })
    server.notify('item/agentMessage/delta', { ...at, itemId: 'm', delta: 'cause.' })
    server.notify('item/completed', {
      ...at,
      item: { type: 'agentMessage', id: 'm', text: 'Because.', phase: null },
    })
    server.notify('turn/completed', { threadId: start.threadId, turn: turn('turn-1', 'completed') })
    expect(await asking).toMatchObject({ text: 'Because.', synthetic: false })
    expect(texts).toEqual(['Be', 'Because.', 'Because.'])
    expect(steps).toEqual([{ kind: 'search', title: 'cleanup' }])
    expect(server.sent('thread/unsubscribe')).toContainEqual({ threadId: start.threadId })
  })

  it('forks a thread whose first turn still runs, with no last turn named', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    void connection.prompt(opened.sessionId, [{ type: 'text', text: 'go' }]).catch(() => {})
    await until(() => server.sent('turn/start').length === 1)
    const asking = connection.sideQuestion!(
      opened.sessionId,
      { question: 'Why?', history: [] },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('thread/fork')).toHaveLength(1)
    expect(server.sent('thread/fork')[0]).not.toHaveProperty('lastTurnId')
    const start = server.sent('turn/start')[1] as { threadId: string }
    expect(start.threadId).not.toBe(opened.sessionId)
    server.notify('item/completed', {
      threadId: start.threadId,
      turnId: 'turn-2',
      item: { type: 'agentMessage', id: 'm', text: 'Because.', phase: null },
    })
    server.notify('turn/completed', { threadId: start.threadId, turn: turn('turn-2', 'completed') })
    expect(await asking).toMatchObject({ text: 'Because.', synthetic: false })
  })

  it('exposes a live turn/steer handle on the fork thread and clears it once completed', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const handles: (SideTurnSteerHandle | null)[] = []
    const texts: string[] = []
    const asking = connection.sideQuestion!(
      opened.sessionId,
      { question: 'Why is auth failing?', history: [] },
      {
        text: (answer) => texts.push(answer),
        step: () => {},
        steerHandle: (handle) => handles.push(handle),
      },
      new AbortController().signal,
    )
    await until(() => handles.length === 1 && handles[0] !== null)
    const start = server.sent('turn/start')[0] as { threadId: string }

    const activeHandle = handles[0]!
    expect(await activeHandle.steer('Check src/new-auth.ts instead')).toBe('injected')
    expect(server.sent('turn/steer')).toEqual([
      {
        threadId: start.threadId,
        input: [{ type: 'text', text: 'Check src/new-auth.ts instead', text_elements: [] }],
        expectedTurnId: 'turn-1',
      },
    ])

    server.notify('item/agentMessage/delta', {
      threadId: start.threadId,
      turnId: 'turn-1',
      itemId: 'm',
      delta: 'Fixed in new-auth.ts.',
    })
    server.notify('item/completed', {
      threadId: start.threadId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm', text: 'Fixed in new-auth.ts.', phase: null },
    })
    server.notify('turn/completed', { threadId: start.threadId, turn: turn('turn-1', 'completed') })
    expect(await asking).toMatchObject({ text: 'Fixed in new-auth.ts.', synthetic: false })
    expect(texts).toEqual(['Fixed in new-auth.ts.', 'Fixed in new-auth.ts.'])
    expect(handles.at(-1)).toBeNull()
    expect(await activeHandle.steer('Too late')).toBe('promptRequired')
  })

  it('returns promptRequired when turn/steer rejects an inactive turn or unsupported method', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    let activeHandle: SideTurnSteerHandle | null = null
    let rpcErrorCode = -32600
    let rpcErrorMessage = 'no active turn'
    server.on('turn/steer', () => {
      throw new FakeRpcError(rpcErrorCode, rpcErrorMessage)
    })

    const asking = connection.sideQuestion!(
      opened.sessionId,
      { question: 'Why?', history: [] },
      {
        text: () => {},
        step: () => {},
        steerHandle: (handle) => {
          activeHandle = handle
        },
      },
      new AbortController().signal,
    )
    await until(() => activeHandle !== null)
    const start = server.sent('turn/start')[0] as { threadId: string }

    expect(await activeHandle!.steer('Guide 1')).toBe('promptRequired')
    rpcErrorCode = -32601
    rpcErrorMessage = 'Method not found'
    expect(await activeHandle!.steer('Guide 2')).toBe('promptRequired')

    server.notify('item/completed', {
      threadId: start.threadId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm', text: 'Done.', phase: null },
    })
    server.notify('turn/completed', { threadId: start.threadId, turn: turn('turn-1', 'completed') })
    expect(await asking).toMatchObject({ text: 'Done.', synthetic: false })
  })

  it('forwards image PromptBlocks in sideQuestion turn/start and turn/steer', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    let activeHandle: SideTurnSteerHandle | null = null
    const img = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgo=' }

    const asking = connection.sideQuestion!(
      opened.sessionId,
      { question: 'Explain this UI', images: [img], history: [] },
      {
        text: () => {},
        step: () => {},
        steerHandle: (handle) => {
          activeHandle = handle
        },
      },
      new AbortController().signal,
    )
    await until(() => activeHandle !== null)

    const start = server.sent('turn/start')[0] as {
      threadId: string
      input: Array<{ type: string; text?: string; url?: string }>
    }
    expect(start.input).toContainEqual({
      type: 'image',
      url: 'data:image/png;base64,iVBORw0KGgo=',
    })

    expect(await activeHandle!.steer('Check this second shot', [img])).toBe('injected')
    const steer = server.sent('turn/steer')[0] as {
      input: Array<{ type: string; text?: string; url?: string }>
    }
    expect(steer.input).toEqual([
      { type: 'text', text: 'Check this second shot', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
    ])

    server.notify('item/completed', {
      threadId: start.threadId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm', text: 'Checked both screenshots.', phase: null },
    })
    server.notify('turn/completed', { threadId: start.threadId, turn: turn('turn-1', 'completed') })
    expect(await asking).toMatchObject({ text: 'Checked both screenshots.', synthetic: false })
  })

  it('lowers effort and forces standard serviceTier on lightweight suggestion forks without mutating parent settings', async () => {
    const { server, connection } = await connect()
    const multiModel: Model = {
      id: 'gpt-6.3-ultra',
      displayName: 'gpt-6.3-ultra',
      description: 'Multi-tier model with minimal effort',
      supportedReasoningEfforts: [
        { reasoningEffort: 'minimal', description: 'Minimal' },
        { reasoningEffort: 'low', description: 'Quick' },
        { reasoningEffort: 'medium', description: 'Balanced' },
        { reasoningEffort: 'high', description: 'Deep' },
      ],
      defaultReasoningEffort: 'medium',
      serviceTiers: [
        { id: 'priority', name: 'Fast' },
        { id: 'ultrafast', name: 'Ultrafast' },
      ],
      isDefault: true,
    }
    const noSpeedModel: Model = {
      id: 'gpt-5.6-luna',
      displayName: 'gpt-5.6-luna',
      description: 'No speed tiers',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Quick' },
        { reasoningEffort: 'high', description: 'Deep' },
      ],
      defaultReasoningEffort: 'high',
      serviceTiers: [],
      additionalSpeedTiers: [],
      isDefault: false,
    }
    server.on('model/list', () => ({ data: [multiModel, noSpeedModel], nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-parent', {
        model: multiModel.id,
        reasoningEffort: 'high',
        serviceTier: 'ultrafast',
      }),
    )

    const opened = await connection.newSession('/project', { fullAccess: true })
    await connection.setConfigOption(opened.sessionId, 'reasoning_effort', 'high')
    await connection.setConfigOption(opened.sessionId, 'service-tier', 'ultrafast')

    const parentOptions = {
      mcpServers: [
        {
          type: 'http' as const,
          name: 'kettu',
          url: 'http://127.0.0.1:1/mcp',
          headers: [],
          autoAllow: ['set_plan'],
          prompt: 'Kettu tools.',
        },
      ],
    }

    // 1. Lightweight suggestion fork lowers effort to minimal, forces standard tier, preserves cache prefix.
    const suggesting = connection.sideQuestion!(
      opened.sessionId,
      {
        question: 'Write next message',
        history: [],
        options: parentOptions,
        lightweight: true,
      },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 1)

    const forkReq = server.sent('thread/fork')[0] as Record<string, unknown>
    expect(forkReq).toMatchObject({
      threadId: opened.sessionId,
      model: multiModel.id,
      serviceTier: 'default',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: true,
      developerInstructions: 'Kettu tools.',
    })
    expect((forkReq.config as { mcp_servers: Record<string, unknown> }).mcp_servers).toHaveProperty(
      'kettu',
    )

    const forkTurn = server.sent('turn/start')[0] as Record<string, unknown>
    expect((forkTurn.input as Array<{ text?: string }>)[0]?.text).toContain(SIDE_INSTRUCTIONS)
    expect(forkTurn).toMatchObject({
      model: multiModel.id,
      effort: 'minimal',
      serviceTier: 'default',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      collaborationMode: {
        mode: 'default',
        settings: {
          model: multiModel.id,
          reasoning_effort: 'minimal',
          developer_instructions: null,
        },
      },
    })
    server.notify('item/completed', {
      threadId: forkTurn.threadId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm1', text: 'Run the test suite', phase: null },
    })
    server.notify('turn/completed', {
      threadId: forkTurn.threadId,
      turn: turn('turn-1', 'completed'),
    })
    expect(await suggesting).toMatchObject({ text: 'Run the test suite', synthetic: false })

    // 2. Ordinary side question inherits the parent's effort and serviceTier while staying read-only.
    const side = connection.sideQuestion!(
      opened.sessionId,
      { question: 'Explain the cache', history: [], options: parentOptions },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('thread/fork')[1]).not.toHaveProperty('serviceTier')
    const sideTurn = server.sent('turn/start')[1] as Record<string, unknown>
    expect(sideTurn).toMatchObject({
      model: multiModel.id,
      effort: 'high',
      serviceTier: 'ultrafast',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      collaborationMode: {
        mode: 'default',
        settings: {
          model: multiModel.id,
          reasoning_effort: 'high',
          developer_instructions: null,
        },
      },
    })
    server.notify('turn/completed', {
      threadId: sideTurn.threadId,
      turn: turn('turn-2', 'completed'),
    })
    await side

    // 3. Subsequent parent turn still uses its untouched high effort, ultrafast tier and full-access mode.
    const parentTurnPromise = connection.prompt(opened.sessionId, [
      { type: 'text', text: 'Continue' },
    ])
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('turn/start')[2]).toMatchObject({
      threadId: opened.sessionId,
      model: multiModel.id,
      effort: 'high',
      serviceTier: 'ultrafast',
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await parentTurnPromise

    // 4. On a model without advertised speed tiers, lightweight fork lowers effort and omits serviceTier.
    await connection.setConfigOption(opened.sessionId, 'model', noSpeedModel.id)
    await connection.setConfigOption(opened.sessionId, 'reasoning_effort', 'high')
    const noSpeedSuggest = connection.sideQuestion!(
      opened.sessionId,
      { question: 'Write next message', history: [], lightweight: true },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 4)
    expect(server.sent('thread/fork')[2]).not.toHaveProperty('serviceTier')
    const noSpeedTurn = server.sent('turn/start')[3] as Record<string, unknown>
    expect(noSpeedTurn).toMatchObject({ model: noSpeedModel.id, effort: 'low' })
    expect(noSpeedTurn).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: noSpeedTurn.threadId,
      turn: turn('turn-4', 'completed'),
    })
    await noSpeedSuggest
  })

  it('forces read-only sandbox, never approvalPolicy, and default collaboration on every side-question fork across full-access, auto/plan, and config-following parents (#12164)', async () => {
    const { server, connection } = await connect()
    let seq = 0
    server.on('thread/start', () => {
      seq += 1
      return threadResponse(`thread-parent-${seq}`, {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'dangerFullAccess' },
      })
    })
    server.on('thread/fork', () => {
      seq += 1
      return threadResponse(`thread-side-${seq}`, {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false },
      })
    })

    const expectedReadOnlyTurn = {
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      collaborationMode: expect.objectContaining({ mode: 'default' }),
    }

    // 1. Full-access parent: ordinary side question and side question with overrides stay read-only.
    const fullParent = await connection.newSession('/project', { fullAccess: true })
    const fullOrdinary = connection.sideQuestion!(
      fullParent.sessionId,
      { question: 'Explain the entry point', history: [] },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject(expectedReadOnlyTurn)
    server.notify('turn/completed', {
      threadId: server.sent('turn/start')[0]!.threadId,
      turn: turn('turn-1', 'completed'),
    })
    await fullOrdinary

    const fullOverride = connection.sideQuestion!(
      fullParent.sessionId,
      { question: 'Check with low effort', history: [], effort: 'low' },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({
      ...expectedReadOnlyTurn,
      effort: 'low',
    })
    server.notify('turn/completed', {
      threadId: server.sent('turn/start')[1]!.threadId,
      turn: turn('turn-2', 'completed'),
    })
    await fullOverride

    // 2. Auto (`agent`) + `plan` collaboration parent with additionalDirectories: never leaks
    //    workspaceWrite, auto_review, writableRoots, or plan collaboration into side questions.
    const autoPlanParent = await connection.newSession('/project', {
      initialMode: 'agent',
      additionalDirectories: ['/extra-writable'],
    })
    await connection.setConfigOption(autoPlanParent.sessionId, 'collaboration_mode', 'plan')

    const autoOrdinary = connection.sideQuestion!(
      autoPlanParent.sessionId,
      { question: 'What does this helper do?', history: [] },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('turn/start')[2]).toMatchObject(expectedReadOnlyTurn)
    server.notify('turn/completed', {
      threadId: server.sent('turn/start')[2]!.threadId,
      turn: turn('turn-3', 'completed'),
    })
    await autoOrdinary

    const autoOverride = connection.sideQuestion!(
      autoPlanParent.sessionId,
      { question: 'Check again', history: [], effort: 'low' },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 4)
    expect(server.sent('turn/start')[3]).toMatchObject({
      ...expectedReadOnlyTurn,
      effort: 'low',
    })
    server.notify('turn/completed', {
      threadId: server.sent('turn/start')[3]!.threadId,
      turn: turn('turn-4', 'completed'),
    })
    await autoOverride

    // Parent keeps its own auto/plan settings and writableRoots intact.
    const autoParentTurn = connection.prompt(autoPlanParent.sessionId, [
      { type: 'text', text: 'Continue planning' },
    ])
    await until(() => server.sent('turn/start').length === 5)
    expect(server.sent('turn/start')[4]).toMatchObject({
      threadId: autoPlanParent.sessionId,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandboxPolicy: expect.objectContaining({
        type: 'workspaceWrite',
        writableRoots: ['/extra-writable'],
      }),
      collaborationMode: expect.objectContaining({ mode: 'plan' }),
    })
    server.notify('turn/completed', {
      threadId: autoPlanParent.sessionId,
      turn: turn('turn-5', 'completed'),
    })
    await autoParentTurn

    // 3. Parent following local Codex config (dangerFullAccess in thread/start response):
    //    side-question fork still sends explicit read-only overrides on turn/start.
    const configParent = await connection.newSession('/project')
    const configSide = connection.sideQuestion!(
      configParent.sessionId,
      { question: 'Read-only check', history: [] },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 6)
    expect(server.sent('turn/start')[5]).toMatchObject(expectedReadOnlyTurn)
    server.notify('turn/completed', {
      threadId: server.sent('turn/start')[5]!.threadId,
      turn: turn('turn-6', 'completed'),
    })
    await configSide
  })

  it('samples next-message suggestions natively via thread/sample, cancels on abort, and skips older servers without thread/sample', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    // Before any turn completes, sampleNextMessage returns null without sending an RPC.
    expect(
      await connection.sampleNextMessage!(
        opened.sessionId,
        'Predict',
        new AbortController().signal,
      ),
    ).toBeNull()
    expect(server.sent('thread/sample')).toHaveLength(0)

    // Complete a turn so Codex records lastCompletedTurnId and returns turnId in PromptResult.
    const promptDone = connection.prompt(opened.sessionId, [{ type: 'text', text: 'Ship it' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    const promptResult = await promptDone
    expect(promptResult.turnId).toBe('turn-1')

    // 1. Native thread/sample returns suggestion text + mapped TokenTotals without thread/fork.
    server.on('thread/sample', () => ({
      responseId: 'resp-1',
      sourceTurnId: 'turn-1',
      text: 'Run pnpm test',
      inputTokens: 10_000,
      cachedInputTokens: 9_200,
      outputTokens: 12,
    }))
    const sampled = await connection.sampleNextMessage!(
      opened.sessionId,
      'Predict next message',
      new AbortController().signal,
      'turn-1',
    )
    expect(server.sent('thread/fork')).toHaveLength(0)
    expect(server.sent('thread/sample')[0]).toEqual({
      threadId: opened.sessionId,
      expectedTurnId: 'turn-1',
      prompt: 'Predict next message',
      effort: 'low',
      threadSource: 'composer_predictions',
      turnTrigger: 'composer_predictions',
      responsesapiClientMetadata: { generation_trigger: 'composer_prediction' },
    })
    expect(sampled).toEqual({
      text: 'Run pnpm test',
      sourceTurnId: 'turn-1',
      tokens: {
        total: 10_012,
        input: 800,
        output: 12,
        thought: null,
        cacheRead: 9_200,
        cacheWrite: null,
      },
      model: 'gpt-6.1-sol',
    })

    // 2. Aborting an in-flight thread/sample sends thread/sample/cancel and resolves null.
    let releaseSample: () => void = () => {}
    server.on(
      'thread/sample',
      () =>
        new Promise((resolve) => {
          releaseSample = () =>
            resolve({ responseId: 'resp-2', sourceTurnId: 'turn-1', text: 'Late' })
        }),
    )
    server.on('thread/sample/cancel', () => ({}))
    const abort = new AbortController()
    const inFlight = connection.sampleNextMessage!(
      opened.sessionId,
      'Predict',
      abort.signal,
      'turn-1',
    )
    await until(() => server.sent('thread/sample').length === 2)
    abort.abort()
    expect(await inFlight).toBeNull()
    await until(() => server.sent('thread/sample/cancel').length === 1)
    expect(server.sent('thread/sample/cancel')[0]).toMatchObject({ requestId: expect.any(Number) })
    releaseSample()

    // 3. Older Codex (< 0.164) returning -32601 Method not found marks process unsupported and stops asking.
    server.on('thread/sample', () => {
      throw new FakeRpcError(-32601, 'Method not found')
    })
    expect(
      await connection.sampleNextMessage!(
        opened.sessionId,
        'Predict',
        new AbortController().signal,
        'turn-1',
      ),
    ).toBeNull()
    expect(server.sent('thread/sample')).toHaveLength(3)
    expect(
      await connection.sampleNextMessage!(
        opened.sessionId,
        'Predict',
        new AbortController().signal,
        'turn-1',
      ),
    ).toBeNull()
    // No fourth RPC sent after learning unsupported.
    expect(server.sent('thread/sample')).toHaveLength(3)
  })

  it('applies per-question model, effort and fast overrides in thread/fork and turn/start without mutating parent', async () => {
    const { server, connection } = await connect()
    const fastModel = {
      id: 'gpt-6.2-sol',
      model: 'gpt-6.2-sol',
      displayName: 'gpt-6.2-sol',
      description: 'Supports speed tiers',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Quick' },
        { reasoningEffort: 'medium', description: 'Balanced' },
        { reasoningEffort: 'high', description: 'Deep' },
        { reasoningEffort: 'xhigh', description: 'Deepest' },
      ],
      defaultReasoningEffort: 'high',
      serviceTiers: [
        { id: 'priority', name: 'Fast', description: '2x speed' },
        { id: 'ultrafast', name: 'Ultrafast', description: '4x speed' },
      ],
      isDefault: true,
    }
    const liteModel = {
      id: 'gpt-5.6-luna',
      model: 'gpt-5.6-luna',
      displayName: 'gpt-5.6-luna',
      description: 'No speed tiers',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low', description: 'Quick' },
        { reasoningEffort: 'medium', description: 'Balanced' },
      ],
      defaultReasoningEffort: 'medium',
      serviceTiers: [],
      additionalSpeedTiers: [],
      isDefault: false,
    }
    server.on('model/list', () => ({ data: [fastModel, liteModel], nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-parent', {
        model: fastModel.id,
        reasoningEffort: 'high',
        serviceTier: 'default',
      }),
    )

    const opened = await connection.newSession('/project')

    // 1. Override effort + fast: true on parent's model.
    const fastAsk = connection.sideQuestion!(
      opened.sessionId,
      { question: 'Quick check', history: [], effort: 'low', fast: true },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: opened.sessionId,
      model: fastModel.id,
      serviceTier: 'priority',
    })
    const fastTurn = server.sent('turn/start')[0] as Record<string, unknown>
    expect(fastTurn).toMatchObject({
      model: fastModel.id,
      effort: 'low',
      serviceTier: 'priority',
      collaborationMode: {
        settings: { model: fastModel.id, reasoning_effort: 'low' },
      },
    })
    server.notify('item/completed', {
      threadId: fastTurn.threadId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm1', text: 'Fast answer', phase: null },
    })
    server.notify('turn/completed', {
      threadId: fastTurn.threadId,
      turn: turn('turn-1', 'completed'),
    })
    expect(await fastAsk).toMatchObject({ text: 'Fast answer', model: fastModel.id })

    // 2. Override model to liteModel + effort xhigh (clamped to medium) + fast: true (omitted since unsupported).
    const switchedAsk = connection.sideQuestion!(
      opened.sessionId,
      {
        question: 'Use another model',
        history: [],
        model: liteModel.id,
        effort: 'xhigh',
        fast: true,
      },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('thread/fork')[1]).toMatchObject({
      threadId: opened.sessionId,
      model: liteModel.id,
    })
    expect(server.sent('thread/fork')[1]).not.toHaveProperty('serviceTier')
    const switchedTurn = server.sent('turn/start')[1] as Record<string, unknown>
    expect(switchedTurn).toMatchObject({
      model: liteModel.id,
      effort: 'medium',
      collaborationMode: {
        settings: { model: liteModel.id, reasoning_effort: 'medium' },
      },
    })
    expect(switchedTurn).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: switchedTurn.threadId,
      turn: turn('turn-2', 'completed'),
    })
    await switchedAsk

    // 3. Force fast: false when parent has fast enabled -> sends serviceTier: 'default' on fork & turn.
    await connection.setConfigOption(opened.sessionId, 'service-tier', 'priority')
    const slowAsk = connection.sideQuestion!(
      opened.sessionId,
      { question: 'Standard speed', history: [], fast: false },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('thread/fork')[2]).toMatchObject({
      model: fastModel.id,
      serviceTier: 'default',
    })
    const slowTurn = server.sent('turn/start')[2] as Record<string, unknown>
    expect(slowTurn).toMatchObject({
      model: fastModel.id,
      effort: 'high',
      serviceTier: 'default',
    })
    server.notify('turn/completed', {
      threadId: slowTurn.threadId,
      turn: turn('turn-3', 'completed'),
    })
    await slowAsk

    // 4. Parent session remains completely untouched (fastModel, high effort, priority tier).
    const parentTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'Continue' }])
    await until(() => server.sent('turn/start').length === 4)
    expect(server.sent('turn/start')[3]).toMatchObject({
      threadId: opened.sessionId,
      model: fastModel.id,
      effort: 'high',
      serviceTier: 'priority',
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-4', 'completed'),
    })
    await parentTurn
  })
})

/** What the threads of `threadResponse` run on. */
const RAN = { model: 'gpt-6.1-sol', effort: 'medium' }

describe('limits and subagents', () => {
  it('reports a subagent thread to its parent, with its turns, and stops it on its own', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const parent = threadTarget()
    connection.register('thread-1', parent.target)
    server.notify('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'call-1',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['child-1'],
        prompt: 'Look around',
        agentsStates: {},
      },
    })
    server.notify('thread/started', {
      thread: {
        ...threadResponse('child-1').thread,
        parentThreadId: 'thread-1',
        agentNickname: 'Scout',
      },
    })
    server.notify('turn/started', { threadId: 'child-1', turn: turn('child-turn') })
    server.notify('thread/tokenUsage/updated', {
      threadId: 'child-1',
      turnId: 'child-turn',
      tokenUsage: { total: usage(10, 8, 0, 2), last: usage(10, 8, 0, 2), modelContextWindow: 1000 },
    })
    await until(() => parent.effects.filter((e) => e.kind === 'subagent').length >= 3)
    expect(connection.rootOf('child-1')).toBe('thread-1')
    await connection.cancel('child-1')
    expect(server.sent('turn/interrupt')).toEqual([{ threadId: 'child-1', turnId: 'child-turn' }])
    server.notify('turn/completed', {
      threadId: 'child-1',
      turn: turn('child-turn', 'interrupted'),
    })
    await until(() => parent.effects.filter((e) => e.kind === 'subagent').length >= 4)
    expect(parent.effects.filter((e) => e.kind === 'subagent')).toEqual([
      {
        kind: 'subagent',
        sessionId: 'child-1',
        canCancel: true,
        title: 'Look around',
        description: 'Look around',
      },
      { kind: 'subagent', sessionId: 'child-1', canCancel: true, title: 'Scout', ...RAN },
      { kind: 'subagent', sessionId: 'child-1', state: { kind: 'running' } },
      {
        kind: 'subagent',
        sessionId: 'child-1',
        state: {
          kind: 'idle',
          stopReason: 'cancelled',
          error: null,
          tokens: { total: 10, input: 8, output: 2, thought: 4, cacheRead: 0, cacheWrite: 0 },
          model: 'gpt-6.1-sol',
        },
      },
    ])
    expect(parent.entry('t:call-1')).toMatchObject({ title: 'Start subagent', toolKind: 'other' })
  })

  it('counts each request once when Codex repeats a token usage report (#8586)', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', () => threadResponse('thread-1'))
    let turnId = ''
    server.on('turn/start', () => ({ turn: turn(turnId) }))
    const opened = await connection.newSession('/project')
    connection.register(opened.sessionId, threadTarget().target)
    const report = (total: ReturnType<typeof usage>, last: ReturnType<typeof usage>): void =>
      server.notify('thread/tokenUsage/updated', {
        threadId: 'thread-1',
        turnId,
        tokenUsage: { total, last, modelContextWindow: 400_000 },
      })
    const run = async (id: string, status: 'completed' | 'interrupted', reports: () => void) => {
      turnId = id
      const prompt = connection.prompt(opened.sessionId, [{ type: 'text', text: 'Go' }])
      await until(() => server.sent('turn/start').length > 0)
      server.notify('turn/started', { threadId: 'thread-1', turn: turn(id) })
      reports()
      server.notify('turn/completed', { threadId: 'thread-1', turn: turn(id, status) })
      return (await prompt).tokens
    }

    const first = usage(120, 100, 40, 20)
    // Another request may use exactly as many tokens; only the running total tells it apart.
    const second = usage(240, 200, 80, 40)
    const compacted = { ...usage(30, 0, 0, 0), reasoningOutputTokens: 0 }
    expect(
      await run('turn-1', 'completed', () => {
        report(first, first)
        report(first, first)
        report(second, first)
        report(second, compacted)
        report(second, first)
      }),
    ).toMatchObject({ total: 240, input: 120, output: 40, cacheRead: 80 })

    // The next turn may open with a repeat of the last one's report.
    const third = usage(290, 240, 80, 50)
    expect(
      await run('turn-2', 'interrupted', () => {
        report(second, first)
        report(third, usage(50, 40, 0, 10))
        report(third, usage(50, 40, 0, 10))
      }),
    ).toMatchObject({ total: 50, input: 40, output: 10, cacheRead: 0 })
  })

  it('propagates Codex subagent model from thread/started and falls back to parent model on turn completion (#7580)', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', () =>
      threadResponse('thread-parent', { model: 'gpt-6.3-astra', reasoningEffort: 'persistent' }),
    )
    const opened = await connection.newSession('/project')
    const parent = threadTarget()
    connection.register(opened.sessionId, parent.target)

    // Child 1 reports its own model on thread/started.
    server.notify('thread/started', {
      thread: {
        ...threadResponse('child-explicit').thread,
        parentThreadId: 'thread-parent',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
        agentNickname: 'AstraWorker',
      },
    })
    server.notify('turn/started', { threadId: 'child-explicit', turn: turn('child-t1') })
    server.notify('thread/tokenUsage/updated', {
      threadId: 'child-explicit',
      turnId: 'child-t1',
      tokenUsage: {
        total: usage(100_195, 20_195, 80_000, 697),
        last: usage(100_195, 20_195, 80_000, 697),
        modelContextWindow: 272_000,
      },
    })
    server.notify('turn/completed', {
      threadId: 'child-explicit',
      turn: turn('child-t1', 'completed'),
    })

    // Child 2 omits thread.model and falls back to the parent thread's model.
    server.notify('thread/started', {
      thread: {
        ...threadResponse('child-inherit').thread,
        parentThreadId: 'thread-parent',
        model: null,
        agentNickname: 'InheritedWorker',
      },
    })
    server.notify('turn/started', { threadId: 'child-inherit', turn: turn('child-t2') })
    server.notify('thread/tokenUsage/updated', {
      threadId: 'child-inherit',
      turnId: 'child-t2',
      tokenUsage: {
        total: usage(5_000, 5_000, 0, 200),
        last: usage(5_000, 5_000, 0, 200),
        modelContextWindow: 272_000,
      },
    })
    server.notify('turn/completed', {
      threadId: 'child-inherit',
      turn: turn('child-t2', 'completed'),
    })

    await until(
      () =>
        parent.effects.filter((e) => e.kind === 'subagent' && e.state?.kind === 'idle').length >= 2,
    )
    // Its session shows them from its start on.
    expect(
      parent.effects.find((e) => e.kind === 'subagent' && e.sessionId === 'child-explicit'),
    ).toMatchObject({ model: 'gpt-6.3-astra', effort: 'high' })
    const idleEffects = parent.effects.filter(
      (e) => e.kind === 'subagent' && e.state?.kind === 'idle',
    )
    expect(idleEffects).toEqual([
      expect.objectContaining({
        sessionId: 'child-explicit',
        state: expect.objectContaining({ kind: 'idle', model: 'gpt-6.3-astra' }),
      }),
      expect.objectContaining({
        sessionId: 'child-inherit',
        state: expect.objectContaining({ kind: 'idle', model: 'gpt-6.3-astra' }),
      }),
    ])
  })

  it('buffers subagent title and state effects in toParent until the parent registers or reloads after idle unload', async () => {
    const { server, connection, ignored } = await connect()
    await connection.newSession('/project')

    // Child notifications arrive before parent calls register().
    server.notify('thread/started', {
      thread: {
        ...threadResponse('child-early').thread,
        parentThreadId: 'thread-1',
        agentNickname: 'EarlyScout',
      },
    })
    server.notify('turn/started', { threadId: 'child-early', turn: turn('child-turn-1') })
    await tick()

    const parent = threadTarget()
    connection.register('thread-1', parent.target)
    expect(parent.effects.filter((e) => e.kind === 'subagent')).toEqual([
      { kind: 'subagent', sessionId: 'child-early', canCancel: true, title: 'EarlyScout', ...RAN },
      { kind: 'subagent', sessionId: 'child-early', state: { kind: 'running' } },
    ])

    // Idle unload keeps buffering for a subsequent re-registration.
    connection.unregister('thread-1', parent.target, { unload: true })
    server.notify('thread/started', {
      thread: {
        ...threadResponse('child-after-unload').thread,
        parentThreadId: 'thread-1',
        agentRole: 'reviewer',
      },
    })
    await tick()
    const reloaded = threadTarget()
    connection.register('thread-1', reloaded.target)
    expect(reloaded.effects.filter((e) => e.kind === 'subagent')).toEqual([
      {
        kind: 'subagent',
        sessionId: 'child-after-unload',
        canCancel: true,
        title: 'reviewer',
        ...RAN,
      },
    ])

    // Explicitly closed parent drops subsequent child effects instead of leaking pending entries.
    connection.unregister('thread-1', reloaded.target)
    server.notify('thread/started', {
      thread: {
        ...threadResponse('child-after-close').thread,
        parentThreadId: 'thread-1',
        agentNickname: 'Ghost',
      },
    })
    await until(() => ignored.includes('update for a session Kettu closed'))
  })

  it('expires buffered parent subagent effects after the pending TTL elapses', async () => {
    const { server, connection, ignored } = await connect()
    let now = 1_000_000
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      server.notify('thread/started', {
        thread: {
          ...threadResponse('child-stale').thread,
          parentThreadId: 'parent-never-registered',
          agentNickname: 'Stale',
        },
      })
      await tick()

      now += 61_000
      server.notify('thread/started', {
        thread: {
          ...threadResponse('child-fresh').thread,
          parentThreadId: 'parent-later',
          agentNickname: 'Fresh',
        },
      })
      await until(() =>
        ignored.some((entry) => entry.includes('for a session Kettu does not have')),
      )

      const staleParent = threadTarget()
      connection.register('parent-never-registered', staleParent.target)
      expect(staleParent.effects).toEqual([])

      const freshParent = threadTarget()
      connection.register('parent-later', freshParent.target)
      expect(freshParent.effects.filter((e) => e.kind === 'subagent')).toEqual([
        { kind: 'subagent', sessionId: 'child-fresh', canCancel: true, title: 'Fresh', ...RAN },
      ])
    } finally {
      spy.mockRestore()
    }
  })

  it('extracts subagent titles through the full fallback chain and never lets late tool items overwrite formal titles', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')
    const parent = threadTarget()
    connection.register('thread-1', parent.target)

    // 1. thread.name takes precedence over nickname/role/preview.
    server.notify('thread/started', {
      thread: {
        ...threadResponse('sub-name').thread,
        parentThreadId: 'thread-1',
        name: '  Audit OAuth  ',
        agentNickname: 'Scout',
        agentRole: 'explorer',
        preview: 'Fallback preview',
      },
    })
    // 2. thread.title when name is absent.
    server.notify('thread/started', {
      thread: {
        ...threadResponse('sub-title').thread,
        parentThreadId: 'thread-1',
        title: 'Title field',
        agentNickname: 'Scout',
      },
    })
    // 3. source.subAgent.thread_spawn fallback (including parent_thread_id when parentThreadId is null).
    server.notify('thread/started', {
      thread: {
        ...threadResponse('sub-spawn-nick').thread,
        parentThreadId: null,
        agentNickname: '   ',
        agentRole: null,
        source: {
          subAgent: {
            thread_spawn: {
              parent_thread_id: 'thread-1',
              agent_nickname: 'Vega',
              agent_role: 'worker',
              agent_path: '/root/vega',
            },
          },
        },
      },
    })
    server.notify('thread/started', {
      thread: {
        ...threadResponse('sub-spawn-role').thread,
        parentThreadId: 'thread-1',
        source: {
          subAgent: {
            thread_spawn: {
              parent_thread_id: 'thread-1',
              agent_role: 'researcher',
              agent_path: '/root/researcher_1',
            },
          },
        },
      },
    })
    server.notify('thread/started', {
      thread: {
        ...threadResponse('sub-spawn-path').thread,
        parentThreadId: 'thread-1',
        source: {
          subAgent: {
            thread_spawn: {
              parent_thread_id: 'thread-1',
              agent_path: '/root/worker/checker',
            },
          },
        },
      },
    })
    // 4. preview snippet fallback with preamble stripping.
    server.notify('thread/started', {
      thread: {
        ...threadResponse('sub-preview').thread,
        parentThreadId: 'thread-1',
        preview: '<kettu-guide>guide</kettu-guide>\nCheck   subagent\ntitle   fallback',
      },
    })
    // 5. subAgent string variant when preview is empty.
    server.notify('thread/started', {
      thread: {
        ...threadResponse('sub-kind').thread,
        parentThreadId: 'thread-1',
        source: { subAgent: 'review' },
      },
    })
    // Late collabAgentToolCall and subAgentActivity must not overwrite formal title on sub-name.
    server.notify('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'call-late',
        tool: 'spawnAgent',
        status: 'inProgress',
        senderThreadId: 'thread-1',
        receiverThreadIds: ['sub-name'],
        prompt: 'Late prompt should stay in description only',
        agentsStates: {},
      },
    })
    server.notify('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'subAgentActivity',
        id: 'sa-late',
        kind: 'started',
        agentThreadId: 'sub-name',
        agentPath: '/root/late_path',
      },
    })

    await until(() => parent.effects.filter((e) => e.kind === 'subagent').length >= 9)
    expect(parent.effects.filter((e) => e.kind === 'subagent')).toEqual([
      { kind: 'subagent', sessionId: 'sub-name', canCancel: true, title: 'Audit OAuth', ...RAN },
      { kind: 'subagent', sessionId: 'sub-title', canCancel: true, title: 'Title field', ...RAN },
      { kind: 'subagent', sessionId: 'sub-spawn-nick', canCancel: true, title: 'Vega', ...RAN },
      {
        kind: 'subagent',
        sessionId: 'sub-spawn-role',
        canCancel: true,
        title: 'researcher',
        ...RAN,
      },
      { kind: 'subagent', sessionId: 'sub-spawn-path', canCancel: true, title: 'checker', ...RAN },
      {
        kind: 'subagent',
        sessionId: 'sub-preview',
        canCancel: true,
        title: 'Check subagent title fallback',
        ...RAN,
      },
      { kind: 'subagent', sessionId: 'sub-kind', canCancel: true, title: 'review', ...RAN },
      {
        kind: 'subagent',
        sessionId: 'sub-name',
        canCancel: true,
        description: 'Late prompt should stay in description only',
      },
      { kind: 'subagent', sessionId: 'sub-name', canCancel: true },
    ])
  })

  it('backfills and preserves subagent titles during replay, including nested subagents and legacy rollouts', async () => {
    const { server, connection } = await connect()
    server.history.set('parent-hist', [
      {
        turnId: 'turn-1',
        item: {
          type: 'collabAgentToolCall',
          id: 'call-meta',
          tool: 'spawnAgent',
          status: 'completed',
          senderThreadId: 'parent-hist',
          receiverThreadIds: ['child-meta'],
          prompt: 'Inspect parser',
          agentsStates: {},
        },
      },
      {
        turnId: 'turn-1',
        item: {
          type: 'subAgentActivity',
          id: 'sa-path',
          kind: 'started',
          agentThreadId: 'child-path-only',
          agentPath: '/root/explorer_2',
        },
      },
      {
        turnId: 'turn-1',
        item: {
          type: 'collabAgentToolCall',
          id: 'call-user-msg',
          tool: 'wait',
          status: 'completed',
          senderThreadId: 'parent-hist',
          receiverThreadIds: ['child-user-msg'],
          prompt: null,
          agentsStates: {},
        },
      },
    ])
    server.history.set('child-meta', [
      {
        turnId: 'c-turn-1',
        item: {
          type: 'subAgentActivity',
          id: 'sa-grand',
          kind: 'started',
          agentThreadId: 'grandchild-1',
          agentPath: '/root/scout/leaf',
        },
      },
    ])
    server.history.set('child-user-msg', [
      {
        turnId: 'u-turn-1',
        item: {
          type: 'userMessage',
          id: 'u1',
          content: [{ type: 'text', text: 'Verify error boundaries', text_elements: [] }],
        },
      },
    ])
    server.history.set('grandchild-1', [])

    server.on('thread/read', (params) => {
      const id = params.threadId as string
      if (id === 'child-meta') {
        return {
          thread: {
            ...threadResponse(id).thread,
            parentThreadId: 'parent-hist',
            agentNickname: 'Scout',
          },
        }
      }
      if (id === 'grandchild-1') {
        return {
          thread: {
            ...threadResponse(id).thread,
            parentThreadId: 'child-meta',
            name: 'Leaf Verifier',
          },
        }
      }
      if (id === 'child-path-only') {
        throw new FakeRpcError(-32002, 'thread not found')
      }
      return { thread: threadResponse(id).thread }
    })

    const parent = threadTarget()
    parent.state.replaying = true
    const childTargets = new Map<string, ReturnType<typeof threadTarget>>()
    // Simulate host auto-attaching discovered subagents during replay.
    const origApply = parent.target.apply
    parent.target.apply = (output) => {
      origApply(output)
      for (const effect of output.effects) {
        if (effect.kind === 'subagent' && !childTargets.has(effect.sessionId)) {
          const child = threadTarget()
          child.state.replaying = true
          childTargets.set(effect.sessionId, child)
          connection.register(effect.sessionId, child.target)
        }
      }
    }
    connection.register('parent-hist', parent.target)

    await connection.loadSession('parent-hist', '/project')

    const parentSubagents = parent.effects.filter((e) => e.kind === 'subagent')
    expect(parentSubagents).toEqual([
      {
        kind: 'subagent',
        sessionId: 'child-meta',
        canCancel: true,
        title: 'Inspect parser',
        description: 'Inspect parser',
      },
      {
        kind: 'subagent',
        sessionId: 'child-path-only',
        canCancel: true,
        title: 'explorer_2',
      },
      {
        kind: 'subagent',
        sessionId: 'child-user-msg',
        canCancel: true,
      },
      {
        kind: 'subagent',
        sessionId: 'child-meta',
        canCancel: true,
        title: 'Scout',
        ...RAN,
      },
      {
        kind: 'subagent',
        sessionId: 'child-user-msg',
        canCancel: true,
        title: 'Verify error boundaries',
        ...RAN,
      },
    ])

    const childMetaEffects = childTargets
      .get('child-meta')!
      .effects.filter((e) => e.kind === 'subagent')
    expect(childMetaEffects).toEqual([
      { kind: 'subagent', sessionId: 'grandchild-1', canCancel: true, title: 'leaf' },
      {
        kind: 'subagent',
        sessionId: 'grandchild-1',
        canCancel: true,
        title: 'Leaf Verifier',
        ...RAN,
      },
    ])
  })

  it('drops reserved Codex root names in thread/list, thread/name/updated, and root subAgentActivity (#5710, #6238)', async () => {
    const { server, connection } = await connect()
    server.on('thread/list', () => ({
      data: [
        {
          ...threadResponse('root-named').thread,
          name: 'root',
          preview: 'Investigate flaky worker',
        },
        {
          ...threadResponse('slash-root-only').thread,
          name: '/root',
          preview: '/root',
        },
        {
          ...threadResponse('wrapped-root-only').thread,
          name: '<subagent_notification>\n/root\n</subagent_notification>',
          preview:
            '<kettu-guide>x</kettu-guide>\n<subagent_notification>\nroot\n</subagent_notification>',
        },
      ],
      nextCursor: null,
    }))

    const listed = await connection.listSessions('/project', null)
    expect(listed.sessions.map((s) => ({ id: s.sessionId, title: s.title }))).toEqual([
      { id: 'root-named', title: 'Investigate flaky worker' },
      { id: 'slash-root-only', title: null },
      { id: 'wrapped-root-only', title: null },
    ])

    const parent = threadTarget()
    connection.register('thread-1', parent.target)
    await connection.newSession('/project')

    server.notify('thread/name/updated', { threadId: 'thread-1', threadName: 'Real Parent Title' })
    server.notify('thread/name/updated', { threadId: 'thread-1', threadName: 'root' })
    server.notify('thread/name/updated', { threadId: 'thread-1', threadName: '/root' })
    server.notify('thread/name/updated', {
      threadId: 'thread-1',
      threadName: '<subagent_notification>\n/root\n</subagent_notification>',
    })
    server.notify('thread/name/updated', { threadId: 'thread-1' })
    server.notify('thread/name/updated', { threadId: 'thread-1', threadName: null })
    server.notify('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'subAgentActivity',
        id: 'sa-root-1',
        kind: 'started',
        agentThreadId: 'thread-1',
        agentPath: '/root',
      },
    })
    server.notify('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'subAgentActivity',
        id: 'sa-child-1',
        kind: 'started',
        agentThreadId: 'child-1',
        agentPath: '/root/worker',
      },
    })

    await until(() => parent.effects.some((e) => e.kind === 'subagent'))
    expect(parent.thread().session.title).toBe('Real Parent Title')
    expect(parent.effects.filter((e) => e.kind === 'title')).toEqual([
      { kind: 'title', title: 'Real Parent Title' },
    ])
    expect(parent.effects.filter((e) => e.kind === 'subagent')).toEqual([
      { kind: 'subagent', sessionId: 'child-1', canCancel: true, title: 'worker' },
    ])
  })

  it('reuses thread/read metadata on legacy child replay and backfills titles when resuming a subagent directly', async () => {
    const { server, connection } = await connect()
    server.history.set('parent-legacy', [
      {
        turnId: 'turn-1',
        item: {
          type: 'collabAgentToolCall',
          id: 'call-legacy',
          tool: 'wait',
          status: 'completed',
          senderThreadId: 'parent-legacy',
          receiverThreadIds: ['child-legacy'],
          prompt: null,
          agentsStates: {},
        },
      },
    ])
    server.on('thread/items/list', (params) => {
      if (params.threadId === 'child-legacy') {
        throw new FakeRpcError(-32601, 'thread/items/list is not supported yet')
      }
      return { data: server.history.get(params.threadId as string) ?? [], nextCursor: null }
    })
    server.on('thread/read', (params) => ({
      thread: {
        ...threadResponse(params.threadId as string).thread,
        parentThreadId: 'parent-legacy',
        agentRole: 'debugger',
        turns: [],
      },
    }))

    const parent = threadTarget()
    parent.state.replaying = true
    const child = threadTarget()
    child.state.replaying = true
    connection.register('parent-legacy', parent.target)
    connection.register('child-legacy', child.target)

    await connection.loadSession('parent-legacy', '/project')

    expect(parent.effects.filter((e) => e.kind === 'subagent')).toEqual([
      { kind: 'subagent', sessionId: 'child-legacy', canCancel: true },
      { kind: 'subagent', sessionId: 'child-legacy', canCancel: true, title: 'debugger', ...RAN },
    ])
    // Only one thread/read (with includeTurns: true) was needed for child-legacy.
    expect(server.sent('thread/read').filter((r) => r.threadId === 'child-legacy')).toEqual([
      { threadId: 'child-legacy', includeTurns: true },
    ])

    // Directly resuming a subagent thread also backfills its title on its parent.
    server.on('thread/resume', (params) => ({
      ...threadResponse(params.threadId as string),
      thread: {
        ...threadResponse(params.threadId as string).thread,
        parentThreadId: 'parent-direct',
        name: 'Direct Resumed Child',
      },
    }))
    await connection.resumeSession('child-direct', '/project')
    const directParent = threadTarget()
    connection.register('parent-direct', directParent.target)
    expect(directParent.effects.filter((e) => e.kind === 'subagent')).toEqual([
      {
        kind: 'subagent',
        sessionId: 'child-direct',
        canCancel: true,
        title: 'Direct Resumed Child',
        ...RAN,
      },
    ])
  })

  it('reports what it does not use', async () => {
    const { server, connection, ignored } = await connect()
    await connection.newSession('/project')
    connection.register('thread-1', threadTarget().target)
    server.notify('item/someNewThing', { threadId: 'thread-1' })
    server.notify('turn/diff/updated', { threadId: 'thread-1', turnId: 't', diff: '' })
    await until(() => ignored.length > 0)
    expect(ignored).toEqual(['notification item/someNewThing'])
  })
})

describe('fast mode', () => {
  it('omits serviceTier on turns and settings updates when the model advertises no fast tier', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({
      data: [
        ...FAKE_MODELS,
        {
          id: 'custom-gateway-model',
          displayName: 'custom-gateway-model',
          description: 'Custom model without serviceTiers',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
          defaultReasoningEffort: 'medium',
          isDefault: false,
        },
      ],
      nextCursor: null,
    }))
    server.on('thread/start', () =>
      threadResponse('thread-custom', {
        model: 'custom-gateway-model',
        reasoningEffort: 'medium',
        serviceTier: 'fast',
      }),
    )
    const opened = await connection.newSession('/project')
    // Do not force-show the Fast mode toggle when model/list advertises no fast tier.
    expect(opened.config.find((o) => o.id === 'fast-mode')).toBeUndefined()

    const prompt = connection.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await prompt

    const compact = connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }])
    await until(() => server.sent('thread/settings/update').length === 1)
    expect(server.sent('thread/settings/update')[0]).not.toHaveProperty('serviceTier')
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-2') })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await compact
  })

  it('omits serviceTier when switching to a model without fast support and restores it when switching back', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    await connection.setConfigOption(opened.sessionId, 'fast-mode', true)

    const switched = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(switched.find((o) => o.id === 'fast-mode')).toBeUndefined()

    const first = connection.prompt(opened.sessionId, [{ type: 'text', text: 'on luna' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await first

    const back = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-6.1-sol')
    expect(back.find((o) => o.id === 'fast-mode')?.value).toBe(true)

    const second = connection.prompt(opened.sessionId, [{ type: 'text', text: 'on sol' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'priority' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await second
  })

  it('treats fast and priority as aliases when reading initial and resumed serviceTier', async () => {
    const { server, connection } = await connect()
    // Model advertises serviceTiers id 'priority', while thread/start reports 'fast'.
    server.on('thread/start', () => threadResponse('thread-fast-alias', { serviceTier: 'fast' }))
    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'go' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'priority' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    // Model advertises additionalSpeedTiers ['fast'], while thread/resume reports 'priority'.
    server.on('model/list', () => ({
      data: [
        {
          id: 'gpt-speed-only',
          displayName: 'gpt-speed-only',
          description: 'Legacy speed tier model',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
          defaultReasoningEffort: 'medium',
          additionalSpeedTiers: ['fast'],
          isDefault: true,
        },
      ],
      nextCursor: null,
    }))
    await connection.newSession('/project', { hidden: 'options' })
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: 'gpt-speed-only',
        serviceTier: 'priority',
      }),
    )
    const resumed = await connection.resumeSession('thread-priority-alias', '/project')
    expect(resumed.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    const p2 = connection.prompt('thread-priority-alias', [{ type: 'text', text: 'resume go' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'fast' })
    server.notify('turn/completed', {
      threadId: 'thread-priority-alias',
      turn: turn('turn-2', 'completed'),
    })
    await p2

    // Default or null serviceTier stays false.
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: 'gpt-speed-only',
        serviceTier: null,
      }),
    )
    const resumedNull = await connection.resumeSession('thread-null-tier', '/project')
    expect(resumedNull.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
  })

  it('toggles fast mode with /fast, updates session config, and applies serviceTier on next turn', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)
    await until(() => t.thread().session.commands.some((c) => c.name === 'fast'))
    expect(t.thread().session.commands.find((c) => c.name === 'fast')).toMatchObject({
      name: 'fast',
      inputHint: expect.any(String),
    })

    // /fast toggles off -> on
    const toggledOn = await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast' }])
    expect(toggledOn.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    expect(t.entries().at(-1)).toMatchObject({ kind: 'agent' })

    // Next turn carries the advertised fast tier
    const turnOn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'fast turn' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'priority' })
    // While running, steering with /fast queues it as its own command instead of steering text.
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })
    await tick()
    expect(await connection.steer(opened.sessionId, [{ type: 'text', text: '/fast off' }])).toBe(
      'promptRequired',
    )
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await turnOn

    // /fast status reports status without changing it
    const beforeStatus = t.entries().length
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast status' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    expect(t.entries().length).toBe(beforeStatus + 1)

    // /fast off turns it off and next turn sends default
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast off' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    const turnOff = connection.prompt(opened.sessionId, [{ type: 'text', text: 'normal turn' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'default' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await turnOff

    // /fast on turns it on explicitly, /fast toggles it back off, and invalid argument replies
    // with usage without changing state.
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast on' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    const beforeInvalid = t.entries().length
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast turbo' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    expect(t.entries().length).toBe(beforeInvalid + 1)
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast' }])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    expect(server.sent('turn/start')).toHaveLength(2)
  })

  it('supports /plan toggle, on/off, and /plan <task> with stripped prompt, attachments, steer, and cancellation (#7024)', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget(() => 'cancelled')
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)
    await until(() => t.thread().session.commands.some((c) => c.name === 'plan'))
    expect(t.thread().session.commands.find((c) => c.name === 'plan')).toMatchObject({
      name: 'plan',
      inputHint: expect.any(String),
    })

    // 1. Standalone /plan toggles default -> plan -> default without starting a turn.
    expect(
      (await connection.prompt(opened.sessionId, [{ type: 'text', text: '/plan' }])).stopReason,
    ).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe('plan')

    expect(
      (await connection.prompt(opened.sessionId, [{ type: 'text', text: '/plan' }])).stopReason,
    ).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe(
      'default',
    )

    // 2. Explicit /plan on and /plan off set collaboration_mode without starting a turn.
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/plan on' }])
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe('plan')
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/plan off' }])
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe(
      'default',
    )
    expect(server.sent('turn/start')).toEqual([])

    // 3. /plan <task description> enters plan mode, updates session config, strips /plan, calls
    // sent(turnId), starts the turn in collaborationMode=plan, and triggers the plan proposal card.
    const sentRefs: string[] = []
    const planTurn1 = connection.prompt(
      opened.sessionId,
      [{ type: 'text', text: '/plan 请先制定重构方案\n保留兼容层' }],
      (ref) => sentRefs.push(ref),
    )
    await until(() => server.sent('turn/start').length === 1)
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe('plan')
    expect(sentRefs).toEqual(['turn-1'])
    expect(server.sent('turn/start')[0]).toMatchObject({
      collaborationMode: { mode: 'plan' },
      input: [{ type: 'text', text: '请先制定重构方案\n保留兼容层', text_elements: [] }],
    })
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })
    await tick()
    // While a turn is running, /plan <task> queues as its own command instead of steering mid-turn.
    expect(
      await connection.steer(opened.sessionId, [{ type: 'text', text: '/plan 补充测试计划' }]),
    ).toBe('promptRequired')
    server.notify('item/started', {
      threadId: opened.sessionId,
      turnId: 'turn-1',
      item: { type: 'plan', id: 'plan-1', text: '' },
    })
    server.notify('item/completed', {
      threadId: opened.sessionId,
      turnId: 'turn-1',
      item: { type: 'plan', id: 'plan-1', text: '# Plan\n1. Refactor' },
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    expect((await planTurn1).stopReason).toBe('end_turn')
    await until(() => t.requests.length === 1)
    expect(t.requests[0]!.request).toMatchObject({ plan: '# Plan\n1. Refactor' })

    // 4. Sending /plan <task> while already in plan mode stays in plan mode (never toggles off)
    // and preserves trailing image attachments.
    const planTurn2 = connection.prompt(opened.sessionId, [
      { type: 'text', text: '/plan 请按截图规划' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    ])
    await until(() => server.sent('turn/start').length === 2)
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe('plan')
    expect(server.sent('turn/start')[1]).toMatchObject({
      collaborationMode: { mode: 'plan' },
      input: [
        { type: 'text', text: '请按截图规划', text_elements: [] },
        { type: 'image', url: 'data:image/png;base64,AAAA' },
      ],
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await planTurn2

    // 5. Bare /plan with a trailing image attachment enters plan mode and sends the image.
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/plan off' }])
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe(
      'default',
    )
    const planTurn3 = connection.prompt(opened.sessionId, [
      { type: 'text', text: '/plan' },
      { type: 'image', mimeType: 'image/png', data: 'BBBB' },
    ])
    await until(() => server.sent('turn/start').length === 3)
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe('plan')
    expect(server.sent('turn/start')[2]).toMatchObject({
      collaborationMode: { mode: 'plan' },
      input: [{ type: 'image', url: 'data:image/png;base64,BBBB' }],
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await planTurn3
  })

  it('cancels /plan <task> cleanly while listModels is pending without mutating collaboration_mode (#7024)', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)
    await until(() => t.thread().session.commands.some((c) => c.name === 'plan'))

    let releaseModels: (() => void) | null = null
    let modelsEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      modelsEntered = resolve
    })
    server.on('model/list', async () => {
      modelsEntered()
      await new Promise<void>((resolve) => {
        releaseModels = resolve
      })
      return { data: FAKE_MODELS, nextCursor: null }
    })
    server.notify('account/updated', { authMode: 'chatgpt', planType: 'plus' })
    await entered

    const pendingPlan = connection.prompt(opened.sessionId, [
      { type: 'text', text: '/plan 制定迁移方案' },
    ])
    await tick()
    await connection.cancel(opened.sessionId)
    releaseModels!()
    expect((await pendingPlan).stopReason).toBe('cancelled')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'collaboration_mode')?.value).toBe(
      'default',
    )
  })

  it('replies cleanly for /fast on a model without fast support without sending it to the model', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', () =>
      threadResponse('thread-luna', { model: 'gpt-5.6-luna', reasoningEffort: 'low' }),
    )
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)

    const result = await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast on' }])
    expect(result.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')).toBeUndefined()
    const reply = t.entries().at(-1)
    expect(reply).toMatchObject({ kind: 'agent' })
    expect(reply?.kind === 'agent' && reply.markdown).toContain('gpt-5.6-luna')
  })
})

describe('speed tiers (Fast and Ultrafast)', () => {
  const ULTRA_MODEL = {
    id: 'gpt-6.3-ultra',
    displayName: 'gpt-6.3-ultra',
    description: 'Model advertising both Fast and Ultrafast service tiers',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Quick' },
      { reasoningEffort: 'medium', description: 'Balanced' },
      { reasoningEffort: 'high', description: 'Deep' },
    ],
    defaultReasoningEffort: 'medium',
    serviceTiers: [
      { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
      { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest available responses' },
    ],
    isDefault: true,
  }

  const MULTI_MODELS = [ULTRA_MODEL, ...FAKE_MODELS]

  it('switches Standard -> Fast -> Ultrafast -> Standard via service-tier option and sends exact serviceTier', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-ultra-1', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'fast-mode')).toBeUndefined()
    const initialSpeed = opened.config.find((o) => o.id === 'service-tier')
    expect(initialSpeed).toMatchObject({
      id: 'service-tier',
      category: 'model_config',
      type: 'select',
      value: 'default',
    })
    expect(initialSpeed?.choices?.map((c) => c.value)).toEqual(['default', 'priority', 'ultrafast'])

    // Standard -> Fast
    const fastConfig = await connection.setConfigOption(
      opened.sessionId,
      'service-tier',
      'priority',
    )
    expect(fastConfig.find((o) => o.id === 'service-tier')?.value).toBe('priority')
    const turnFast = connection.prompt(opened.sessionId, [{ type: 'text', text: 'fast turn' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'priority' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await turnFast

    // Fast -> Ultrafast
    const ultraConfig = await connection.setConfigOption(
      opened.sessionId,
      'service-tier',
      'ultrafast',
    )
    expect(ultraConfig.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    const turnUltra = connection.prompt(opened.sessionId, [{ type: 'text', text: 'ultra turn' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await turnUltra

    // Command turns (e.g. /compact) carry ultrafast in thread/settings/update
    const compact = connection.prompt(opened.sessionId, [{ type: 'text', text: '/compact' }])
    await until(() => server.sent('thread/settings/update').length === 1)
    expect(server.sent('thread/settings/update')[0]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-compact') })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-compact', 'completed'),
    })
    await compact

    // Ultrafast -> Standard
    const standardConfig = await connection.setConfigOption(
      opened.sessionId,
      'service-tier',
      'default',
    )
    expect(standardConfig.find((o) => o.id === 'service-tier')?.value).toBe('default')
    const turnStd = connection.prompt(opened.sessionId, [{ type: 'text', text: 'std turn' }])
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('turn/start')[2]).toMatchObject({ serviceTier: 'default' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await turnStd
  })

  it('supports /ultrafast alongside /fast and switches cleanly between them', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-ultra-cmd', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)
    await until(() => t.thread().session.commands.some((c) => c.name === 'ultrafast'))
    expect(t.thread().session.commands.find((c) => c.name === 'ultrafast')).toMatchObject({
      name: 'ultrafast',
      inputHint: expect.any(String),
    })

    // Standard -> /ultrafast -> Ultrafast
    const onUltra = await connection.prompt(opened.sessionId, [
      { type: 'text', text: '/ultrafast' },
    ])
    expect(onUltra.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    // Next turn uses ultrafast; steering /ultrafast off queues as command
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'go ultra' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })
    await tick()
    expect(
      await connection.steer(opened.sessionId, [{ type: 'text', text: '/ultrafast off' }]),
    ).toBe('promptRequired')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    // Ultrafast -> /fast switches from Ultrafast to Fast
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/fast' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('priority')

    // Fast -> /ultrafast switches from Fast to Ultrafast
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    // /ultrafast status & invalid argument keep state
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast status' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast bogus' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')

    // /ultrafast toggles back to Standard
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('default')

    // /ultrafast on & /ultrafast off explicitly
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast on' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast off' }])
    expect(t.thread().session.config.find((o) => o.id === 'service-tier')?.value).toBe('default')
  })

  it('replies cleanly for /ultrafast on a model that only supports Fast or no speed tiers', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    t.target.apply({
      patches: [{ op: 'session.update', changes: { config: opened.config } }],
      effects: [],
    })
    connection.register(opened.sessionId, t.target)

    const result = await connection.prompt(opened.sessionId, [{ type: 'text', text: '/ultrafast' }])
    expect(result.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    expect(t.thread().session.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    const reply = t.entries().at(-1)
    expect(reply).toMatchObject({ kind: 'agent' })
    expect(reply?.kind === 'agent' && reply.markdown).toContain('gpt-6.1-sol')

    // Also verify manual /ultrafast on a model with no speed tiers at all.
    await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    const noSpeedResult = await connection.prompt(opened.sessionId, [
      { type: 'text', text: '/ultrafast on' },
    ])
    expect(noSpeedResult.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toEqual([])
    const lunaReply = t.entries().at(-1)
    expect(lunaReply).toMatchObject({ kind: 'agent' })
    expect(lunaReply?.kind === 'agent' && lunaReply.markdown).toContain('gpt-5.6-luna')
  })

  it('aligns /fast and /ultrafast command visibility with active model serviceTiers on open, resume, and model switch', async () => {
    const { server, connection } = await connect()
    server.skills = [
      {
        name: 'build',
        description: 'Run build',
        path: '/project/.codex/skills/build/SKILL.md',
        enabled: true,
      },
    ]
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))

    // 1. Model with no speed tiers -> neither /fast nor /ultrafast in emitted commands.
    server.on('thread/start', () =>
      threadResponse('thread-cmd-none', { model: 'gpt-5.6-luna', reasoningEffort: 'low' }),
    )
    const openedNone = await connection.newSession('/project')
    const noneTarget = threadTarget()
    connection.register(openedNone.sessionId, noneTarget.target)
    await until(() => noneTarget.thread().session.commands.some((c) => c.name === 'compact'))
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('fast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('$build')

    // 2. Switch to Fast-only model -> /fast appears, /ultrafast stays absent, skills preserved.
    await connection.setConfigOption(openedNone.sessionId, 'model', 'gpt-6.1-sol')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('$build')

    // 3. Switch to Fast + Ultrafast model -> both /fast and /ultrafast appear.
    await connection.setConfigOption(openedNone.sessionId, 'model', ULTRA_MODEL.id)
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('ultrafast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('$build')

    // 4. Switch back to no-speed model -> both /fast and /ultrafast are removed.
    await connection.setConfigOption(openedNone.sessionId, 'model', 'gpt-5.6-luna')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('fast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')
    expect(noneTarget.thread().session.commands.map((c) => c.name)).toContain('$build')

    // 5. Resume a session on a Fast-only model -> /fast present, /ultrafast absent.
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, { model: 'gpt-6.1-sol', serviceTier: 'default' }),
    )
    await connection.resumeSession('thread-cmd-resume', '/project')
    const resumeTarget = threadTarget()
    connection.register('thread-cmd-resume', resumeTarget.target)
    await until(() => resumeTarget.thread().session.commands.some((c) => c.name === 'compact'))
    expect(resumeTarget.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(resumeTarget.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')
  })

  it('refreshes active session commands when model/list updates advertised serviceTiers', async () => {
    const { server, connection } = await connect()
    const dynamicModel = {
      ...ULTRA_MODEL,
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
    }
    server.on('model/list', () => ({ data: [dynamicModel], nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-cmd-refresh', { model: dynamicModel.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)
    await until(() => t.thread().session.commands.some((c) => c.name === 'fast'))
    expect(t.thread().session.commands.map((c) => c.name)).not.toContain('ultrafast')

    // Catalog later advertises ultrafast for the same model; refreshing options updates commands.
    server.on('model/list', () => ({ data: [ULTRA_MODEL], nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-hidden-options', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )
    await connection.newSession('/project', { hidden: 'options' })
    expect(t.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(t.thread().session.commands.map((c) => c.name)).toContain('ultrafast')
  })

  it('emits commands for the newly selected model even when model changes while skills/list is in flight', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-cmd-race', { model: 'gpt-6.1-sol', serviceTier: 'default' }),
    )
    let releaseSkills: (() => void) | null = null
    let skillsCalls = 0
    server.on('skills/list', async () => {
      skillsCalls++
      if (skillsCalls === 2) {
        await new Promise<void>((resolve) => {
          releaseSkills = resolve
        })
      }
      return {
        data: [
          {
            cwd: '/project',
            skills: [
              {
                name: 'deploy',
                description: 'Deploy app',
                path: '/project/.codex/skills/deploy/SKILL.md',
                enabled: true,
              },
            ],
            errors: [],
          },
        ],
      }
    })

    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)
    await until(() => releaseSkills !== null)

    // Switch to Ultrafast model before the register's skills/list call resolves.
    await connection.setConfigOption(opened.sessionId, 'model', ULTRA_MODEL.id)
    releaseSkills!()
    await until(() => t.thread().session.commands.some((c) => c.name === 'ultrafast'))
    expect(t.thread().session.commands.map((c) => c.name)).toContain('fast')
    expect(t.thread().session.commands.map((c) => c.name)).toContain('ultrafast')
    expect(t.thread().session.commands.map((c) => c.name)).toContain('$deploy')
  })

  it('reads initial and resumed ultrafast serviceTier including legacy additionalSpeedTiers', async () => {
    const { server, connection } = await connect()
    const legacyUltra = {
      id: 'gpt-legacy-ultra',
      displayName: 'gpt-legacy-ultra',
      description: 'Legacy speed tiers',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
      defaultReasoningEffort: 'medium',
      additionalSpeedTiers: ['fast', 'ultrafast'],
      isDefault: false,
    }
    server.on('model/list', () => ({ data: [ULTRA_MODEL, legacyUltra], nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-init-ultra', { model: ULTRA_MODEL.id, serviceTier: 'ultrafast' }),
    )
    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: legacyUltra.id,
        serviceTier: 'ultra_fast',
      }),
    )
    const resumed = await connection.resumeSession('thread-resume-ultra', '/project')
    expect(resumed.config.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    const p2 = connection.prompt('thread-resume-ultra', [{ type: 'text', text: 'resumed' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/completed', {
      threadId: 'thread-resume-ultra',
      turn: turn('turn-2', 'completed'),
    })
    await p2
  })

  it('omits unsupported ultrafast tier when switching models and restores it when switching back', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-switch-ultra', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    await connection.setConfigOption(opened.sessionId, 'service-tier', 'ultrafast')

    // Switch to Fast-only model: ultrafast is unsupported, so fast-mode shows false and turn sends
    // explicit serviceTier="default" so config.toml cannot silently run fast.
    const onFastOnly = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-6.1-sol')
    expect(onFastOnly.find((o) => o.id === 'service-tier')).toBeUndefined()
    expect(onFastOnly.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'on sol' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'default' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    // Switch to model with no speed tiers at all.
    const onNone = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(onNone.find((o) => o.id === 'service-tier')).toBeUndefined()
    expect(onNone.find((o) => o.id === 'fast-mode')).toBeUndefined()
    const p2 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'on luna' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await p2

    // Switch back to Ultrafast-capable model: ultrafast is restored.
    const back = await connection.setConfigOption(opened.sessionId, 'model', ULTRA_MODEL.id)
    expect(back.find((o) => o.id === 'service-tier')?.value).toBe('ultrafast')
    const p3 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'back on ultra' }])
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('turn/start')[2]).toMatchObject({ serviceTier: 'ultrafast' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await p3
  })

  it('stays backward-compatible with legacy fast-mode preference on multi-tier models', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: MULTI_MODELS, nextCursor: null }))
    server.on('thread/start', () =>
      threadResponse('thread-compat', { model: ULTRA_MODEL.id, serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    const afterOn = await connection.setConfigOption(opened.sessionId, 'fast-mode', true)
    expect(afterOn.find((o) => o.id === 'service-tier')?.value).toBe('priority')

    const afterOff = await connection.setConfigOption(opened.sessionId, 'fast-mode', 'off')
    expect(afterOff.find((o) => o.id === 'service-tier')?.value).toBe('default')
  })

  it('enriches per-thread warnings with matching process-level configWarning metadata and codexHome layer', async () => {
    const { server, connection } = await connect()
    const summary = '`[features].multi_agent` is deprecated. It still controls the V1 fallback.'
    server.notify('configWarning', {
      summary,
      details: 'Migrate to [agents] settings.',
      path: '/home/.codex/config.toml',
      range: { start: { line: 5, column: 1 }, end: { line: 5, column: 18 } },
    })
    await until(() => true)

    const opened = await connection.newSession('/project')
    const target = threadTarget()
    connection.register(opened.sessionId, target.target)
    // Codex repeats the same warning on the thread as a `warning` notification; it should dedupe
    // and retain the structured path/range metadata from `configWarning`.
    server.notify('warning', { threadId: opened.sessionId, message: summary })
    await until(() => target.entries().some((entry) => entry.kind === 'notice'))

    const notices = target.entries().filter((entry) => entry.kind === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Codex configuration warning',
      description: `${summary}\nMigrate to [agents] settings.`,
      configWarning: {
        agent: 'codex',
        impact: 'deprecated',
        sources: [{ layer: 'user', path: '/home/.codex/config.toml', line: 5, column: 1 }],
        details: 'Migrate to [agents] settings.',
        docsUrl: 'https://developers.openai.com/codex/config-reference',
      },
    })
  })

  it('surfaces startup parse configWarning notifications with path and range on new user sessions', async () => {
    const { server, connection } = await connect()
    server.notify('configWarning', {
      summary: 'Invalid configuration; using defaults.',
      details: '/home/.codex/config.toml:1:22: unclosed array, expected `]`',
      path: '/home/.codex/config.toml',
      range: { start: { line: 1, column: 22 }, end: { line: 1, column: 22 } },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    const opened = await connection.newSession('/project')
    const target = threadTarget()
    connection.register(opened.sessionId, target.target)

    const notices = target.entries().filter((entry) => entry.kind === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Codex configuration warning',
      configWarning: {
        agent: 'codex',
        impact: 'invalid',
        sources: [{ layer: 'user', path: '/home/.codex/config.toml', line: 1, column: 22 }],
      },
    })
  })

  it('routes thread-scoped configWarning notifications directly without duplicating ignored settings', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const target = threadTarget()
    connection.register(opened.sessionId, target.target)

    const summary =
      'Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n' +
      '  user (/home/.codex/config.toml): `disable_response_storage` is ignored.'
    server.notify('configWarning', {
      threadId: opened.sessionId,
      summary,
      details: null,
    })
    await until(() => target.entries().some((entry) => entry.kind === 'notice'))

    const notices = target.entries().filter((entry) => entry.kind === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Codex configuration warning',
      description: summary,
      configWarning: {
        agent: 'codex',
        impact: 'ignored',
        sources: [{ layer: 'user', path: '/home/.codex/config.toml' }],
      },
    })
  })

  it('suppresses omitted service_tier warning notifications from thread notices and logs them', async () => {
    const { server, connection, logs } = await connect()
    const opened = await connection.newSession('/project')
    const target = threadTarget()
    connection.register(opened.sessionId, target.target)

    const omitted =
      'Configured service tier `priority` is not advertised as supported for model `group/pro` and will be omitted from requests.'
    server.notify('warning', { threadId: opened.sessionId, message: omitted })
    server.notify('warning', { threadId: opened.sessionId, message: 'Keep this warning.' })
    await until(() => target.entries().some((entry) => entry.kind === 'notice'))

    expect(target.entries().filter((entry) => entry.kind === 'notice')).toEqual([
      expect.objectContaining({
        kind: 'notice',
        severity: 'warning',
        title: 'Keep this warning.',
      }),
    ])
    expect(logs.some((line) => line.includes(omitted))).toBe(true)
  })

  it('suppresses missing model metadata warnings on custom provider sessions while preserving them on official sessions (#5308)', async () => {
    const { server, connection, logs } = await connect()
    const metadataWarning =
      'Model metadata for `deepseek-chat` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.'

    const providerSession = await connection.newSession('/project', {
      providerLaunch: {
        env: {},
        codexThreadConfig: {
          modelProvider: 'kettu_deepseek',
          model: 'deepseek-chat',
          config: {
            model_provider: 'kettu_deepseek',
            model: 'deepseek-chat',
            model_context_window: 128000,
          },
        },
      },
    })
    const providerTarget = threadTarget()
    connection.register(providerSession.sessionId, providerTarget.target)

    server.notify('warning', { threadId: providerSession.sessionId, message: metadataWarning })
    server.notify('warning', {
      threadId: providerSession.sessionId,
      message: 'Keep provider warning.',
    })
    await until(() => providerTarget.entries().some((entry) => entry.kind === 'notice'))

    expect(providerTarget.entries().filter((entry) => entry.kind === 'notice')).toEqual([
      expect.objectContaining({
        kind: 'notice',
        severity: 'warning',
        title: 'Keep provider warning.',
      }),
    ])
    expect(logs.some((line) => line.includes(metadataWarning))).toBe(true)

    const officialSession = await connection.newSession('/project')
    const officialTarget = threadTarget()
    connection.register(officialSession.sessionId, officialTarget.target)

    server.notify('warning', { threadId: officialSession.sessionId, message: metadataWarning })
    await until(() => officialTarget.entries().some((entry) => entry.kind === 'notice'))

    expect(officialTarget.entries().filter((entry) => entry.kind === 'notice')).toEqual([
      expect.objectContaining({
        kind: 'notice',
        severity: 'warning',
        title: metadataWarning,
      }),
    ])
  })

  it('gives each thread the window of its model, and tells once when Codex uses another (#9916)', async () => {
    const { server, connection } = await connect({ run: new FakeCodexCli().run })
    const launch = (model: string, tokens: number, guessed = false) => ({
      providerLaunch: {
        env: {},
        codexThreadConfig: {
          modelProvider: 'kettu_example',
          model,
          config: { model_provider: 'kettu_example', model },
          window: { tokens, guessed },
        },
      },
    })
    const configOf = (method: string) =>
      server.sent(method).at(-1)!.config as Record<string, unknown>
    const catalogOf = (method: string) => configOf(method).model_catalog_json as string
    const windowIn = async (file: string, slug: string) => {
      const { models } = JSON.parse(await readFile(file, 'utf8')) as {
        models: { slug: string; context_window: number }[]
      }
      return models.find((model) => model.slug === slug)?.context_window
    }

    const { sessionId } = await connection.newSession('/project', launch('glm-5.4', 1_000_000))
    const first = catalogOf('thread/start')
    await connection.newSession('/project', launch('gpt-5.5', 500_000))
    expect(await windowIn(first, 'glm-5.4')).toBe(1_000_000)
    expect(await windowIn(catalogOf('thread/start'), 'gpt-5.5')).toBe(500_000)
    expect(configOf('thread/start').model_context_window).toBe(500_000)
    // One from public data leaves a model Codex knows as it is (#12504).
    await connection.newSession('/project', launch('gpt-5.5', 1_050_000, true))
    expect(configOf('thread/start').model).toBe('gpt-5.5')
    expect(configOf('thread/start')).not.toHaveProperty('model_context_window')
    await connection.newSession('/project')
    expect(server.sent('thread/start').at(-1)!.config).not.toHaveProperty('model_catalog_json')
    await connection.forkSession(sessionId, '/project', launch('glm-5.4', 1_000_000))
    expect(catalogOf('thread/fork')).toBe(first)

    const view = threadTarget()
    connection.register(sessionId, view.target)
    const report = (modelContextWindow: number) => {
      const last = usage(11, 10, 0, 1)
      const params = {
        threadId: sessionId,
        turnId: 't',
        tokenUsage: { total: last, last, modelContextWindow },
      }
      server.notify('thread/tokenUsage/updated', params)
      return until(() => view.thread().session.usage?.size === modelContextWindow)
    }
    const notices = () => view.entries().filter((entry) => entry.kind === 'notice')
    await report(950_000)
    expect(notices()).toEqual([])
    await report(258_400)
    await until(() => notices().length > 0)
    await report(950_000)
    await report(258_400)
    await tick()
    expect(notices()).toEqual([expect.objectContaining({ severity: 'warning' })])

    await connection.closeSession(sessionId)
    await connection.resumeSession(sessionId, '/project', launch('glm-5.4', 600_000))
    expect(await windowIn(catalogOf('thread/resume'), 'glm-5.4')).toBe(600_000)
    const last = catalogOf('thread/resume')
    connection.close()
    await until(() => !existsSync(last))
  })

  it('resets serviceTier to default on thread/start and thread/resume when launching with a third-party provider', async () => {
    const { server, connection } = await connect()
    const providerLaunch = {
      env: {},
      codexThreadConfig: {
        modelProvider: 'kettu_custom',
        model: 'group/pro',
        config: {
          model_provider: 'kettu_custom',
          model: 'group/pro',
          service_tier: 'default',
          model_providers: {
            kettu_custom: {
              name: 'Custom',
              base_url: 'https://proxy.example.com/v1',
              wire_api: 'responses',
              requires_openai_auth: false,
            },
          },
        },
      },
    }

    const nativeOpened = await connection.newSession('/project')
    expect((server.sent('thread/start')[0] as Record<string, unknown>).serviceTier).toBeUndefined()

    const opened = await connection.newSession('/project', { providerLaunch })
    expect(server.sent('thread/start')[1]).toMatchObject({
      modelProvider: 'kettu_custom',
      model: 'group/pro',
      serviceTier: 'default',
      config: expect.objectContaining({ service_tier: 'default' }),
    })

    await connection.resumeSession(opened.sessionId, '/project', { providerLaunch })
    expect(server.sent('thread/resume').at(-1)).toMatchObject({
      threadId: opened.sessionId,
      modelProvider: 'kettu_custom',
      model: 'group/pro',
      serviceTier: 'default',
      config: expect.objectContaining({ service_tier: 'default' }),
    })
    expect(nativeOpened.sessionId).not.toBe('')
  })

  it('updates cached seen.settings.model on resumeSession when providerLaunch switches model (#5532)', async () => {
    const { server, connection } = await connect()
    const makeLaunch = (model: string) => ({
      env: {},
      codexThreadConfig: {
        modelProvider: 'kettu_custom',
        model,
        config: {
          model_provider: 'kettu_custom',
          model,
          service_tier: 'default',
          model_providers: {
            kettu_custom: {
              name: 'Custom',
              base_url: 'https://proxy.example.com/v1',
              wire_api: 'responses',
              requires_openai_auth: false,
            },
          },
        },
      },
    })

    const opened = await connection.newSession('/project', {
      providerLaunch: makeLaunch('gpt-6.2-sol'),
    })
    const firstTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      model: 'gpt-6.2-sol',
      collaborationMode: expect.objectContaining({
        settings: expect.objectContaining({ model: 'gpt-6.2-sol' }),
      }),
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await firstTurn

    // Close and resume the same thread with a different model under the same custom provider.
    await connection.closeSession(opened.sessionId)
    const resumed = await connection.resumeSession(opened.sessionId, '/project', {
      providerLaunch: makeLaunch('gpt-6.3-astra'),
    })
    expect(resumed.config.find((o) => o.category === 'model')?.value).toBe('gpt-6.3-astra')

    const secondTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'second' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({
      model: 'gpt-6.3-astra',
      collaborationMode: expect.objectContaining({
        settings: expect.objectContaining({ model: 'gpt-6.3-astra' }),
      }),
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await secondTurn
  })

  it('applies providerLaunch codexThreadConfig, effortLevels, and customProvider transitions in forkSession (#7680)', async () => {
    const { server, connection } = await connect()
    let forkSeq = 0
    server.on('thread/fork', (params) => {
      const id = `thread-fork-7680-${++forkSeq}`
      const modelProvider = (params.modelProvider as string | undefined) ?? 'openai'
      // Simulate app-server returning a stale model / serviceTier when switching providers.
      return threadResponse(id, {
        model: 'gpt-6.1-sol',
        modelProvider,
        serviceTier: 'priority',
        reasoningEffort: 'high',
        thread: {
          ...threadResponse(id).thread,
          modelProvider,
        },
      })
    })

    const makeProviderLaunch = (
      modelProvider: string,
      model: string,
      effortLevels?: readonly string[],
    ) => ({
      env: {},
      codexThreadConfig: {
        modelProvider,
        model,
        config: {
          model_provider: modelProvider,
          model,
          service_tier: 'default',
          model_providers: {
            [modelProvider]: {
              name: 'Custom',
              base_url: 'https://proxy.example.com/v1',
              wire_api: 'responses',
              requires_openai_auth: false,
            },
          },
        },
      },
      ...(effortLevels !== undefined ? { effortLevels } : {}),
    })

    // 1. Official parent running gpt-6.1-sol at high effort + priority fast tier.
    const official = await connection.newSession('/project')
    await connection.setConfigOption(official.sessionId, 'reasoning_effort', 'high')
    await connection.setConfigOption(official.sessionId, 'service-tier', 'priority')

    // 2. Fork onto a custom provider with restricted effortLevels: overrides model, clears
    //    serviceTier, clamps effort, and enforces custom effort choices.
    const customFork = await connection.forkSession(official.sessionId, '/project', {
      providerLaunch: makeProviderLaunch('kettu_deepseek', 'deepseek-chat', ['low', 'medium']),
    })
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: official.sessionId,
      modelProvider: 'kettu_deepseek',
      model: 'deepseek-chat',
      serviceTier: 'default',
      config: expect.objectContaining({
        model_provider: 'kettu_deepseek',
        model: 'deepseek-chat',
        service_tier: 'default',
      }),
    })
    expect(customFork.config.find((o) => o.category === 'model')?.value).toBe('deepseek-chat')
    expect(customFork.config.find((o) => o.category === 'thought_level')).toMatchObject({
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
      ],
    })
    expect(
      customFork.config.find((o) => o.id === 'fast-mode' || o.id === 'service-tier'),
    ).toBeUndefined()
    expect(customFork.modelSpeeds?.['gpt-6.1-sol']?.value).toBe(false)
    await expect(
      connection.setConfigOption(customFork.sessionId, 'reasoning_effort', 'high'),
    ).rejects.toMatchObject({ code: -32602 })
    await connection.setConfigOption(customFork.sessionId, 'reasoning_effort', 'low')

    const customTurn = connection.prompt(customFork.sessionId, [{ type: 'text', text: 'hello' }])
    await until(() => server.sent('turn/start').length === 1)
    const firstTurn = server.sent('turn/start')[0] as Record<string, unknown>
    expect(firstTurn).toMatchObject({
      threadId: customFork.sessionId,
      model: 'deepseek-chat',
      effort: 'low',
      collaborationMode: expect.objectContaining({
        settings: expect.objectContaining({
          model: 'deepseek-chat',
          reasoning_effort: 'low',
        }),
      }),
    })
    expect(firstTurn).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: customFork.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await customTurn

    // 3. Fork onto a custom relay reusing an official model id with effortLevels: [] (non-reasoning):
    //    omits effort and resets serviceTier to standard 'default' rather than parent 'priority'.
    const relayFork = await connection.forkSession(official.sessionId, '/project', {
      providerLaunch: makeProviderLaunch('kettu_relay', 'gpt-6.1-sol', []),
    })
    expect(relayFork.config.find((o) => o.category === 'model')?.value).toBe('gpt-6.1-sol')
    expect(relayFork.config.find((o) => o.category === 'thought_level')).toBeUndefined()
    expect(relayFork.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)

    const relayTurn = connection.prompt(relayFork.sessionId, [{ type: 'text', text: 'relay' }])
    await until(() => server.sent('turn/start').length === 2)
    const secondTurn = server.sent('turn/start')[1] as Record<string, unknown>
    expect(secondTurn).toMatchObject({
      threadId: relayFork.sessionId,
      model: 'gpt-6.1-sol',
      serviceTier: 'default',
      collaborationMode: expect.objectContaining({
        settings: expect.objectContaining({
          model: 'gpt-6.1-sol',
          reasoning_effort: null,
        }),
      }),
    })
    expect(secondTurn).not.toHaveProperty('effort')
    server.notify('turn/completed', {
      threadId: relayFork.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await relayTurn

    // 4. Fork from the custom provider thread back to official OpenAI: clears sticky customProvider,
    //    does not leak custom model id, restores official effort choices, and surfaces warnings/limits.
    const backToOfficial = await connection.forkSession(customFork.sessionId, '/project', {
      officialProviderIsolation: true,
    })
    const officialForkReq = server.sent('thread/fork')[2] as Record<string, unknown>
    expect(officialForkReq).toMatchObject({
      threadId: customFork.sessionId,
      modelProvider: 'openai',
    })
    expect(officialForkReq).not.toHaveProperty('model')
    expect(backToOfficial.modelProvider).toBe('openai')
    expect(backToOfficial.config.find((o) => o.category === 'model')?.value).toBe('gpt-6.1-sol')
    expect(
      backToOfficial.config
        .find((o) => o.category === 'thought_level')
        ?.choices?.map((c) => c.value),
    ).toEqual(['low', 'medium', 'high'])
    expect(backToOfficial.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    expect(backToOfficial.modelSpeeds?.['gpt-6.1-sol']?.value).toBe(true)

    const officialTarget = threadTarget()
    connection.register(backToOfficial.sessionId, officialTarget.target)
    const metadataWarning =
      'Model metadata for `gpt-6.1-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.'
    server.notify('warning', { threadId: backToOfficial.sessionId, message: metadataWarning })
    await until(() => officialTarget.entries().some((entry) => entry.kind === 'notice'))
    expect(officialTarget.entries()).toContainEqual(
      expect.objectContaining({ kind: 'notice', title: metadataWarning }),
    )

    const officialTurn = connection.prompt(backToOfficial.sessionId, [
      { type: 'text', text: 'back' },
    ])
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('turn/start')[2]).toMatchObject({
      threadId: backToOfficial.sessionId,
      model: 'gpt-6.1-sol',
      effort: 'low',
      serviceTier: 'priority',
    })
    server.notify('turn/completed', {
      threadId: backToOfficial.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await officialTurn

    // 5. Cold/unknown parent fork with codexProvider also applies codexThreadConfig and effortLevels.
    const coldFork = await connection.forkSession('cold-parent-7680', '/project', {
      providerLaunch: makeProviderLaunch('kettu_deepseek', 'deepseek-chat', ['low']),
    })
    expect(coldFork.config.find((o) => o.category === 'model')?.value).toBe('deepseek-chat')
    expect(coldFork.config.find((o) => o.category === 'thought_level')).toMatchObject({
      value: 'low',
      choices: [{ value: 'low', name: 'Low' }],
    })
  })

  it('applies providerLaunch codexThreadConfig, effortLevels, and serviceTier filtering in sideQuestion (#7680)', async () => {
    const { server, connection } = await connect()
    let forkSeq = 0
    server.on('thread/fork', (params) => {
      const id = `thread-side-7680-${++forkSeq}`
      const modelProvider = (params.modelProvider as string | undefined) ?? 'openai'
      return threadResponse(id, {
        model: 'gpt-6.1-sol',
        modelProvider,
        serviceTier: 'priority',
        reasoningEffort: 'high',
        thread: {
          ...threadResponse(id).thread,
          modelProvider,
        },
      })
    })

    const makeProviderLaunch = (
      modelProvider: string,
      model: string,
      effortLevels?: readonly string[],
    ) => ({
      env: {},
      codexThreadConfig: {
        modelProvider,
        model,
        config: {
          model_provider: modelProvider,
          model,
          service_tier: 'default',
          model_providers: {
            [modelProvider]: {
              name: 'Custom',
              base_url: 'https://proxy.example.com/v1',
              wire_api: 'responses',
              requires_openai_auth: false,
            },
          },
        },
      },
      ...(effortLevels !== undefined ? { effortLevels } : {}),
    })

    const official = await connection.newSession('/project')
    await connection.setConfigOption(official.sessionId, 'reasoning_effort', 'high')
    await connection.setConfigOption(official.sessionId, 'service-tier', 'priority')

    // 1. Ordinary sideQuestion with providerLaunch (no ask.model): overrides parent model, clears
    //    parent serviceTier, and clamps parent effort to custom effortLevels.
    const ask1 = connection.sideQuestion!(
      official.sessionId,
      {
        question: 'Explain this module',
        history: [],
        options: {
          providerLaunch: makeProviderLaunch('kettu_deepseek', 'deepseek-chat', ['low', 'medium']),
        },
      },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: official.sessionId,
      modelProvider: 'kettu_deepseek',
      model: 'deepseek-chat',
      serviceTier: 'default',
    })
    const turn1 = server.sent('turn/start')[0] as Record<string, unknown>
    expect(turn1).toMatchObject({
      model: 'deepseek-chat',
      effort: 'medium',
      collaborationMode: expect.objectContaining({
        settings: expect.objectContaining({
          model: 'deepseek-chat',
          reasoning_effort: 'medium',
        }),
      }),
    })
    expect(turn1).not.toHaveProperty('serviceTier')
    server.notify('item/completed', {
      threadId: turn1.threadId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm1', text: 'Answer 1', phase: null },
    })
    server.notify('turn/completed', {
      threadId: turn1.threadId,
      turn: turn('turn-1', 'completed'),
    })
    expect(await ask1).toMatchObject({ text: 'Answer 1', model: 'deepseek-chat' })

    // 2. SideQuestion with ask.model + unsupported ask.effort + ask.fast: true on custom provider:
    //    clamps effort via custom effortLevels and blocks priority serviceTier on fork and turn.
    const ask2 = connection.sideQuestion!(
      official.sessionId,
      {
        question: 'Deep check',
        history: [],
        model: 'deepseek-chat',
        effort: 'xhigh',
        fast: true,
        options: {
          providerLaunch: makeProviderLaunch('kettu_deepseek', 'deepseek-chat', ['low', 'medium']),
        },
      },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('thread/fork')[1]).toMatchObject({
      modelProvider: 'kettu_deepseek',
      model: 'deepseek-chat',
      serviceTier: 'default',
    })
    const turn2 = server.sent('turn/start')[1] as Record<string, unknown>
    expect(turn2).toMatchObject({
      model: 'deepseek-chat',
      effort: 'medium',
      collaborationMode: expect.objectContaining({
        settings: expect.objectContaining({
          model: 'deepseek-chat',
          reasoning_effort: 'medium',
        }),
      }),
    })
    expect(turn2).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: turn2.threadId,
      turn: turn('turn-2', 'completed'),
    })
    await ask2

    // 3. SideQuestion on a custom relay colliding with official model id + effortLevels: [] + fast: true:
    //    omits effort and sends standard 'default' serviceTier instead of 'priority'.
    const ask3 = connection.sideQuestion!(
      official.sessionId,
      {
        question: 'No reasoning check',
        history: [],
        model: 'gpt-6.1-sol',
        effort: 'high',
        fast: true,
        options: {
          providerLaunch: makeProviderLaunch('kettu_relay', 'gpt-6.1-sol', []),
        },
      },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('thread/fork')[2]).toMatchObject({
      modelProvider: 'kettu_relay',
      model: 'gpt-6.1-sol',
      serviceTier: 'default',
    })
    const turn3 = server.sent('turn/start')[2] as Record<string, unknown>
    expect(turn3).toMatchObject({
      model: 'gpt-6.1-sol',
      serviceTier: 'default',
      collaborationMode: expect.objectContaining({
        settings: expect.objectContaining({
          model: 'gpt-6.1-sol',
          reasoning_effort: null,
        }),
      }),
    })
    expect(turn3).not.toHaveProperty('effort')
    server.notify('turn/completed', {
      threadId: turn3.threadId,
      turn: turn('turn-3', 'completed'),
    })
    await ask3

    // 4. Lightweight suggestion sideQuestion on custom provider lowers effort using effortLevels.
    const ask4 = connection.sideQuestion!(
      official.sessionId,
      {
        question: 'Suggest next step',
        history: [],
        lightweight: true,
        options: {
          providerLaunch: makeProviderLaunch('kettu_deepseek', 'deepseek-chat', [
            'minimal',
            'low',
            'medium',
          ]),
        },
      },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 4)
    expect(server.sent('thread/fork')[3]).toMatchObject({
      modelProvider: 'kettu_deepseek',
      model: 'deepseek-chat',
      serviceTier: 'default',
    })
    const turn4 = server.sent('turn/start')[3] as Record<string, unknown>
    expect(turn4).toMatchObject({
      model: 'deepseek-chat',
      effort: 'minimal',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    expect(turn4).not.toHaveProperty('serviceTier')
    server.notify('turn/completed', {
      threadId: turn4.threadId,
      turn: turn('turn-4', 'completed'),
    })
    await ask4

    // 5. Custom-provider parent switching back to an official OpenAI model in sideQuestion:
    //    does not stay stuck on customProvider or parent custom effortLevels, allowing official effort + fast.
    const customParent = await connection.newSession('/project', {
      providerLaunch: makeProviderLaunch('kettu_deepseek', 'deepseek-chat', ['low', 'medium']),
    })
    const ask5 = connection.sideQuestion!(
      customParent.sessionId,
      {
        question: 'Ask official model',
        history: [],
        model: 'gpt-6.1-sol',
        effort: 'high',
        fast: true,
      },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 5)
    expect(server.sent('thread/fork')[4]).toMatchObject({
      threadId: customParent.sessionId,
      model: 'gpt-6.1-sol',
      serviceTier: 'priority',
    })
    const turn5 = server.sent('turn/start')[4] as Record<string, unknown>
    expect(turn5).toMatchObject({
      model: 'gpt-6.1-sol',
      effort: 'high',
      serviceTier: 'priority',
    })
    server.notify('turn/completed', {
      threadId: turn5.threadId,
      turn: turn('turn-5', 'completed'),
    })
    expect(await ask5).toMatchObject({ model: 'gpt-6.1-sol' })

    // 6. Official parent session remains untouched.
    const parentTurn = connection.prompt(official.sessionId, [{ type: 'text', text: 'keep going' }])
    await until(() => server.sent('turn/start').length === 6)
    expect(server.sent('turn/start')[5]).toMatchObject({
      threadId: official.sessionId,
      model: 'gpt-6.1-sol',
      effort: 'high',
      serviceTier: 'priority',
    })
    server.notify('turn/completed', {
      threadId: official.sessionId,
      turn: turn('turn-6', 'completed'),
    })
    await parentTurn
  })

  it('allows hidden title sessions with providerLaunch without requiring codex login (#5545)', async () => {
    const { server, connection } = await connect()
    server.on('account/read', () => ({ account: null, requiresOpenaiAuth: true }))

    await expect(connection.newSession('/tmp/titles', { hidden: 'titles' })).rejects.toMatchObject({
      kind: 'auth_required',
    })

    const providerLaunch = {
      env: {},
      codexThreadConfig: {
        modelProvider: 'kettu_custom',
        model: 'custom-gpt-5-mini',
        config: {
          model_provider: 'kettu_custom',
          model: 'custom-gpt-5-mini',
          service_tier: 'default',
          model_providers: {
            kettu_custom: {
              name: 'Custom',
              base_url: 'https://proxy.example.com/v1',
              wire_api: 'responses',
              requires_openai_auth: false,
            },
          },
        },
      },
    }

    const opened = await connection.newSession('/tmp/titles', {
      hidden: 'titles',
      providerLaunch,
    })
    expect(opened.sessionId).not.toBe('')
    expect(server.sent('thread/start').at(-1)).toMatchObject({
      ephemeral: true,
      modelProvider: 'kettu_custom',
      model: 'custom-gpt-5-mini',
    })
  })

  it('caps an unverified receiving window and honors a lower auto-compaction limit', async () => {
    const { server, connection } = await connect()
    let autoCompactLimit = 600_000
    server.on('config/read', () => ({
      config: {
        model_provider: 'native-relay',
        model_context_window: 1_000_000,
        model_auto_compact_token_limit: autoCompactLimit,
      },
      layers: [],
    }))
    const opened = await connection.newSession('/project', { codexModelProvider: 'native-relay' })
    expect(connection.historyWindow(opened.sessionId)).toBe(128_000)
    autoCompactLimit = 64_000
    const limited = await connection.newSession('/project', { codexModelProvider: 'native-relay' })
    expect(connection.historyWindow(limited.sessionId)).toBe(64_000)
  })

  it('parses Codex missing and mismatched model_provider resume errors (#5518, #5523)', () => {
    expect(
      parseCodexResumeProviderError(
        new Error(
          'This chat uses model provider "kettu_844621257-qq-com", which is no longer configured. Restore this provider\'s configuration to continue',
        ),
      ),
    ).toEqual({ kind: 'missing', modelProvider: 'kettu_844621257-qq-com' })

    expect(
      parseCodexResumeProviderError(
        new Error(
          'This chat uses model provider \u201ckettu_op844\u201d, which is no longer configured. Restore this provider\u2019s configuration to continue.',
        ),
      ),
    ).toEqual({ kind: 'missing', modelProvider: 'kettu_op844' })

    expect(
      parseCodexResumeProviderError(
        new Error(
          "failed to load configuration: Cannot change this thread's model provider from `kettu_op844` to `kettu_844621257-qq-com` on resume.",
        ),
      ),
    ).toEqual({
      kind: 'mismatch',
      from: 'kettu_op844',
      to: 'kettu_844621257-qq-com',
    })

    expect(
      parseCodexResumeProviderError(
        new Error(
          "Cannot change this thread's model provider from `openai` to `kettu_a` on resume.",
        ),
      ),
    ).toEqual({ kind: 'mismatch', from: 'openai', to: 'kettu_a' })

    expect(parseCodexResumeProviderError(new Error('network timeout'))).toBeNull()
  })

  it('reports modelProvider, supports explicit codexModelProvider/officialProviderIsolation, and reads cold thread provider (#5518, #5523)', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', (params) =>
      threadResponse('thr-prov-1', {
        modelProvider: (params.modelProvider as string | undefined) ?? 'kettu_op844',
        model: (params.model as string | undefined) ?? 'gpt-5',
      }),
    )
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        modelProvider: (params.modelProvider as string | undefined) ?? 'openai',
        model: (params.model as string | undefined) ?? 'gpt-5.4',
      }),
    )
    server.on('thread/read', (params) => ({
      thread: {
        ...threadResponse(params.threadId as string).thread,
        modelProvider: 'kettu_844621257-qq-com',
        model: 'custom-gpt-5',
      },
    }))

    // 1. newSession reports modelProvider even when inherited from config.toml.
    const opened = await connection.newSession('/project')
    expect(opened.modelProvider).toBe('kettu_op844')
    expect(await connection.readSessionProvider(opened.sessionId)).toEqual({
      modelProvider: 'kettu_op844',
      model: 'gpt-5',
    })

    // 2. officialProviderIsolation explicitly pins modelProvider='openai' on thread/start.
    const isolated = await connection.newSession('/project', { officialProviderIsolation: true })
    expect(isolated.modelProvider).toBe('openai')
    expect(server.sent('thread/start').at(-1)).toMatchObject({
      modelProvider: 'openai',
      config: expect.objectContaining({ model_provider: 'openai' }),
    })

    // 3. Cold thread readSessionProvider uses thread/read without includeTurns.
    expect(await connection.readSessionProvider('cold-thread-9')).toEqual({
      modelProvider: 'kettu_844621257-qq-com',
      model: 'custom-gpt-5',
    })
    expect(server.sent('thread/read').at(-1)).toEqual({ threadId: 'cold-thread-9' })

    // 4. codexModelProvider passes modelProvider and config.model_provider on thread/resume.
    const resumed = await connection.resumeSession('cold-openai-1', '/project', {
      codexModelProvider: 'openai',
    })
    expect(resumed.modelProvider).toBe('openai')
    expect(server.sent('thread/resume').at(-1)).toMatchObject({
      threadId: 'cold-openai-1',
      modelProvider: 'openai',
      config: expect.objectContaining({ model_provider: 'openai' }),
    })
  })

  it('passes additionalDirectories to writableRoots and trust while keeping read-only and full-access intact', async () => {
    const { server, connection } = await connect()
    const extra = ['/code/kettu-cloud', '/code/kettu-ios']
    const workspace = '<kettu-workspace>\n- kettu (primary cwd): /project\n</kettu-workspace>'

    const opened = await connection.newSession('/project', {
      additionalDirectories: extra,
      projectTrusted: true,
      workspace,
    })
    expect(server.sent('thread/start')[0]).toMatchObject({
      config: expect.objectContaining({
        projects: expect.objectContaining({
          '/project': { trust_level: 'trusted' },
          '/code/kettu-cloud': { trust_level: 'trusted' },
          '/code/kettu-ios': { trust_level: 'trusted' },
        }),
      }),
      developerInstructions: workspace,
    })

    // Default 'agent' mode (workspaceWrite) grants writableRoots.
    const agentTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'edit' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: extra,
      },
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await agentTurn

    // Switching to read-only must keep readOnly sandbox without granting writableRoots.
    await connection.setConfigOption(opened.sessionId, 'mode', 'read-only')
    const roTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'inspect' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await roTurn

    // Switching to agent-full-access keeps dangerFullAccess unchanged.
    await connection.setConfigOption(opened.sessionId, 'mode', 'agent-full-access')
    const fullTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'run' }])
    await until(() => server.sent('turn/start').length === 3)
    expect(server.sent('turn/start')[2]).toMatchObject({
      sandboxPolicy: { type: 'dangerFullAccess' },
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await fullTurn

    // Resuming updates additionalDirectories and trust roots for subsequent turns.
    await connection.setConfigOption(opened.sessionId, 'mode', 'workspace-write')
    const updatedExtra = ['/code/kettu-docs']
    await connection.resumeSession(opened.sessionId, '/project', {
      additionalDirectories: updatedExtra,
    })
    expect(server.sent('thread/resume')[0]).toMatchObject({
      config: expect.objectContaining({
        projects: expect.objectContaining({
          '/project': { trust_level: 'untrusted' },
          '/code/kettu-docs': { trust_level: 'untrusted' },
        }),
      }),
    })
    const resumedTurn = connection.prompt(opened.sessionId, [
      { type: 'text', text: 'after resume' },
    ])
    await until(() => server.sent('turn/start').length === 4)
    expect(server.sent('turn/start')[3]).toMatchObject({
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: updatedExtra,
      },
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-4', 'completed'),
    })
    await resumedTurn
  })

  it('falls back to rateLimits when rateLimitsByLimitId is an empty object (#3188)', async () => {
    const { server, connection } = await connect()
    server.on('account/rateLimits/read', () => ({
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1_764_007_200 },
        secondary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 1_764_500_000 },
      },
      rateLimitsByLimitId: {},
    }))
    const limits = await connection.readLimits()
    expect(limits).toEqual([
      expect.objectContaining({ window: 'five_hour', usedPercent: 35 }),
      expect.objectContaining({ window: 'seven_day', usedPercent: 12 }),
    ])
  })

  it('maps Enterprise individualLimit, null windowDurationMins, credits and sparse updates (#4841)', async () => {
    const { server, connection, balances } = await connect()
    server.on('account/rateLimits/read', () => ({
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise_cbp_usage_based',
        primary: null,
        secondary: null,
        individualLimit: {
          unit: 'usd',
          used: '958.26',
          limit: '5682.00',
          remainingPercent: 83,
          resetsAt: 1_798_761_600,
        },
        credits: {
          hasCredits: true,
          unlimited: false,
          balance: '4723.74',
        },
      },
      rateLimitsByLimitId: null,
    }))
    const limits = await connection.readLimits()
    expect(limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        usedPercent: 17,
        resetsAt: 1_798_761_600_000,
        amount: { used: 958.26, total: 5682, unit: 'USD' },
      }),
    ])
    expect(balances).toEqual([[{ label: 'Balance', amount: 4723.74, currency: 'credits' }]])

    // 稀疏推送不带 credits 时不应清空已上报的余额，且应保留 windowDurationMins === null 的窗口。
    const { sessionId } = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(sessionId, t.target)

    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: { usedPercent: 22, windowDurationMins: null, resetsAt: 1_798_761_600 },
        secondary: null,
        credits: null,
      },
    })
    await until(() => t.effects.some((effect) => effect.kind === 'limit'))
    expect(t.effects).toContainEqual({
      kind: 'limit',
      limit: expect.objectContaining({ window: 'usage', usedPercent: 22 }),
    })
    expect(balances).toHaveLength(1)
  })

  it('reports codexCredits state on rateLimits reads and updates and marks extraUsage when ordinaryUsageAllowed is true (#6812)', async () => {
    const { server, connection, codexCredits } = await connect()
    server.on('account/rateLimits/read', () => ({
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_799_366_400 },
        credits: { hasCredits: true, unlimited: false, balance: '64.50' },
      },
      rateLimitsByLimitId: null,
    }))
    const limits = await connection.readLimits()
    expect(codexCredits).toEqual(['available'])
    expect(limits).toEqual([
      expect.objectContaining({ window: 'five_hour', state: 'ok' }),
      expect.objectContaining({ window: 'seven_day', state: 'reached', extraUsage: true }),
    ])

    const { sessionId } = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(sessionId, t.target)
    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: null,
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_799_366_400 },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
      },
    })
    await until(() => codexCredits.length === 2)
    expect(codexCredits).toEqual(['available', 'unavailable'])
  })

  it('ignores live account/rateLimits/updated during third-party Model API turns and routes official updates only to official targets (#6983)', async () => {
    const { server, connection, accounts, balances, codexCredits } = await connect()
    server.on('account/read', () => ({
      account: { type: 'chatgpt', email: 'user@example.com', planType: 'plus' },
      requiresOpenaiAuth: true,
    }))
    await connection.readAuthStatus()
    expect(accounts.at(-1)).toMatchObject({ kind: 'account', label: 'ChatGPT Plus' })

    let seq = 0
    server.on('thread/start', (params) => {
      const id = `thread-6983-${++seq}`
      const modelProvider = (params.modelProvider as string | undefined) ?? 'openai'
      return {
        ...threadResponse(id),
        modelProvider,
        thread: { ...threadResponse(id).thread, modelProvider },
      }
    })

    // 1. Third-party session open alone (idle and active): live rateLimits updates are ignored.
    const custom = await connection.newSession('/project', {
      providerLaunch: {
        env: {},
        codexThreadConfig: {
          modelProvider: 'kettu_relay',
          model: 'gpt-5-relay',
          config: { model_provider: 'kettu_relay' },
        },
      },
    })
    const customTarget = threadTarget()
    connection.register(custom.sessionId, customTarget.target)

    const customTurn = connection.prompt(custom.sessionId, [{ type: 'text', text: 'via relay' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: custom.sessionId, turn: turn('turn-1') })
    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: { usedPercent: 88, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: '99.00' },
      },
    })
    await tick()
    server.notify('turn/completed', {
      threadId: custom.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await customTurn

    // Also ignored while idle when only custom-provider sessions are open.
    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'pro',
        primary: { usedPercent: 77, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: '0' },
      },
    })
    await tick()
    expect(accounts.at(-1)?.label).toBe('ChatGPT Plus')
    expect(balances).toEqual([])
    expect(codexCredits).toEqual([])
    expect(customTarget.effects.some((effect) => effect.kind === 'limit')).toBe(false)

    // 2. Official session also open: while third-party turn runs, live updates must not pollute
    // official limits or fall back onto the idle official target.
    const official = await connection.newSession('/project')
    const officialTarget = threadTarget()
    connection.register(official.sessionId, officialTarget.target)

    const customTurn2 = connection.prompt(custom.sessionId, [{ type: 'text', text: 'relay 2' }])
    await until(() => server.sent('turn/start').length === 2)
    server.notify('turn/started', { threadId: custom.sessionId, turn: turn('turn-2') })
    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: { usedPercent: 95, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: '0' },
      },
    })
    await tick()
    expect(accounts.at(-1)?.label).toBe('ChatGPT Plus')
    expect(balances).toEqual([])
    expect(codexCredits).toEqual([])
    expect(officialTarget.effects.some((effect) => effect.kind === 'limit')).toBe(false)

    // Concurrent official + custom turns: still ignored while custom turn is active.
    const officialTurn = connection.prompt(official.sessionId, [{ type: 'text', text: 'official' }])
    await until(() => server.sent('turn/start').length === 3)
    server.notify('turn/started', { threadId: official.sessionId, turn: turn('turn-3') })
    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: { usedPercent: 91, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: null,
      },
    })
    await tick()
    expect(officialTarget.effects.some((effect) => effect.kind === 'limit')).toBe(false)

    // Finish custom turn; now only the official turn is active, so live updates apply to official.
    server.notify('turn/completed', {
      threadId: custom.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await customTurn2

    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'plus',
        primary: { usedPercent: 31, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: '12.50' },
      },
    })
    await until(() => officialTarget.effects.some((effect) => effect.kind === 'limit'))
    expect(officialTarget.effects).toContainEqual({
      kind: 'limit',
      limit: expect.objectContaining({ window: 'five_hour', usedPercent: 31 }),
    })
    expect(customTarget.effects.some((effect) => effect.kind === 'limit')).toBe(false)
    expect(balances).toEqual([[{ label: 'Balance', amount: 12.5, currency: 'credits' }]])
    expect(codexCredits).toEqual(['available'])

    server.notify('turn/completed', {
      threadId: official.sessionId,
      turn: turn('turn-3', 'completed'),
    })
    await officialTurn
  })

  it('removes closed and unregistered threads while preserving unloaded ones so live rateLimits attribution stays accurate', async () => {
    const { server, connection, accounts, balances, codexCredits } = await connect()
    server.on('account/read', () => ({
      account: { type: 'chatgpt', email: 'user@example.com', planType: 'plus' },
      requiresOpenaiAuth: true,
    }))
    await connection.readAuthStatus()

    let seq = 0
    server.on('thread/start', (params) => {
      const id = `thread-11566-${++seq}`
      const modelProvider = (params.modelProvider as string | undefined) ?? 'openai'
      return {
        ...threadResponse(id),
        modelProvider,
        thread: { ...threadResponse(id).thread, modelProvider },
      }
    })
    const threadsMap = (connection as unknown as { threads: Map<string, unknown> }).threads

    // 1. Open and close an official session; its thread record must be dropped.
    const official = await connection.newSession('/project')
    const officialTarget = threadTarget()
    connection.register(official.sessionId, officialTarget.target)
    expect(threadsMap.has(official.sessionId)).toBe(true)
    connection.unregister(official.sessionId, officialTarget.target)
    await connection.closeSession(official.sessionId)
    expect(threadsMap.has(official.sessionId)).toBe(false)

    // 2. Open a custom-provider session and unload it: record stays for recovery and keeps
    // threadless third-party rateLimits pushes ignored while targets is empty.
    const custom = await connection.newSession('/project', {
      providerLaunch: {
        env: {},
        codexThreadConfig: {
          modelProvider: 'kettu_relay',
          model: 'gpt-5-relay',
          config: { model_provider: 'kettu_relay' },
        },
      },
    })
    const customTarget = threadTarget()
    connection.register(custom.sessionId, customTarget.target)
    connection.unregister(custom.sessionId, customTarget.target, { unload: true })
    expect(threadsMap.has(custom.sessionId)).toBe(true)

    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'enterprise',
        primary: { usedPercent: 92, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: '88.00' },
      },
    })
    await tick()
    expect(accounts.at(-1)?.label).toBe('ChatGPT Plus')
    expect(balances).toEqual([])
    expect(codexCredits).toEqual([])

    // 3. Server-side thread/closed drops an unloaded idle thread record.
    server.notify('thread/closed', { threadId: custom.sessionId })
    await until(() => !threadsMap.has(custom.sessionId))

    // 4. Open another custom-provider session and unregister it without unload (no closeSession).
    const custom2 = await connection.newSession('/project', {
      providerLaunch: {
        env: {},
        codexThreadConfig: {
          modelProvider: 'kettu_relay',
          model: 'gpt-5-relay',
          config: { model_provider: 'kettu_relay' },
        },
      },
    })
    const custom2Target = threadTarget()
    connection.register(custom2.sessionId, custom2Target.target)
    expect(threadsMap.has(custom2.sessionId)).toBe(true)
    connection.unregister(custom2.sessionId, custom2Target.target)
    expect(threadsMap.has(custom2.sessionId)).toBe(false)

    // With no custom-provider threads left, threadless official rateLimits updates apply again.
    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'plus',
        primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1_798_761_600 },
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: '15.00' },
      },
    })
    await until(() => codexCredits.length === 1)
    expect(balances).toEqual([[{ label: 'Balance', amount: 15, currency: 'credits' }]])
    expect(codexCredits).toEqual(['available'])

    // 5. Direct closeSession (without prior unregister) also removes the thread record.
    const direct = await connection.newSession('/project')
    expect(threadsMap.has(direct.sessionId)).toBe(true)
    await connection.closeSession(direct.sessionId)
    expect(threadsMap.has(direct.sessionId)).toBe(false)

    // 6. collectWithUsage drops the thread record on finish while preserving model reporting and
    // letting removeHidden unsubscribe it.
    const hidden = await connection.newSession('/project', { hidden: 'titles' })
    const collectRun = connection.collectWithUsage(hidden.sessionId, 'Summarize')
    await until(() => server.sent('turn/start').length === 1)
    server.notify('item/completed', {
      threadId: hidden.sessionId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm-collect', text: 'Summary', phase: null },
    })
    server.notify('turn/completed', {
      threadId: hidden.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    const collected = await collectRun
    expect(collected.model).toBe('gpt-6.1-sol')
    expect(threadsMap.has(hidden.sessionId)).toBe(false)
    await connection.removeHidden(hidden.sessionId, () => {})
    expect(server.sent('thread/unsubscribe')).toContainEqual({ threadId: hidden.sessionId })
    expect(server.sent('thread/delete')).not.toContainEqual({ threadId: hidden.sessionId })
  })

  it('unsubscribes unprompted and deletes prompted sessions when removeHidden follows unregister, while ignoring prior-run threads', async () => {
    const { server, connection } = await connect()
    let seq = 0
    server.on('thread/start', () => threadResponse(`thread-prep-${++seq}`))

    const internal = connection as unknown as {
      threads: Map<string, unknown>
      pending: Map<string, unknown>
      suggestions: Map<string, unknown>
    }

    // 1. Unprompted prepared session: unregister clears threads/pending/suggestions, and
    // removeHidden still sends thread/unsubscribe (and not thread/delete).
    const unprompted = await connection.newSession('/project')
    server.notify('item/started', {
      threadId: unprompted.sessionId,
      turnId: 't-early',
      item: { type: 'agentMessage', id: 'm-early', text: 'buffered', phase: null },
    })
    await until(() => internal.pending.has(unprompted.sessionId))
    internal.suggestions.set(unprompted.sessionId, {})

    connection.unregister(unprompted.sessionId)
    expect(internal.threads.has(unprompted.sessionId)).toBe(false)
    expect(internal.pending.has(unprompted.sessionId)).toBe(false)
    expect(internal.suggestions.has(unprompted.sessionId)).toBe(false)

    await connection.removeHidden(unprompted.sessionId, () => {})
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: unprompted.sessionId }])
    expect(server.sent('thread/delete')).toEqual([])

    // 2. Prompted non-hidden session: unregister clears state, and removeHidden still sends thread/delete.
    const prompted = await connection.newSession('/project')
    const promptedTarget = threadTarget()
    connection.register(prompted.sessionId, promptedTarget.target)
    const run = connection.prompt(prompted.sessionId, [{ type: 'text', text: 'hello' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('item/completed', {
      threadId: prompted.sessionId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm-1', text: 'done', phase: null },
    })
    server.notify('turn/completed', {
      threadId: prompted.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await run
    internal.suggestions.set(prompted.sessionId, {})

    connection.unregister(prompted.sessionId, promptedTarget.target)
    expect(internal.threads.has(prompted.sessionId)).toBe(false)
    expect(internal.pending.has(prompted.sessionId)).toBe(false)
    expect(internal.suggestions.has(prompted.sessionId)).toBe(false)

    await connection.removeHidden(prompted.sessionId, () => {})
    expect(server.sent('thread/delete')).toEqual([{ threadId: prompted.sessionId }])
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: unprompted.sessionId }])

    // 3. Thread from a previous run (never opened in this connection) is left untouched.
    connection.unregister('thread-from-earlier-run')
    await connection.removeHidden('thread-from-earlier-run', () => {})
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: unprompted.sessionId }])
    expect(server.sent('thread/delete')).toEqual([{ threadId: prompted.sessionId }])

    // 4. unregister followed by closeSession still unsubscribes on app-server.
    const directClose = await connection.newSession('/project')
    const directTarget = threadTarget()
    connection.register(directClose.sessionId, directTarget.target)
    connection.unregister(directClose.sessionId, directTarget.target)
    expect(internal.threads.has(directClose.sessionId)).toBe(false)
    await connection.closeSession(directClose.sessionId)
    expect(server.sent('thread/unsubscribe')).toContainEqual({ threadId: directClose.sessionId })
  })
})

describe('inter-session notifications', () => {
  it('wraps inter-session prompt and steer texts in subagent_notification while leaving human prompts untouched', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project')

    // Regular human prompt and steer stay unwrapped.
    const humanTurn = connection.prompt('thread-1', [{ type: 'text', text: 'Investigate bug' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Investigate bug', text_elements: [] }],
    })
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-1') })
    await tick()

    expect(await connection.steer('thread-1', [{ type: 'text', text: 'Human steer' }])).toBe(
      'injected',
    )
    expect(server.sent('turn/steer')[0]).toEqual({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Human steer', text_elements: [] }],
      expectedTurnId: 'turn-1',
    })

    // Inter-session steer (including slash-prefixed text and embedded closing tags) is wrapped.
    const steerText = '/status report with </subagent_notification> literal inside'
    expect(
      await connection.steer('thread-1', [{ type: 'text', text: steerText }], {
        interSession: true,
      }),
    ).toBe('injected')
    const steeredInput = (server.sent('turn/steer')[1] as { input: { text: string }[] }).input
    expect(steeredInput).toEqual([
      {
        type: 'text',
        text: `<subagent_notification>\n${steerText}\n</subagent_notification>`,
        text_elements: [],
      },
    ])
    expect(isSubagentNotification(steeredInput[0]!.text)).toBe(true)
    expect(unwrapSubagentNotification(steeredInput[0]!.text)).toBe(steerText)

    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-1', 'completed') })
    await humanTurn

    // Idle inter-session prompt is wrapped on turn/start and skips local slash command interception.
    const reportText = '/compact follow-up from child session'
    const interTurn = connection.prompt(
      'thread-1',
      [{ type: 'text', text: reportText }],
      undefined,
      { interSession: true },
    )
    await until(() => server.sent('turn/start').length === 2)
    const startedInput = (server.sent('turn/start')[1] as { input: { text: string }[] }).input
    expect(startedInput).toEqual([
      {
        type: 'text',
        text: `<subagent_notification>\n${reportText}\n</subagent_notification>`,
        text_elements: [],
      },
    ])
    expect(isSubagentNotification(startedInput[0]!.text)).toBe(true)
    expect(unwrapSubagentNotification(startedInput[0]!.text)).toBe(reportText)
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-2', 'completed') })
    await interTurn

    // Explicit notification kind wraps both turn/start and turn/steer; active send_message
    // directives stay unwrapped as authoritative user-turn inputs while still skipping local slash
    // command interception (#8045).
    const directiveStartText = '/compact implement round-2 follow-up without losing authority'
    const directiveTurn = connection.prompt(
      'thread-1',
      [{ type: 'text', text: directiveStartText }],
      undefined,
      { interSession: true, interSessionKind: 'directive' },
    )
    await until(() => server.sent('turn/start').length === 3)
    const directiveStartedInput = (server.sent('turn/start')[2] as { input: { text: string }[] })
      .input
    expect(directiveStartedInput).toEqual([
      {
        type: 'text',
        text: directiveStartText,
        text_elements: [],
      },
    ])
    expect(isSubagentNotification(directiveStartedInput[0]!.text)).toBe(false)
    server.notify('turn/started', { threadId: 'thread-1', turn: turn('turn-3') })
    await tick()

    const directiveSteerText = '/status also fix edge case with </subagent_notification> literal'
    expect(
      await connection.steer('thread-1', [{ type: 'text', text: directiveSteerText }], {
        interSession: true,
        interSessionKind: 'directive',
      }),
    ).toBe('injected')
    const directiveSteeredInput = (server.sent('turn/steer')[2] as { input: { text: string }[] })
      .input
    expect(directiveSteeredInput).toEqual([
      {
        type: 'text',
        text: directiveSteerText,
        text_elements: [],
      },
    ])
    expect(isSubagentNotification(directiveSteeredInput[0]!.text)).toBe(false)

    const notifSteerText = 'Kettu: the turn (round 1) you asked child-1 for ended.'
    expect(
      await connection.steer('thread-1', [{ type: 'text', text: notifSteerText }], {
        interSession: true,
        interSessionKind: 'notification',
      }),
    ).toBe('injected')
    const notifSteeredInput = (server.sent('turn/steer')[3] as { input: { text: string }[] }).input
    expect(notifSteeredInput).toEqual([
      {
        type: 'text',
        text: `<subagent_notification>\n${notifSteerText}\n</subagent_notification>`,
        text_elements: [],
      },
    ])
    server.notify('turn/completed', { threadId: 'thread-1', turn: turn('turn-3', 'completed') })
    await directiveTurn
  })

  it('wraps multi-block inter-session notifications cleanly while keeping directive blocks unwrapped', () => {
    const nested = '<subagent_notification>already tagged</subagent_notification>'
    const wrappedNested = wrapSubagentNotification(nested)
    expect(isSubagentNotification(wrappedNested)).toBe(true)
    expect(unwrapSubagentNotification(wrappedNested)).toBe(nested)
    expect(
      unwrapSubagentNotification('<SUBAGENT_NOTIFICATION>\nUPPER\n</SUBAGENT_NOTIFICATION>'),
    ).toBe('UPPER')
    expect(isSubagentNotification('<subagent_notification>   ')).toBe(false)
    expect(wrapSubagentNotification('')).toBe('')
    expect(shouldWrapSubagentNotification({ interSession: true })).toBe(true)
    expect(
      shouldWrapSubagentNotification({ interSession: true, interSessionKind: 'notification' }),
    ).toBe(true)
    expect(
      shouldWrapSubagentNotification({ interSession: true, interSessionKind: 'directive' }),
    ).toBe(false)

    const blocks = [
      { type: 'text', text: 'From child 1' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      { type: 'resource_link', uri: 'file:///repo/a.ts', name: 'a.ts' },
    ] as const

    const inputs = userInputs(blocks, { interSession: true })
    expect(inputs).toEqual([
      {
        type: 'text',
        text: '<subagent_notification>\nFrom child 1\n</subagent_notification>',
        text_elements: [],
      },
      { type: 'image', url: 'data:image/png;base64,AAAA' },
      {
        type: 'text',
        text: '<subagent_notification>\n[@a.ts](file:///repo/a.ts)\n</subagent_notification>',
        text_elements: [],
      },
    ])

    expect(userInputs(blocks, { interSession: true, interSessionKind: 'notification' })).toEqual(
      inputs,
    )

    expect(userInputs(blocks, { interSession: true, interSessionKind: 'directive' })).toEqual([
      { type: 'text', text: 'From child 1', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,AAAA' },
      { type: 'text', text: '[@a.ts](file:///repo/a.ts)', text_elements: [] },
    ])
  })

  it('keeps replay, rewind, fork and listed titles clean when Codex omits or replays wrapped notifications', async () => {
    const { server, connection } = await connect()
    server.history.set('thread-hist', [
      {
        turnId: 'turn-1',
        item: {
          type: 'userMessage',
          id: 'u1',
          content: [{ type: 'text', text: 'First human prompt', text_elements: [] }],
        },
      },
      {
        turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'a1', text: 'First reply', phase: 'final_answer' },
      },
      {
        turnId: 'turn-2',
        item: {
          type: 'userMessage',
          id: 'u2',
          content: [
            {
              type: 'text',
              text: wrapSubagentNotification('Kettu: child finished.'),
              text_elements: [],
            },
          ],
        },
      },
      {
        turnId: 'turn-2',
        item: { type: 'agentMessage', id: 'a2', text: 'Handled report', phase: 'final_answer' },
      },
      {
        turnId: 'turn-3',
        item: {
          type: 'userMessage',
          id: 'u3',
          content: [{ type: 'text', text: '<subagent_notification>', text_elements: [] }],
        },
      },
      {
        turnId: 'turn-3',
        item: { type: 'agentMessage', id: 'a3', text: 'Explained tag', phase: 'final_answer' },
      },
    ])

    const t = threadTarget()
    t.state.replaying = true
    connection.register('thread-hist', t.target)
    await connection.loadSession('thread-hist', '/project')
    const userTexts = t
      .entries()
      .filter((entry) => entry.kind === 'user')
      .map((entry) => (entry.content[0]?.type === 'text' ? entry.content[0].text : ''))
    expect(userTexts).toEqual([
      'First human prompt',
      'Kettu: child finished.',
      '<subagent_notification>',
    ])

    // Text-fallback rewind must not match the wrapper tag of turn-2 when searching for literal tag text.
    server.on('thread/read', () => ({
      thread: { ...threadResponse('thread-hist').thread, historyMode: 'paginated' },
    }))
    server.on('thread/revert', () => ({ thread: threadResponse('thread-hist').thread }))
    await connection.rewindSession('thread-hist', '/project', {
      ref: null,
      text: '<subagent_notification>',
      occurrence: 1,
    })
    expect(server.sent('thread/revert')).toEqual([
      { threadId: 'thread-hist', beforeTurnId: 'turn-3' },
    ])

    // Forking at the reply produced after a wrapped inter-session turn still resolves turn-2.
    await connection.forkSession(
      'thread-hist',
      '/project',
      {},
      {
        messageId: 'a2',
        text: 'Handled report',
        occurrence: 1,
      },
    )
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: 'thread-hist',
      lastTurnId: 'turn-2',
    })

    // Listed preview strips any outer wrapper tags.
    server.on('thread/list', () => ({
      data: [
        {
          ...threadResponse('thread-listed').thread,
          name: null,
          preview: wrapSubagentNotification('Worker update'),
        },
      ],
      nextCursor: null,
    }))
    const listed = await connection.listSessions('/project', null)
    expect(listed.sessions[0]?.title).toBe('Worker update')
  })

  it('requests hidden models on model/list so hidden active models keep speed tiers and falls back on older servers', async () => {
    const hiddenModel: Model = {
      id: 'gpt-reserve',
      model: 'gpt-reserve-slug',
      displayName: 'gpt-reserve',
      description: 'Hidden reserve model',
      hidden: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }],
      defaultReasoningEffort: 'high',
      serviceTiers: [
        { id: 'priority', name: 'Fast', description: '2x speed' },
        { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest speed' },
      ],
      isDefault: false,
    }
    const { server, connection } = await connect()
    server.on('model/list', (params) => ({
      data: params.includeHidden ? [...FAKE_MODELS, hiddenModel] : FAKE_MODELS,
      nextCursor: null,
    }))
    server.on('thread/start', () =>
      threadResponse('thread-hidden-model', { model: 'gpt-reserve-slug', serviceTier: 'default' }),
    )

    const opened = await connection.newSession('/project')
    expect(server.sent('model/list')[0]).toMatchObject({ includeHidden: true })
    expect(
      opened.config.find((o) => o.id === 'service-tier')?.choices?.map((c) => c.value),
    ).toEqual(['default', 'priority', 'ultrafast'])
    // Hidden models stay out of the picker choices except as the active selection.
    expect(opened.config.find((o) => o.id === 'reasoning_effort')?.value).toBe('high')

    // Older servers rejecting includeHidden with -32602 fall back to omitting it.
    const older = await connect()
    let calls = 0
    older.server.on('model/list', (params) => {
      calls++
      if ('includeHidden' in params) {
        throw new FakeRpcError(-32602, 'unknown field `includeHidden`')
      }
      return { data: FAKE_MODELS, nextCursor: null }
    })
    older.server.on('thread/start', () =>
      threadResponse('thread-older-model', { model: 'gpt-6.1-sol', serviceTier: 'default' }),
    )
    const fallbackOpened = await older.connection.newSession('/project')
    expect(calls).toBe(2)
    expect(fallbackOpened.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
  })

  it('does not cache an empty model/list and republishes active session config on account/updated', async () => {
    const { server, connection } = await connect()
    let modelListCount = 0
    const tierModel: Model = {
      id: 'gpt-6.3-ultra',
      displayName: 'gpt-6.3-ultra',
      description: 'Multi-tier model',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
      defaultReasoningEffort: 'medium',
      serviceTiers: [
        { id: 'priority', name: 'Fast', description: '2x speed' },
        { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest speed' },
      ],
      isDefault: true,
    }
    server.on('model/list', () => {
      modelListCount++
      // First call returns empty list (e.g. transient startup before catalog is ready).
      if (modelListCount === 1) return { data: [], nextCursor: null }
      // Second call returns model without speed tiers (e.g. free plan).
      if (modelListCount === 2) {
        return { data: [{ ...tierModel, serviceTiers: [] }], nextCursor: null }
      }
      // After account/updated, model advertises Fast + Ultrafast tiers.
      return { data: [tierModel], nextCursor: null }
    })
    server.on('thread/start', () =>
      threadResponse(`thread-acct-${modelListCount}`, {
        model: tierModel.id,
        serviceTier: 'default',
      }),
    )

    // Empty first read is not cached, so opening a session queries again instead of sticking at [].
    const first = await connection.newSession('/project')
    expect(modelListCount).toBe(2)
    expect(first.config.find((o) => o.id === 'service-tier')).toBeUndefined()

    const t = threadTarget()
    connection.register(first.sessionId, t.target)
    // Simulate account change (e.g. upgrade/sign-in refresh); config updates with speed tiers.
    server.notify('account/updated', {})
    await until(() =>
      t.thread().session.config.some((o) => o.id === 'service-tier' && o.type === 'select'),
    )
    expect(
      t
        .thread()
        .session.config.find((o) => o.id === 'service-tier')
        ?.choices?.map((c) => c.value),
    ).toEqual(['default', 'priority', 'ultrafast'])
  })

  it('reports per-model speed options on newSession even when starting on a Fast-only default model', async () => {
    const fastOnlyModel = {
      id: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      description: 'Flagship fast-only model',
      supportedReasoningEfforts: [
        { reasoningEffort: 'medium', description: 'Balanced' },
        { reasoningEffort: 'persistent', description: 'Long-horizon' },
      ],
      defaultReasoningEffort: 'medium',
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
      isDefault: true,
    }
    const ultraModel = {
      id: 'gpt-6.2-sol',
      displayName: 'GPT-6.2 Sol',
      description: 'Ultrafast-capable model',
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Quick' }],
      defaultReasoningEffort: 'low',
      serviceTiers: [
        { id: 'priority', name: 'Fast', description: '2x speed' },
        { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest speed' },
      ],
      isDefault: false,
    }
    const noSpeedModel = {
      id: 'gpt-daybreak',
      displayName: 'Daybreak',
      description: 'No speed tiers',
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Quick' }],
      defaultReasoningEffort: 'low',
      serviceTiers: [],
      isDefault: false,
    }
    const { server, connection } = await connect()
    server.on('model/list', () => ({
      data: [fastOnlyModel, ultraModel, noSpeedModel],
      nextCursor: null,
    }))
    server.on('thread/start', () =>
      threadResponse('thread-per-model-speeds', {
        model: fastOnlyModel.id,
        serviceTier: 'default',
      }),
    )

    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'fast-mode')).toMatchObject({
      type: 'boolean',
      value: false,
    })
    expect(opened.modelSpeeds?.[fastOnlyModel.id]?.id).toBe('fast-mode')
    expect(opened.modelSpeeds?.[ultraModel.id]).toMatchObject({
      id: 'service-tier',
      type: 'select',
      value: 'default',
    })
    expect(opened.modelSpeeds?.[ultraModel.id]?.choices?.map((c) => c.value)).toEqual([
      'default',
      'priority',
      'ultrafast',
    ])
    expect(opened.modelSpeeds?.[noSpeedModel.id]).toBeNull()
    expect(opened.modelLevels?.[fastOnlyModel.id]?.choices?.map((c) => c.value)).toEqual([
      'medium',
      'persistent',
    ])
    expect(opened.modelLevels?.[ultraModel.id]?.choices?.map((c) => c.value)).toEqual(['low'])

    // When config.toml sets service_tier = "priority", newSession reflects priority across all
    // fast-capable models in modelSpeeds, and explicit fast-mode=false sends serviceTier="default".
    server.on('thread/start', () =>
      threadResponse('thread-priority-default', {
        model: fastOnlyModel.id,
        serviceTier: 'priority',
      }),
    )
    const priorityOpened = await connection.newSession('/project')
    expect(priorityOpened.config.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    expect(priorityOpened.modelSpeeds?.[fastOnlyModel.id]).toMatchObject({
      id: 'fast-mode',
      type: 'boolean',
      value: true,
    })
    expect(priorityOpened.modelSpeeds?.[ultraModel.id]).toMatchObject({
      id: 'service-tier',
      type: 'select',
      value: 'priority',
    })
    expect(priorityOpened.modelSpeeds?.[noSpeedModel.id]).toBeNull()

    const afterOff = await connection.setConfigOption(priorityOpened.sessionId, 'fast-mode', false)
    expect(afterOff.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    const p = connection.prompt(priorityOpened.sessionId, [{ type: 'text', text: 'standard tier' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'default' })
    server.notify('turn/completed', {
      threadId: priorityOpened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p
  })

  it('propagates configured service_tier across modelSpeeds on no-speed default models and on resume/load/fork (#7270)', async () => {
    const fastOnlyModel = {
      id: 'gpt-6.3-astra',
      displayName: 'gpt-6.3-astra',
      description: 'Fast-only model',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
      defaultReasoningEffort: 'medium',
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
      isDefault: false,
    }
    const ultraModel = {
      id: 'gpt-6.2-sol',
      displayName: 'gpt-6.2-sol',
      description: 'Multi-tier model',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
      defaultReasoningEffort: 'medium',
      serviceTiers: [
        { id: 'priority', name: 'Fast', description: '1.5x speed' },
        { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest' },
      ],
      isDefault: false,
    }
    const noSpeedModel = {
      id: 'gpt-6-luna',
      displayName: 'gpt-6-luna',
      description: 'No speed tiers',
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Quick' }],
      defaultReasoningEffort: 'low',
      serviceTiers: [],
      isDefault: true,
    }

    const { server, connection } = await connect()
    server.on('model/list', () => ({
      data: [noSpeedModel, fastOnlyModel, ultraModel],
      nextCursor: null,
    }))
    server.on('config/read', () => ({
      config: { service_tier: 'fast' },
      layers: [{ name: { type: 'user' }, config: { service_tier: 'fast' } }],
    }))
    // Codex 0.178.0 returns serviceTier: null on thread/start when the default model has no speed tiers.
    server.on('thread/start', () =>
      threadResponse('thread-nospeed-default', {
        model: noSpeedModel.id,
        serviceTier: null,
      }),
    )

    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'fast-mode')).toBeUndefined()
    expect(opened.modelSpeeds?.[fastOnlyModel.id]).toMatchObject({
      id: 'fast-mode',
      type: 'boolean',
      value: true,
    })
    expect(opened.modelSpeeds?.[ultraModel.id]).toMatchObject({
      id: 'service-tier',
      type: 'select',
      value: 'priority',
    })
    expect(opened.modelSpeeds?.[noSpeedModel.id]).toBeNull()

    // Switching from the no-speed default model to a fast-capable model shows Fast on and runs priority.
    const switched = await connection.setConfigOption(opened.sessionId, 'model', fastOnlyModel.id)
    expect(switched.find((o) => o.id === 'fast-mode')?.value).toBe(true)
    const p1 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'fast turn' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ serviceTier: 'priority' })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    // When thread/start explicitly returns serviceTier: null for a model that DOES support fast,
    // trust thread/start rather than overriding it from config/read.
    server.on('thread/start', () =>
      threadResponse('thread-explicit-null', {
        model: fastOnlyModel.id,
        serviceTier: null,
      }),
    )
    const nullOnFastModel = await connection.newSession('/project')
    expect(nullOnFastModel.config.find((o) => o.id === 'fast-mode')?.value).toBe(false)
    expect(nullOnFastModel.modelSpeeds?.[fastOnlyModel.id]?.value).toBe(false)

    // Resumed, loaded, and forked fast threads populate modelSpeeds with their active speed tier.
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: fastOnlyModel.id,
        serviceTier: 'priority',
      }),
    )
    const resumed = await connection.resumeSession('thread-resume-fast', '/project')
    expect(resumed.modelSpeeds?.[fastOnlyModel.id]?.value).toBe(true)
    expect(resumed.modelSpeeds?.[ultraModel.id]?.value).toBe('priority')

    server.on('thread/items/list', () => ({ data: [], nextCursor: null }))
    const loaded = await connection.loadSession('thread-load-fast', '/project')
    expect(loaded.modelSpeeds?.[fastOnlyModel.id]?.value).toBe(true)
    expect(loaded.modelSpeeds?.[ultraModel.id]?.value).toBe('priority')

    server.on('thread/fork', () =>
      threadResponse('thread-fork-fast', {
        model: fastOnlyModel.id,
        serviceTier: 'priority',
      }),
    )
    const forked = await connection.forkSession('thread-resume-fast', '/project')
    expect(forked.modelSpeeds?.[fastOnlyModel.id]?.value).toBe(true)
    expect(forked.modelSpeeds?.[ultraModel.id]?.value).toBe('priority')
  })

  it('calibrates session context usage from the rollout for historical reasoning and unreported tool outputs (#3315)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-codex-conn-ctx-'))
    const rolloutFile = path.join(dir, 'rollout-test.jsonl')
    try {
      const { server, connection } = await connect()
      const base = threadResponse('thread-ctx-1')
      server.on('thread/start', () => ({
        ...base,
        thread: { ...base.thread, path: rolloutFile },
      }))

      // Rollout holds Turn 1's encrypted reasoning (8000 chars -> 1338 tokens) before Turn 2's user boundary,
      // and reports last_token_usage without last_usage_includes_reasoning: true.
      await writeFile(
        rolloutFile,
        [
          JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Turn 1' }],
            },
          }),
          JSON.stringify({
            type: 'response_item',
            payload: { type: 'reasoning', summary: [], encrypted_content: 'a'.repeat(8_000) },
          }),
          JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Done 1' }],
            },
          }),
          JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Turn 2' }],
            },
          }),
          JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'custom_tool_call',
              name: 'exec_command',
              call_id: 'call_1',
              input: '{"cmd":"ls"}',
            },
          }),
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                model_context_window: 475_000,
                total_token_usage: {
                  input_tokens: 300_000,
                  cached_input_tokens: 0,
                  output_tokens: 2_000,
                  reasoning_output_tokens: 500,
                  total_tokens: 302_000,
                },
                last_token_usage: {
                  input_tokens: 300_000,
                  cached_input_tokens: 0,
                  output_tokens: 2_000,
                  reasoning_output_tokens: 500,
                  total_tokens: 302_000,
                },
              },
            },
          }),
        ].join('\n') + '\n',
      )

      const opened = await connection.newSession('/project')
      const t = threadTarget()
      connection.register(opened.sessionId, t.target)

      server.notify('thread/tokenUsage/updated', {
        threadId: opened.sessionId,
        turnId: 'turn-2',
        tokenUsage: {
          total: usage(302_000, 300_000, 0, 2_000),
          last: usage(302_000, 300_000, 0, 2_000),
          modelContextWindow: 475_000,
        },
      })

      // Calibrates to include Turn 1's historical encrypted reasoning (1338 tokens).
      await until(() => t.thread().session.usage?.used === 302_000 + 1338)
      expect(t.thread().session.usage).toMatchObject({ used: 303_338, size: 475_000 })

      // Append a large tool result (120,000 bytes -> ceil((120000 + 6)/4) = 30002 tokens) and emit item/completed.
      await appendFile(
        rolloutFile,
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'call_1',
            output: 'z'.repeat(120_000),
          },
        }) + '\n',
      )
      server.notify('item/completed', {
        threadId: opened.sessionId,
        turnId: 'turn-2',
        item: {
          type: 'commandExecution',
          id: 'cmd-1',
          command: 'ls',
          cwd: '/project',
          status: 'completed',
          commandActions: [],
          aggregatedOutput: 'z'.repeat(100),
          exitCode: 0,
        },
      })

      const expectedAfterTool = 302_000 + 1338 + Math.ceil((120_000 + 'call_1'.length) / 4)
      await until(() => t.thread().session.usage?.used === expectedAfterTool)
      expect(t.thread().session.usage).toMatchObject({ used: expectedAfterTool, size: 475_000 })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('hydrates fileId-only imageGeneration replays only from the thread folder under CODEX_HOME', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-codex-img-replay-'))
    try {
      const codexHome = path.join(dir, '.codex')
      const threadDir = path.join(codexHome, 'generated_images', 'thread-img')
      await mkdir(threadDir, { recursive: true })
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      ])
      const ownedFile = path.join(threadDir, 'exec-1.png')
      const outsideFile = path.join(dir, 'outside.png')
      const escapeLink = path.join(threadDir, 'escape.png')
      await writeFile(ownedFile, pngBytes)
      await writeFile(outsideFile, pngBytes)
      await symlink(outsideFile, escapeLink)

      const server = new FakeAppServer()
      server.on('initialize', () => ({
        userAgent: 'Kettu/0.173.0 (Mac OS 27.0.1; arm64) unknown (Kettu; 0.0.0-test)',
        codexHome,
        platformFamily: 'unix',
        platformOs: 'macos',
      }))
      const h = hooks()
      const connection = new CodexConnection(server.transport, h.value, {
        spec: SPEC,
        env: { HOME: dir },
        platform: process.platform,
      })
      await connection.initialize('1.2.3')
      server.history.set('thread-img', [
        {
          turnId: 'turn-1',
          item: {
            type: 'imageGeneration',
            id: 'ig-owned',
            status: 'completed',
            revisedPrompt: 'Owned image',
            fileId: 'file_owned',
            savedPath: ownedFile,
          },
        },
        {
          turnId: 'turn-1',
          item: {
            type: 'imageGeneration',
            id: 'ig-escape',
            status: 'completed',
            revisedPrompt: 'Escaped symlink',
            fileId: 'file_escape',
            savedPath: escapeLink,
          },
        },
      ])

      const t = threadTarget()
      t.state.replaying = true
      connection.register('thread-img', t.target)
      await connection.loadSession('thread-img', '/project')

      expect(t.entries()).toMatchObject([
        {
          kind: 'tool',
          id: 't:ig-owned',
          status: 'completed',
          content: [
            {
              type: 'ref',
              ref: { kind: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
            },
          ],
          locations: [{ path: ownedFile }],
        },
        {
          kind: 'tool',
          id: 't:ig-escape',
          status: 'completed',
          content: [
            {
              type: 'ref',
              ref: { kind: 'unsupported', label: 'Generated image is unavailable' },
            },
          ],
          locations: [{ path: escapeLink }],
        },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reuses the initial account/read once and re-reads account + models on readAuthStatus after external login', async () => {
    const server = new FakeAppServer()
    let signedIn = false
    let accountReads = 0
    let modelReads = 0
    server.on('account/read', () => {
      accountReads++
      if (!signedIn) return { account: null, requiresOpenaiAuth: true }
      return {
        account: { type: 'chatgpt', email: 'after@example.com', planType: 'pro' },
        requiresOpenaiAuth: true,
      }
    })
    server.on('model/list', () => {
      modelReads++
      return { data: FAKE_MODELS, nextCursor: null }
    })

    const h = hooks()
    const connection = new CodexConnection(server.transport, h.value, {
      spec: SPEC,
      env: { HOME: '/home' },
      platform: 'darwin',
    })
    const init = await connection.initialize('1.2.3')
    expect(init.capabilities.authStatus).toBe(true)

    // 启动阶段紧随 initialize 的 readAuthStatus 应复用首轮 account/read，不发重复 RPC。
    await connection.readAuthStatus()
    expect(accountReads).toBe(1)
    expect(h.accounts.at(-1)).toMatchObject({ kind: 'none', email: null })

    // 模拟外部终端运行 codex login 写入 auth.json（app-server 不推送 account/updated）。
    signedIn = true
    await connection.readAuthStatus()
    expect(accountReads).toBe(2)
    expect(h.accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'ChatGPT Pro 200',
      email: 'after@example.com',
    })
    // 账号从 none 变为 ChatGPT 账号时，应主动失效模型缓存并在后台重新拉取 model/list。
    await until(() => modelReads > 0)
    expect(modelReads).toBe(1)
  })

  it('refreshes OAuth token on forced readAuthStatus and falls back to cached auth on failure', async () => {
    const server = new FakeAppServer()
    const seenRefreshFlags: boolean[] = []
    let planType = 'plus'
    let failRefresh = false
    let modelReads = 0
    server.on('account/read', (params) => {
      const refreshToken = Boolean((params as { refreshToken?: boolean } | undefined)?.refreshToken)
      seenRefreshFlags.push(refreshToken)
      if (refreshToken && failRefresh) {
        throw new Error('oauth refresh temporarily unavailable')
      }
      if (refreshToken) {
        planType = 'prolite'
      }
      return {
        account: { type: 'chatgpt', email: 'sub@example.com', planType },
        requiresOpenaiAuth: true,
      }
    })
    server.on('model/list', () => {
      modelReads++
      return { data: FAKE_MODELS, nextCursor: null }
    })

    const h = hooks()
    const connection = new CodexConnection(server.transport, h.value, {
      spec: SPEC,
      env: { HOME: '/home' },
      platform: 'darwin',
    })
    await connection.initialize('1.2.3')
    await connection.readAuthStatus()
    expect(seenRefreshFlags).toEqual([false])
    expect(h.accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'sub@example.com',
    })

    // 强制刷新触发 refreshToken: true，拿到升级后的新套餐并刷新模型列表。
    await connection.readAuthStatus({ force: true })
    expect(seenRefreshFlags).toEqual([false, true])
    expect(h.accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'ChatGPT Pro 100',
      email: 'sub@example.com',
    })
    await until(() => modelReads > 0)
    expect(modelReads).toBe(1)

    // refreshToken: true 临时失败时应优雅回退到 refreshToken: false，保留已有账号态。
    failRefresh = true
    await connection.readAuthStatus({ force: true })
    expect(seenRefreshFlags).toEqual([false, true, true, false])
    expect(h.accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'ChatGPT Pro 100',
      email: 'sub@example.com',
    })
  })

  it('falls back to cached account/read when forced refreshToken hangs past accountReadTimeoutMs', async () => {
    const server = new FakeAppServer()
    const seenRefreshFlags: boolean[] = []
    server.on('account/read', (params) => {
      const refreshToken = Boolean((params as { refreshToken?: boolean } | undefined)?.refreshToken)
      seenRefreshFlags.push(refreshToken)
      if (refreshToken) {
        return new Promise(() => {})
      }
      return {
        account: { type: 'chatgpt', email: 'timeout@example.com', planType: 'plus' },
        requiresOpenaiAuth: true,
      }
    })

    const h = hooks()
    const connection = new CodexConnection(
      server.transport,
      h.value,
      {
        spec: SPEC,
        env: { HOME: '/home' },
        platform: 'darwin',
      },
      { accountReadTimeoutMs: 40 },
    )
    await connection.initialize('1.2.3')
    await connection.readAuthStatus()
    expect(seenRefreshFlags).toEqual([false])

    await connection.readAuthStatus({ force: true })
    expect(seenRefreshFlags).toEqual([false, true, false])
    expect(h.accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'timeout@example.com',
    })
  })

  it('syncs updated planType from rateLimits reads and notifications without regressing on stale JWT', async () => {
    const server = new FakeAppServer()
    const refreshFlags: boolean[] = []
    let jwtPlanType = 'plus'
    let modelReads = 0
    server.on('account/read', (params) => {
      const refreshToken = Boolean((params as { refreshToken?: boolean } | undefined)?.refreshToken)
      refreshFlags.push(refreshToken)
      // 模拟外置凭据或 OAuth 延迟：即便收到 refreshToken: true，本地 JWT 仍返回旧套餐。
      return {
        account: { type: 'chatgpt', email: 'upgrade@example.com', planType: jwtPlanType },
        requiresOpenaiAuth: true,
      }
    })
    server.on('account/rateLimits/read', () => ({
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'promax',
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 2_000_000_000 },
        secondary: null,
      },
      rateLimitsByLimitId: null,
    }))
    server.on('model/list', () => {
      modelReads++
      return { data: FAKE_MODELS, nextCursor: null }
    })

    const h = hooks()
    const connection = new CodexConnection(server.transport, h.value, {
      spec: SPEC,
      env: { HOME: '/home' },
      platform: 'darwin',
    })
    await connection.initialize('1.2.3')
    await connection.readAuthStatus()
    expect(h.accounts.at(-1)?.label).toBe('ChatGPT Plus')

    // 限额读取拿到服务端最新 planType（promax），应立刻更新为 ChatGPT Pro 500 并仅触发一次后台令牌刷新。
    await connection.readLimits()
    expect(h.accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'ChatGPT Pro 500',
      email: 'upgrade@example.com',
    })
    await until(() => refreshFlags.includes(true))
    expect(refreshFlags).toEqual([false, true])
    // 后台刷新即便返回未更新的旧 JWT，也不应把刚同步的 ChatGPT Pro 500 覆盖回 ChatGPT Plus。
    expect(h.accounts.at(-1)?.label).toBe('ChatGPT Pro 500')
    await until(() => modelReads > 0)

    // 再次轮询 readLimits 不应重复发起后台 refreshToken: true。
    await connection.readLimits()
    expect(refreshFlags).toEqual([false, true])

    // 收到 account/rateLimits/updated 推送新套餐时同样实时更新。
    server.notify('account/rateLimits/updated', {
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'self_serve_business_prolite',
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 2_000_000_000 },
        secondary: null,
      },
    })
    await until(() => h.accounts.at(-1)?.label === 'ChatGPT Business Premium')
    await until(() => refreshFlags.length === 3)
    expect(refreshFlags).toEqual([false, true, true])

    // 本地 JWT 最终更新后（如用户重新登录），直接采用最新 JWT 套餐。
    jwtPlanType = 'pro'
    await connection.readAuthStatus()
    expect(h.accounts.at(-1)?.label).toBe('ChatGPT Pro 200')
  })

  it('ignores stale out-of-order account/read replies during concurrent readAuthStatus calls', async () => {
    const server = new FakeAppServer()
    const resolvers: Array<(value: unknown) => void> = []
    server.on('account/read', () => new Promise((resolve) => resolvers.push(resolve)))

    const h = hooks()
    const connection = new CodexConnection(server.transport, h.value, {
      spec: SPEC,
      env: { HOME: '/home' },
      platform: 'darwin',
    })
    await connection.initialize('1.2.3')
    // 消耗 initialize 发起的首轮读取（先放行使其返回未登录）。
    const initialDone = connection.readAuthStatus()
    await until(() => resolvers.length === 1)
    resolvers[0]!({ account: null, requiresOpenaiAuth: true })
    await initialDone

    // 并发触发两次 readAuthStatus，让后发出的新请求先返回，先发出的旧请求后返回。
    const stale = connection.readAuthStatus()
    await until(() => resolvers.length === 2)
    const fresh = connection.readAuthStatus()
    await until(() => resolvers.length === 3)

    resolvers[2]!({
      account: { type: 'chatgpt', email: 'fresh@example.com', planType: 'plus' },
      requiresOpenaiAuth: true,
    })
    await fresh
    resolvers[1]!({ account: null, requiresOpenaiAuth: true })
    await stale

    expect(h.accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'fresh@example.com',
    })
  })

  it('waits for background token refresh and returns fresh paid models on hidden options read after plan upgrade', async () => {
    const server = new FakeAppServer()
    const freeModel: Model = {
      ...FAKE_MODELS[0]!,
      id: 'gpt-free-mini',
      displayName: 'gpt-free-mini',
    }
    const paidModel: Model = {
      ...FAKE_MODELS[0]!,
      id: 'gpt-paid-pro',
      displayName: 'gpt-paid-pro',
    }
    let jwtPlanType = 'free'
    let releaseTokenRefresh: (() => void) | null = null
    server.on('account/read', (params) => {
      const refreshToken = Boolean((params as { refreshToken?: boolean } | undefined)?.refreshToken)
      if (refreshToken) {
        return new Promise((resolve) => {
          releaseTokenRefresh = () => {
            jwtPlanType = 'plus'
            resolve({
              account: { type: 'chatgpt', email: 'upgrade@example.com', planType: jwtPlanType },
              requiresOpenaiAuth: true,
            })
          }
        })
      }
      return {
        account: { type: 'chatgpt', email: 'upgrade@example.com', planType: jwtPlanType },
        requiresOpenaiAuth: true,
      }
    })
    server.on('account/rateLimits/read', () => ({
      rateLimits: {
        limitId: 'codex',
        limitName: null,
        planType: 'plus',
        primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 2_000_000_000 },
        secondary: null,
      },
      rateLimitsByLimitId: null,
    }))
    server.on('model/list', () => ({
      data: jwtPlanType === 'plus' ? [freeModel, paidModel] : [freeModel],
      nextCursor: null,
    }))
    server.on('thread/start', () =>
      threadResponse('hidden-options-thread', { model: 'gpt-paid-pro' }),
    )

    const h = hooks()
    const connection = new CodexConnection(server.transport, h.value, {
      spec: SPEC,
      env: { HOME: '/home' },
      platform: 'darwin',
    })
    await connection.initialize('1.2.3')
    await connection.readAuthStatus()
    expect(h.accounts.at(-1)?.label).toBe('ChatGPT Free')

    // Limits detect the Free -> Plus upgrade and start a background OAuth token refresh.
    await connection.readLimits()
    expect(h.accounts.at(-1)?.label).toBe('ChatGPT Plus')
    await until(() => releaseTokenRefresh !== null)

    // Opening a hidden options session while token refresh is still in flight waits for the JWT
    // refresh and fetches fresh models instead of caching the stale Free-tier list.
    const optionsPromise = connection.newSession('/project', { hidden: 'options' })
    releaseTokenRefresh!()
    const opened = await optionsPromise
    const modelOption = opened.config.find((option) => option.id === 'model')
    expect(modelOption?.choices?.map((choice) => choice.value)).toEqual([
      'gpt-free-mini',
      'gpt-paid-pro',
    ])
  })
})

describe('rewindSession', () => {
  it('validates point.ref through paginated thread/turns/list and falls back to text matching after compaction', async () => {
    const { server, connection } = await connect()
    server.on('thread/turns/list', (params) =>
      params.cursor === null
        ? { data: [turn('turn-1', 'completed')], nextCursor: 'page-2' }
        : { data: [turn('turn-2', 'completed')], nextCursor: null },
    )
    server.on('thread/revert', () => ({ thread: threadResponse('thread-1').thread }))

    expect(
      await connection.rewindSession('thread-1', '/project', {
        ref: 'turn-2',
        text: 'second message',
        occurrence: 1,
      }),
    ).toEqual({ sessionId: 'thread-1' })
    expect(server.sent('thread/turns/list')).toEqual([
      { threadId: 'thread-1', cursor: null, limit: 200, itemsView: 'notLoaded' },
      { threadId: 'thread-1', cursor: 'page-2', limit: 200, itemsView: 'notLoaded' },
    ])
    expect(server.sent('thread/read')).toEqual([{ threadId: 'thread-1' }])
    expect(server.sent('thread/items/list')).toEqual([])
    expect(server.sent('thread/revert')).toEqual([{ threadId: 'thread-1', beforeTurnId: 'turn-2' }])

    // When thread/turns/list succeeds but no longer contains point.ref (e.g. compacted),
    // rewind falls back to matching the user prompt text instead of sending the stale ref.
    server.history.set('thread-1', [
      {
        turnId: 'turn-compacted',
        item: {
          type: 'userMessage',
          id: 'u-compacted',
          content: [{ type: 'text', text: 'compacted prompt', text_elements: [] }],
        },
      },
    ])
    await connection.rewindSession('thread-1', '/project', {
      ref: 'turn-old',
      text: 'compacted prompt',
      occurrence: 1,
    })
    expect(server.sent('thread/revert').at(-1)).toEqual({
      threadId: 'thread-1',
      beforeTurnId: 'turn-compacted',
    })
  })

  it('falls back to thread/read turns when thread/turns/list reports list_turns is not supported yet', async () => {
    const { server, connection } = await connect()
    server.on('thread/turns/list', () => {
      throw new FakeRpcError(-32600, 'list_turns is not supported yet')
    })
    server.on('thread/read', (params) => ({
      thread: {
        ...threadResponse('thread-1').thread,
        historyMode: 'paginated',
        turns: params.includeTurns
          ? [turn('turn-1', 'completed'), turn('turn-2', 'completed')]
          : [],
      },
    }))
    server.on('thread/revert', () => ({ thread: threadResponse('thread-1').thread }))

    await connection.rewindSession('thread-1', '/project', {
      ref: 'turn-2',
      text: 'second message',
      occurrence: 1,
    })
    expect(server.sent('thread/read')).toEqual([
      { threadId: 'thread-1' },
      { threadId: 'thread-1', includeTurns: true },
    ])
    expect(server.sent('thread/items/list')).toEqual([])
    expect(server.sent('thread/revert')).toEqual([{ threadId: 'thread-1', beforeTurnId: 'turn-2' }])

    // If thread/read turns are present but exclude a stale ref, fall back to text matching directly.
    server.history.set('thread-1', [
      {
        turnId: 'turn-2',
        item: {
          type: 'userMessage',
          id: 'u2',
          content: [{ type: 'text', text: 'edited message', text_elements: [] }],
        },
      },
    ])
    await connection.rewindSession('thread-1', '/project', {
      ref: 'turn-stale',
      text: 'edited message',
      occurrence: 1,
    })
    expect(server.sent('thread/revert')).toEqual([
      { threadId: 'thread-1', beforeTurnId: 'turn-2' },
      { threadId: 'thread-1', beforeTurnId: 'turn-2' },
    ])
  })

  it('attempts thread/revert directly with point.ref when list_turns is unsupported and thread/read has no turns', async () => {
    const { server, connection } = await connect()
    server.on('thread/turns/list', () => {
      throw new FakeRpcError(-32603, 'list_turns is not supported yet')
    })
    // Default thread/read returns historyMode: 'paginated' with turns: [].
    server.on('thread/revert', () => ({ thread: threadResponse('thread-1').thread }))

    expect(
      await connection.rewindSession('thread-1', '/project', {
        ref: 'turn-2',
        text: 'second message',
        occurrence: 1,
      }),
    ).toEqual({ sessionId: 'thread-1' })
    expect(server.sent('thread/read')).toEqual([
      { threadId: 'thread-1' },
      { threadId: 'thread-1', includeTurns: true },
    ])
    expect(server.sent('thread/items/list')).toEqual([])
    expect(server.sent('thread/revert')).toEqual([{ threadId: 'thread-1', beforeTurnId: 'turn-2' }])

    // Also handles -32601 Method not found and thread/read rejecting includeTurns with -32602.
    server.on('thread/turns/list', () => {
      throw new FakeRpcError(-32601, 'Method not found')
    })
    server.on('thread/read', (params) => {
      if (params.includeTurns) throw new FakeRpcError(-32602, 'unknown field `includeTurns`')
      return { thread: threadResponse('thread-1').thread }
    })
    await connection.rewindSession('thread-1', '/project', {
      ref: 'turn-3',
      text: 'third message',
      occurrence: 1,
    })
    expect(server.sent('thread/revert').at(-1)).toEqual({
      threadId: 'thread-1',
      beforeTurnId: 'turn-3',
    })
  })

  it('falls back to text matching when direct thread/revert rejects an unverified ref as invalid', async () => {
    const { server, connection } = await connect()
    server.on('thread/turns/list', () => {
      throw new FakeRpcError(-32600, 'list_turns is not supported yet')
    })
    server.history.set('thread-1', [
      {
        turnId: 'turn-1',
        item: {
          type: 'userMessage',
          id: 'u1',
          content: [{ type: 'text', text: 'first prompt', text_elements: [] }],
        },
      },
      {
        turnId: 'turn-rebuilt',
        item: {
          type: 'userMessage',
          id: 'u2',
          content: [{ type: 'text', text: 'target prompt', text_elements: [] }],
        },
      },
    ])
    server.on('thread/revert', (params) => {
      if (params.beforeTurnId === 'turn-stale') {
        throw new FakeRpcError(-32602, "turn 'turn-stale' not found")
      }
      return { thread: threadResponse('thread-1').thread }
    })

    await connection.rewindSession('thread-1', '/project', {
      ref: 'turn-stale',
      text: 'target prompt',
      occurrence: 1,
    })
    expect(server.sent('thread/revert')).toEqual([
      { threadId: 'thread-1', beforeTurnId: 'turn-stale' },
      { threadId: 'thread-1', beforeTurnId: 'turn-rebuilt' },
    ])

    // When both unverified ref and text lookup miss, surface RewindPointMissingError.
    await expect(
      connection.rewindSession('thread-1', '/project', {
        ref: 'turn-stale',
        text: 'never existed',
        occurrence: 1,
      }),
    ).rejects.toBeInstanceOf(RewindPointMissingError)
  })

  it('preserves non-ref thread/revert failures and non-unsupported thread/turns/list errors', async () => {
    const { server, connection } = await connect()
    server.on('thread/turns/list', () => {
      throw new FakeRpcError(-32600, 'list_turns is not supported yet')
    })
    server.on('thread/revert', () => {
      throw new FakeRpcError(-32603, 'temporary revert failure')
    })

    const revertErr = await connection
      .rewindSession('thread-1', '/project', {
        ref: 'turn-2',
        text: 'second message',
        occurrence: 1,
      })
      .catch((error: unknown) => error)
    expect(revertErr).toBeInstanceOf(AgentRequestError)
    expect(revertErr).not.toBeInstanceOf(RewindPointMissingError)
    expect((revertErr as Error).message).toContain('temporary revert failure')
    expect(server.sent('thread/items/list')).toEqual([])

    // An unexpected error from thread/turns/list must not be swallowed.
    server.on('thread/turns/list', () => {
      throw new FakeRpcError(-32603, 'rollout storage corrupted')
    })
    await expect(
      connection.rewindSession('thread-1', '/project', {
        ref: 'turn-2',
        text: 'second message',
        occurrence: 1,
      }),
    ).rejects.toThrow('rollout storage corrupted')
  })

  it('allows custom-provider threads to rewind without official OpenAI sign-in while still gating official threads (#5982)', async () => {
    const { server, connection } = await connect()
    server.on('account/read', () => ({ account: null, requiresOpenaiAuth: true }))
    server.on('thread/turns/list', () => ({
      data: [turn('turn-1', 'completed'), turn('turn-2', 'completed')],
      nextCursor: null,
    }))
    server.on('thread/revert', (params) => ({
      thread: threadResponse(String(params.threadId)).thread,
    }))

    const providerLaunch = {
      env: {},
      codexThreadConfig: {
        modelProvider: 'kettu_custom',
        model: 'custom-gpt',
        config: {
          model_provider: 'kettu_custom',
          model: 'custom-gpt',
          service_tier: 'default',
          model_providers: {
            kettu_custom: {
              name: 'Custom',
              base_url: 'https://proxy.example.com/v1',
              wire_api: 'responses',
              requires_openai_auth: false,
            },
          },
        },
      },
    }

    // 1. Live custom-provider thread created and resumed without OpenAI login rewinds cleanly.
    const opened = await connection.newSession('/project', { providerLaunch })
    await connection.resumeSession(opened.sessionId, '/project', { providerLaunch })
    expect(
      await connection.rewindSession(opened.sessionId, '/project', {
        ref: 'turn-2',
        text: 'second prompt',
        occurrence: 1,
      }),
    ).toEqual({ sessionId: opened.sessionId })
    expect(server.sent('thread/revert')).toEqual([
      { threadId: opened.sessionId, beforeTurnId: 'turn-2' },
    ])

    // 2. Normal capability checks still apply to custom-provider threads (legacy rollouts rejected).
    server.on('thread/read', (params) => ({
      thread: {
        ...threadResponse(String(params.threadId)).thread,
        modelProvider: 'kettu_custom',
        historyMode: 'legacy',
      },
    }))
    await expect(
      connection.rewindSession(opened.sessionId, '/project', {
        ref: 'turn-2',
        text: 'second prompt',
        occurrence: 1,
      }),
    ).rejects.toMatchObject({ kind: 'agent_error' })

    // 3. Cold custom-provider thread (not yet loaded in memory) also rewinds without OpenAI login.
    server.on('thread/read', (params) => ({
      thread: {
        ...threadResponse(String(params.threadId)).thread,
        modelProvider: params.threadId === 'cold-custom-thread' ? 'kettu_custom' : 'openai',
        historyMode: 'paginated',
      },
    }))
    expect(
      await connection.rewindSession('cold-custom-thread', '/project', {
        ref: 'turn-1',
        text: 'first prompt',
        occurrence: 1,
      }),
    ).toEqual({ sessionId: 'cold-custom-thread' })
    expect(server.sent('thread/revert').at(-1)).toEqual({
      threadId: 'cold-custom-thread',
      beforeTurnId: 'turn-1',
    })

    // 4. Official OpenAI threads still require sign-in before issuing thread/revert.
    const revertCountBefore = server.sent('thread/revert').length
    await expect(
      connection.rewindSession('official-thread', '/project', {
        ref: 'turn-1',
        text: 'first prompt',
        occurrence: 1,
      }),
    ).rejects.toMatchObject({ kind: 'auth_required' })
    expect(server.sent('thread/revert')).toHaveLength(revertCountBefore)
  })
})

describe('autonomous turns and dynamic MCP approvals', () => {
  it('emits agentTurn lifecycle for autonomous /goal continuation turns and routes cancel/steer to them (#5472)', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)
    const agentTurns = () =>
      t.effects.filter(
        (effect): effect is Extract<MapperEffect, { kind: 'agentTurn' }> =>
          effect.kind === 'agentTurn',
      )

    // Initial prompt turn B must NOT emit agentTurn.
    const promptDone = connection.prompt(opened.sessionId, [{ type: 'text', text: 'start' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'inProgress'),
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    // Turn C starts autonomously immediately after B completes (even before promptDone is awaited).
    server.notify('turn/started', {
      threadId: opened.sessionId,
      turn: turn('turn-c', 'inProgress'),
    })
    await promptDone

    expect(agentTurns()).toEqual([{ kind: 'agentTurn', phase: 'started' }])

    // Steering and cancellation while autonomous turn C is active target turn-c.
    await expect(
      connection.steer(opened.sessionId, [{ type: 'text', text: 'adjust' }]),
    ).resolves.toBe('injected')
    expect(server.sent('turn/steer')).toEqual([
      expect.objectContaining({ threadId: opened.sessionId, expectedTurnId: 'turn-c' }),
    ])

    await connection.cancel(opened.sessionId)
    expect(server.sent('turn/interrupt')).toEqual([
      { threadId: opened.sessionId, turnId: 'turn-c' },
    ])

    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-c', 'interrupted'),
    })
    await until(() => agentTurns().length === 2)
    expect(agentTurns()).toEqual([
      { kind: 'agentTurn', phase: 'started' },
      {
        kind: 'agentTurn',
        phase: 'ended',
        result: { stopReason: 'cancelled', tokens: null, models: [], turnId: 'turn-c' },
      },
    ])

    // A subsequent autonomous turn D after host is idle emits started -> ended once on completion.
    server.notify('turn/started', {
      threadId: opened.sessionId,
      turn: turn('turn-d', 'inProgress'),
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-d', 'completed'),
    })
    await until(() => agentTurns().length === 4)
    expect(agentTurns().slice(2)).toEqual([
      { kind: 'agentTurn', phase: 'started' },
      {
        kind: 'agentTurn',
        phase: 'ended',
        result: { stopReason: 'end_turn', tokens: null, models: [], turnId: 'turn-d' },
      },
    ])

    // Failed autonomous turn emits failed.
    server.notify('turn/started', {
      threadId: opened.sessionId,
      turn: turn('turn-e', 'inProgress'),
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: {
        ...turn('turn-e', 'failed'),
        error: { message: 'boom', codexErrorInfo: null, additionalDetails: null },
      },
    })
    await until(() => agentTurns().length === 6)
    expect(agentTurns().at(-1)).toMatchObject({ kind: 'agentTurn', phase: 'failed' })

    // Connection close fails an active autonomous turn cleanly.
    server.notify('turn/started', {
      threadId: opened.sessionId,
      turn: turn('turn-f', 'inProgress'),
    })
    await until(() => agentTurns().length === 7)
    connection.close()
    await connection.closed
    await until(() => agentTurns().length === 8)
    expect(agentTurns().at(-1)).toMatchObject({ kind: 'agentTurn', phase: 'failed' })
  })

  it('does not emit agentTurn for subagent threads or hidden threads (#5472)', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)

    server.notify('thread/started', {
      thread: {
        ...threadResponse('child-1').thread,
        parentThreadId: opened.sessionId,
        source: { subAgent: { thread_spawn: { parent_thread_id: opened.sessionId, depth: 1 } } },
      },
    })
    server.notify('turn/started', { threadId: 'child-1', turn: turn('child-turn-1', 'inProgress') })
    server.notify('turn/completed', {
      threadId: 'child-1',
      turn: turn('child-turn-1', 'completed'),
    })

    expect(t.effects.filter((effect) => effect.kind === 'agentTurn')).toEqual([])
  })

  it('omits allow_always for dynamically thread-injected MCP servers while keeping it for configured servers (#5551)', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: { mcp_servers: { linear: { url: 'https://mcp.linear.app' } } },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: { mcp_servers: { linear: { url: 'https://mcp.linear.app' } } },
        },
      ],
    }))
    const opened = await connection.newSession('/project', {
      mcpServers: [
        {
          type: 'http',
          name: 'kettu',
          url: 'http://127.0.0.1:4321/mcp',
          headers: [],
        },
        {
          type: 'http',
          name: 'linear',
          url: 'http://127.0.0.1:4321/linear',
          headers: [],
        },
      ],
    })
    const t = threadTarget(() => ({ optionId: 'allow_session' }))
    connection.register(opened.sessionId, t.target)

    const approvalFor = (serverName: string) => ({
      threadId: opened.sessionId,
      turnId: 'turn-1',
      serverName,
      mode: 'form',
      message: `Allow ${serverName}?`,
      requestedSchema: { type: 'object', properties: {} },
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        persist: ['session', 'always'],
        tool_name: 'terminal_run',
      },
    })

    // Dynamically injected `kettu` must NOT offer `allow_always`.
    await server.request('mcpServer/elicitation/request', approvalFor('kettu')).answer
    expect(t.requests[0]!.request.options.map((o) => o.id)).toEqual([
      'allow_once',
      'allow_session',
      'decline',
      'dismiss',
    ])

    // Dynamically renamed colliding server `linear-kettu` must NOT offer `allow_always`.
    await server.request('mcpServer/elicitation/request', approvalFor('linear-kettu')).answer
    expect(t.requests[1]!.request.options.map((o) => o.id)).toEqual([
      'allow_once',
      'allow_session',
      'decline',
      'dismiss',
    ])

    // Server configured in `config.toml` (`linear`) retains `allow_always`.
    await server.request('mcpServer/elicitation/request', approvalFor('linear')).answer
    expect(t.requests[2]!.request.options.map((o) => o.id)).toEqual([
      'allow_once',
      'allow_session',
      'allow_always',
      'decline',
      'dismiss',
    ])
  })

  it('disables Codex native computer_use feature, bundled plugins, and cua_repl across start/resume/fork when disableNativeComputerUse is set (#6145)', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: {
        mcp_servers: {
          cua_repl: { command: '/opt/codex/cua-repl', enabled: true },
        },
        plugins: {
          'unified-computer-use@openai-bundled': { enabled: true },
          'custom-computer-use@org': { enabled: true },
          'linear@openai-api-curated': { enabled: true },
        },
      },
      layers: [
        {
          name: { type: 'user' },
          config: {
            mcp_servers: {
              cua_repl: { command: '/opt/codex/cua-repl', enabled: true },
            },
            plugins: {
              'unified-computer-use@openai-bundled': { enabled: true },
              'custom-computer-use@org': { enabled: true },
              'linear@openai-api-curated': { enabled: true },
            },
          },
        },
      ],
    }))

    const opened = await connection.newSession('/project', { disableNativeComputerUse: true })
    await connection.resumeSession('thread-7', '/project', { disableNativeComputerUse: true })
    await connection.forkSession(opened.sessionId, '/project', { disableNativeComputerUse: true })

    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      expect(server.sent(method)[0]).toMatchObject({
        config: {
          features: {
            default_mode_request_user_input: true,
            mcp_tool_list_changed: true,
            computer_use: false,
          },
          plugins: {
            'unified-computer-use@openai-bundled': { enabled: false },
            'computer-use@openai-bundled': { enabled: false },
            'custom-computer-use@org': { enabled: false },
          },
          mcp_servers: {
            cua_repl: { command: '/opt/codex/cua-repl', enabled: false },
          },
        },
      })
      const sentConfig = (server.sent(method)[0] as { config: Record<string, unknown> }).config
      expect(sentConfig.plugins).not.toHaveProperty('linear@openai-api-curated')
    }

    // Without disableNativeComputerUse, Codex computer_use feature and plugins are not overridden.
    await connection.newSession('/project', {})
    const unrestricted = server.sent('thread/start')[1] as { config: Record<string, unknown> }
    expect(unrestricted.config.features).not.toHaveProperty('computer_use')
    expect(unrestricted.config).not.toHaveProperty('plugins')
  })

  it('rejects uninitialized and closed calls with AgentRequestError(closed) without leaking undefined-promise errors (#7734)', async () => {
    const server = new FakeAppServer()
    const h = hooks()
    const connection = new CodexConnection(server.transport, h.value, {
      spec: SPEC,
      env: { HOME: '/home' },
      platform: 'win32',
    })

    // Calling request() before initialize() fails cleanly as closed and sends no RPC.
    await expect(connection.request('config/read', {})).rejects.toMatchObject({
      name: 'AgentRequestError',
      kind: 'closed',
    })
    expect(server.sent('config/read')).toEqual([])

    // readAuthStatus() before initialize() does not crash or log fallback warnings.
    await connection.readAuthStatus({ force: true })
    expect(server.sent('account/read')).toEqual([])
    expect(h.logs).toEqual([])

    // Initialize, then close: subsequent config/read and account/read stay cleanly guarded.
    await connection.initialize('1.2.3')
    await connection.readAuthStatus()
    expect(server.sent('account/read')).toHaveLength(1)

    connection.close()
    await expect(connection.request('config/read', {})).rejects.toMatchObject({
      name: 'AgentRequestError',
      kind: 'closed',
    })
    await connection.readAuthStatus({ force: true })
    expect(server.sent('account/read')).toHaveLength(1)
    expect(h.logs).toEqual([])
  })

  it('converts synchronous writer undefined-promise throws into closed state across account/read and autoCompact config/read (#7734)', async () => {
    let failWrites = false
    let closeCalls = 0
    const server = new FakeAppServer()
    const rawWriter = server.transport.stream.writable.getWriter()
    const flakyTransport = {
      kind: 'messages' as const,
      stream: {
        readable: server.transport.stream.readable,
        writable: {
          getWriter() {
            return {
              write(chunk: unknown) {
                if (failWrites) {
                  throw new TypeError("Cannot read properties of undefined (reading 'promise')")
                }
                return rawWriter.write(chunk)
              },
              close() {
                return rawWriter.close()
              },
            } as unknown as WritableStreamDefaultWriter<unknown>
          },
        } as unknown as WritableStream<unknown>,
      },
      close() {
        closeCalls++
        server.transport.close()
      },
    }

    const h = hooks()
    const connection = new CodexConnection(flakyTransport, h.value, {
      spec: SPEC,
      env: { HOME: '/home' },
      platform: 'win32',
    })
    await connection.initialize('1.2.3')
    await connection.readAuthStatus()
    const accountReadsBeforeFailure = server.sent('account/read').length

    // Trigger the synchronous writer failure during forced account/read token refresh.
    failWrites = true
    await connection.readAuthStatus({ force: true })
    expect(connection.isClosed).toBe(true)
    await connection.closed
    expect(closeCalls).toBeGreaterThanOrEqual(1)
    expect(server.sent('account/read')).toHaveLength(accountReadsBeforeFailure)
    expect(h.logs.some((line) => line.includes("reading 'promise'"))).toBe(false)
    expect(h.logs.some((line) => line.includes('falling back to cached auth'))).toBe(false)

    // Subsequent autoCompact config/read sees a clean closed error, never the raw TypeError.
    const err = await connection.request('config/read', {}).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')
    expect((err as Error).message).not.toContain("reading 'promise'")
  })

  it('handles direct stdio transport end-to-end for account/read and config/read including broken stdin (#7734)', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    let buffer = ''
    stdin.setEncoding('utf8')
    stdin.on('data', (chunk: string) => {
      buffer += chunk
      for (;;) {
        const idx = buffer.indexOf('\n')
        if (idx === -1) break
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        const msg = JSON.parse(line) as { id?: number; method?: string }
        if (msg.id === undefined) continue
        if (msg.method === 'initialize') {
          stdout.write(
            `${JSON.stringify({ id: msg.id, result: { userAgent: 'codex/0.175.0' } })}\n`,
          )
        } else if (msg.method === 'account/read') {
          stdout.write(
            `${JSON.stringify({
              id: msg.id,
              result: {
                account: { type: 'chatgpt', email: 'win@example.com', planType: 'plus' },
                requiresOpenaiAuth: true,
              },
            })}\n`,
          )
        } else if (msg.method === 'config/read') {
          stdout.write(
            `${JSON.stringify({
              id: msg.id,
              result: { config: { model_auto_compact_token_limit: 120000 } },
            })}\n`,
          )
        }
      }
    })

    const h = hooks()
    const connection = new CodexConnection({ kind: 'stdio', stdin, stdout }, h.value, {
      spec: SPEC,
      env: { HOME: '/home' },
      platform: 'win32',
    })
    await connection.initialize('1.2.3')
    await connection.readAuthStatus()
    expect(h.accounts.at(-1)).toEqual({
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'win@example.com',
    })
    const cfg = await connection.request<{ config: Record<string, unknown> }>('config/read', {})
    expect(cfg.config.model_auto_compact_token_limit).toBe(120000)

    // Destroying stdin transitions the connection to closed cleanly without undefined-promise errors.
    stdin.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
    const err = await connection.request('config/read', {}).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgentRequestError)
    expect((err as AgentRequestError).kind).toBe('closed')
    expect(connection.isClosed).toBe(true)
    await connection.readAuthStatus({ force: true })
    expect(h.logs.some((line) => line.includes("reading 'promise'"))).toBe(false)
  })
})

describe('hidden reply-tail next-message marker stripping for Codex (#7560)', () => {
  function agentMarkdowns(base: ReturnType<typeof threadTarget>): string[] {
    return base
      .entries()
      .filter((entry): entry is Extract<ThreadEntry, { kind: 'agent' }> => entry.kind === 'agent')
      .map((entry) => entry.markdown)
  }

  it('injects standalone suggestMarkerPrompt into developerInstructions when MCP guide is absent', async () => {
    const { server, connection } = await connect()
    await connection.newSession('/project', {
      suggestMarkerPrompt: SUGGEST_MARKER_PROMPT,
    })
    expect(server.sent('thread/start')[0]).toMatchObject({
      developerInstructions: SUGGEST_MARKER_PROMPT,
    })
    connection.close()
  })

  it('strips markers split across streaming deltas and item/completed without leaking and returns hit', async () => {
    const { server, connection } = await connect()
    const { sessionId } = await connection.newSession('/project')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    const running = connection.prompt(sessionId, [{ type: 'text', text: 'fix the bug' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-1', 'inProgress') })
    server.notify('item/started', {
      threadId: sessionId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'msg-1', text: '' },
    })

    const parts = [
      'Fixed the issue.',
      '\n\n<!--ke',
      'ttu-next: ',
      'Run the full test suite',
      '-->\n',
    ]
    for (const delta of parts) {
      server.notify('item/agentMessage/delta', {
        threadId: sessionId,
        turnId: 'turn-1',
        itemId: 'msg-1',
        delta,
      })
      await tick()
      for (const md of agentMarkdowns(base)) {
        expect(md).not.toContain('<!--')
        expect(md).not.toContain('kettu-next')
      }
    }

    server.notify('item/completed', {
      threadId: sessionId,
      turnId: 'turn-1',
      item: {
        type: 'agentMessage',
        id: 'msg-1',
        text: parts.join(''),
      },
    })
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-1', 'completed') })

    const result = await running
    expect(agentMarkdowns(base)).toEqual(['Fixed the issue.'])
    expect(result.markerSuggestion).toEqual({ text: 'Run the full test suite', status: 'hit' })
    connection.close()
  })

  it('keeps comments inside balanced code fences verbatim while stripping outside and unclosed-fence trailing markers', async () => {
    const { server, connection } = await connect()
    const { sessionId } = await connection.newSession('/project')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    // Turn 1: balanced backtick & tilde fences preserve literal markers; trailing outside marker is stripped.
    const turn1 = connection.prompt(sessionId, [{ type: 'text', text: 'show syntax' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-1', 'inProgress') })
    const expectedBalanced = [
      'Use this syntax:',
      '```markdown',
      '<!--kettu-next: Inside backtick-->',
      '```',
      '~~~html',
      '<!--kettu-next: Inside tilde-->',
      '~~~',
    ].join('\n')
    const fullBalanced = `${expectedBalanced}\n<!--kettu-next: Try it on a real session-->`
    for (let i = 0; i < fullBalanced.length; i += 5) {
      server.notify('item/agentMessage/delta', {
        threadId: sessionId,
        turnId: 'turn-1',
        itemId: 'msg-1',
        delta: fullBalanced.slice(i, i + 5),
      })
      await tick()
    }
    server.notify('item/completed', {
      threadId: sessionId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'msg-1', text: fullBalanced },
    })
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-1', 'completed') })
    const res1 = await turn1
    expect(agentMarkdowns(base)).toEqual([expectedBalanced])
    expect(res1.markerSuggestion).toEqual({
      text: 'Try it on a real session',
      status: 'hit',
    })

    // Turn 2: nested/unclosed fence with trailing marker strips without mid-stream leaks.
    const turn2 = connection.prompt(sessionId, [{ type: 'text', text: 'nested fences' }])
    await until(() => server.sent('turn/start').length === 2)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-2', 'inProgress') })
    const unclosedBody = ['````markdown', '```js', 'console.log(1)', '```'].join('\n')
    const fullUnclosed = `${unclosedBody}\n<!--kettu-next: Check build output-->`
    for (let i = 0; i < fullUnclosed.length; i += 4) {
      server.notify('item/agentMessage/delta', {
        threadId: sessionId,
        turnId: 'turn-2',
        itemId: 'msg-2',
        delta: fullUnclosed.slice(i, i + 4),
      })
      await tick()
      const current = agentMarkdowns(base)[1] ?? ''
      expect(current).not.toContain('<!--')
      expect(current).not.toContain('kettu-next')
    }
    server.notify('item/completed', {
      threadId: sessionId,
      turnId: 'turn-2',
      item: { type: 'agentMessage', id: 'msg-2', text: fullUnclosed },
    })
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-2', 'completed') })
    const res2 = await turn2
    expect(agentMarkdowns(base)).toEqual([expectedBalanced, unclosedBody])
    expect(res2.markerSuggestion).toEqual({ text: 'Check build output', status: 'hit' })
    connection.close()
  })

  it('handles omitted, NONE, malformed, non-streamed, multi-item, cancelled, and /compact turns cleanly', async () => {
    const { server, connection } = await connect()
    const { sessionId } = await connection.newSession('/project')
    const base = threadTarget()
    connection.register(sessionId, base.target)

    // 1. Omitted marker -> miss (silent empty fallback).
    const t1 = connection.prompt(sessionId, [{ type: 'text', text: 'plain reply' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-1', 'inProgress') })
    server.notify('item/agentMessage/delta', {
      threadId: sessionId,
      turnId: 'turn-1',
      itemId: 'm1',
      delta: 'Plain answer.',
    })
    server.notify('item/completed', {
      threadId: sessionId,
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'm1', text: 'Plain answer.' },
    })
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-1', 'completed') })
    expect((await t1).markerSuggestion).toEqual({ text: null, status: 'miss' })

    // 2. Explicit NONE marker (non-streamed item/completed) -> stripped cleanly with miss status.
    const t2 = connection.prompt(sessionId, [{ type: 'text', text: 'nothing next' }])
    await until(() => server.sent('turn/start').length === 2)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-2', 'inProgress') })
    server.notify('item/completed', {
      threadId: sessionId,
      turnId: 'turn-2',
      item: {
        type: 'agentMessage',
        id: 'm2',
        text: 'All finished.\n<!--kettu-next: NONE-->',
      },
    })
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-2', 'completed') })
    expect((await t2).markerSuggestion).toEqual({ text: null, status: 'miss' })

    // 3. Malformed empty marker -> stripped cleanly with malformed status.
    const t3 = connection.prompt(sessionId, [{ type: 'text', text: 'malformed' }])
    await until(() => server.sent('turn/start').length === 3)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-3', 'inProgress') })
    server.notify('item/completed', {
      threadId: sessionId,
      turnId: 'turn-3',
      item: {
        type: 'agentMessage',
        id: 'm3',
        text: 'Done.\n<!--kettu-next:   -->',
      },
    })
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-3', 'completed') })
    expect((await t3).markerSuggestion).toEqual({ text: null, status: 'malformed' })

    // 4. Multi-message turn: trailing plan update after final message keeps extracted marker.
    const t4 = connection.prompt(sessionId, [{ type: 'text', text: 'multi-step' }])
    await until(() => server.sent('turn/start').length === 4)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-4', 'inProgress') })
    server.notify('item/agentMessage/delta', {
      threadId: sessionId,
      turnId: 'turn-4',
      itemId: 'm4a',
      delta: 'Checking file.\n',
    })
    server.notify('item/started', {
      threadId: sessionId,
      turnId: 'turn-4',
      item: {
        type: 'commandExecution',
        id: 'cmd-1',
        command: 'git status',
        cwd: '/project',
        status: 'inProgress',
        commandActions: [],
      },
    })
    await tick()
    expect(agentMarkdowns(base).at(-1)).toBe('Checking file.\n')
    server.notify('item/completed', {
      threadId: sessionId,
      turnId: 'turn-4',
      item: {
        type: 'commandExecution',
        id: 'cmd-1',
        command: 'git status',
        cwd: '/project',
        status: 'completed',
        commandActions: [],
      },
    })
    server.notify('item/completed', {
      threadId: sessionId,
      turnId: 'turn-4',
      item: {
        type: 'agentMessage',
        id: 'm4b',
        text: 'Updated the file.\n<!--kettu-next: Push the branch-->',
      },
    })
    server.notify('turn/plan/updated', {
      threadId: sessionId,
      turnId: 'turn-4',
      plan: [{ step: 'Fix issue', status: 'completed' }],
    })
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-4', 'completed') })
    expect((await t4).markerSuggestion).toEqual({ text: 'Push the branch', status: 'hit' })

    // 5. Cancelled turn discards partial marker and returns no markerSuggestion.
    const t5 = connection.prompt(sessionId, [{ type: 'text', text: 'cancel me' }])
    await until(() => server.sent('turn/start').length === 5)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-5', 'inProgress') })
    server.notify('item/agentMessage/delta', {
      threadId: sessionId,
      turnId: 'turn-5',
      itemId: 'm5',
      delta: 'Halfway done.\n<!--ke',
    })
    await tick()
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-5', 'interrupted') })
    const res5 = await t5
    expect(res5.stopReason).toBe('cancelled')
    expect(res5.markerSuggestion).toBeUndefined()

    // 6. Empty /compact turn omits markerSuggestion.
    server.on('thread/compact/start', () => ({}))
    const t6 = connection.prompt(sessionId, [{ type: 'text', text: '/compact' }])
    await until(() => server.sent('thread/compact/start').length === 1)
    server.notify('turn/started', { threadId: sessionId, turn: turn('turn-6', 'inProgress') })
    server.notify('turn/completed', { threadId: sessionId, turn: turn('turn-6', 'completed') })
    expect((await t6).markerSuggestion).toBeUndefined()

    expect(agentMarkdowns(base)).toEqual([
      'Plain answer.',
      'All finished.',
      'Done.',
      'Checking file.\n',
      'Updated the file.',
      'Halfway done.',
    ])
    connection.close()
  })

  it('strips markers on loadSession replay, subagent streams, sideQuestion, and forkAtMessage text fallback', async () => {
    const { server, connection } = await connect()
    server.on('thread/resume', ({ threadId }) =>
      threadResponse(String(threadId), { cwd: '/project' }),
    )
    server.on('thread/items/list', ({ threadId }) => ({
      data:
        threadId === 'replayed-1'
          ? [
              {
                turnId: 'turn-r1',
                item: {
                  type: 'userMessage',
                  id: 'u1',
                  content: [{ type: 'text', text: 'Question' }],
                },
              },
              {
                turnId: 'turn-r1',
                item: {
                  type: 'agentMessage',
                  id: 'a1',
                  text: 'Earlier answer.\n<!--kettu-next: Replayed marker-->',
                },
              },
              {
                turnId: 'turn-r2',
                item: {
                  type: 'agentMessage',
                  id: 'a2',
                  text: '```html\n<!--kettu-next: Inside code block-->\n```\n<!--kettu-next: Outside marker-->',
                },
              },
            ]
          : [],
      nextCursor: null,
    }))

    // 1. Replay strips outside markers while preserving code blocks.
    const replayTarget = threadTarget()
    replayTarget.state.replaying = true
    connection.register('replayed-1', replayTarget.target)
    await connection.loadSession('replayed-1', '/project')
    replayTarget.state.replaying = false
    expect(agentMarkdowns(replayTarget)).toEqual([
      'Earlier answer.',
      '```html\n<!--kettu-next: Inside code block-->\n```',
    ])

    // 2. forkAtMessage text fallback still resolves the turn using stripped markdown.
    await connection.forkSession(
      'replayed-1',
      '/project',
      {},
      {
        messageId: 'unknown-id',
        text: 'Earlier answer.',
        occurrence: 1,
      },
    )
    expect(server.sent('thread/fork')[0]).toMatchObject({
      threadId: 'replayed-1',
      lastTurnId: 'turn-r1',
    })

    // 3. Subagent stream strips markers cleanly without emitting suggestions.
    server.notify('thread/started', {
      thread: {
        id: 'child-1',
        cwd: '/project',
        source: { subAgent: { thread_spawn: { parent_thread_id: 'replayed-1' } } },
      },
    })
    const childTarget = threadTarget()
    connection.register('child-1', childTarget.target)
    server.notify('turn/started', { threadId: 'child-1', turn: turn('child-t1', 'inProgress') })
    server.notify('item/agentMessage/delta', {
      threadId: 'child-1',
      turnId: 'child-t1',
      itemId: 'cm-1',
      delta: 'Subagent done.\n<!--kettu-next: Never leak-->',
    })
    server.notify('item/completed', {
      threadId: 'child-1',
      turnId: 'child-t1',
      item: {
        type: 'agentMessage',
        id: 'cm-1',
        text: 'Subagent done.\n<!--kettu-next: Never leak-->',
      },
    })
    server.notify('turn/completed', { threadId: 'child-1', turn: turn('child-t1', 'completed') })
    await tick()
    expect(agentMarkdowns(childTarget)).toEqual(['Subagent done.'])

    // 4. sideQuestion strips trailing markers inherited from parent developerInstructions.
    const sideTexts: string[] = []
    const sidePromise = connection.sideQuestion(
      'replayed-1',
      {
        question: 'Where is foo?',
        history: [],
        options: { suggestMarkerPrompt: SUGGEST_MARKER_PROMPT },
      },
      { text: (t) => sideTexts.push(t), step: () => {} },
      new AbortController().signal,
    )
    await until(() => server.sent('turn/start').length === 1)
    const sideThreadId = String(server.sent('turn/start')[0]!.threadId)
    server.notify('turn/started', { threadId: sideThreadId, turn: turn('turn-1', 'inProgress') })
    for (const delta of ['It is in foo.ts.', '\n<!--ket', 'tu-next: Open foo.ts-->']) {
      server.notify('item/agentMessage/delta', {
        threadId: sideThreadId,
        turnId: 'turn-1',
        itemId: 'sm-1',
        delta,
      })
      await tick()
      for (const seen of sideTexts) {
        expect(seen).not.toContain('<!--')
        expect(seen).not.toContain('kettu-next')
      }
    }
    server.notify('item/completed', {
      threadId: sideThreadId,
      turnId: 'turn-1',
      item: {
        type: 'agentMessage',
        id: 'sm-1',
        text: 'It is in foo.ts.\n<!--kettu-next: Open foo.ts-->',
      },
    })
    server.notify('turn/completed', { threadId: sideThreadId, turn: turn('turn-1', 'completed') })
    const sideResult = await sidePromise
    expect(sideResult.text).toBe('It is in foo.ts.')
    connection.close()
  })
})

describe('Follow Codex local config inheritance and permission enforcement (#7378)', () => {
  it('omits permission overrides on thread/start and turn/start when following Codex config and reflects resolved mode', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', (params) =>
      threadResponse('thread-follow-full', {
        cwd: params.cwd as string,
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'dangerFullAccess' },
      }),
    )

    const opened = await connection.newSession('/project')
    const startParams = server.sent('thread/start')[0]
    expect(startParams).not.toHaveProperty('approvalPolicy')
    expect(startParams).not.toHaveProperty('approvalsReviewer')
    expect(startParams).not.toHaveProperty('sandbox')
    expect(opened.config.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')

    const t = threadTarget()
    connection.register('thread-follow-full', t.target)
    const turnDone = connection.prompt('thread-follow-full', [{ type: 'text', text: 'hello' }])
    await until(() => server.sent('turn/start').length === 1)
    const turnParams = server.sent('turn/start')[0]
    expect(turnParams).not.toHaveProperty('approvalPolicy')
    expect(turnParams).not.toHaveProperty('approvalsReviewer')
    expect(turnParams).not.toHaveProperty('sandboxPolicy')

    server.notify('turn/started', { threadId: 'thread-follow-full', turn: turn('turn-1') })
    server.notify('turn/completed', {
      threadId: 'thread-follow-full',
      turn: turn('turn-1', 'completed'),
    })
    await turnDone

    const status = await connection.prompt('thread-follow-full', [
      { type: 'text', text: '/status' },
    ])
    expect(status.stopReason).toBe('end_turn')
    const statusText = t
      .entries()
      .flatMap((entry) => (entry.kind === 'agent' ? [entry.markdown] : []))
      .join('\n')
    expect(statusText).toContain('**Approval:** never')
    expect(statusText).toContain('**Sandbox:** danger-full-access')
  })

  it('preserves local workspaceWrite flags when augmenting additionalDirectories while following Codex config', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', (params) =>
      threadResponse('thread-follow-net', {
        cwd: params.cwd as string,
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: {
          type: 'workspaceWrite',
          writableRoots: ['/project'],
          networkAccess: true,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: false,
        },
      }),
    )

    const opened = await connection.newSession('/project', {
      additionalDirectories: ['/extra-dir'],
    })
    expect(opened.config.find((o) => o.id === 'mode')?.value).toBe('workspace-write')
    const startParams = server.sent('thread/start')[0]
    expect(startParams).not.toHaveProperty('approvalPolicy')
    expect(startParams).not.toHaveProperty('approvalsReviewer')
    expect(startParams).not.toHaveProperty('sandbox')

    const t = threadTarget()
    connection.register('thread-follow-net', t.target)
    const turnDone = connection.prompt('thread-follow-net', [{ type: 'text', text: 'check' }])
    await until(() => server.sent('turn/start').length === 1)
    const turnParams = server.sent('turn/start')[0]
    expect(turnParams).not.toHaveProperty('approvalPolicy')
    expect(turnParams).not.toHaveProperty('approvalsReviewer')
    expect(turnParams?.sandboxPolicy).toEqual({
      type: 'workspaceWrite',
      writableRoots: ['/project', '/extra-dir'],
      networkAccess: true,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: false,
    })

    server.notify('turn/started', { threadId: 'thread-follow-net', turn: turn('turn-1') })
    server.notify('turn/completed', {
      threadId: 'thread-follow-net',
      turn: turn('turn-1', 'completed'),
    })
    await turnDone
  })

  it('keeps omitting overrides across resume/fork when following Codex config and sends explicit overrides after setConfigOption', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', (params) =>
      threadResponse('thread-follow', {
        cwd: params.cwd as string,
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false },
      }),
    )
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'dangerFullAccess' },
      }),
    )
    server.on('thread/fork', () =>
      threadResponse('thread-fork-follow', {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'dangerFullAccess' },
      }),
    )

    const opened = await connection.newSession('/project')
    expect(opened.config.find((o) => o.id === 'mode')?.value).toBe('read-only')

    // Warm resume keeps following local config and updates resolved mode.
    const resumed = await connection.resumeSession('thread-follow', '/project')
    expect(server.sent('thread/resume')[0]).not.toHaveProperty('approvalPolicy')
    expect(server.sent('thread/resume')[0]).not.toHaveProperty('approvalsReviewer')
    expect(server.sent('thread/resume')[0]).not.toHaveProperty('sandbox')
    expect(resumed.config.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')

    // Fork without explicit mode also omits overrides.
    const forked = await connection.forkSession('thread-follow', '/project')
    expect(server.sent('thread/fork')[0]).not.toHaveProperty('approvalPolicy')
    expect(server.sent('thread/fork')[0]).not.toHaveProperty('approvalsReviewer')
    expect(server.sent('thread/fork')[0]).not.toHaveProperty('sandbox')
    expect(forked.config.find((o) => o.id === 'mode')?.value).toBe('agent-full-access')

    // Switching mode mid-session disables follow-config and sends explicit overrides on turn/start.
    const updated = await connection.setConfigOption('thread-follow', 'mode', 'read-only')
    expect(updated.find((o) => o.id === 'mode')?.value).toBe('read-only')
    expect(server.sent('thread/settings/update').at(-1)).toMatchObject({
      threadId: 'thread-follow',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })

    const t = threadTarget()
    connection.register('thread-follow', t.target)
    const turnDone = connection.prompt('thread-follow', [{ type: 'text', text: 'after switch' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      threadId: 'thread-follow',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    server.notify('turn/started', { threadId: 'thread-follow', turn: turn('turn-1') })
    server.notify('turn/completed', {
      threadId: 'thread-follow',
      turn: turn('turn-1', 'completed'),
    })
    await turnDone
  })

  it('sends explicit overrides for explicit initialMode and enforces strict ceilings on start, resume, fork, and turn', async () => {
    const { server, connection } = await connect()
    // Simulate a permissive local config.toml (dangerFullAccess + never) whenever overrides are omitted.
    const sandboxFromParam = (
      param: unknown,
    ):
      | { type: 'readOnly'; networkAccess: boolean }
      | {
          type: 'workspaceWrite'
          writableRoots: string[]
          networkAccess: boolean
          excludeTmpdirEnvVar: boolean
          excludeSlashTmp: boolean
        }
      | { type: 'dangerFullAccess' } =>
      param === 'read-only'
        ? { type: 'readOnly', networkAccess: false }
        : param === 'workspace-write'
          ? {
              type: 'workspaceWrite',
              writableRoots: [],
              networkAccess: false,
              excludeTmpdirEnvVar: false,
              excludeSlashTmp: false,
            }
          : { type: 'dangerFullAccess' }
    server.on('thread/start', (params) => {
      const id = `thread-strict-${server.sent('thread/start').length}`
      return threadResponse(id, {
        cwd: params.cwd as string,
        approvalPolicy: (params.approvalPolicy as 'on-request' | 'never') ?? 'never',
        approvalsReviewer: (params.approvalsReviewer as 'user' | 'auto_review') ?? 'user',
        sandbox: sandboxFromParam(params.sandbox),
      })
    })
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        approvalPolicy: (params.approvalPolicy as 'on-request' | 'never') ?? 'never',
        approvalsReviewer: (params.approvalsReviewer as 'user' | 'auto_review') ?? 'user',
        sandbox: sandboxFromParam(params.sandbox),
      }),
    )
    server.on('thread/fork', (params) =>
      threadResponse('thread-strict-fork', {
        approvalPolicy: (params.approvalPolicy as 'on-request' | 'never') ?? 'never',
        approvalsReviewer: (params.approvalsReviewer as 'user' | 'auto_review') ?? 'user',
        sandbox: sandboxFromParam(params.sandbox),
      }),
    )

    // 1. Explicit Kettu start mode ('read-only') always overrides permissive local config.
    const explicitReadOnly = await connection.newSession('/project', { initialMode: 'read-only' })
    expect(server.sent('thread/start')[0]).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    })
    expect(explicitReadOnly.config.find((o) => o.id === 'mode')?.value).toBe('read-only')

    const t = threadTarget()
    connection.register(explicitReadOnly.sessionId, t.target)
    const turnDone = connection.prompt(explicitReadOnly.sessionId, [{ type: 'text', text: 'hi' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    server.notify('turn/started', { threadId: explicitReadOnly.sessionId, turn: turn('turn-1') })
    server.notify('turn/completed', {
      threadId: explicitReadOnly.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await turnDone

    // 2. Enforced workflow ceiling ('accept-edits') clamps attempted escalation (agent-full-access / fullAccess).
    const clampedTier = await connection.newSession('/project', {
      enforcePermissions: true,
      enforcedPermissionMode: 'accept-edits',
      initialMode: 'agent-full-access',
      fullAccess: true,
    })
    expect(server.sent('thread/start')[1]).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
    expect(clampedTier.config.find((o) => o.id === 'mode')?.value).toBe('workspace-write')

    // 3. Scope-gated enforcement (no enforcedPermissionMode) fails closed to read-only when omitted
    // and clamps explicit escalation to workspace-write.
    await connection.newSession('/project', {
      enforcePermissions: true,
      fullAccess: true,
    })
    expect(server.sent('thread/start')[2]).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    })
    await connection.newSession('/project', {
      enforcePermissions: true,
      initialMode: 'agent-full-access',
    })
    expect(server.sent('thread/start')[3]).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })

    // 4. Resume and fork under enforcePermissions also send explicit clamped overrides.
    await connection.resumeSession('thread-ext', '/project', {
      enforcePermissions: true,
      enforcedPermissionMode: 'ask',
      fullAccess: true,
    })
    expect(server.sent('thread/resume')[0]).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    })

    await connection.forkSession('thread-ext', '/project', {
      enforcePermissions: true,
      enforcedPermissionMode: 'accept-edits',
      fullAccess: true,
    })
    expect(server.sent('thread/fork')[0]).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
  })

  it('disables default_mode_request_user_input when disableDefaultModeRequestUserInput is set while keeping top-level sessions enabled (#8042)', async () => {
    const { server, connection } = await connect()

    // 1. Delegated child sessions explicitly turn off `default_mode_request_user_input` across
    //    start, resume, and fork while keeping `mcp_tool_list_changed` enabled.
    const child = await connection.newSession('/project', {
      disableDefaultModeRequestUserInput: true,
    })
    await connection.resumeSession('thread-child', '/project', {
      disableDefaultModeRequestUserInput: true,
    })
    await connection.forkSession(child.sessionId, '/project', {
      disableDefaultModeRequestUserInput: true,
    })
    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      expect(server.sent(method)[0]).toMatchObject({
        config: {
          features: {
            default_mode_request_user_input: false,
            mcp_tool_list_changed: true,
          },
        },
      })
    }

    // 2. Top-level interactive sessions (option omitted/false) keep `default_mode_request_user_input: true`.
    const topLevel = await connection.newSession('/project', {})
    await connection.resumeSession('thread-top', '/project', {})
    await connection.forkSession(topLevel.sessionId, '/project', {})
    for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
      expect(server.sent(method)[1]).toMatchObject({
        config: {
          features: {
            default_mode_request_user_input: true,
            mcp_tool_list_changed: true,
          },
        },
      })
    }
  })

  it('resolves defaultMode from config/read while ignoring untrusted project layers', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: {
        sandbox_mode: 'danger-full-access',
        approval_policy: 'never',
      },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            sandbox_mode: 'read-only',
            approval_policy: 'on-request',
            approvals_reviewer: 'user',
          },
        },
        {
          name: { type: 'project', dotCodexFolder: '/project/.codex' },
          config: {
            sandbox_mode: 'danger-full-access',
            approval_policy: 'never',
          },
        },
      ],
    }))
    await expect(connection.defaultMode('/project')).resolves.toBe('read-only')

    server.on('config/read', () => ({
      config: {
        sandbox_mode: 'danger-full-access',
        approval_policy: 'never',
      },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: {
            sandbox_mode: 'danger-full-access',
            approval_policy: 'never',
          },
        },
      ],
    }))
    await expect(connection.defaultMode('/project')).resolves.toBe('agent-full-access')

    for (const approval_policy of [undefined, 'on-request', 'untrusted', 'on-failure'] as const) {
      server.on('config/read', () => ({
        config: {
          sandbox_mode: 'danger-full-access',
          ...(approval_policy ? { approval_policy } : {}),
        },
        layers: [
          {
            name: { type: 'user', file: '/home/.codex/config.toml' },
            config: {
              sandbox_mode: 'danger-full-access',
              ...(approval_policy ? { approval_policy } : {}),
            },
          },
        ],
      }))
      await expect(connection.defaultMode('/project')).resolves.toBe('danger-full-access-ask')
    }
  })

  it('displays dangerFullAccess + on-request as danger-full-access-ask, omits first-turn overrides, and still asks the user for approval (#8544)', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', (params) =>
      threadResponse('thread-follow-full-ask', {
        cwd: params.cwd as string,
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: { type: 'dangerFullAccess' },
      }),
    )

    const opened = await connection.newSession('/project')
    const startParams = server.sent('thread/start')[0]
    expect(startParams).not.toHaveProperty('approvalPolicy')
    expect(startParams).not.toHaveProperty('approvalsReviewer')
    expect(startParams).not.toHaveProperty('sandbox')

    const modeOption = opened.config.find((o) => o.id === 'mode')
    expect(modeOption?.value).toBe('danger-full-access-ask')
    expect(modeOption?.choices?.map((c) => c.value)).toEqual([
      'read-only',
      'workspace-write',
      'agent',
      'danger-full-access-ask',
      'agent-full-access',
    ])
    const askChoice = modeOption?.choices?.find((c) => c.value === 'danger-full-access-ask')
    expect(askChoice?.name).toBe('Full access (on request)')
    expect(askChoice?.description).toBe('Any file or network; ask when approval is needed')

    const t = threadTarget(() => ({ optionId: 'allow_once' }))
    connection.register('thread-follow-full-ask', t.target)
    const turnDone = connection.prompt('thread-follow-full-ask', [{ type: 'text', text: 'check' }])
    await until(() => server.sent('turn/start').length === 1)
    const turnParams = server.sent('turn/start')[0]
    expect(turnParams).not.toHaveProperty('approvalPolicy')
    expect(turnParams).not.toHaveProperty('approvalsReviewer')
    expect(turnParams).not.toHaveProperty('sandboxPolicy')

    server.notify('turn/started', { threadId: 'thread-follow-full-ask', turn: turn('turn-1') })
    const cmdApproval = server.request('item/commandExecution/requestApproval', {
      threadId: 'thread-follow-full-ask',
      turnId: 'turn-1',
      itemId: 'cmd-1',
      command: 'rm -rf /tmp/demo',
      cwd: '/project',
    })
    expect(await cmdApproval.answer).toEqual({ decision: 'accept' })
    expect(t.requests).toHaveLength(1)

    server.notify('turn/completed', {
      threadId: 'thread-follow-full-ask',
      turn: turn('turn-1', 'completed'),
    })
    await turnDone

    const status = await connection.prompt('thread-follow-full-ask', [
      { type: 'text', text: '/status' },
    ])
    expect(status.stopReason).toBe('end_turn')
    const statusText = t
      .entries()
      .flatMap((entry) => (entry.kind === 'agent' ? [entry.markdown] : []))
      .join('\n')
    expect(statusText).toContain('**Approval:** on-request')
    expect(statusText).toContain('**Sandbox:** danger-full-access')

    // Switching explicitly to workspace-write disables Follow Codex, sends explicit overrides,
    // and removes the follow-only danger-full-access-ask menu entry.
    const switched = await connection.setConfigOption(
      'thread-follow-full-ask',
      'mode',
      'workspace-write',
    )
    const switchedMode = switched.find((o) => o.id === 'mode')
    expect(switchedMode?.value).toBe('workspace-write')
    expect(switchedMode?.choices?.map((c) => c.value)).toEqual([
      'read-only',
      'workspace-write',
      'agent',
      'agent-full-access',
    ])
    expect(server.sent('thread/settings/update').at(-1)).toMatchObject({
      threadId: 'thread-follow-full-ask',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'workspaceWrite' },
    })
  })

  it('syncs model changes via thread/settings/update, honors initialModel on thread/start, and preserves known model on warm resume (#7200)', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    expect(server.sent('thread/settings/update')).toHaveLength(0)

    // 1. Switching model immediately pushes thread/settings/update without breaking Follow Codex.
    const switched = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(switched.find((o) => o.id === 'model')?.value).toBe('gpt-5.6-luna')
    expect(server.sent('thread/settings/update')).toHaveLength(1)
    expect(server.sent('thread/settings/update')[0]).toMatchObject({
      threadId: opened.sessionId,
      model: 'gpt-5.6-luna',
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-5.6-luna' },
      },
    })
    expect(server.sent('thread/settings/update')[0]).not.toHaveProperty('approvalPolicy')
    expect(server.sent('thread/settings/update')[0]).not.toHaveProperty('sandboxPolicy')

    // 2. Setting the same model again is a no-op and sends no redundant update.
    await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(server.sent('thread/settings/update')).toHaveLength(1)

    // 3. Warm resume carries the switched model to thread/resume; cold resume omits model.
    await connection.resumeSession(opened.sessionId, '/project')
    expect(server.sent('thread/resume')[0]).toMatchObject({
      threadId: opened.sessionId,
      model: 'gpt-5.6-luna',
    })
    await connection.resumeSession('thread-cold-unseen', '/project')
    expect(server.sent('thread/resume')[1]).toMatchObject({
      threadId: 'thread-cold-unseen',
    })
    expect(server.sent('thread/resume')[1]).not.toHaveProperty('model')

    // 4. newSession honors explicit initialModel on thread/start.
    await connection.newSession('/project', { initialModel: 'gpt-5.6-luna' })
    expect(server.sent('thread/start').at(-1)).toMatchObject({
      cwd: '/project',
      model: 'gpt-5.6-luna',
    })

    // 5. After cancelling a turn mid-compaction and switching back to gpt-6.1-sol, both
    //    thread/settings/update and the next turn/start use the newly selected model.
    const firstTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })
    server.notify('item/started', {
      threadId: opened.sessionId,
      turnId: 'turn-1',
      item: { type: 'contextCompaction', id: 'cmp-1' },
    })
    await connection.cancel(opened.sessionId)
    expect(server.sent('turn/interrupt').at(-1)).toEqual({
      threadId: opened.sessionId,
      turnId: 'turn-1',
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'interrupted'),
    })
    expect((await firstTurn).stopReason).toBe('cancelled')

    await connection.setConfigOption(opened.sessionId, 'model', 'gpt-6.1-sol')
    expect(server.sent('thread/settings/update').at(-1)).toMatchObject({
      threadId: opened.sessionId,
      model: 'gpt-6.1-sol',
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-6.1-sol' },
      },
    })
    const secondTurn = connection.prompt(opened.sessionId, [{ type: 'text', text: 'continue' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).toMatchObject({
      threadId: opened.sessionId,
      model: 'gpt-6.1-sol',
      collaborationMode: {
        mode: 'default',
        settings: { model: 'gpt-6.1-sol' },
      },
    })
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await secondTurn
  })

  it('does not deadlock setConfigOption(model) when an approval request blocks thread/settings/update (#7200)', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    let releaseApproval!: (answer: PermissionAnswer) => void
    const target = threadTarget()
    target.target.requestPermission = () =>
      new Promise<PermissionAnswer>((resolve) => {
        releaseApproval = resolve
      })
    connection.register(opened.sessionId, target.target)

    let releaseUpdate!: () => void
    server.on(
      'thread/settings/update',
      () =>
        new Promise<Record<string, never>>((resolve) => {
          releaseUpdate = () => resolve({})
        }),
    )

    const approvalPromise = server.request('item/commandExecution/requestApproval', {
      threadId: opened.sessionId,
      turnId: 'turn-1',
      itemId: 'cmd-1',
      command: 'echo hi',
      cwd: '/project',
    })
    await until(() => typeof releaseApproval === 'function')

    const updated = await connection.setConfigOption(opened.sessionId, 'model', 'gpt-5.6-luna')
    expect(updated.find((o) => o.id === 'model')?.value).toBe('gpt-5.6-luna')
    await until(() => server.sent('thread/settings/update').length === 1)

    releaseUpdate()
    releaseApproval({ optionId: 'allow_once' })
    await approvalPromise
  })
})

describe('the workspace of a ChatGPT sign-in', () => {
  it('tells two workspaces of one email apart and one workspace on two computers alike', async () => {
    const folder = async (accountId: string | null, tokenEmail = 'me@example.com') => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-codex-workspace-'))
      const claims = Buffer.from(JSON.stringify({ email: tokenEmail })).toString('base64url')
      if (accountId) {
        await writeFile(
          path.join(dir, 'auth.json'),
          JSON.stringify({ tokens: { id_token: `h.${claims}.s`, account_id: accountId } }),
        )
      }
      return dir
    }
    const read = async (dir: string, email = 'me@example.com') => {
      try {
        const server = new FakeAppServer()
        server.on('initialize', () => ({ userAgent: 'kettu/0.180.0', codexHome: dir }))
        server.on('account/read', () => ({
          account: { type: 'chatgpt', email, planType: 'team' },
          requiresOpenaiAuth: true,
        }))
        const h = hooks()
        const connection = new CodexConnection(server.transport, h.value, {
          spec: SPEC,
          env: { HOME: '/home' },
          platform: 'darwin',
        })
        await connection.initialize('1.2.3')
        await until(() => h.accounts.length > 0)
        return h.accounts[0]!
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    const first = await read(await folder('workspace-one'))
    const again = await read(await folder('workspace-one'), 'Me@Example.com')
    const second = await read(await folder('workspace-two'))
    const colleague = await read(
      await folder('workspace-one', 'you@example.com'),
      'you@example.com',
    )
    expect(first.id).toMatch(/^[0-9a-f]{64}$/)
    expect(again.id).toBe(first.id)
    expect(new Set([first.id, second.id, colleague.id]).size).toBe(3)

    // Without a sign-in file, or with one of another account, only the email tells the account.
    expect((await read(await folder(null))).id).toBeUndefined()
    expect((await read(await folder('workspace-one', 'old@example.com'))).id).toBeUndefined()
  })
})

describe('leading <thinking> streaming with Codex marker stripping and turn abort (#10978)', () => {
  it('splits split-chunk leading <thinking> into thought while preserving trailing kettu-next markers and flushing on abort', async () => {
    const { server, connection } = await connect()
    server.on('thread/start', (params) =>
      threadResponse('thr-think', { cwd: params.cwd as string }),
    )
    let turnSeq = 0
    server.on('turn/start', () => ({ turn: turn(`t${++turnSeq}`, 'inProgress') }))
    await connection.newSession('/project')
    const t = threadTarget()
    connection.register('thr-think', t.target)

    // 1. Streaming leading <thinking> + visible reply + trailing suggestion marker.
    const turn1 = connection.prompt('thr-think', [{ type: 'text', text: 'check it' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: 'thr-think', turn: turn('t1', 'inProgress') })
    server.notify('item/started', {
      threadId: 'thr-think',
      turnId: 't1',
      item: { type: 'agentMessage', id: 'm1', text: '', phase: 'final_answer' },
    })
    for (const delta of [
      '<thin',
      'king>**Checking ',
      'repo**</thin',
      'king>\n\nAll good.',
      '\n<!--ket',
      'tu-next: Run tests-->',
    ]) {
      server.notify('item/agentMessage/delta', {
        threadId: 'thr-think',
        turnId: 't1',
        itemId: 'm1',
        delta,
      })
      await tick()
      const agents = t.entries().filter((e) => e.kind === 'agent')
      for (const a of agents) {
        expect(a.markdown).not.toContain('<thin')
        expect(a.markdown).not.toContain('</thin')
        expect(a.markdown).not.toContain('kettu-next')
      }
    }
    server.notify('item/completed', {
      threadId: 'thr-think',
      turnId: 't1',
      item: {
        type: 'agentMessage',
        id: 'm1',
        text: '<thinking>**Checking repo**</thinking>\n\nAll good.\n<!--kettu-next: Run tests-->',
        phase: 'final_answer',
      },
    })
    server.notify('turn/completed', { threadId: 'thr-think', turn: turn('t1', 'completed') })
    const res1 = await turn1
    expect(res1.markerSuggestion).toEqual({ text: 'Run tests', status: 'hit' })
    expect(
      t.entries().map((e) => ({
        kind: e.kind,
        markdown: 'markdown' in e ? e.markdown : null,
        streaming: 'streaming' in e ? e.streaming : null,
      })),
    ).toEqual([
      { kind: 'thought', markdown: '**Checking repo**', streaming: false },
      { kind: 'agent', markdown: 'All good.', streaming: false },
    ])

    // 2. Turn interrupted before item/completed flushes buffered leading <thinking> without losing content.
    const turn2 = connection.prompt('thr-think', [{ type: 'text', text: 'aborted turn' }])
    await until(() => server.sent('turn/start').length === 2)
    server.notify('turn/started', { threadId: 'thr-think', turn: turn('t2', 'inProgress') })
    server.notify('item/started', {
      threadId: 'thr-think',
      turnId: 't2',
      item: { type: 'agentMessage', id: 'm2', text: '', phase: 'commentary' },
    })
    server.notify('item/agentMessage/delta', {
      threadId: 'thr-think',
      turnId: 't2',
      itemId: 'm2',
      delta: '<thinking>Halfway through</thin',
    })
    await tick()
    server.notify('turn/completed', { threadId: 'thr-think', turn: turn('t2', 'interrupted') })
    await turn2
    const last = t.entries().at(-1)
    expect(last).toMatchObject({
      kind: 'thought',
      markdown: 'Halfway through</thin',
      streaming: false,
    })

    connection.close()
  })
})

describe('thread/resume kettu MCP injection across release-and-restore cycles (#11236)', () => {
  const kettuServer = (token: string) => ({
    type: 'http' as const,
    name: 'kettu',
    url: 'http://127.0.0.1:9/mcp',
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    autoAllow: ['report_step'],
    prompt: 'Call report_step when finished.',
  })

  it('recovers missing kettu MCP after release-and-restore by unsubscribing and retrying thread/resume', async () => {
    const server = new FakeAppServer()
    const h = hooks()
    const connection = new CodexConnection(
      server.transport,
      h.value,
      { spec: SPEC, env: { HOME: '/home' }, platform: 'darwin' },
      { kettuMcpCloseWaitMs: 10, kettuMcpStartupWaitMs: 50 },
    )
    await connection.initialize('1.2.3')

    // Initial workflow step session starts with kettu MCP mounted.
    const opened = await connection.newSession('/project', { mcpServers: [kettuServer('tok-1')] })
    const threadId = opened.sessionId

    // Release (e.g. out of view / memory critical): thread/unsubscribe runs and drops local thread state.
    server.on('thread/unsubscribe', (params) => {
      queueMicrotask(() => server.notify('thread/closed', { threadId: params.threadId }))
      return { status: 'unsubscribed' }
    })
    await connection.closeSession(threadId)

    // First thread/resume returns a thread missing kettu (only fastctx present); retry mounts kettu.
    let resumeAttempt = 0
    server.on('thread/resume', (params) => {
      resumeAttempt += 1
      server.mcpServers =
        resumeAttempt === 1
          ? [
              {
                name: 'fastctx',
                runtimeStatus: 'connected',
                tools: { search: {} },
                toolsError: null,
                authStatus: 'unsupported',
              },
            ]
          : [
              {
                name: 'fastctx',
                runtimeStatus: 'connected',
                tools: { search: {} },
                toolsError: null,
                authStatus: 'unsupported',
              },
              {
                name: 'kettu',
                runtimeStatus: 'connected',
                tools: { report_step: {} },
                toolsError: null,
                authStatus: 'bearerToken',
              },
            ]
      return threadResponse(params.threadId as string)
    })

    await connection.resumeSession(threadId, '/project', { mcpServers: [kettuServer('tok-2')] })

    expect(server.sent('thread/resume')).toHaveLength(2)
    for (const call of server.sent('thread/resume')) {
      expect(call).toMatchObject({
        threadId,
        config: {
          mcp_servers: {
            kettu: {
              url: 'http://127.0.0.1:9/mcp',
              http_headers: { Authorization: 'Bearer tok-2' },
              tools: { report_step: { approval_mode: 'approve' } },
            },
          },
        },
      })
    }
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId }, { threadId }])
    expect(h.logs.some((line) => line.includes('did not mount MCP server "kettu"'))).toBe(true)
    expect(h.logs.some((line) => line.includes('recovered MCP server "kettu"'))).toBe(true)
    connection.close()
  })

  it('logs startup status failures and persistent kettu MCP mount failure after retry', async () => {
    const server = new FakeAppServer()
    const h = hooks()
    const connection = new CodexConnection(
      server.transport,
      h.value,
      { spec: SPEC, env: { HOME: '/home' }, platform: 'darwin' },
      { kettuMcpCloseWaitMs: 10, kettuMcpStartupWaitMs: 50 },
    )
    await connection.initialize('1.2.3')

    server.on('thread/unsubscribe', () => ({ status: 'notLoaded' }))
    server.on('thread/resume', (params) => {
      const id = params.threadId as string
      server.notify('mcpServer/startupStatus/updated', {
        threadId: id,
        name: 'kettu',
        status: 'failed',
        error: 'HTTP 503 Service Unavailable',
      })
      server.mcpServers = [
        {
          name: 'kettu',
          runtimeStatus: 'failed',
          tools: {},
          toolsError: 'HTTP 503 Service Unavailable',
          authStatus: 'bearerToken',
        },
      ]
      return threadResponse(id)
    })

    await connection.loadSession('thread-wf-1', '/project', {
      mcpServers: [kettuServer('tok-fresh')],
    })

    expect(server.sent('thread/resume')).toHaveLength(2)
    expect(
      h.logs.some(
        (line) =>
          line.includes('Codex MCP server "kettu" failed on thread thread-wf-1') &&
          line.includes('HTTP 503 Service Unavailable'),
      ),
    ).toBe(true)
    expect(
      h.logs.some(
        (line) =>
          line.includes('still lacks healthy MCP server "kettu" after retry') &&
          line.includes('HTTP 503 Service Unavailable'),
      ),
    ).toBe(true)
    connection.close()
  })

  it('preserves cached config/read MCP layers across transient failures so kettu never collides on resume', async () => {
    const server = new FakeAppServer()
    const h = hooks()
    const connection = new CodexConnection(
      server.transport,
      h.value,
      { spec: SPEC, env: { HOME: '/home' }, platform: 'darwin' },
      { kettuMcpCloseWaitMs: 10, kettuMcpStartupWaitMs: 50 },
    )
    await connection.initialize('1.2.3')

    let configCalls = 0
    server.on('config/read', () => {
      configCalls += 1
      if (configCalls > 1) throw new FakeRpcError(-32603, 'temporary memory pressure')
      return {
        config: {
          mcp_servers: {
            kettu: { command: 'kettu-mcp-bridge.exe', args: ['kettu'] },
          },
        },
        layers: [
          {
            name: { type: 'user', file: '/home/.codex/config.toml' },
            config: {
              mcp_servers: {
                kettu: { command: 'kettu-mcp-bridge.exe', args: ['kettu'] },
              },
            },
          },
        ],
      }
    })
    server.mcpServers = [
      {
        name: 'kettu-kettu',
        runtimeStatus: 'connected',
        tools: { report_step: {} },
        toolsError: null,
        authStatus: 'bearerToken',
      },
    ]

    const opened = await connection.newSession('/project', { mcpServers: [kettuServer('tok-1')] })
    await connection.closeSession(opened.sessionId)
    await connection.resumeSession(opened.sessionId, '/project', {
      mcpServers: [kettuServer('tok-2')],
    })

    expect(server.sent('thread/resume')).toHaveLength(1)
    expect(server.sent('thread/resume')[0]).toMatchObject({
      config: {
        mcp_servers: {
          'kettu-kettu': {
            url: 'http://127.0.0.1:9/mcp',
            http_headers: { Authorization: 'Bearer tok-2' },
            tools: { report_step: { approval_mode: 'approve' } },
          },
          kettu: { command: 'kettu-mcp-bridge.exe', enabled: false },
        },
      },
    })
    expect(
      h.logs.some(
        (line) =>
          line.includes('Codex config/read failed for /project') &&
          line.includes('temporary memory pressure'),
      ),
    ).toBe(true)
    connection.close()
  })
})
