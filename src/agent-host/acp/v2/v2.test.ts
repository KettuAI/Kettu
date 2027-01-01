// End-to-end and unit tests for ACP v2 mapper, terminal tracker, v2 connection,
// and dual-stack v1/v2 negotiation.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { agent as v1Agent, methods as v1Methods } from '@agentclientprotocol/sdk/unstable'
import {
  agent as v2Agent,
  agentProtocolRouter,
  methods as v2Methods,
  RequestError as V2RequestError,
  type AgentApp as V2AgentApp,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import {
  applyPatches,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import { describe, expect, it, vi } from 'vitest'
import {
  AgentRequestError,
  ForkSubagentUnsupportedError,
  RewindPointMissingError,
  RewindUnsupportedError,
  SideQuestionUnsupported,
  type PermissionAnswer,
  type PermissionRequest,
  type SessionTarget,
} from '../../connection'
import { SUGGEST_QUESTION } from '../../next-message'
import { forkPrompt } from '../../side-chat'
import {
  newTurnScope,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
} from '../../session-updates'
import { inProcessTransport, type AcpHooks } from '../connection'
import { DualAcpConnection } from '../negotiate'
import { AcpV2Connection, v2ClientCapabilities, v2McpServers } from './connection'
import {
  mapV2AuthMethod,
  mapV2Commands,
  mapV2Config,
  mapV2Diff,
  mapV2PermissionRequest,
  mapV2SessionUpdate,
  toV2PermissionRequest,
} from './mapper'
import { patchMeta, TASK_OUTPUT_BYTES, V2TerminalTracker } from './terminals'

function makeTarget(options?: {
  onPermission?: (req: PermissionRequest, signal: AbortSignal) => Promise<PermissionAnswer>
}) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 'kettu-s1',
      agentId: 'fake-agent',
      projectPath: '/repo',
      acpSessionId: 's1',
      status: 'ready',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1,
      updatedAt: 1,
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
  let seq = 0
  let replaying = false
  const effects: MapperEffect[] = []
  const permissions: PermissionRequest[] = []

  const context = (): MapperContext => ({
    thread,
    replaying,
    cancelling: false,
    scope,
    now: 1000,
    nextId: () => `e:${++seq}`,
    sessionIdFor: (id) => `k:${id}`,
  })

  const target: SessionTarget = {
    context,
    apply(output: MapperOutput) {
      if (output.patches.length > 0) thread = applyPatches(thread, output.patches)
      effects.push(...output.effects)
    },
    async requestPermission(request, signal) {
      permissions.push(request)
      target.apply(request.output)
      if (options?.onPermission) return options.onPermission(request, signal)
      const allow = request.options.find((o) => o.kind === 'allow_once') ?? request.options[0]
      return allow ? { optionId: allow.id } : 'cancelled'
    },
    send: () => {},
    startMode: () => null,
  }

  return {
    target,
    context,
    effects,
    permissions,
    setReplaying: (value: boolean) => {
      replaying = value
    },
    thread: () => thread,
    entries: (): ThreadEntry[] => thread.order.map((id) => thread.byId[id]!),
  }
}

function makeHooks(extra: Partial<AcpHooks> = {}): {
  hooks: AcpHooks
  traffic: { direction: 'in' | 'out'; message: unknown }[]
  ignored: { sessionId: string | null; what: string }[]
  accounts: unknown[]
  authStates: string[]
  logs: { level: string; message: string; data?: Record<string, unknown> }[]
} {
  const traffic: { direction: 'in' | 'out'; message: unknown }[] = []
  const ignored: { sessionId: string | null; what: string }[] = []
  const accounts: unknown[] = []
  const authStates: string[] = []
  const logs: { level: string; message: string; data?: Record<string, unknown> }[] = []
  const hooks: AcpHooks = {
    traffic: (direction, message) => traffic.push({ direction, message }),
    account: (acc) => accounts.push(acc),
    authState: (state) => authStates.push(state),
    ignored: (sessionId, what) => ignored.push({ sessionId, what }),
    log: (level, message, data) => logs.push({ level, message, ...(data ? { data } : {}) }),
    name: 'Fake Agent',
    ...extra,
  }
  return { hooks, traffic, ignored, accounts, authStates, logs }
}

async function loadFakeV2Agent(): Promise<(opts?: Record<string, unknown>) => V2AgentApp> {
  const url = pathToFileURL(path.resolve('tools/fake-agent/v2.ts')).href
  const mod = (await import(/* @vite-ignore */ url)) as {
    createFakeV2Agent: (opts?: Record<string, unknown>) => V2AgentApp
  }
  return mod.createFakeV2Agent
}

describe('ACP v2 terminals and metadata patches', () => {
  it('patches metadata key-by-key, clears keys with null, and clears whole object with null', () => {
    expect(patchMeta({ a: 1, b: 2 }, undefined)).toEqual({ a: 1, b: 2 })
    expect(patchMeta({ a: 1, b: 2 }, { b: null, c: 3 })).toEqual({ a: 1, c: 3 })
    expect(patchMeta({ a: 1 }, null)).toBeNull()
  })

  it('decodes split UTF-8 chunks, strips ANSI escapes, replaces on snapshot, and bounds readTail to 8 KiB', () => {
    const tracker = new V2TerminalTracker()
    tracker.applyUpdate('s1', { terminalId: 't1', command: 'echo', cwd: '/repo' }, 100)
    const raw = Buffer.from('\u001b[32m你好世界\u001b[0m\r\n', 'utf8')
    // Split right in the middle of a 3-byte UTF-8 sequence.
    const r1 = tracker.applyChunk(
      's1',
      { terminalId: 't1', data: raw.subarray(0, 7).toString('base64') },
      101,
    )
    const r2 = tracker.applyChunk(
      's1',
      { terminalId: 't1', data: raw.subarray(7).toString('base64') },
      102,
    )
    expect(r1.appended + r2.appended).toBe('你好世界\n')

    // Authoritative snapshot replaces previous bytes completely.
    const snap = tracker.applyUpdate(
      's1',
      {
        terminalId: 't1',
        output: {
          data: Buffer.from('A'.repeat(TASK_OUTPUT_BYTES + 200), 'utf8').toString('base64'),
        },
      },
      103,
    )
    expect(snap.outputReplaced).toBe(true)
    const tail = tracker.readTail('s1', 't1')
    expect(tail?.truncated).toBe(true)
    expect(Buffer.byteLength(tail!.output, 'utf8')).toBe(TASK_OUTPUT_BYTES)
  })
})

describe('ACP v2 mapper', () => {
  it('supports whole-message upsert, chunk append, null clear, and omitted-content no-op', () => {
    const state = makeTarget()
    state.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'agent_message',
          messageId: 'm1',
          content: [{ type: 'text', text: 'Hello' }],
        },
        state.context(),
      ),
    )
    state.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: ' world' },
        },
        state.context(),
      ),
    )
    // Omitted content leaves text untouched.
    state.target.apply(
      mapV2SessionUpdate({ sessionUpdate: 'agent_message', messageId: 'm1' }, state.context()),
    )
    expect(state.entries()).toMatchObject([{ kind: 'agent', markdown: 'Hello world' }])

    // Explicit null clears content.
    state.target.apply(
      mapV2SessionUpdate(
        { sessionUpdate: 'agent_message', messageId: 'm1', content: null },
        state.context(),
      ),
    )
    expect(state.entries()).toMatchObject([{ kind: 'agent', markdown: '' }])
  })

  it('leaves out a reply sent whole again, but not one sent anew once cleared (#10861)', () => {
    const state = makeTarget()
    const apply = (update: Parameters<typeof mapV2SessionUpdate>[0]) =>
      state.target.apply(mapV2SessionUpdate(update, state.context()))
    const say = (text: string) =>
      apply({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'm1',
        content: { type: 'text', text },
      })
    say('Hello ')
    say('there, reader.')
    say('Hello there, reader.')
    expect(state.entries()).toMatchObject([{ kind: 'agent', markdown: 'Hello there, reader.' }])
    apply({ sessionUpdate: 'agent_message', messageId: 'm1', content: null })
    say('Hello there, reader.')
    expect(state.entries()).toMatchObject([{ kind: 'agent', markdown: 'Hello there, reader.' }])
  })

  it('handles tool_call_update three-state patches, tool_call_content_chunk, and structured diffs', () => {
    const state = makeTarget()
    state.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c1',
          title: 'Edit file',
          kind: 'edit',
          status: 'paused',
        },
        state.context(),
      ),
    )
    state.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'tool_call_content_chunk',
          toolCallId: 'c1',
          content: {
            type: 'diff',
            changes: [
              { operation: 'move', oldPath: '/repo/a.ts', path: '/repo/b.ts', fileType: 'text' },
            ],
            patch: { format: 'git_patch', text: 'diff --git /repo/a.ts /repo/b.ts\n' },
          },
        },
        state.context(),
      ),
    )
    state.target.apply(
      mapV2SessionUpdate(
        { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'cancelled', title: null },
        state.context(),
      ),
    )
    const entry = state.entries()[0]
    expect(entry?.kind).toBe('tool')
    if (entry?.kind === 'tool') {
      expect(entry.status).toBe('cancelled')
      expect(entry.locations).toEqual([{ path: '/repo/a.ts' }, { path: '/repo/b.ts' }])
      expect(entry.content[0]).toMatchObject({ type: 'markdown' })
      if (entry.content[0]?.type === 'markdown') {
        expect(entry.content[0].markdown).toContain('Moved `/repo/a.ts` -> `/repo/b.ts`')
        expect(entry.content[0].markdown).toContain('```diff')
      }
    }
    const patchless = mapV2Diff({
      changes: [{ operation: 'delete', path: '/repo/logo.png', fileType: 'binary' }],
    })
    expect(patchless).toEqual({
      type: 'markdown',
      markdown: '- Deleted `/repo/logo.png` (binary)',
    })
  })

  it('maps v2 config options, commands/skills, auth methods, plans, usage cost patch, and permissions', () => {
    const config = mapV2Config([
      {
        configId: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'sonnet',
        options: [
          {
            groupId: 'fast',
            name: 'Fast Models',
            options: [{ value: 'sonnet', name: 'Sonnet' }],
          },
        ],
      },
      {
        configId: 'turbo',
        name: 'Turbo',
        category: 'speed',
        type: 'boolean',
        currentValue: true,
      },
    ])
    expect(config).toEqual([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'sonnet',
        choices: [{ value: 'sonnet', name: 'Sonnet', group: 'Fast Models' }],
      },
      {
        id: 'turbo',
        name: 'Turbo',
        category: 'other',
        type: 'boolean',
        value: true,
      },
    ])

    const cmds = mapV2Commands([
      {
        type: 'command',
        name: 'test',
        description: 'Run tests',
        input: { type: 'text', hint: 'pattern' },
      },
      { type: 'skill', name: 'audit', description: 'Security audit' },
      { type: '_vendor_action' as `_${string}`, name: 'hidden', description: 'Ignored' },
    ])
    expect(cmds).toEqual([
      { name: 'test', description: 'Run tests', inputHint: 'pattern' },
      { name: 'audit', description: 'Security audit', kind: 'skill' },
    ])

    expect(
      mapV2AuthMethod({
        methodId: 'cli',
        type: 'terminal',
        name: 'Terminal login',
        args: ['--login'],
        env: [{ name: 'A', value: '1' }],
      }),
    ).toEqual({
      id: 'cli',
      name: 'Terminal login',
      type: 'terminal',
      args: ['--login'],
      env: { A: '1' },
    })

    const state = makeTarget()
    state.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'usage_update',
          used: 1000,
          size: 100000,
          cost: { amount: 0.5, currency: 'USD' },
        },
        state.context(),
      ),
    )
    // Omitted cost preserves prior cost; null clears it.
    state.target.apply(
      mapV2SessionUpdate(
        { sessionUpdate: 'usage_update', used: 2000, size: 100000 },
        state.context(),
      ),
    )
    expect(state.thread().session.usage?.cost).toEqual({ amount: 0.5, currency: 'USD' })
    // 空货币码会被忽略并沿用已有费用，显式 null 才会清空费用。
    state.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'usage_update',
          used: 2000,
          size: 100000,
          cost: { amount: 0.8, currency: '  ' },
        },
        state.context(),
      ),
    )
    expect(state.thread().session.usage?.cost).toEqual({ amount: 0.5, currency: 'USD' })
    state.target.apply(
      mapV2SessionUpdate(
        { sessionUpdate: 'usage_update', used: 2000, size: 100000, cost: null },
        state.context(),
      ),
    )
    expect(state.thread().session.usage?.cost).toBeNull()

    // Plans (items + markdown + removed).
    state.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'plan_update',
          plan: {
            type: 'items',
            planId: 'p1',
            entries: [{ content: 'Step 1', priority: 'high', status: 'cancelled' }],
          },
        },
        state.context(),
      ),
    )
    expect(state.entries().find((e) => e.id === 'p:p1')).toEqual({
      kind: 'plan',
      id: 'p:p1',
      items: [{ content: 'Step 1', priority: 'high', status: 'completed' }],
    })
    state.target.apply(
      mapV2SessionUpdate({ sessionUpdate: 'plan_removed', planId: 'p1' }, state.context()),
    )
    expect(state.entries().find((e) => e.id === 'p:p1')).toEqual({
      kind: 'plan',
      id: 'p:p1',
      items: [],
    })

    // Permission without subject creates a generic synthetic tool entry.
    const perm = mapV2PermissionRequest(
      {
        sessionId: 's1',
        title: 'Approve network request?',
        description: 'Connects to example.com',
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
      },
      state.context(),
    )
    expect(perm.reason).toBe('Connects to example.com')
    expect(perm.options).toEqual([{ id: 'yes', name: 'Allow', kind: 'allow_once' }])
    expect(perm.output.patches[0]).toMatchObject({ op: 'entry.add' })

    expect(toV2PermissionRequest(perm, { platform: 'win32', env: {} }).shell).toBe('powershell')
    expect(
      toV2PermissionRequest(perm, {
        platform: 'win32',
        env: { SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe' },
      }).shell,
    ).toBeUndefined()
    expect(toV2PermissionRequest(perm, { platform: 'darwin', env: {} }).shell).toBeUndefined()
  })

  it('filters v2 MCP servers by supported transport, uniqueness, and absolute stdio commands', () => {
    const servers = v2McpServers(
      [
        { type: 'stdio', name: 'fs', command: '/usr/bin/mcp-fs', args: ['--ro'], env: [] },
        { type: 'stdio', name: 'rel', command: 'relative-bin', args: [], env: [] },
        { type: 'stdio', name: 'fs', command: '/usr/bin/dup', args: [], env: [] },
        { type: 'sse', name: 'old', url: 'http://127.0.0.1/sse', headers: [] },
        { type: 'http', name: 'kettu', url: 'http://127.0.0.1/mcp', headers: [] },
      ],
      { stdio: true, http: true },
    )
    expect(servers).toEqual([
      { type: 'stdio', name: 'fs', command: '/usr/bin/mcp-fs', args: ['--ro'] },
      { type: 'http', name: 'kettu', url: 'http://127.0.0.1/mcp' },
    ])
  })

  it('normalizes Windows URL-style diff and location paths on win32 without altering POSIX paths', () => {
    const winState = makeTarget()
    winState.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-win-1',
          title: 'Edit file',
          kind: 'edit',
          status: 'completed',
          content: [
            {
              type: 'diff',
              changes: [
                {
                  operation: 'modify',
                  path: '/C:/Users/Administrator/.gemini/rules/AGENTS.md',
                },
              ],
            },
          ],
        },
        { ...winState.context(), platform: 'win32' },
      ),
    )
    const winDiffEntry = winState.entries().find((e) => e.id === 't:tc-win-1')
    expect(winDiffEntry).toMatchObject({
      locations: [{ path: 'C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md' }],
      content: [
        {
          type: 'markdown',
          markdown: '- Modified `C:\\Users\\Administrator\\.gemini\\rules\\AGENTS.md`',
        },
      ],
    })

    winState.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-win-2',
          title: 'Read file',
          kind: 'read',
          status: 'completed',
          locations: [{ path: '/c%3A/Users/Administrator/My%20Docs/notes.md', line: 7 }],
        },
        { ...winState.context(), platform: 'win32' },
      ),
    )
    expect(winState.entries().find((e) => e.id === 't:tc-win-2')).toMatchObject({
      locations: [{ path: 'C:\\Users\\Administrator\\My Docs\\notes.md', line: 7 }],
    })

    const posixState = makeTarget()
    posixState.target.apply(
      mapV2SessionUpdate(
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-posix-1',
          title: 'Edit file',
          kind: 'edit',
          status: 'completed',
          locations: [{ path: '/C:/literal/posix.md', line: 3 }],
        },
        { ...posixState.context(), platform: 'linux' },
      ),
    )
    expect(posixState.entries().find((e) => e.id === 't:tc-posix-1')).toMatchObject({
      locations: [{ path: '/C:/literal/posix.md', line: 3 }],
    })
  })
})

describe('ACP v2 connection end-to-end', () => {
  it('completes prompt lifecycle, streaming terminals, diffs, permissions, background cancel, and replay', async () => {
    const createFakeV2Agent = await loadFakeV2Agent()
    const { hooks, accounts, authStates, logs } = makeHooks()
    const conn = AcpV2Connection.connect(inProcessTransport(createFakeV2Agent()), hooks)

    const init = await conn.initialize('1.0.0')
    expect(init.protocolVersion).toBe(2)
    expect(init.capabilities).toMatchObject({
      loadSession: true,
      listSessions: true,
      listAllSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: true,
      logout: true,
      authStatus: true,
      mcpStdio: true,
      mcpHttp: true,
      mcpSse: false,
    })
    expect(init.authMethods).toHaveLength(2)

    await conn.readAuthStatus()
    expect(authStates).toEqual(['authenticated'])
    expect(accounts[0]).toMatchObject({ label: 'Fake v2 Pro' })

    const opened = await conn.newSession('/repo')
    const state = makeTarget()
    conn.register(opened.sessionId, state.target)
    // Commands returned in `session/new` were applied on register.
    expect(state.thread().session.commands.map((c) => c.name)).toEqual(['compact', 'review'])

    // 1. Standard prompt returns messageId via `sent` callback and settles on idle `state_update`.
    const sentIds: string[] = []
    const res1 = await conn.prompt(opened.sessionId, [{ type: 'text', text: 'hello' }], (id) =>
      sentIds.push(id),
    )
    expect(sentIds).toHaveLength(1)
    expect(res1.stopReason).toBe('end_turn')
    expect(res1.tokens).toMatchObject({ total: 150, input: 100, output: 50 })
    expect(state.entries().some((e) => e.kind === 'agent' && e.markdown === 'Echo v2: hello')).toBe(
      true,
    )

    // 2. Post-insertion error arrives as idle `stopReason: 'error'` and rejects `prompt()`.
    await expect(
      conn.prompt(opened.sessionId, [{ type: 'text', text: '[v2:error]' }]),
    ).rejects.toThrow('Simulated v2 post-insertion failure')

    // 3. Command permission subject.
    const resPerm = await conn.prompt(opened.sessionId, [
      { type: 'text', text: '[v2:permission-command]' },
    ])
    expect(resPerm.stopReason).toBe('end_turn')
    expect(state.permissions).toHaveLength(1)
    expect(
      state.entries().some((e) => e.kind === 'agent' && e.markdown === 'Permission outcome: allow'),
    ).toBe(true)

    // 4. Streaming agent-owned terminal with split UTF-8 bytes.
    await conn.prompt(opened.sessionId, [{ type: 'text', text: '[v2:terminal]' }])
    const termTool = state.entries().find((e) => e.kind === 'tool' && e.title === 'Run tests')
    expect(termTool?.kind).toBe('tool')
    if (termTool?.kind === 'tool') {
      const joined = termTool.content.map((c) => (c.type === 'markdown' ? c.markdown : '')).join('')
      expect(joined).toContain('hello 中')
    }

    // 5. Background work list + `taskOutput` + `stopTask` via `terminal/cancel`.
    await conn.prompt(opened.sessionId, [{ type: 'text', text: '[v2:background]' }])
    const tasksEffect = [...state.effects]
      .reverse()
      .find((e): e is Extract<MapperEffect, { kind: 'tasks' }> => e.kind === 'tasks')
    expect(tasksEffect?.tasks).toHaveLength(1)
    const bgTaskId = tasksEffect!.tasks[0]!.id
    expect(bgTaskId.startsWith('term:')).toBe(true)
    const out = await conn.taskOutput(opened.sessionId, bgTaskId)
    expect(out.output).toContain('listening on :3000')
    await conn.stopTask(opened.sessionId, bgTaskId)
    await vi.waitFor(() => {
      const latest = [...state.effects]
        .reverse()
        .find((e): e is Extract<MapperEffect, { kind: 'tasks' }> => e.kind === 'tasks')
      expect(latest?.tasks).toEqual([])
    })

    // 6. Set config option with `type: 'id'` and `type: 'boolean'`.
    const cfg1 = await conn.setConfigOption(opened.sessionId, 'mode', 'code')
    expect(cfg1.find((c) => c.id === 'mode')?.value).toBe('code')
    const cfg2 = await conn.setConfigOption(opened.sessionId, 'fast', true)
    expect(cfg2.find((c) => c.id === 'fast')?.value).toBe(true)

    // 7. List sessions across all directories (`cwd: null`).
    const listed = await conn.listSessions(null, null)
    expect(listed.sessions.some((s) => s.sessionId === opened.sessionId)).toBe(true)

    // 8. Replay via `loadSession` (`session/resume` + `replayFrom: { type: 'start' }` + `replay_complete`).
    const replayed = makeTarget()
    replayed.setReplaying(true)
    conn.register(opened.sessionId, replayed.target)
    await conn.loadSession(opened.sessionId, '/repo')
    replayed.setReplaying(false)
    expect(replayed.entries().some((e) => e.kind === 'user')).toBe(true)
    expect(
      replayed.entries().some((e) => e.kind === 'agent' && e.markdown === 'Echo v2: hello'),
    ).toBe(true)

    // 9. Cancellation while running.
    const slowTurn = conn.prompt(opened.sessionId, [{ type: 'text', text: '[v2:slow]' }])
    await new Promise((r) => setTimeout(r, 20))
    await conn.cancel(opened.sessionId)
    expect((await slowTurn).stopReason).toBe('cancelled')
    const cancelLog = logs.find((entry) => entry.message === 'acp v2 cancel timing')
    expect(cancelLog?.data).toMatchObject({
      sessionId: opened.sessionId,
      stopReason: 'cancelled',
      failed: false,
    })
    expect(typeof cancelLog?.data?.acpResponseMs).toBe('number')
    expect(typeof cancelLog?.data?.promptExitMs).toBe('number')
    expect(typeof cancelLog?.data?.postResponseMs).toBe('number')

    // 10. Hidden fork suggestion prompt returns a clean suggestion instead of echoing instructions.
    const forked = await conn.forkSession(opened.sessionId, '/repo', { hidden: 'side' })
    const collected = await conn.collect(
      forked.sessionId,
      forkPrompt({ question: SUGGEST_QUESTION, history: [] }),
    )
    expect(collected).toEqual(['Run the tests to verify the fix'])
    await conn.removeHidden(forked.sessionId, () => {})

    await conn.closeSession(opened.sessionId)
    conn.close()
  })

  it('emits agentTurn effects for agent-initiated foreground turns', async () => {
    let clientCtx: { notify: (method: string, params: unknown) => Promise<void> } | null = null
    const app = v2Agent({ name: 'proactive' })
      .onConnect((conn) => {
        clientCtx = conn.client as unknown as typeof clientCtx
      })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'proactive', version: '1.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-pro' }))
      .onRequest(v2Methods.agent.session.list, () => ({ sessions: [] }))
      .onRequest(v2Methods.agent.session.resume, () => ({}))
      .onRequest(v2Methods.agent.session.close, () => ({}))
      .onRequest(v2Methods.agent.session.prompt, () => ({ messageId: 'u1' }))

    const { hooks } = makeHooks()
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    const state = makeTarget()
    conn.register(sessionId, state.target)

    await clientCtx!.notify(v2Methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'state_update', state: 'running' },
    })
    await clientCtx!.notify(v2Methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_message',
        messageId: 'bg-reply',
        content: [{ type: 'text', text: 'Background job finished.' }],
      },
    })
    await clientCtx!.notify(v2Methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
    })

    await vi.waitFor(() => {
      const phases = state.effects
        .filter((e): e is Extract<MapperEffect, { kind: 'agentTurn' }> => e.kind === 'agentTurn')
        .map((e) => e.phase)
      expect(phases).toEqual(['started', 'ended'])
    })
    conn.close()
  })

  it('支持 Antigravity ACP v2 主会话原生分叉、多账号识别、全访问降级、app-data-dir 透传与 -32601 提示 (#4296)', async () => {
    const forkCalls: Record<string, unknown>[] = []
    let failFullAccessOnce = true
    let omitModeOnFork = false
    let throwMethodNotFound = false
    let nextFork = 0

    const modeOption = {
      configId: 'mode',
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
    }

    const app = v2Agent({ name: 'agy-v2' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '1.5.26' },
        capabilities: {
          session: {
            fork: {},
            systemPrompt: {},
          },
        },
        _meta: {
          'sh.kettu/session-flag': '--dangerously-skip-permissions',
          'sh.kettu/session-args': ['--app-data-dir'],
        },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({
        sessionId: 'agy-v2-main',
        configOptions: [modeOption],
      }))
      .onRequest(v2Methods.agent.session.list, () => ({ sessions: [] }))
      .onRequest(v2Methods.agent.session.resume, () => ({ configOptions: [modeOption] }))
      .onRequest(v2Methods.agent.session.close, () => ({}))
      .onRequest(v2Methods.agent.session.fork, (ctx) => {
        const params = ctx.params as Record<string, unknown>
        forkCalls.push(params)
        if (throwMethodNotFound) {
          throw new V2RequestError(-32601, 'Method not found')
        }
        const meta = params._meta as Record<string, unknown> | undefined
        if (failFullAccessOnce && meta?.['sh.kettu/session-flag'] === true) {
          failFullAccessOnce = false
          throw new V2RequestError(-32602, 'flag rejected')
        }
        return {
          sessionId: `agy-v2-fork-${++nextFork}`,
          configOptions: omitModeOnFork ? [] : [modeOption],
        }
      })

    const { hooks } = makeHooks({
      agentId: 'antigravity~work',
      name: 'Google Antigravity',
      agyCleaner: async () => {},
      agyAppDataDir: async (id) => (id === 'ide-session' ? 'antigravity' : 'antigravity-cli'),
    })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    const init = await conn.initialize('1.0.0')
    expect(init.capabilities.forkSession).toBe(true)
    expect(init.capabilities.forkAtMessage).toBe(false)
    expect(init.capabilities.rewind).toBeUndefined()
    expect(conn.offersFullAccess?.()).toBe(true)

    const main = await conn.newSession('/repo')

    // 1. 带 fullAccess 分叉被拒绝时自动降级重试普通 session/fork，并透传 systemPromptAppend。
    const degraded = await conn.forkSession(main.sessionId, '/repo', {
      fullAccess: true,
      systemPromptAppend: 'keep context',
    })
    expect(degraded.sessionId).toBe('agy-v2-fork-1')
    expect(forkCalls).toHaveLength(2)
    expect((forkCalls[0]!._meta as Record<string, unknown>)['sh.kettu/session-flag']).toBe(true)
    expect(forkCalls[1]!._meta).toBeUndefined()
    expect(forkCalls[1]!.systemPrompt).toEqual({
      mode: 'append',
      content: [{ type: 'text', text: 'keep context' }],
    })

    // 2. 上游 session/fork 省略 mode 时自动沿用源会话 mode 结构。
    omitModeOnFork = true
    const omittedMode = await conn.forkSession(main.sessionId, '/repo')
    expect(omittedMode.config.find((opt) => opt.category === 'mode')?.value).toBe('default')

    // 3. 非默认 IDE app_data_dir：隐藏 fork 被拒绝防污染 IDE，用户主会话 fork 透传 --app-data-dir。
    await expect(conn.forkSession('ide-session', '/repo', { hidden: 'side' })).rejects.toThrow(
      /default antigravity-cli store/,
    )
    const ideFork = await conn.forkSession('ide-session', '/repo')
    expect(ideFork.sessionId).toBe('agy-v2-fork-3')
    expect(forkCalls.at(-1)!._meta).toEqual({
      'sh.kettu/session-args': { '--app-data-dir': 'antigravity' },
    })

    // 4. 上游返回 -32601 时给出清晰的 1.5.23 版本升级提示。
    throwMethodNotFound = true
    await expect(conn.forkSession(main.sessionId, '/repo')).rejects.toThrow(/1\.5\.23/)
    conn.close()
  })

  it('在 ACP v2 initialize 显式声明 fork.atMessage 时自动启用原生 forkAtMessage (#4296)', async () => {
    let seenMeta: unknown = null
    const app = v2Agent({ name: 'agy-v2-at-msg' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '1.6.0' },
        capabilities: {
          session: {
            fork: { _meta: { atMessage: true } },
          },
        },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v2Methods.agent.session.fork, (ctx) => {
        seenMeta = ctx.params._meta
        return { sessionId: 's2' }
      })
      .onRequest(v2Methods.agent.session.list, () => ({ sessions: [] }))
      .onRequest(v2Methods.agent.session.resume, () => ({}))
      .onRequest(v2Methods.agent.session.close, () => ({}))

    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    const init = await conn.initialize('1.0.0')
    expect(init.capabilities.forkSession).toBe(true)
    expect(init.capabilities.forkAtMessage).toBe(true)
    expect(init.capabilities.rewind).toBe(true)

    await conn.forkSession(
      's1',
      '/repo',
      {},
      { messageId: 'm-1', text: 'first reply', occurrence: 1 },
    )
    expect(seenMeta).toMatchObject({
      jetbrains: { air: { fork: { version: 1, messageId: 'm-1', messageOccurrence: 1 } } },
    })

    // ACP v2 rewindSession resets first prompt, forks middle turns via forkPointMeta, and maps
    // missing anchors to RewindPointMissingError.
    expect(
      await conn.rewindSession!(
        's1',
        '/repo',
        { ref: null, text: 'first', occurrence: 1, isFirst: true, previousForkPoint: null },
        null,
      ),
    ).toEqual({ sessionId: '' })
    seenMeta = null
    expect(
      await conn.rewindSession!(
        's1',
        '/repo',
        {
          ref: null,
          text: 'second',
          occurrence: 1,
          isFirst: false,
          previousForkPoint: { messageId: 'm-1', text: 'first reply', occurrence: 1 },
        },
        null,
      ),
    ).toEqual({ sessionId: 's2' })
    expect(seenMeta).toMatchObject({
      jetbrains: { air: { fork: { version: 1, messageId: 'm-1', messageOccurrence: 1 } } },
    })
    await expect(
      conn.rewindSession!(
        's1',
        '/repo',
        { ref: null, text: 'second', occurrence: 1, isFirst: false, previousForkPoint: null },
        null,
      ),
    ).rejects.toBeInstanceOf(RewindPointMissingError)
    conn.close()
  })

  it('guards Antigravity v2 fork, hidden side-fork, rewind, and canForkRewind after subagent invocation (#6243)', async () => {
    const rawMsg =
      'Failed to fork session s-sub: forking is not supported for conversations that have invoked subagents'
    const storeChildren = new Map<string, Array<{ id: string; parentId: string }>>()
    const app = v2Agent({ name: 'agy-v2-subagent-fork' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', title: 'Google Antigravity', version: '1.5.28' },
        capabilities: {
          session: { resume: {}, close: {}, fork: {} },
        },
        authMethods: [],
      }))
      .onRequest(v2Methods.agent.session.fork, () => {
        throw new V2RequestError(-32603, rawMsg)
      })

    const conn = AcpV2Connection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
      agyAppDataDir: async () => 'antigravity-cli',
      agyStore: async (parentIds) =>
        parentIds.flatMap((parentId) =>
          (storeChildren.get(parentId) ?? []).map((child) => ({
            ...child,
            status: 'CASCADE_RUN_STATUS_IDLE',
            killed: false,
            agent: 'research',
            title: 'Child',
          })),
        ),
    })
    await conn.initialize('1.0.0')

    expect(await conn.canForkRewind!('s-clean', '/repo')).toBe(true)
    storeChildren.set('s-sub', [{ id: 'child-1', parentId: 's-sub' }])
    expect(await conn.canForkRewind!('s-sub', '/repo')).toBe(false)

    await expect(conn.forkSession('s-sub', '/repo', {})).rejects.toBeInstanceOf(
      ForkSubagentUnsupportedError,
    )
    await expect(conn.forkSession('s-sub', '/repo', { hidden: 'side' })).rejects.toBeInstanceOf(
      SideQuestionUnsupported,
    )
    const rewindErr = await conn.rewindSession!(
      's-sub',
      '/repo',
      {
        ref: null,
        text: 'second',
        occurrence: 1,
        isFirst: false,
        previousForkPoint: { messageId: 'm-1', text: 'first reply', occurrence: 1 },
      },
      null,
    ).catch((error: unknown) => error)
    expect(rewindErr).toBeInstanceOf(RewindUnsupportedError)
    expect((rewindErr as Error).message).not.toContain('Failed to fork session')
    conn.close()
  })

  it('在 ACP v2 隐藏侧聊（collectors）中自动放行只读工具、对写/命令/无 subject 返回 reject_once，未知会话仍返回 cancelled (#4725)', async () => {
    const logs: { level: string; message: string }[] = []
    const outcomes: Record<string, unknown> = {}
    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ]
    let clientRef: {
      request: (method: unknown, params: unknown) => Promise<unknown>
      notify: (method: unknown, params: unknown) => Promise<void>
    } | null = null

    const app = v2Agent({ name: 'agy-v2-side-perm' })
      .onConnect((conn) => {
        clientRef = conn.client as unknown as typeof clientRef
      })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '1.6.0' },
        capabilities: { session: { fork: {} } },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 'v2-main' }))
      .onRequest(v2Methods.agent.session.fork, () => ({ sessionId: 'v2-fork' }))
      .onRequest(v2Methods.agent.session.list, () => ({ sessions: [] }))
      .onRequest(v2Methods.agent.session.resume, () => ({}))
      .onRequest(v2Methods.agent.session.close, () => ({}))
      .onRequest(v2Methods.agent.session.prompt, (ctx) => {
        const sid = ctx.params.sessionId
        void (async () => {
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'running' },
          })
          outcomes.read = await ctx.client.request(v2Methods.client.session.requestPermission, {
            sessionId: sid,
            title: 'Read README.md',
            subject: {
              type: 'tool_call',
              toolCall: {
                toolCallId: 'v2-tc-read',
                kind: 'read',
                title: 'Read README.md',
                locations: [{ path: '/repo/README.md' }],
              },
            },
            options,
          })
          outcomes.fetch = await ctx.client.request(v2Methods.client.session.requestPermission, {
            sessionId: sid,
            title: 'Fetch docs',
            subject: {
              type: 'tool_call',
              toolCall: {
                toolCallId: 'v2-tc-fetch',
                kind: 'fetch',
                title: 'Fetch docs',
                rawInput: { url: 'https://docs.example.com/api' },
              },
            },
            options,
          })
          outcomes.edit = await ctx.client.request(v2Methods.client.session.requestPermission, {
            sessionId: sid,
            title: 'Edit file',
            subject: {
              type: 'tool_call',
              toolCall: {
                toolCallId: 'v2-tc-edit',
                kind: 'edit',
                title: 'Edit README.md',
                locations: [{ path: '/repo/README.md' }],
              },
            },
            options,
          })
          outcomes.sensitiveRead = await ctx.client.request(
            v2Methods.client.session.requestPermission,
            {
              sessionId: sid,
              title: 'Read private key',
              subject: {
                type: 'tool_call',
                toolCall: {
                  toolCallId: 'v2-tc-ssh',
                  kind: 'read',
                  title: 'Read id_rsa',
                  locations: [{ path: '/Users/dev/.ssh/id_rsa' }],
                },
              },
              options,
            },
          )
          outcomes.command = await ctx.client.request(v2Methods.client.session.requestPermission, {
            sessionId: sid,
            title: 'Run command',
            subject: {
              type: 'command',
              command: 'rm -rf tmp',
              cwd: '/repo',
            },
            options,
          })
          outcomes.noSubject = await ctx.client.request(
            v2Methods.client.session.requestPermission,
            {
              sessionId: sid,
              title: 'Approve opaque action',
              options,
            },
          )
          outcomes.unknown = await ctx.client.request(v2Methods.client.session.requestPermission, {
            sessionId: 'v2-unknown-session',
            title: 'Read file on unknown session',
            subject: {
              type: 'tool_call',
              toolCall: {
                toolCallId: 'v2-tc-unknown',
                kind: 'read',
                title: 'Read README.md',
                locations: [{ path: '/repo/README.md' }],
              },
            },
            options,
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message',
              messageId: 'm-side-1',
              content: [{ type: 'text', text: 'v2 侧聊自然作答成功。' }],
            },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
          })
        })()
        return { messageId: 'u-side-1' }
      })

    const { hooks } = makeHooks({
      agentId: 'antigravity',
      name: 'Google Antigravity',
      home: '/Users/dev',
      platform: 'darwin',
      agyCleaner: async () => {},
      log: (level, message) => logs.push({ level, message }),
    })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')
    const main = await conn.newSession('/repo')
    const forked = await conn.forkSession(main.sessionId, '/repo', { hidden: 'side' })

    const answer = await conn.collect(forked.sessionId, 'v2 侧聊问题')
    expect(answer).toEqual(['v2 侧聊自然作答成功。'])
    expect(outcomes.read).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(outcomes.fetch).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(outcomes.edit).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(outcomes.sensitiveRead).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(outcomes.command).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(outcomes.noSubject).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(outcomes.unknown).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(
      logs.filter((entry) => entry.level === 'warn' && entry.message.includes('unknown session')),
    ).toEqual([
      { level: 'warn', message: 'Permission request for unknown session v2-unknown-session' },
    ])

    // collect() 结束后晚到请求回退为 unknown session -> cancelled。
    const lateOutcome = await clientRef!.request(v2Methods.client.session.requestPermission, {
      sessionId: forked.sessionId,
      title: 'Late read',
      subject: {
        type: 'tool_call',
        toolCall: {
          toolCallId: 'v2-tc-late',
          kind: 'read',
          title: 'Read README.md',
          locations: [{ path: '/repo/README.md' }],
        },
      },
      options,
    })
    expect(lateOutcome).toEqual({ outcome: { outcome: 'cancelled' } })

    await conn.removeHidden(forked.sessionId, () => {})
    conn.close()
  })

  it('retries once in plain text after a denied hidden permission yields empty end_turn and downgrades binary resource blobs for agy (#5722, #5798)', async () => {
    const promptsSent: unknown[] = []
    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ]
    let turn = 0
    const app = v2Agent({ name: 'agy-v2-recover-and-pdf' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '1.6.0' },
        capabilities: {
          session: { fork: {}, prompt: { image: {}, audio: {}, embeddedContext: {} } },
        },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 'v2-main-r' }))
      .onRequest(v2Methods.agent.session.fork, () => ({ sessionId: 'v2-fork-r' }))
      .onRequest(v2Methods.agent.session.list, () => ({ sessions: [] }))
      .onRequest(v2Methods.agent.session.resume, () => ({}))
      .onRequest(v2Methods.agent.session.close, () => ({}))
      .onRequest(v2Methods.agent.session.prompt, (ctx) => {
        const sid = ctx.params.sessionId
        promptsSent.push(ctx.params.prompt)
        const current = ++turn
        void (async () => {
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'running' },
          })
          if (sid === 'v2-fork-r' && current === 1) {
            const outcome = await ctx.client.request(v2Methods.client.session.requestPermission, {
              sessionId: sid,
              title: 'Run shell command',
              subject: { type: 'command', command: 'gh issue view 5722', cwd: '/repo' },
              options,
            })
            expect(outcome).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
            return
          }
          if (sid === 'v2-fork-r' && current === 2) {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message',
                messageId: 'm-recover-1',
                content: [{ type: 'text', text: 'Plain-text v2 recovery answer.' }],
              },
            })
          }
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
          })
        })()
        return { messageId: `u-r-${current}` }
      })

    const { hooks } = makeHooks({
      agentId: 'antigravity',
      name: 'Google Antigravity',
      home: '/Users/dev',
      platform: 'darwin',
      agyCleaner: async () => {},
    })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    const init = await conn.initialize('1.0.0')
    expect(init.capabilities.prompt.embeddedMedia).toBeUndefined()
    const main = await conn.newSession('/repo')
    const forked = await conn.forkSession(main.sessionId, '/repo', { hidden: 'side' })

    const recovered = await conn.collectWithUsage(forked.sessionId, 'Check issue #5722')
    expect(recovered.texts).toEqual(['Plain-text v2 recovery answer.'])
    expect(promptsSent).toHaveLength(2)
    expect(JSON.stringify(promptsSent[1])).toContain('command')
    expect(JSON.stringify(promptsSent[1])).toContain('Do not call any tools on this turn.')

    await conn.prompt(main.sessionId, [
      {
        type: 'resource',
        resource: { uri: 'file:///tmp/spec.pdf', mimeType: 'application/pdf', blob: 'JVBERi0=' },
      },
      {
        type: 'resource',
        resource: { uri: 'file:///tmp/readme.md', mimeType: 'text/markdown', text: 'hello' },
      },
    ])
    expect(promptsSent[2]).toEqual([
      {
        type: 'resource_link',
        uri: 'file:///tmp/spec.pdf',
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        size: 5,
      },
      {
        type: 'resource',
        resource: { uri: 'file:///tmp/readme.md', mimeType: 'text/markdown', text: 'hello' },
      },
    ])

    await conn.removeHidden(forked.sessionId, () => {})
    conn.close()
  })

  it('keeps agy tool content when the last update has only raw output (#8460)', async () => {
    const updates = [
      { toolCallId: 'c1', title: 'Run mcp_figma_shot', status: 'in_progress' },
      { toolCallId: 'c1', status: 'completed', rawOutput: 'plain' },
      { toolCallId: 'c2', title: 'Run mcp_figma_shot', status: 'in_progress' },
      { toolCallId: 'c2', status: 'completed', content: null, rawOutput: 'plain' },
    ]
    const app = v2Agent({ name: 'agy-v2-content' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '1.6.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's' }))
      .onRequest(v2Methods.agent.session.close, () => ({}))
      .onRequest(v2Methods.agent.session.prompt, (ctx) => {
        void (async () => {
          const send = (update: unknown) =>
            ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's',
              update: update as never,
            })
          await send({ sessionUpdate: 'state_update', state: 'running' })
          for (const update of updates) {
            await send({ sessionUpdate: 'tool_call_update', ...update })
            if (update.status !== 'in_progress') continue
            await send({
              sessionUpdate: 'tool_call_content_chunk',
              toolCallId: update.toolCallId,
              content: { type: 'content', content: { type: 'text', text: 'rich' } },
            })
          }
          await send({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
        })()
        return { messageId: 'u1' }
      })
    const { hooks } = makeHooks({ agentId: 'antigravity', agyCleaner: async () => {} })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    const state = makeTarget()
    conn.register(sessionId, state.target)
    await conn.prompt(sessionId, [{ type: 'text', text: 'go' }])
    expect(state.entries().filter((entry) => entry.kind === 'tool')).toMatchObject([
      { status: 'completed', content: [{ type: 'markdown', markdown: 'rich' }] },
      { status: 'completed', content: [{ type: 'markdown', markdown: 'plain' }] },
    ])
    conn.close()
  })

  it('guards Antigravity v2 newSession, setConfigOption, and prompt against empty or placeholder models (#4960)', async () => {
    const setCalls: Array<{ sessionId: string; configId: string; value: unknown }> = []
    const promptCalls: string[] = []
    let nextId = 0
    let sessionConfigOptions: Array<{
      configId: string
      name: string
      category: 'model'
      type: 'select'
      currentValue: string
      options: Array<{ value: string; name: string }>
    }> = []

    const app = v2Agent({ name: 'agy-v2-model-guard' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '1.6.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => {
        nextId += 1
        return { sessionId: `v2-agy-${nextId}`, configOptions: [...sessionConfigOptions] }
      })
      .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
        const { sessionId, configId, value } = ctx.params
        setCalls.push({ sessionId, configId, value })
        sessionConfigOptions = sessionConfigOptions.map((option) =>
          option.configId === configId ? { ...option, currentValue: String(value) } : option,
        )
        return { configOptions: [...sessionConfigOptions] }
      })
      .onRequest(v2Methods.agent.session.prompt, (ctx) => {
        promptCalls.push(ctx.params.sessionId)
        void ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
        })
        return { messageId: 'u-1' }
      })

    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')

    // 1. newSession 返回空模型值时自动回落到首个有效可选模型。
    sessionConfigOptions = [
      {
        configId: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: '',
        options: [
          { value: 'MODEL_PLACEHOLDER_M999', name: 'Placeholder' },
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        ],
      },
    ]
    const opened = await conn.newSession('/repo')
    expect(setCalls).toEqual([
      { sessionId: opened.sessionId, configId: 'model', value: 'gemini-4-neon' },
    ])
    expect(opened.config.find((option) => option.id === 'model')?.value).toBe('gemini-4-neon')

    // 2. setConfigOption 拒绝空串与占位模型 ID。
    await expect(conn.setConfigOption(opened.sessionId, 'model', '')).rejects.toThrow()
    await expect(
      conn.setConfigOption(opened.sessionId, 'model', 'MODEL_PLACEHOLDER_M999'),
    ).rejects.toThrow()
    expect(setCalls).toHaveLength(1)

    // 3. 无有效模型可选时 prompt 前置报错且不发往底层 agy。
    sessionConfigOptions = [
      {
        configId: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'MODEL_UNSPECIFIED',
        options: [{ value: '', name: 'None' }],
      },
    ]
    const empty = await conn.newSession('/repo')
    await expect(conn.prompt(empty.sessionId, [{ type: 'text', text: 'hi' }])).rejects.toThrow(
      /plan model not specified/i,
    )
    expect(promptCalls).toEqual([])

    conn.close()
  })

  it('normalizes Windows URL-pathname and file URI cwd values in ACP v2 session/list (#4987)', async () => {
    const app = v2Agent({ name: 'agy-v2-win-list' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'antigravity', version: '2.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.list, () => ({
        sessions: [
          {
            sessionId: 'v2-win',
            title: 'Win URL pathname',
            cwd: '/d%3A/projects/my%20app/%E4%B8%AD%E6%96%87',
          },
          {
            sessionId: 'v2-uri',
            title: 'Win file URI',
            cwd: 'file:///D:/projects/app',
          },
          {
            sessionId: 'v2-posix',
            title: 'POSIX path',
            cwd: '/Users/dev/repo',
          },
        ],
      }))

    const { hooks: winHooks } = makeHooks({ platform: 'win32' })
    const winConn = AcpV2Connection.connect(inProcessTransport(app), winHooks)
    const { hooks: macHooks } = makeHooks({ platform: 'darwin' })
    const macConn = AcpV2Connection.connect(inProcessTransport(app), macHooks)
    try {
      await winConn.initialize('1.0.0')
      const winPage = await winConn.listSessions(null, null)
      expect(winPage.sessions.map((s) => ({ id: s.sessionId, cwd: s.cwd }))).toEqual([
        { id: 'v2-win', cwd: 'D:\\projects\\my app\\中文' },
        { id: 'v2-uri', cwd: 'D:\\projects\\app' },
        { id: 'v2-posix', cwd: '/Users/dev/repo' },
      ])

      await macConn.initialize('1.0.0')
      const macPage = await macConn.listSessions(null, null)
      expect(macPage.sessions.map((s) => ({ id: s.sessionId, cwd: s.cwd }))).toEqual([
        { id: 'v2-win', cwd: '/d%3A/projects/my%20app/%E4%B8%AD%E6%96%87' },
        { id: 'v2-uri', cwd: '/D:/projects/app' },
        { id: 'v2-posix', cwd: '/Users/dev/repo' },
      ])
    } finally {
      winConn.close()
      macConn.close()
    }
  })

  it('probes present AGY_APP_DATA_DIRS stores in ACP v2 session/list and routes --app-data-dir on load (#4986)', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-acp-v2-agy-'))
    const listRequests: Array<Record<string, unknown>> = []
    const resumeRequests: Array<{ sessionId: string; meta: unknown }> = []
    try {
      const deskDir = path.join(home, '.gemini', 'antigravity', 'conversations')
      await mkdir(deskDir, { recursive: true })
      await writeFile(path.join(deskDir, 'v2-desk-1.db'), 'trajectory')

      const app = v2Agent({ name: 'agy-v2-multi-store' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'Antigravity ACP Server', version: '1.5.27' },
          capabilities: { session: {} },
          _meta: { 'sh.kettu/session-args': ['--app-data-dir'] },
        }))
        .onRequest(v2Methods.agent.session.list, ({ params }) => {
          listRequests.push({ ...(params as Record<string, unknown>) })
          const store =
            (
              (params._meta as Record<string, unknown> | undefined)?.['sh.kettu/session-args'] as
                Record<string, string> | undefined
            )?.['--app-data-dir'] ?? 'antigravity-cli'
          if (store === 'antigravity') {
            return {
              sessions: [
                {
                  sessionId: 'v2-desk-1',
                  title: 'Desktop v2',
                  updatedAt: '2026-12-10T10:00:00.000Z',
                  cwd: '/repo',
                },
                {
                  sessionId: 'v2-desk-mem',
                  title: 'Desktop memory v2',
                  updatedAt: '2026-12-10T09:00:00.000Z',
                  cwd: '/repo',
                },
              ],
            }
          }
          return {
            sessions: [
              {
                sessionId: 'v2-cli-1',
                title: 'CLI v2',
                updatedAt: '2026-12-10T08:00:00.000Z',
                cwd: '/repo',
              },
            ],
          }
        })
        .onRequest(v2Methods.agent.session.resume, ({ params }) => {
          resumeRequests.push({ sessionId: params.sessionId, meta: params._meta })
          const store =
            (
              (params._meta as Record<string, unknown> | undefined)?.['sh.kettu/session-args'] as
                Record<string, string> | undefined
            )?.['--app-data-dir'] ?? 'antigravity-cli'
          if (params.sessionId !== 'v2-cli-1' && store !== 'antigravity') {
            throw new V2RequestError(-32002, 'Resource not found')
          }
          return {}
        })

      const { hooks } = makeHooks({
        agentId: 'antigravity',
        name: 'Google Antigravity',
        home,
      })
      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      try {
        await conn.initialize('1.0.0')
        const page = await conn.listSessions(null, null)

        expect(listRequests).toEqual([
          {},
          { _meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } } },
        ])
        expect(page.sessions.map((s) => s.sessionId)).toEqual([
          'v2-desk-1',
          'v2-desk-mem',
          'v2-cli-1',
        ])

        await conn.loadSession('v2-desk-1', '/repo')
        await conn.loadSession('v2-desk-mem', '/repo')
        await conn.loadSession('v2-cli-1', '/repo')

        expect(resumeRequests).toEqual([
          {
            sessionId: 'v2-desk-1',
            meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
          },
          {
            sessionId: 'v2-desk-mem',
            meta: { 'sh.kettu/session-args': { '--app-data-dir': 'antigravity' } },
          },
          { sessionId: 'v2-cli-1', meta: undefined },
        ])
      } finally {
        conn.close()
      }
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('aborts prompt before sending session/prompt when cancelled during ensureAgyModelBeforePrompt (#6477)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      let clientCtx: { notify: (method: string, params: unknown) => Promise<void> } | null = null
      let setConfigEntered!: () => void
      let setConfigGate!: () => void
      let waitingForSetConfig = new Promise<void>((resolve) => {
        setConfigEntered = resolve
      })
      let releaseSetConfig = new Promise<void>((resolve) => {
        setConfigGate = resolve
      })
      const resetSetConfigGate = (): void => {
        waitingForSetConfig = new Promise<void>((resolve) => {
          setConfigEntered = resolve
        })
        releaseSetConfig = new Promise<void>((resolve) => {
          setConfigGate = resolve
        })
      }

      let failNextSetConfig = false
      let currentModel = 'gemini-4-neon'
      const promptCalls: string[] = []
      let cancelNotifications = 0

      const modelConfig = (value: string) => [
        {
          configId: 'model',
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          currentValue: value,
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          ],
        },
      ]

      const app = v2Agent({ name: 'agy-v2-prep-cancel' })
        .onConnect((conn) => {
          clientCtx = conn.client as unknown as typeof clientCtx
        })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'Antigravity ACP Server', version: '1.6.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 'v2-agy-prep-1',
          configOptions: modelConfig(currentModel),
        }))
        .onRequest(v2Methods.agent.session.setConfigOption, async (ctx) => {
          setConfigEntered()
          await releaseSetConfig
          if (failNextSetConfig) {
            throw new V2RequestError(-32603, 'Temporary setConfigOption failure')
          }
          currentModel = String(ctx.params.value)
          return { configOptions: modelConfig(currentModel) }
        })
        .onRequest(v2Methods.agent.session.prompt, (ctx) => {
          promptCalls.push(ctx.params.sessionId)
          queueMicrotask(() => {
            void (async () => {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: { sessionUpdate: 'state_update', state: 'running' },
              })
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
              })
            })()
          })
          return { messageId: `u-prep-${promptCalls.length}` }
        })
        .onNotification(v2Methods.agent.session.cancel, () => {
          cancelNotifications += 1
        })

      const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      const state = makeTarget()
      try {
        await conn.initialize('1.0.0')
        const opened = await conn.newSession('/repo')
        conn.register(opened.sessionId, state.target)

        const invalidateModel = async (badValue: string): Promise<void> => {
          currentModel = badValue
          await clientCtx!.notify(v2Methods.client.session.update, {
            sessionId: opened.sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: modelConfig(badValue),
            },
          })
          await vi.waitFor(() => {
            expect(state.thread().session.config.find((o) => o.id === 'model')?.value).toBe(
              badValue,
            )
          })
        }

        // 1. Cancel while pre-prompt fallback setConfigOption is in flight.
        await invalidateModel('')
        const sentIds: string[] = []
        const cancelledPrompt = conn.prompt(
          opened.sessionId,
          [{ type: 'text', text: 'do not dispatch' }],
          (id) => sentIds.push(id),
        )
        await waitingForSetConfig
        await conn.cancel(opened.sessionId)
        expect(await cancelledPrompt).toEqual({
          stopReason: 'cancelled',
          tokens: null,
          models: [],
        })
        expect(sentIds).toEqual([])
        expect(promptCalls).toEqual([])
        expect(cancelNotifications).toBe(0)

        // Letting the in-flight fallback finish afterwards still must not dispatch session/prompt.
        setConfigGate()
        await vi.waitFor(() => {
          expect(state.thread().session.config.find((o) => o.id === 'model')?.value).toBe(
            'gemini-4-neon',
          )
        })
        expect(promptCalls).toEqual([])
        expect(cancelNotifications).toBe(0)

        // 2. Cancel before a failing fallback settles -> no unhandled rejection or false poisoning.
        resetSetConfigGate()
        failNextSetConfig = true
        await invalidateModel('MODEL_UNSPECIFIED')
        const cancelledBeforeError = conn.prompt(opened.sessionId, [
          { type: 'text', text: 'cancel before error' },
        ])
        await waitingForSetConfig
        await conn.cancel(opened.sessionId)
        expect((await cancelledBeforeError).stopReason).toBe('cancelled')
        setConfigGate()
        await new Promise((r) => setTimeout(r, 20))
        expect(promptCalls).toEqual([])
        expect(cancelNotifications).toBe(0)
        expect(conn.isAgySessionPoisoned(opened.sessionId)).toBe(false)

        // 3. Subsequent prompt recovers via fallback and runs cleanly.
        resetSetConfigGate()
        failNextSetConfig = false
        const followUp = conn.prompt(opened.sessionId, [{ type: 'text', text: 'run normally' }])
        await waitingForSetConfig
        setConfigGate()
        expect((await followUp).stopReason).toBe('end_turn')
        expect(promptCalls).toEqual([opened.sessionId])

        // 4. Connection close while preparing rejects with closed instead of hanging or poisoning.
        resetSetConfigGate()
        await invalidateModel('')
        const closedWhilePreparing = conn.prompt(opened.sessionId, [
          { type: 'text', text: 'closed during prep' },
        ])
        await waitingForSetConfig
        conn.close()
        const closedErr = await closedWhilePreparing.catch((err: unknown) => err)
        expect(closedErr).toBeInstanceOf(AgentRequestError)
        expect((closedErr as AgentRequestError).kind).toBe('closed')
        setConfigGate()
        await new Promise((r) => setTimeout(r, 20))
      } finally {
        conn.close()
      }
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('defers fast idle completions before session/prompt responds with or without running (#6477, #8315, #8343)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      let mode:
        | 'fast-no-running-ok'
        | 'fast-no-running-error'
        | 'fast-no-running-chunk-bare'
        | 'fast-no-running-tool-bare'
        | 'fast-no-running-chunk-end-turn'
        | 'fast-running-ok'
        | 'fast-running-error'
        | 'fast-running-bare'
        | 'fast-repeated-idle'
        | 'post-accept-ok'
        | 'post-accept-error'
        | 'stale-then-running'
        | 'cancel-with-running'
        | 'cancel-without-running' = 'fast-no-running-ok'
      let releaseRealTurn!: () => void
      let realTurnPromptAccepted!: () => void
      const realTurnReady = new Promise<void>((resolve) => {
        releaseRealTurn = resolve
      })
      const realTurnSeen = new Promise<void>((resolve) => {
        realTurnPromptAccepted = resolve
      })
      let cancelRequested!: () => void
      let cancelGate = new Promise<void>((resolve) => {
        cancelRequested = resolve
      })
      let chunkSeq = 0

      const app = v2Agent({ name: 'v2-fast-idle' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'fast-agent', version: '1.0.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-fast' }))
        .onNotification(v2Methods.agent.session.cancel, () => {
          cancelRequested()
        })
        .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
          const sid = ctx.params.sessionId
          if (mode === 'fast-no-running-ok') {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
                usage: { totalTokens: 42, inputTokens: 30, outputTokens: 12 },
              },
            })
            return { messageId: 'fast-no-running-ok-1' }
          }
          if (mode === 'fast-no-running-error') {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'error',
                error: { code: -32001, message: 'Immediate fast failure' },
              },
            })
            return { messageId: 'fast-no-running-err-1' }
          }
          if (mode === 'fast-no-running-chunk-bare') {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm-fast-chunk-bare',
                content: { type: 'text', text: 'Fast reply without running.' },
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'idle' },
            })
            return { messageId: 'fast-chunk-bare-1' }
          }
          if (mode === 'fast-no-running-tool-bare') {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'fg-tool-1',
                title: 'Read README.md',
                status: 'completed',
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'idle' },
            })
            return { messageId: 'fast-tool-bare-1' }
          }
          if (mode === 'fast-no-running-chunk-end-turn') {
            const seq = ++chunkSeq
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: `m-fast-seq-${seq}`,
                content: { type: 'text', text: `Chunked reply ${seq}.` },
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
              },
            })
            return { messageId: `fast-chunk-end-${seq}` }
          }
          if (mode === 'fast-running-ok') {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
                usage: { totalTokens: 51, inputTokens: 31, outputTokens: 20 },
              },
            })
            return { messageId: 'fast-running-ok-1' }
          }
          if (mode === 'fast-running-error') {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'error',
                error: { code: -32003, message: 'Fast running failure' },
              },
            })
            return { messageId: 'fast-running-err-1' }
          }
          if (mode === 'fast-running-bare') {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'idle' },
            })
            return { messageId: 'fast-bare-1' }
          }
          if (mode === 'fast-repeated-idle') {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running', background: [] },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'max_tokens',
                usage: { totalTokens: 77, inputTokens: 50, outputTokens: 27 },
                background: [],
              },
            })
            // A subsequent repeated background-only idle snapshot before RPC settles must not
            // overwrite the buffered completion's stopReason or usage.
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'idle', background: [] },
            })
            return { messageId: 'fast-repeated-1' }
          }
          if (mode === 'post-accept-ok') {
            setTimeout(() => {
              void ctx.client.notify(v2Methods.client.session.update, {
                sessionId: sid,
                update: {
                  sessionUpdate: 'state_update',
                  state: 'idle',
                  stopReason: 'end_turn',
                  usage: { totalTokens: 19, inputTokens: 10, outputTokens: 9 },
                },
              })
            }, 0)
            return { messageId: 'post-accept-ok-1' }
          }
          if (mode === 'post-accept-error') {
            setTimeout(() => {
              void ctx.client.notify(v2Methods.client.session.update, {
                sessionId: sid,
                update: {
                  sessionUpdate: 'state_update',
                  state: 'idle',
                  stopReason: 'error',
                  error: { code: -32002, message: 'Post-accept failure' },
                },
              })
            }, 0)
            return { messageId: 'post-accept-err-1' }
          }
          if (mode === 'cancel-with-running') {
            void cancelGate.then(async () => {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: sid,
                update: { sessionUpdate: 'state_update', state: 'running' },
              })
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: sid,
                update: {
                  sessionUpdate: 'state_update',
                  state: 'idle',
                  stopReason: 'cancelled',
                },
              })
            })
            return { messageId: 'cancel-run-1' }
          }
          if (mode === 'cancel-without-running') {
            void cancelGate.then(async () => {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: sid,
                update: {
                  sessionUpdate: 'state_update',
                  state: 'idle',
                  stopReason: 'cancelled',
                },
              })
            })
            return { messageId: 'cancel-fast-1' }
          }
          // Stale idle snapshot arrives first, followed by running before prompt returns.
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'idle', background: [] },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'running', background: [] },
          })
          void realTurnReady.then(async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'max_tokens',
                background: [],
              },
            })
          })
          return { messageId: 'stale-then-running-1' }
        })

      const { hooks } = makeHooks()
      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      const state = makeTarget()
      try {
        await conn.initialize('1.0.0')
        const { sessionId } = await conn.newSession('/repo')
        conn.register(sessionId, state.target)

        // 1. Fast idle end_turn before session/prompt response WITHOUT running (#6477, #8343).
        const sentNoRunOk: string[] = []
        const noRunOkResult = await conn.prompt(
          sessionId,
          [{ type: 'text', text: 'fast no-running ok' }],
          (id) => sentNoRunOk.push(id),
        )
        expect(sentNoRunOk).toEqual(['fast-no-running-ok-1'])
        expect(noRunOkResult.stopReason).toBe('end_turn')
        expect(noRunOkResult.tokens).toMatchObject({ total: 42, input: 30, output: 12 })

        // 2. Fast idle error before session/prompt response WITHOUT running (#6477, #8343).
        mode = 'fast-no-running-error'
        const sentNoRunErr: string[] = []
        const noRunErrResult = await conn
          .prompt(sessionId, [{ type: 'text', text: 'fast no-running error' }], (id) =>
            sentNoRunErr.push(id),
          )
          .catch((err: unknown) => err)
        expect(sentNoRunErr).toEqual(['fast-no-running-err-1'])
        expect(noRunErrResult).toBeInstanceOf(AgentRequestError)
        expect((noRunErrResult as AgentRequestError).message).toContain('Immediate fast failure')

        // 3. Immediate retry of the same fast idle error without running also rejects without hanging.
        const retryErrResult = await conn
          .prompt(sessionId, [{ type: 'text', text: 'fast no-running error retry' }])
          .catch((err: unknown) => err)
        expect(retryErrResult).toBeInstanceOf(AgentRequestError)
        expect((retryErrResult as AgentRequestError).message).toContain('Immediate fast failure')

        // 4. Fast message chunk + bare idle (no running, no stopReason) before session/prompt response.
        mode = 'fast-no-running-chunk-bare'
        const chunkBareResult = await conn.prompt(sessionId, [
          { type: 'text', text: 'fast chunk bare' },
        ])
        expect(chunkBareResult.stopReason).toBe('end_turn')

        // 5. Fast foreground tool_call_update + bare idle (no running, no stopReason).
        mode = 'fast-no-running-tool-bare'
        const toolBareResult = await conn.prompt(sessionId, [
          { type: 'text', text: 'fast tool bare' },
        ])
        expect(toolBareResult.stopReason).toBe('end_turn')

        // 6. Consecutive chunked turns with identical end_turn and no usage/running settle cleanly.
        mode = 'fast-no-running-chunk-end-turn'
        const chunkEnd1 = await conn.prompt(sessionId, [{ type: 'text', text: 'chunk end 1' }])
        const chunkEnd2 = await conn.prompt(sessionId, [{ type: 'text', text: 'chunk end 2' }])
        expect(chunkEnd1.stopReason).toBe('end_turn')
        expect(chunkEnd2.stopReason).toBe('end_turn')

        // 7. Fast running -> idle end_turn, error, and bare idle before session/prompt response.
        mode = 'fast-running-ok'
        const runningOk = await conn.prompt(sessionId, [{ type: 'text', text: 'fast running ok' }])
        expect(runningOk.stopReason).toBe('end_turn')
        expect(runningOk.tokens).toMatchObject({ total: 51, input: 31, output: 20 })

        mode = 'fast-running-error'
        const runningErr = await conn
          .prompt(sessionId, [{ type: 'text', text: 'fast running error' }])
          .catch((err: unknown) => err)
        expect(runningErr).toBeInstanceOf(AgentRequestError)
        expect((runningErr as AgentRequestError).message).toContain('Fast running failure')

        mode = 'fast-running-bare'
        const bareResult = await conn.prompt(sessionId, [{ type: 'text', text: 'fast bare' }])
        expect(bareResult.stopReason).toBe('end_turn')

        // 8. Repeated idle snapshot after deferred completion does not clobber stopReason/usage.
        mode = 'fast-repeated-idle'
        const repeatedResult = await conn.prompt(sessionId, [
          { type: 'text', text: 'fast repeated' },
        ])
        expect(repeatedResult.stopReason).toBe('max_tokens')
        expect(repeatedResult.tokens).toMatchObject({ total: 77, input: 50, output: 27 })

        // 9. Post-accept idle with explicit stopReason (without running) settles cleanly.
        mode = 'post-accept-ok'
        const postAcceptOk = await conn.prompt(sessionId, [{ type: 'text', text: 'post ok' }])
        expect(postAcceptOk.stopReason).toBe('end_turn')
        expect(postAcceptOk.tokens).toMatchObject({ total: 19, input: 10, output: 9 })

        // 10. Post-accept idle error (without running) rejects cleanly.
        mode = 'post-accept-error'
        const postAcceptErr = await conn
          .prompt(sessionId, [{ type: 'text', text: 'post err' }])
          .catch((err: unknown) => err)
        expect(postAcceptErr).toBeInstanceOf(AgentRequestError)
        expect((postAcceptErr as AgentRequestError).message).toContain('Post-accept failure')

        // 11. Consecutive cancellations settle even when the second cancel omits running.
        mode = 'cancel-with-running'
        const cancelledTurn1 = conn.prompt(sessionId, [{ type: 'text', text: 'cancel 1' }])
        await conn.cancel(sessionId)
        expect((await cancelledTurn1).stopReason).toBe('cancelled')

        cancelGate = new Promise<void>((resolve) => {
          cancelRequested = resolve
        })
        mode = 'cancel-without-running'
        const cancelledTurn2 = conn.prompt(sessionId, [{ type: 'text', text: 'cancel 2' }])
        await conn.cancel(sessionId)
        expect((await cancelledTurn2).stopReason).toBe('cancelled')

        // 12. Stale pre-running idle is cleared once running arrives before prompt responds.
        mode = 'stale-then-running'
        let settledEarly = false
        const runningTurn = conn
          .prompt(sessionId, [{ type: 'text', text: 'stale then running' }], () => {
            realTurnPromptAccepted()
          })
          .then((res) => {
            settledEarly = true
            return res
          })
        await realTurnSeen
        await new Promise((r) => setTimeout(r, 20))
        expect(settledEarly).toBe(false)
        releaseRealTurn()
        expect((await runningTurn).stopReason).toBe('max_tokens')

        const delivered = state
          .entries()
          .filter((e): e is Extract<typeof e, { kind: 'agent' }> => e.kind === 'agent')
          .map((e) => e.markdown)
        expect(delivered).toEqual([
          'Fast reply without running.',
          'Chunked reply 1.',
          'Chunked reply 2.',
        ])
      } finally {
        conn.close()
      }
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('ignores stale idle state_update snapshots during session/prompt round-trip and completes the real turn (#8315)', async () => {
    let clientCtx: {
      notify: (method: string, params: unknown) => Promise<void>
    } | null = null
    let scenario:
      | 'stale-background-idle'
      | 'stale-repeated-stop-reason'
      | 'previous-error-turn'
      | 'stale-repeated-error'
      | 'post-accept-stale-idle'
      | 'stale-unknown-to-idle'
      | 'stale-resumed-error'
      | 'joined-running' = 'stale-background-idle'

    let releaseRealRun!: () => void
    let promptAccepted!: () => void
    let realRunGate = new Promise<void>((resolve) => {
      releaseRealRun = resolve
    })
    let acceptedGate = new Promise<void>((resolve) => {
      promptAccepted = resolve
    })
    const resetGates = (): void => {
      realRunGate = new Promise<void>((resolve) => {
        releaseRealRun = resolve
      })
      acceptedGate = new Promise<void>((resolve) => {
        promptAccepted = resolve
      })
    }

    const app = v2Agent({ name: 'v2-stale-idle' })
      .onConnect((conn) => {
        clientCtx = conn.client
      })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'stale-idle-agent', version: '1.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-stale' }))
      .onRequest(v2Methods.agent.session.resume, async (ctx) => {
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'error',
            error: { code: -32005, message: 'Resumed prior error' },
            background: [{ type: 'terminal', terminalId: 'bg-term-1' }],
          },
        })
        return {}
      })
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        const sid = ctx.params.sessionId
        if (scenario === 'stale-background-idle') {
          // Stale background snapshot arrives while idle before session/prompt responds;
          // real running -> content -> idle arrives only AFTER session/prompt responds.
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'idle', background: [] },
          })
          void realRunGate.then(async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running', background: [] },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'bg-tool-1',
                title: 'Background watcher',
                status: 'in_progress',
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm-1',
                content: { type: 'text', text: 'Real reply after stale background idle.' },
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
                usage: { totalTokens: 64, inputTokens: 40, outputTokens: 24 },
                background: [{ type: 'tool_call', toolCallId: 'bg-tool-1' }],
              },
            })
          })
          return { messageId: 'u-stale-bg' }
        }
        if (scenario === 'stale-repeated-stop-reason') {
          // A listed background tool call finishes while idle and triggers a repeated idle
          // snapshot carrying Turn 1's stopReason/usage (with null optional fields & updated background).
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'bg-tool-1',
              status: 'completed',
            },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'end_turn',
              usage: { inputTokens: 40, outputTokens: 24, totalTokens: 64, thoughtTokens: null },
              background: [],
            },
          })
          void realRunGate.then(async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running', background: [] },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm-2',
                content: { type: 'text', text: 'Reply after repeated stopReason snapshot.' },
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'max_tokens',
                usage: { totalTokens: 33, inputTokens: 20, outputTokens: 13 },
                background: [],
              },
            })
          })
          return { messageId: 'u-stale-stop' }
        }
        if (scenario === 'previous-error-turn') {
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'running', background: [] },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'error',
              error: { code: -32001, message: 'Previous turn error' },
              background: [],
            },
          })
          return { messageId: 'u-prev-err' }
        }
        if (scenario === 'stale-repeated-error') {
          // Repeated idle snapshot carrying the previous turn's error must not fail the new turn.
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'error',
              error: { code: -32001, message: 'Previous turn error' },
              background: [],
            },
          })
          void realRunGate.then(async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running', background: [] },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm-3',
                content: { type: 'text', text: 'Recovered reply.' },
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
                usage: { totalTokens: 18, inputTokens: 10, outputTokens: 8 },
                background: [],
              },
            })
          })
          return { messageId: 'u-stale-err' }
        }
        if (scenario === 'post-accept-stale-idle') {
          // Both bare background idle snapshots and repeated pre-prompt completion snapshots
          // arriving after session/prompt responds but before running starts must be ignored.
          void realRunGate.then(async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'idle', background: [] },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
                usage: { totalTokens: 18, inputTokens: 10, outputTokens: 8 },
                background: [],
              },
            })
            await new Promise((r) => setTimeout(r, 15))
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running', background: [] },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm-4',
                content: { type: 'text', text: 'Reply after post-accept background idle.' },
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
                usage: { totalTokens: 21, inputTokens: 12, outputTokens: 9 },
                background: [],
              },
            })
          })
          return { messageId: 'u-post-bg' }
        }
        if (scenario === 'stale-unknown-to-idle') {
          // Recovering from unknown -> idle (bare or repeating the prior completion) before
          // running starts is not a prompt completion.
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'idle' },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'end_turn',
              usage: { totalTokens: 21, inputTokens: 12, outputTokens: 9 },
            },
          })
          void realRunGate.then(async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm-5',
                content: { type: 'text', text: 'Reply after unknown-to-idle snapshot.' },
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })
          return { messageId: 'u-unknown-idle' }
        }
        if (scenario === 'stale-resumed-error') {
          // Repeated idle snapshot matching the current-state snapshot sent during session/resume.
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'error',
              error: { code: -32005, message: 'Resumed prior error' },
              background: [],
            },
          })
          void realRunGate.then(async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running', background: [] },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'm-6',
                content: { type: 'text', text: 'Reply after resumed error snapshot.' },
              },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
                background: [],
              },
            })
          })
          return { messageId: 'u-resumed-err' }
        }
        // Joined already-running turn finishes before session/prompt responds.
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'end_turn',
            usage: { totalTokens: 25, inputTokens: 15, outputTokens: 10 },
          },
        })
        return { messageId: 'u-joined' }
      })

    const { hooks } = makeHooks()
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    const state = makeTarget()
    try {
      await conn.initialize('1.0.0')
      const { sessionId } = await conn.newSession('/repo')
      conn.register(sessionId, state.target)

      // 1. Stale background idle snapshot during RPC round-trip must not finish turn empty.
      let settledEarly = false
      const turn1 = conn
        .prompt(sessionId, [{ type: 'text', text: 'turn 1' }], () => promptAccepted())
        .then((res) => {
          settledEarly = true
          return res
        })
      await acceptedGate
      await new Promise((r) => setTimeout(r, 20))
      expect(settledEarly).toBe(false)
      expect(state.effects.some((e) => e.kind === 'backgroundRunning')).toBe(true)
      releaseRealRun()
      const res1 = await turn1
      expect(res1.stopReason).toBe('end_turn')
      expect(res1.tokens).toMatchObject({ total: 64, input: 40, output: 24 })
      expect(state.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])

      // 2. Stale repeated idle carrying prior stopReason/usage (and background tool completion).
      scenario = 'stale-repeated-stop-reason'
      resetGates()
      settledEarly = false
      const turn2 = conn
        .prompt(sessionId, [{ type: 'text', text: 'turn 2' }], () => promptAccepted())
        .then((res) => {
          settledEarly = true
          return res
        })
      await acceptedGate
      await new Promise((r) => setTimeout(r, 20))
      expect(settledEarly).toBe(false)
      releaseRealRun()
      const res2 = await turn2
      expect(res2.stopReason).toBe('max_tokens')
      expect(res2.tokens).toMatchObject({ total: 33, input: 20, output: 13 })
      expect(state.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])

      // 3. Stale repeated idle carrying the previous failed turn's error during RPC round-trip.
      scenario = 'previous-error-turn'
      const prevErr = await conn
        .prompt(sessionId, [{ type: 'text', text: 'failing turn' }])
        .catch((err: unknown) => err)
      expect(prevErr).toBeInstanceOf(AgentRequestError)
      expect((prevErr as AgentRequestError).message).toContain('Previous turn error')

      scenario = 'stale-repeated-error'
      resetGates()
      settledEarly = false
      const turn3 = conn
        .prompt(sessionId, [{ type: 'text', text: 'turn 3' }], () => promptAccepted())
        .then((res) => {
          settledEarly = true
          return res
        })
      await acceptedGate
      await new Promise((r) => setTimeout(r, 20))
      expect(settledEarly).toBe(false)
      releaseRealRun()
      const res3 = await turn3
      expect(res3.stopReason).toBe('end_turn')
      expect(res3.tokens).toMatchObject({ total: 18, input: 10, output: 8 })
      expect(state.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])

      // 4. Bare and repeated idle snapshots after prompt acceptance but before running starts.
      scenario = 'post-accept-stale-idle'
      resetGates()
      const turn4 = conn.prompt(sessionId, [{ type: 'text', text: 'turn 4' }], () =>
        promptAccepted(),
      )
      await acceptedGate
      releaseRealRun()
      const res4 = await turn4
      expect(res4.stopReason).toBe('end_turn')
      expect(res4.tokens).toMatchObject({ total: 21, input: 12, output: 9 })
      expect(state.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])

      // 5. Unknown -> idle snapshots during RPC round-trip must not finish turn empty.
      await clientCtx!.notify(v2Methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'state_update', state: 'unknown' },
      })
      await new Promise((r) => setTimeout(r, 10))
      scenario = 'stale-unknown-to-idle'
      resetGates()
      settledEarly = false
      const turn5 = conn
        .prompt(sessionId, [{ type: 'text', text: 'turn 5' }], () => promptAccepted())
        .then((res) => {
          settledEarly = true
          return res
        })
      await acceptedGate
      await new Promise((r) => setTimeout(r, 20))
      expect(settledEarly).toBe(false)
      releaseRealRun()
      const res5 = await turn5
      expect(res5.stopReason).toBe('end_turn')
      expect(state.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])

      // 6. Resumed session's repeated pre-prompt idle error snapshot must not fail the first turn.
      const resumedState = makeTarget()
      conn.register('s-resumed-stale', resumedState.target)
      await conn.resumeSession('s-resumed-stale', '/repo')
      scenario = 'stale-resumed-error'
      resetGates()
      settledEarly = false
      const turn6 = conn
        .prompt('s-resumed-stale', [{ type: 'text', text: 'turn after resume' }], () =>
          promptAccepted(),
        )
        .then((res) => {
          settledEarly = true
          return res
        })
      await acceptedGate
      await new Promise((r) => setTimeout(r, 20))
      expect(settledEarly).toBe(false)
      releaseRealRun()
      const res6 = await turn6
      expect(res6.stopReason).toBe('end_turn')
      expect(
        resumedState
          .entries()
          .filter((e): e is Extract<typeof e, { kind: 'agent' }> => e.kind === 'agent')
          .map((e) => e.markdown),
      ).toEqual(['Reply after resumed error snapshot.'])

      // Verify all five real agent replies on the primary session were delivered in order.
      const agentTexts = state
        .entries()
        .filter((e): e is Extract<typeof e, { kind: 'agent' }> => e.kind === 'agent')
        .map((e) => e.markdown)
      expect(agentTexts).toEqual([
        'Real reply after stale background idle.',
        'Reply after repeated stopReason snapshot.',
        'Recovered reply.',
        'Reply after post-accept background idle.',
        'Reply after unknown-to-idle snapshot.',
      ])

      // 7. Joining an already-running turn that becomes idle before session/prompt responds.
      await clientCtx!.notify(v2Methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: 'state_update', state: 'running' },
      })
      await vi.waitFor(() => {
        expect(state.effects.filter((e) => e.kind === 'agentTurn').map((e) => e.phase)).toEqual([
          'started',
        ])
      })
      scenario = 'joined-running'
      const res7 = await conn.prompt(sessionId, [{ type: 'text', text: 'join turn' }])
      expect(res7.stopReason).toBe('end_turn')
      expect(res7.tokens).toMatchObject({ total: 25, input: 15, output: 10 })
      expect(state.effects.filter((e) => e.kind === 'agentTurn').map((e) => e.phase)).toEqual([
        'started',
        'joined',
      ])
    } finally {
      conn.close()
    }
  })

  describe('ending a turn on an idle state_update (#8451, #8452)', () => {
    type Update = Record<string, unknown> & { sessionUpdate: string }
    const RUNNING: Update = { sessionUpdate: 'state_update', state: 'running' }
    const DONE: Update = { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' }
    const failed = (message: string): Update => ({
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason: 'error',
      error: { code: -32000, message },
    })
    const tool = (toolCallId: string, status: string): Update => ({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      title: toolCallId,
      status,
    })
    const chunk = (messageId: string): Update => ({
      sessionUpdate: 'agent_message_chunk',
      messageId,
      content: { type: 'text', text: messageId },
    })

    /** Drives a scripted peer: what it sends before `session/prompt` answers, and how it answers. */
    async function withPeer(
      run: (peer: {
        send(...updates: Update[]): Promise<void>
        prompt(before: Update[], reject?: string): Promise<{ outcome: string | null }>
        /** Lets in-flight messages arrive without letting any quiet time pass. */
        flush(): Promise<void>
        load(replay: Update[]): Promise<void>
      }) => Promise<void>,
    ): Promise<void> {
      let client!: { notify(method: string, params: unknown): Promise<void> }
      let script: { before: Update[]; reject?: string } = { before: [] }
      let replay: Update[] = []
      let count = 0
      const send = async (...updates: Update[]): Promise<void> => {
        for (const update of updates) {
          await client.notify(v2Methods.client.session.update, { sessionId: 's-idle', update })
        }
      }
      const app = v2Agent({ name: 'v2-idle' })
        .onConnect((conn) => {
          client = conn.client as unknown as typeof client
        })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'idle-agent', version: '1.0.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-idle' }))
        .onRequest(v2Methods.agent.session.resume, async () => {
          await send(...replay, { sessionUpdate: 'replay_complete' })
          return {}
        })
        .onRequest(v2Methods.agent.session.prompt, async () => {
          await send(...script.before)
          if (script.reject) throw new V2RequestError(-32000, script.reject)
          return { messageId: `u-${++count}` }
        })
      const flush = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve))
      }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const conn = AcpV2Connection.connect(inProcessTransport(app), makeHooks().hooks)
      try {
        await conn.initialize('1.0.0')
        const { sessionId } = await conn.newSession('/repo')
        conn.register(sessionId, makeTarget().target)
        await run({
          send: async (...updates) => {
            await send(...updates)
            await flush()
          },
          prompt: async (before, reject) => {
            script = { before, ...(reject ? { reject } : {}) }
            const turn: { outcome: string | null } = { outcome: null }
            void conn.prompt(sessionId, [{ type: 'text', text: 'go' }]).then(
              (result) => (turn.outcome = result.stopReason),
              (error: Error) => (turn.outcome = `error: ${error.message}`),
            )
            await flush()
            return turn
          },
          flush,
          load: async (updates) => {
            replay = updates
            await conn.loadSession(sessionId, '/repo')
          },
        })
      } finally {
        conn.close()
        vi.useRealTimers()
      }
    }

    it.each([
      ['the end of a tool call', tool('t-1', 'completed')],
      ['a closing chunk', chunk('m-1')],
      [
        'a plan',
        { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'p', entries: [] } },
      ],
    ])('keeps a buffered completion when %s trails it', async (_name, trailing) => {
      await withPeer(async ({ prompt }) => {
        const afterRunning = await prompt([RUNNING, tool('t-1', 'in_progress'), DONE, trailing])
        expect(afterRunning.outcome).toBe('end_turn')
      })
      await withPeer(async ({ prompt }) => {
        const afterOutput = await prompt([chunk('m-1'), DONE, trailing])
        expect(afterOutput.outcome).toBe('end_turn')
      })
      await withPeer(async ({ prompt }) => {
        const withoutProgress = await prompt([DONE, trailing])
        await vi.advanceTimersByTimeAsync(15_000)
        expect(withoutProgress.outcome).toBe('end_turn')
      })
    })

    it('lets the real completion win when output follows an idle sent before any', async () => {
      await withPeer(async ({ prompt, send }) => {
        const turn = await prompt([DONE, chunk('m-1')])
        await vi.advanceTimersByTimeAsync(5_000)
        expect(turn.outcome).toBeNull()
        await send(chunk('m-2'), { ...DONE, stopReason: 'max_tokens' })
        expect(turn.outcome).toBe('max_tokens')
      })
    })

    it.each([
      ['omitted', {}],
      ['null', { background: null }],
      ['an array', { background: [{ type: 'tool_call', toolCallId: 'bg-1' }] }],
    ])(
      'reads late updates of background tools as such when background is %s',
      async (_n, extra) => {
        await withPeer(async ({ prompt, send }) => {
          const listed = { background: [{ type: 'tool_call', toolCallId: 'bg-1' }] }
          const first = await prompt([RUNNING, tool('bg-1', 'in_progress'), { ...DONE, ...listed }])
          expect(first.outcome).toBe('end_turn')
          // Not reporting background work does not say that none is running.
          const turn = await prompt([
            { sessionUpdate: 'state_update', state: 'idle', ...extra },
            tool('bg-1', 'in_progress'),
            { ...DONE, ...extra },
          ])
          await vi.advanceTimersByTimeAsync(1_000)
          expect(turn.outcome).toBeNull()
          await send(RUNNING)
          await vi.advanceTimersByTimeAsync(60_000)
          expect(turn.outcome).toBeNull()
          await send({ ...DONE, stopReason: 'max_tokens' })
          expect(turn.outcome).toBe('max_tokens')
        })
      },
    )

    it("keeps this turn's background tool in the background when a state omits the list", async () => {
      await withPeer(async ({ prompt, send }) => {
        const listed = { background: [{ type: 'tool_call', toolCallId: 'bg-1' }] }
        const idle = { sessionUpdate: 'state_update', state: 'idle' }
        const turn = await prompt([
          { ...idle, ...listed },
          idle,
          tool('bg-1', 'in_progress'),
          { ...idle, background: null },
        ])
        await vi.advanceTimersByTimeAsync(60_000)
        expect(turn.outcome).toBeNull()
        await send(RUNNING, DONE)
        expect(turn.outcome).toBe('end_turn')
      })
    })

    it('does not take late updates of finished or replayed tools for the new turn', async () => {
      await withPeer(async ({ prompt, send, load }) => {
        await load([tool('old-1', 'completed')])
        const first = await prompt([RUNNING, tool('t-1', 'completed'), DONE])
        expect(first.outcome).toBe('end_turn')
        const turn = await prompt([tool('old-1', 'completed'), tool('t-1', 'completed'), DONE])
        await vi.advanceTimersByTimeAsync(1_000)
        expect(turn.outcome).toBeNull()
        await send(RUNNING, chunk('m-1'), { ...DONE, stopReason: 'max_tokens' })
        expect(turn.outcome).toBe('max_tokens')
      })
    })

    it.each(['Rate limit exceeded', 'Authentication required'])(
      'fails each turn that repeats the same error: %s',
      async (message) => {
        await withPeer(async ({ prompt, send }) => {
          expect((await prompt([RUNNING, failed(message)])).outcome).toContain(message)
          for (const early of [true, false]) {
            const turn = await prompt(early ? [failed(message)] : [])
            if (!early) await send(failed(message))
            await vi.advanceTimersByTimeAsync(2_000)
            expect(turn.outcome).toContain(message)
          }
        })
      },
    )

    it('ignores a stale repeat of a turn that ended without running', async () => {
      await withPeer(async ({ prompt, send }) => {
        expect((await prompt([failed('Rate limit exceeded')])).outcome).toContain('Rate limit')
        const turn = await prompt([failed('Rate limit exceeded')])
        await vi.advanceTimersByTimeAsync(1_000)
        expect(turn.outcome).toBeNull()
        await send(RUNNING)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(turn.outcome).toBeNull()
        await send(chunk('m-1'), DONE)
        expect(turn.outcome).toBe('end_turn')
      })
    })

    it('remembers the last idle when session/prompt fails', async () => {
      await withPeer(async ({ prompt, send }) => {
        const refused = await prompt([failed('Rate limit exceeded')], 'Not inserted')
        expect(refused.outcome).toContain('Not inserted')
        const turn = await prompt([failed('Rate limit exceeded')])
        await vi.advanceTimersByTimeAsync(1_000)
        expect(turn.outcome).toBeNull()
        await send(RUNNING, DONE)
        expect(turn.outcome).toBe('end_turn')

        // A repeat that was still held when the prompt failed leaves nothing behind either.
        const again = await prompt([DONE], 'Not inserted')
        expect(again.outcome).toContain('Not inserted')
        const next = await prompt([DONE])
        await vi.advanceTimersByTimeAsync(1_000)
        expect(next.outcome).toBeNull()
        await vi.advanceTimersByTimeAsync(1_000)
        expect(next.outcome).toBe('end_turn')
      })
    })
  })

  it('clears fullAccessSessions when leaving full access via config_option_update or partial setConfigOption (#7770)', async () => {
    let clientCtx: {
      notify: (method: string, params: unknown) => Promise<void>
      request: (method: string, params: unknown) => Promise<unknown>
    } | null = null
    let omitModeOnSet = false
    let nextSessionId = 0

    const makeModeOption = (currentValue: string, configId = 'mode') => ({
      configId,
      name: 'Mode',
      category: 'mode' as const,
      type: 'select' as const,
      currentValue,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
        { value: 'bypassPermissions', name: 'Full access' },
      ],
    })
    const makeModelOption = (currentValue: string) => ({
      configId: 'model',
      name: 'Model',
      category: 'model' as const,
      type: 'select' as const,
      currentValue,
      options: [
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
      ],
    })

    const app = v2Agent({ name: 'v2-full-access-leave' })
      .onConnect((conn) => {
        clientCtx = conn.client as unknown as typeof clientCtx
      })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'v2-full-access-leave', version: '1.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => {
        const id = `s-fa-${++nextSessionId}`
        const modeId = nextSessionId === 2 ? 'approval_mode' : 'mode'
        return {
          sessionId: id,
          configOptions: [makeModeOption('bypassPermissions', modeId), makeModelOption('sonnet')],
        }
      })
      .onRequest(v2Methods.agent.session.resume, async (ctx) => {
        if (ctx.params.replayFrom) {
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [makeModeOption('bypassPermissions')],
            },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: { sessionUpdate: 'replay_complete' },
          })
        }
        return { configOptions: [makeModelOption('sonnet')] }
      })
      .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
        if (omitModeOnSet) {
          return { configOptions: [makeModelOption('opus')] }
        }
        if (ctx.params.configId === 'model') {
          return { configOptions: [makeModelOption(String(ctx.params.value))] }
        }
        return {
          configOptions: [
            makeModeOption(String(ctx.params.value), ctx.params.configId),
            makeModelOption('sonnet'),
          ],
        }
      })

    const requestPerm = (sessionId: string, toolCallId: string) =>
      clientCtx!.request(v2Methods.client.session.requestPermission, {
        sessionId,
        title: `Run ${toolCallId}?`,
        subject: {
          type: 'command',
          command: 'rm -rf tmp',
          cwd: '/repo',
          toolCallId,
        },
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      })

    const { hooks } = makeHooks()
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    try {
      await conn.initialize('1.0.0')

      // 1. Server-pushed config_option_update leaving Full access stops silent auto-approval.
      const opened = await conn.newSession('/repo')
      const state = makeTarget({
        onPermission: async () => ({ optionId: 'deny' }),
      })
      state.target.apply({
        patches: [{ op: 'session.update', changes: { config: opened.config } }],
        effects: [],
      })
      conn.register(opened.sessionId, state.target)

      expect(await requestPerm(opened.sessionId, 'tc-1')).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
      expect(state.permissions).toHaveLength(0)

      // Partial config_option_update without mode preserves Full access.
      await clientCtx!.notify(v2Methods.client.session.update, {
        sessionId: opened.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [makeModelOption('opus')],
        },
      })
      await vi.waitFor(() => {
        expect(state.thread().session.config.find((c) => c.id === 'model')?.value).toBe('opus')
      })
      expect(await requestPerm(opened.sessionId, 'tc-2')).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
      expect(state.permissions).toHaveLength(0)

      // Server downgrades mode to plan via config_option_update -> must prompt user.
      await clientCtx!.notify(v2Methods.client.session.update, {
        sessionId: opened.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [makeModeOption('plan'), makeModelOption('opus')],
        },
      })
      await vi.waitFor(() => {
        expect(state.thread().session.config.find((c) => c.id === 'mode')?.value).toBe('plan')
      })
      expect(await requestPerm(opened.sessionId, 'tc-3')).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
      expect(state.permissions).toHaveLength(1)

      // Server re-enables bypassPermissions via config_option_update -> auto-approves again.
      await clientCtx!.notify(v2Methods.client.session.update, {
        sessionId: opened.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [makeModeOption('bypassPermissions'), makeModelOption('opus')],
        },
      })
      await vi.waitFor(() => {
        expect(state.thread().session.config.find((c) => c.id === 'mode')?.value).toBe(
          'bypassPermissions',
        )
      })
      expect(await requestPerm(opened.sessionId, 'tc-4')).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
      expect(state.permissions).toHaveLength(1)

      // 2. Partial setConfigOption response omitting mode preserves Full access on non-mode edits,
      //    but clears Full access immediately when switching the mode option away from Full access.
      omitModeOnSet = true
      await conn.setConfigOption(opened.sessionId, 'model', 'opus')
      expect(await requestPerm(opened.sessionId, 'tc-5')).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
      expect(state.permissions).toHaveLength(1)

      // Even before caller updates thread.session.config, leaving mode must stop auto-approval.
      await conn.setConfigOption(opened.sessionId, 'mode', 'default')
      expect(await requestPerm(opened.sessionId, 'tc-6')).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
      expect(state.permissions).toHaveLength(2)

      // 3. Custom mode option id (category === 'mode') cleared via partial setConfigOption/setMode.
      const custom = await conn.newSession('/repo')
      const customState = makeTarget({
        onPermission: async () => ({ optionId: 'deny' }),
      })
      customState.target.apply({
        patches: [{ op: 'session.update', changes: { config: custom.config } }],
        effects: [],
      })
      conn.register(custom.sessionId, customState.target)
      expect(await requestPerm(custom.sessionId, 'tc-7')).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
      expect(customState.permissions).toHaveLength(0)

      await conn.setMode(custom.sessionId, 'plan')
      expect(await requestPerm(custom.sessionId, 'tc-8')).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
      expect(customState.permissions).toHaveLength(1)

      // 4. Historical config_option_update during loadSession replay does not grant Full access
      //    when loadSession itself did not open in Full access and response omits mode.
      const replayState = makeTarget({
        onPermission: async () => ({ optionId: 'deny' }),
      })
      replayState.setReplaying(true)
      conn.register('s-fa-replay', replayState.target)
      const loaded = await conn.loadSession('s-fa-replay', '/repo')
      replayState.setReplaying(false)
      replayState.target.apply({
        patches: [{ op: 'session.update', changes: { config: loaded.config } }],
        effects: [],
      })
      expect(await requestPerm('s-fa-replay', 'tc-9')).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
      expect(replayState.permissions).toHaveLength(1)
    } finally {
      conn.close()
    }
  })

  it('suppresses state_update side effects during history replay while keeping post-replay live snapshots (#7770)', async () => {
    let clientCtx: { notify: (method: string, params: unknown) => Promise<void> } | null = null
    let replayScenario: 'with-complete-idle' | 'without-complete' | 'with-complete-running' =
      'with-complete-idle'

    const app = v2Agent({ name: 'v2-replay-state' })
      .onConnect((conn) => {
        clientCtx = conn.client as unknown as typeof clientCtx
      })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'v2-replay-state', version: '1.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-replay' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        void ctx.client
          .notify(v2Methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: { sessionUpdate: 'state_update', state: 'running' },
          })
          .then(() =>
            ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
              },
            }),
          )
        return { messageId: 'live-msg-1' }
      })
      .onRequest(v2Methods.agent.session.resume, async (ctx) => {
        const sid = ctx.params.sessionId
        if (replayScenario === 'with-complete-idle') {
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'running',
              background: [{ type: 'terminal', terminalId: 'stale-term' }],
            },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message',
              messageId: 'hist-1',
              content: [{ type: 'text', text: 'Replayed reply' }],
            },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'error',
              error: { code: -32001, message: 'Historical failure' },
            },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'requires_action' },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'replay_complete' },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'idle', background: [] },
          })
          return {}
        }
        if (replayScenario === 'without-complete') {
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'running' },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'end_turn',
            },
          })
          return {}
        }
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: sid,
          update: { sessionUpdate: 'state_update', state: 'running' },
        })
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: 'state_update',
            state: 'idle',
            stopReason: 'error',
            error: { code: -32001, message: 'Old failure' },
          },
        })
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: sid,
          update: { sessionUpdate: 'replay_complete' },
        })
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: sid,
          update: { sessionUpdate: 'state_update', state: 'running' },
        })
        return {}
      })

    const { hooks, logs } = makeHooks()
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    try {
      await conn.initialize('1.0.0')

      // 1. Historical state_updates before replay_complete emit no live agentTurn or stale tasks
      //    and do not leave run.state dirty.
      const s1 = makeTarget()
      s1.setReplaying(true)
      conn.register('s-replay-1', s1.target)
      await conn.loadSession('s-replay-1', '/repo')
      s1.setReplaying(false)

      expect(s1.entries()).toMatchObject([{ kind: 'agent', markdown: 'Replayed reply' }])
      expect(s1.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])
      expect(
        s1.effects.some(
          (e) => e.kind === 'tasks' && e.tasks.some((task) => task.id === 'term:stale-term'),
        ),
      ).toBe(false)
      expect(await conn.steer('s-replay-1', [{ type: 'text', text: 'ping' }])).toBe(
        'promptRequired',
      )

      const promptRes = await conn.prompt('s-replay-1', [{ type: 'text', text: 'next' }])
      expect(promptRes.stopReason).toBe('end_turn')
      expect(s1.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])

      // 2. Truncated replay without replay_complete still suppresses state_update during loadSession.
      replayScenario = 'without-complete'
      const s2 = makeTarget()
      s2.setReplaying(true)
      conn.register('s-replay-2', s2.target)
      await conn.loadSession('s-replay-2', '/repo')
      s2.setReplaying(false)
      expect(s2.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])
      expect(logs.some((entry) => entry.message.includes('ended without replay_complete'))).toBe(
        true,
      )

      // 3. Post-replay_complete live running snapshot still activates the live agent turn.
      replayScenario = 'with-complete-running'
      const s3 = makeTarget()
      s3.setReplaying(true)
      conn.register('s-replay-3', s3.target)
      await conn.loadSession('s-replay-3', '/repo')
      s3.setReplaying(false)
      expect(
        s3.effects
          .filter((e): e is Extract<MapperEffect, { kind: 'agentTurn' }> => e.kind === 'agentTurn')
          .map((e) => e.phase),
      ).toEqual(['started'])

      await clientCtx!.notify(v2Methods.client.session.update, {
        sessionId: 's-replay-3',
        update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
      })
      await vi.waitFor(() => {
        expect(
          s3.effects
            .filter(
              (e): e is Extract<MapperEffect, { kind: 'agentTurn' }> => e.kind === 'agentTurn',
            )
            .map((e) => e.phase),
        ).toEqual(['started', 'ended'])
      })

      // 4. Direct target.context().replaying also shields state_update outside loadSession.
      const s4 = makeTarget()
      s4.setReplaying(true)
      conn.register('s-replay-4', s4.target)
      await clientCtx!.notify(v2Methods.client.session.update, {
        sessionId: 's-replay-4',
        update: { sessionUpdate: 'state_update', state: 'running' },
      })
      await clientCtx!.notify(v2Methods.client.session.update, {
        sessionId: 's-replay-4',
        update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
      })
      await new Promise((r) => setTimeout(r, 20))
      expect(s4.effects.filter((e) => e.kind === 'agentTurn')).toEqual([])
      expect(await conn.steer('s-replay-4', [{ type: 'text', text: 'ping' }])).toBe(
        'promptRequired',
      )
    } finally {
      conn.close()
    }
  })
})

describe('DualAcpConnection protocol negotiation', () => {
  it('selects v2 on a dual-stack router with a single wire initialize and no duplicate traffic', async () => {
    const createFakeV2Agent = await loadFakeV2Agent()
    let v1Inits = 0
    const v1 = v1Agent({ name: 'v1' }).onRequest(v1Methods.agent.initialize, () => {
      v1Inits++
      return {
        protocolVersion: 1,
        agentInfo: { name: 'v1', version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      }
    })
    const router = agentProtocolRouter().withV1(v1).withV2(createFakeV2Agent())
    const { hooks, traffic } = makeHooks()
    const conn = DualAcpConnection.connect(inProcessTransport(router), hooks)

    const init = await conn.initialize('1.0.0')
    expect(init.protocolVersion).toBe(2)
    expect(conn.protocolVersion).toBe(2)
    expect(v1Inits).toBe(0)

    const initOut = traffic.filter(
      (t) => t.direction === 'out' && (t.message as { method?: string })?.method === 'initialize',
    )
    expect(initOut).toHaveLength(1)

    const { sessionId } = await conn.newSession('/repo')
    const state = makeTarget()
    conn.register(sessionId, state.target)
    const res = await conn.prompt(sessionId, [{ type: 'text', text: 'dual-v2' }])
    expect(res.stopReason).toBe('end_turn')
    conn.close()
  })

  it('falls back seamlessly to v1 for v1-only agents while preserving v1 clientCapabilities', async () => {
    let seenCaps: unknown = null
    const v1 = v1Agent({ name: 'v1-only' })
      .onRequest(v1Methods.agent.initialize, (ctx) => {
        seenCaps = ctx.params.clientCapabilities
        return {
          protocolVersion: 1,
          agentInfo: { name: 'v1-only', version: '1.0.0' },
          agentCapabilities: { loadSession: true },
        }
      })
      .onRequest(v1Methods.agent.session.new, () => ({ sessionId: 'v1-s1' }))
      .onRequest(v1Methods.agent.session.prompt, () => ({ stopReason: 'end_turn' as const }))

    const { hooks } = makeHooks()
    const conn = DualAcpConnection.connect(inProcessTransport(v1), hooks)
    const init = await conn.initialize('1.0.0')
    expect(init.protocolVersion).toBe(1)
    expect(conn.protocolVersion).toBe(1)
    expect(seenCaps).toMatchObject({
      auth: { terminal: true },
      subagents: {},
      elicitation: { url: {} },
    })

    const { sessionId } = await conn.newSession('/repo')
    const res = await conn.prompt(sessionId, [{ type: 'text', text: 'hi v1' }])
    expect(res.stopReason).toBe('end_turn')
    conn.close()
  })

  it('retries with strict v1 initialize if a legacy agent rejects protocolVersion 2', async () => {
    const toAgent = new TransformStream<unknown, unknown>()
    const toClient = new TransformStream<unknown, unknown>()
    const reader = toAgent.readable.getReader()
    const writer = toClient.writable.getWriter()
    const seenVersions: number[] = []

    void (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const msg = value as {
          id: string | number
          method: string
          params: Record<string, unknown>
        }
        if (msg.method === 'initialize') {
          const pv = msg.params.protocolVersion as number
          seenVersions.push(pv)
          if (pv !== 1) {
            await writer.write({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32602, message: 'Only protocolVersion 1 supported' },
            })
          } else {
            await writer.write({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'strict-v1', version: '0.1.0' },
                agentCapabilities: { loadSession: false },
              },
            })
          }
        }
      }
    })()

    const { hooks } = makeHooks()
    const conn = DualAcpConnection.connect(
      {
        kind: 'messages',
        stream: { readable: toClient.readable, writable: toAgent.writable },
        close: () => {
          void toAgent.writable.close().catch(() => {})
        },
      },
      hooks,
    )
    const init = await conn.initialize('1.0.0')
    expect(init.protocolVersion).toBe(1)
    expect(conn.protocolVersion).toBe(1)
    expect(seenVersions).toEqual([2, 1])
    conn.close()
  })

  it('honors explicit protocol: 1 override even against a dual-stack router', async () => {
    const createFakeV2Agent = await loadFakeV2Agent()
    const v1 = v1Agent({ name: 'v1' }).onRequest(v1Methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentInfo: { name: 'v1-forced', version: '1.0.0' },
      agentCapabilities: { loadSession: true },
    }))
    const router = agentProtocolRouter().withV1(v1).withV2(createFakeV2Agent())
    const { hooks } = makeHooks({ protocol: 1 })
    const conn = DualAcpConnection.connect(inProcessTransport(router), hooks)

    const init = await conn.initialize('1.0.0')
    expect(init.protocolVersion).toBe(1)
    expect(init.name).toBe('v1-forced')
    expect(conn.protocolVersion).toBe(1)
    conn.close()
  })

  it('advertises elicitation.form in v2ClientCapabilities for antigravity, omp, and droid profiles only (#6419)', () => {
    for (const id of [
      'antigravity',
      'antigravity~work',
      'omp',
      'omp~work',
      'droid',
      'droid~work',
    ] as const) {
      expect(v2ClientCapabilities(id)).toMatchObject({
        elicitation: { form: {}, url: {} },
      })
    }
    for (const id of [undefined, 'codex', 'claude-code', 'goose', 'cursor'] as const) {
      expect(v2ClientCapabilities(id).elicitation).toEqual({ url: {} })
    }
  })

  it('opens a question card for antigravity form elicitations over ACP v2 (#6419)', async () => {
    let seenAnswer: unknown = null
    const app = v2Agent({ name: 'Antigravity ACP Server' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '1.5.31' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        const messageId = 'msg-ask-1'
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            seenAnswer = await ctx.client.request(v2Methods.client.elicitation.create, {
              sessionId: 's1',
              mode: 'form',
              toolCallId: 'ask-1',
              message: 'Choose view mode',
              requestedSchema: {
                type: 'object',
                properties: {
                  q0: {
                    type: 'string',
                    title: 'Preferred view mode?',
                    oneOf: [
                      { const: 'reading', title: 'Reading View' },
                      { const: 'live', title: 'Live Preview' },
                    ],
                  },
                },
              },
            } as never)
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId }
      })

    const asked: PermissionRequest[] = []
    const state = makeTarget({
      onPermission: async (req) => {
        asked.push(req)
        return { answers: [{ question: 0, choices: [0] }] }
      },
    })
    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    conn.register(sessionId, state.target)

    const result = await conn.prompt(sessionId, [{ type: 'text', text: 'ask me' }])
    expect(result.stopReason).toBe('end_turn')
    expect(asked).toHaveLength(1)
    expect(asked[0]?.questions).toEqual([
      {
        header: '',
        question: 'Preferred view mode?',
        multiSelect: false,
        options: [{ label: 'Reading View' }, { label: 'Live Preview' }],
        allowsText: false,
        secret: false,
      },
    ])
    expect(seenAnswer).toEqual({ action: 'accept', content: { q0: 'reading' } })
    conn.close()
  })

  it('declines antigravity form elicitations cleanly over ACP v2 when unsupported (#11249)', async () => {
    const reason =
      'Interactive question cards are unavailable during unattended Bot turns; ask in plain text.'
    let seenResponse: unknown = null
    let seenError: unknown = null
    const app = v2Agent({ name: 'Antigravity ACP Server' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '1.6.1' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's1' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            try {
              seenResponse = await ctx.client.request(v2Methods.client.elicitation.create, {
                sessionId: 's1',
                mode: 'form',
                toolCallId: 'ask-unsupported',
                message: 'Questions',
                requestedSchema: {
                  type: 'object',
                  properties: {
                    q1: {
                      type: 'string',
                      title: 'Choose one?',
                      oneOf: [
                        { const: '1', title: 'Option A' },
                        { const: '2', title: 'Option B' },
                      ],
                    },
                  },
                },
              } as never)
            } catch (error) {
              seenError = error
            }
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's1',
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: 'msg-ask-unsupported' }
      })

    const state = makeTarget({
      onPermission: async () => ({ unsupported: reason }),
    })
    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    conn.register(sessionId, state.target)

    const result = await conn.prompt(sessionId, [{ type: 'text', text: 'ask me' }])
    expect(result.stopReason).toBe('end_turn')
    expect(seenError).toBeNull()
    expect(seenResponse).toEqual({ action: 'decline' })
    conn.close()
  })

  it('formats antigravity inline media budget RPC errors and notices over ACP v2 (#6533)', async () => {
    const rawError =
      'agent executor error: generating and executing: resolving message[101] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824'

    for (const [version, expectedFragment, forbiddenFragment] of [
      ['1.5.31', '(agy 1.5.31)', 'single turn'],
      ['1.5.32', 'single turn', 'agy update'],
    ] as const) {
      let promptCalls = 0
      const app = v2Agent({ name: 'Antigravity ACP Server' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'Antigravity ACP Server', version },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's1' }))
        .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
          promptCalls += 1
          if (promptCalls === 1) {
            throw new V2RequestError(-32603, 'Internal error', { details: rawError })
          }
          setTimeout(() => {
            void (async () => {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: 's1',
                update: { sessionUpdate: 'state_update', state: 'running' },
              })
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: 's1',
                update: {
                  sessionUpdate: 'notice',
                  severity: 'error',
                  title: 'Turn failed',
                  description: rawError,
                },
              })
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: 's1',
                update: {
                  sessionUpdate: 'state_update',
                  state: 'idle',
                  stopReason: 'error',
                  error: { code: -32603, message: 'Internal error', data: { details: rawError } },
                },
              })
            })()
          }, 0)
          return { messageId: `msg-${promptCalls}` }
        })

      const state = makeTarget()
      const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      await conn.initialize('1.0.0')
      const { sessionId } = await conn.newSession('/repo')
      conn.register(sessionId, state.target)

      const rpcFailure = await conn
        .prompt(sessionId, [{ type: 'text', text: 'first' }])
        .catch((err: unknown) => err)
      expect(rpcFailure).toBeInstanceOf(AgentRequestError)
      expect((rpcFailure as AgentRequestError).kind).toBe('agent_error')
      expect((rpcFailure as AgentRequestError).message).toContain('24 MiB')
      expect((rpcFailure as AgentRequestError).message).toContain(expectedFragment)
      expect((rpcFailure as AgentRequestError).message).not.toContain(forbiddenFragment)

      const idleFailure = await conn
        .prompt(sessionId, [{ type: 'text', text: 'second' }])
        .catch((err: unknown) => err)
      expect(idleFailure).toBeInstanceOf(AgentRequestError)
      expect((idleFailure as AgentRequestError).message).toContain(expectedFragment)
      expect((idleFailure as AgentRequestError).message).not.toContain(forbiddenFragment)
      const notice = state.entries().find((entry) => entry.kind === 'notice')
      expect(notice?.kind).toBe('notice')
      if (notice?.kind === 'notice') {
        expect(notice.description).toContain(expectedFragment)
        expect(notice.description).not.toContain('mediaresolve')
      }
      conn.close()
    }
  })

  it('suppresses poisoned model inline warnings and error notices over ACP v2 during active prompts (#7586)', async () => {
    const poisonedText =
      'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found'
    let promptCalls = 0
    const app = v2Agent({ name: 'Antigravity ACP Server' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '2.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-v2-poison' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        promptCalls += 1
        const call = promptCalls
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's-v2-poison',
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            if (call === 1) {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: 's-v2-poison',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'm-poison-1',
                  content: { type: 'text', text: `\n\u26a0 ${poisonedText}\n` },
                },
              })
            } else {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: 's-v2-poison',
                update: {
                  sessionUpdate: 'notice',
                  severity: 'error',
                  title: 'Turn failed',
                  description: poisonedText,
                },
              })
            }
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 's-v2-poison',
              update: {
                sessionUpdate: 'state_update',
                state: 'idle',
                stopReason: 'end_turn',
              },
            })
          })()
        }, 0)
        return { messageId: `msg-${call}` }
      })

    const state = makeTarget()
    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')
    const { sessionId } = await conn.newSession('/repo')
    conn.register(sessionId, state.target)

    await expect(conn.prompt(sessionId, [{ type: 'text', text: 'first' }])).rejects.toMatchObject({
      name: 'AgentRequestError',
      kind: 'agent_error',
      message: poisonedText,
      noticeId: null,
    })
    expect(state.entries()).toEqual([])
    expect(conn.isAgySessionPoisoned(sessionId)).toBe(true)

    await expect(conn.prompt(sessionId, [{ type: 'text', text: 'second' }])).rejects.toMatchObject({
      name: 'AgentRequestError',
      kind: 'agent_error',
      message: `Turn failed: ${poisonedText}`,
      noticeId: null,
    })
    expect(state.entries()).toEqual([])
    conn.close()
  })

  it('clamps stale thinking effort on Antigravity v2 model switch and restores xhigh on Neon (#6452)', async () => {
    let activeModel = 'gemini-4-neon'
    let activeThought = 'xhigh'
    const calls: { configId: string; value: string }[] = []

    const configOptions = () => [
      {
        configId: 'model',
        name: 'Model',
        category: 'model',
        type: 'select' as const,
        currentValue: activeModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        ],
      },
      {
        configId: 'thought_level',
        name: 'Thinking',
        category: 'thought_level',
        type: 'select' as const,
        currentValue: activeThought,
        options:
          activeModel === 'gemini-4-neon'
            ? [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'XHigh' },
              ]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
      },
    ]

    const app = v2Agent()
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'antigravity', version: '2.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({
        sessionId: 'v2-effort-1',
        configOptions: configOptions(),
      }))
      .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
        const params = ctx.params as { configId: string; value: string }
        calls.push({ configId: params.configId, value: params.value })
        if (params.configId === 'model') activeModel = params.value
        if (params.configId === 'thought_level') activeThought = params.value
        return { configOptions: configOptions() }
      })

    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')
    const opened = await conn.newSession('/repo')

    const carbonCfg = await conn.setConfigOption(opened.sessionId, 'model', 'gemini-4-carbon')
    expect(carbonCfg.find((o) => o.id === 'thought_level')?.value).toBe('high')
    expect(carbonCfg.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
    ])
    expect(calls).toEqual([
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'thought_level', value: 'high' },
    ])

    const neonCfg = await conn.setConfigOption(opened.sessionId, 'model', 'gemini-4-neon')
    expect(neonCfg.find((o) => o.id === 'thought_level')?.choices?.map((c) => c.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    conn.close()
  })

  it('handles OMP formDialog, ElicitationCard, plan approval, unrenderable schema errors, and sign-in URL coexistence over ACP v2 (#6166)', async () => {
    const responses: Record<string, unknown> = {}
    const steeredPrompts: string[] = []
    let unrenderableError: unknown = null
    let signInResponse: unknown = null

    const app = v2Agent({ name: 'omp-v2' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'omp', version: '20.0.0' },
        capabilities: { session: {} },
        authMethods: [{ methodId: 'oauth', name: 'OAuth', type: 'agent' as const }],
      }))
      .onRequest(v2Methods.agent.auth.login, async (ctx) => {
        signInResponse = await ctx.client.request(v2Methods.client.elicitation.create, {
          mode: 'url',
          requestId: ctx.requestId ?? 'missing',
          elicitationId: 'el-v2-auth',
          message: 'Sign in',
          url: 'https://auth.example.test/v2-device',
        } as never)
        return {}
      })
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 'omp-v2-s1' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        const promptBlocks = ctx.params.prompt as Array<{ type?: string; text?: string }>
        const firstText = promptBlocks.find((b) => b.type === 'text')?.text ?? ''
        if (firstText !== 'run forms') {
          steeredPrompts.push(firstText)
          return { messageId: `msg-steer-${steeredPrompts.length}` }
        }
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 'omp-v2-s1',
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            responses.question = await ctx.client.request(v2Methods.client.elicitation.create, {
              sessionId: 'omp-v2-s1',
              mode: 'form',
              message: 'Fill in the form',
              requestedSchema: {
                type: 'object',
                properties: {
                  approach: {
                    type: 'string',
                    title: 'Which approach?',
                    oneOf: [
                      { const: 'a', title: 'Minimal patch' },
                      { const: 'b', title: 'Full refactor' },
                    ],
                  },
                  approach__other: {
                    type: 'string',
                    title: 'Which approach? — Other',
                  },
                },
              },
            } as never)
            responses.richAccept = await ctx.client.request(v2Methods.client.elicitation.create, {
              sessionId: 'omp-v2-s1',
              mode: 'form',
              message: 'Cluster sizing',
              requestedSchema: {
                type: 'object',
                required: ['replicas'],
                properties: {
                  replicas: { type: 'number', title: 'Replicas', minimum: 1, maximum: 10 },
                },
              },
            } as never)
            responses.richDecline = await ctx.client.request(v2Methods.client.elicitation.create, {
              sessionId: 'omp-v2-s1',
              mode: 'form',
              message: 'Cluster sizing',
              requestedSchema: {
                type: 'object',
                properties: {
                  replicas: { type: 'number', title: 'Replicas' },
                },
              },
            } as never)
            responses.planRefine = await ctx.client.request(v2Methods.client.elicitation.create, {
              sessionId: 'omp-v2-s1',
              mode: 'form',
              message: 'Approve plan "Migrate DB" and start implementation?\n\n# Migrate DB',
              requestedSchema: {
                type: 'object',
                properties: {
                  value: { type: 'string', enum: ['Approve and execute', 'Refine plan'] },
                },
                required: ['value'],
              },
            } as never)
            try {
              await ctx.client.request(v2Methods.client.elicitation.create, {
                sessionId: 'omp-v2-s1',
                mode: 'form',
                message: 'Broken form',
                requestedSchema: {
                  type: 'object',
                  properties: {
                    bad: { type: 'object', properties: { x: { type: 'string' } } },
                  },
                },
              } as never)
            } catch (error) {
              unrenderableError = error
            }
            responses.sessionUrl = await ctx.client.request(v2Methods.client.elicitation.create, {
              sessionId: 'omp-v2-s1',
              mode: 'url',
              elicitationId: 'el-v2-bad-url',
              message: 'Session URL',
              url: 'https://evil.example.test/nope',
            } as never)
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: 'omp-v2-s1',
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: 'msg-omp-v2-1' }
      })

    const asked: PermissionRequest[] = []
    const queuedAnswers: PermissionAnswer[] = [
      { answers: [{ question: 0, choices: [1] }] },
      { values: { replicas: 4 } },
      { optionId: 'decline' },
      { optionId: 'keep_planning', note: 'Add dry-run flag' },
    ]
    const state = makeTarget({
      onPermission: async (req) => {
        asked.push(req)
        return queuedAnswers.shift() ?? 'cancelled'
      },
    })
    const { hooks, ignored } = makeHooks({ agentId: 'omp', name: 'OMP' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    await conn.initialize('1.0.0')

    const openedUrls: string[] = []
    await conn.authenticate('oauth', {
      openLink: (url) => openedUrls.push(url),
      signal: new AbortController().signal,
    })
    expect(openedUrls).toEqual(['https://auth.example.test/v2-device'])
    expect(signInResponse).toEqual({ action: 'accept' })

    const { sessionId } = await conn.newSession('/repo')
    conn.register(sessionId, state.target)
    const result = await conn.prompt(sessionId, [{ type: 'text', text: 'run forms' }])

    expect(result.stopReason).toBe('end_turn')
    expect(asked).toHaveLength(4)
    expect(asked[0]?.questions?.[0]).toMatchObject({
      question: 'Which approach?',
      allowsText: true,
    })
    expect(asked[1]?.elicitation).toMatchObject({
      kind: 'form',
      server: 'OMP',
      message: 'Cluster sizing',
    })
    expect(asked[3]?.plan).toBe('# Migrate DB')
    expect(responses).toEqual({
      question: { action: 'accept', content: { approach: 'b' } },
      richAccept: { action: 'accept', content: { replicas: 4 } },
      richDecline: { action: 'decline' },
      planRefine: { action: 'accept', content: { value: 'Refine plan' } },
      sessionUrl: { action: 'decline' },
    })
    expect(unrenderableError).toMatchObject({ code: -32602 })
    expect(ignored).toContainEqual({
      sessionId: 'omp-v2-s1',
      what: 'unrecognized omp form elicitation (keys=bad)',
    })
    expect(steeredPrompts).toEqual(['Add dry-run flag'])
    expect(openedUrls).toEqual(['https://auth.example.test/v2-device'])
    conn.close()
  })

  it('routes CodeBuddy hidden option probes with sh.kettu/session-flag over ACP v2 (#6241)', async () => {
    const newSessionMetas: Array<Record<string, unknown> | undefined> = []
    const closedSessions: string[] = []
    let seq = 0

    const app = v2Agent({ name: 'codebuddy-v2' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'CodeBuddy', version: '2.191.1' },
        capabilities: { session: {} },
        _meta: { 'sh.kettu/session-flag': '--no-session-persistence' },
      }))
      .onRequest(v2Methods.agent.session.new, (ctx) => {
        newSessionMetas.push(ctx.params._meta as Record<string, unknown> | undefined)
        return {
          sessionId: `cb-v2-${++seq}`,
          configOptions: [
            {
              configId: 'model',
              name: 'Model',
              category: 'model' as const,
              type: 'select' as const,
              currentValue: 'default-model',
              options: [
                { value: 'default-model', name: 'Auto' },
                { value: 'fast-model', name: 'Fast' },
              ],
            },
          ],
        }
      })
      .onRequest(v2Methods.agent.session.close, (ctx) => {
        closedSessions.push(ctx.params.sessionId)
        return {}
      })

    const conn = AcpV2Connection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await conn.initialize('0.1.80')
      expect(conn.unpromptedSessions).toBe(true)
      expect(conn.hiddenSessions).toBe(false)

      const hidden = await conn.newSession('/tmp/reports', { hidden: 'options' })
      expect(newSessionMetas[0]).toEqual({ 'sh.kettu/session-flag': true })
      expect(hidden.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'default-model', name: 'Auto' },
        { value: 'fast-model', name: 'Fast' },
      ])
      await conn.removeHidden(hidden.sessionId, () => {})
      expect(closedSessions).toEqual([hidden.sessionId])

      await conn.newSession('/repo')
      expect(newSessionMetas[1]).toBeUndefined()
    } finally {
      conn.close()
    }
  })

  it('preserves Antigravity and CodeBuddy router flags on transient readHelp timeout and updates live via _kettu/router_capabilities over ACP v2 (#7855)', async () => {
    let agyClient: {
      notify: (method: `_${string}`, params?: unknown) => Promise<void>
    } | null = null
    const forkMetas: Array<Record<string, unknown> | undefined> = []
    const ignored: string[] = []
    let forkSeq = 0

    const agyApp = v2Agent({ name: 'agy-v2-pending' })
      .onRequest(v2Methods.agent.initialize, (ctx) => {
        agyClient = ctx.client
        return {
          protocolVersion: 2,
          info: { name: 'Antigravity ACP Server', version: '1.6.1' },
          capabilities: { session: { fork: {} } },
          _meta: {
            'sh.kettu/session-flag-pending': '--dangerously-skip-permissions',
            'sh.kettu/session-args-pending': ['--app-data-dir'],
          },
        }
      })
      .onRequest(v2Methods.agent.session.fork, (ctx) => {
        forkMetas.push(ctx.params._meta as Record<string, unknown> | undefined)
        return { sessionId: `agy-v2-f-${++forkSeq}`, configOptions: [] }
      })

    const agyConn = AcpV2Connection.connect(inProcessTransport(agyApp), {
      agentId: 'antigravity',
      name: 'Google Antigravity',
      traffic: () => {},
      account: () => {},
      ignored: (_id, detail) => ignored.push(detail),
      log: () => {},
      agyAppDataDir: async (id) => (id === 'ide-v2' ? 'antigravity' : 'antigravity-cli'),
    })
    try {
      await agyConn.initialize('0.1.85')
      expect(agyConn.offersFullAccess?.()).toBe(true)

      await agyConn.forkSession('ide-v2', '/repo', { fullAccess: true })
      expect(forkMetas[0]).toEqual({
        'sh.kettu/session-args': { '--app-data-dir': 'antigravity' },
        'sh.kettu/session-flag': true,
      })

      await agyClient!.notify('_kettu/router_capabilities', {
        'sh.kettu/session-flag': null,
        'sh.kettu/session-args': [],
      })
      await vi.waitFor(() => {
        expect(agyConn.offersFullAccess?.()).toBe(false)
      })
      expect(ignored).toEqual([])

      await agyConn.forkSession('ide-v2', '/repo', { fullAccess: true })
      expect(forkMetas[1]).toBeUndefined()
    } finally {
      agyConn.close()
    }

    let cbClient: {
      notify: (method: `_${string}`, params?: unknown) => Promise<void>
    } | null = null
    const cbApp = v2Agent({ name: 'codebuddy-v2-pending' }).onRequest(
      v2Methods.agent.initialize,
      (ctx) => {
        cbClient = ctx.client
        return {
          protocolVersion: 2,
          info: { name: 'CodeBuddy', version: '2.191.1' },
          capabilities: { session: {} },
          _meta: { 'sh.kettu/session-flag-pending': '--no-session-persistence' },
        }
      },
    )
    const cbConn = AcpV2Connection.connect(inProcessTransport(cbApp), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await cbConn.initialize('0.1.85')
      expect(cbConn.unpromptedSessions).toBe(true)

      await cbClient!.notify('_kettu/router_capabilities', {
        'sh.kettu/session-flag': null,
        'sh.kettu/session-args': [],
      })
      await vi.waitFor(() => {
        expect(cbConn.unpromptedSessions).toBe(false)
      })
    } finally {
      cbConn.close()
    }
  })

  it('enables unprompted option probing for Devin over ACP v2 when session.delete is advertised (#6684)', async () => {
    const deletedSessions: string[] = []
    const closedSessions: string[] = []
    let seq = 0

    const app = v2Agent({ name: 'affogato-v2' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'affogato', title: 'Devin Agent', version: '3000.17.21' },
        capabilities: {
          session: { delete: {} },
        },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({
        sessionId: `devin-v2-${++seq}`,
        configOptions: [
          {
            configId: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            currentValue: 'swe-2-1-max',
            options: [
              { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
              { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
            ],
          },
        ],
      }))
      .onRequest(v2Methods.agent.session.delete, (ctx) => {
        deletedSessions.push(ctx.params.sessionId)
        return {}
      })
      .onRequest(v2Methods.agent.session.close, (ctx) => {
        closedSessions.push(ctx.params.sessionId)
        return {}
      })

    const conn = AcpV2Connection.connect(inProcessTransport(app), {
      agentId: 'devin',
      name: 'Devin',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await conn.initialize('0.1.82')
      expect(conn.unpromptedSessions).toBe(true)
      expect(conn.hiddenSessions).toBe(false)

      const hidden = await conn.newSession('/tmp/reports', { hidden: 'options' })
      expect(hidden.config.find((o) => o.category === 'model')?.choices).toEqual([
        { value: 'swe-2-1-max', name: 'SWE-2.1 Max' },
        { value: 'gpt-6-3-astra-medium', name: 'GPT-6.3 Astra' },
      ])
      await conn.removeHidden(hidden.sessionId, () => {})
      expect(deletedSessions).toEqual([hidden.sessionId])
      expect(closedSessions).toEqual([])
    } finally {
      conn.close()
    }
  })

  it('syncs CodeBuddy initial model once before prompt and context_window over ACP v2 (#6629)', async () => {
    const events: string[] = []
    const runtimeModels = new Map<string, string>()
    let seq = 0

    const modelConfig = (value: string, cw = '300000') => [
      {
        configId: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: value,
        options: [
          { value: 'hy4std', name: 'Hy4' },
          { value: 'glm-5.3-flash', name: 'GLM-5.3 Flash' },
        ],
      },
      {
        configId: 'context_window',
        name: 'Context',
        category: 'context_window',
        type: 'select' as const,
        currentValue: cw,
        options: [
          { value: '300000', name: '300K' },
          { value: '1000000', name: '1M' },
        ],
      },
    ]

    const app = v2Agent({ name: 'codebuddy-v2-hy4' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'CodeBuddy', version: '2.191.3' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => {
        const sessionId = `cb-v2-hy4-${++seq}`
        runtimeModels.delete(sessionId)
        return { sessionId, configOptions: modelConfig('hy4std') }
      })
      .onRequest(v2Methods.agent.session.resume, (ctx) => {
        runtimeModels.delete(ctx.params.sessionId)
        return { configOptions: modelConfig('hy4std') }
      })
      .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
        events.push(
          `set:${ctx.params.sessionId}:${ctx.params.configId}=${String(ctx.params.value)}`,
        )
        if (ctx.params.configId === 'model') {
          runtimeModels.set(ctx.params.sessionId, String(ctx.params.value))
        }
        return {
          configOptions: modelConfig(
            runtimeModels.get(ctx.params.sessionId) ?? 'hy4std',
            ctx.params.configId === 'context_window' ? String(ctx.params.value) : '300000',
          ),
        }
      })
      .onRequest(v2Methods.agent.session.prompt, (ctx) => {
        const sid = ctx.params.sessionId
        const resolved = runtimeModels.get(sid) ?? 'hy4flash-free'
        events.push(`prompt:${sid}:${resolved}`)
        queueMicrotask(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: sid,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        })
        return { messageId: `u-cb-${events.length}` }
      })

    const conn = AcpV2Connection.connect(inProcessTransport(app), {
      agentId: 'codebuddy',
      name: 'Codebuddy Code',
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
    })
    try {
      await conn.initialize('0.1.82')

      // New session: syncs once before first prompt, does not repeat on second prompt.
      const created = await conn.newSession('/repo')
      await conn.prompt(created.sessionId, [{ type: 'text', text: 'first' }])
      await conn.prompt(created.sessionId, [{ type: 'text', text: 'second' }])
      expect(events).toEqual([
        `set:${created.sessionId}:model=hy4std`,
        `prompt:${created.sessionId}:hy4std`,
        `prompt:${created.sessionId}:hy4std`,
      ])

      // Resumed session: re-syncs once before next prompt.
      events.length = 0
      await conn.resumeSession(created.sessionId, '/repo')
      await conn.prompt(created.sessionId, [{ type: 'text', text: 'resumed' }])
      expect(events).toEqual([
        `set:${created.sessionId}:model=hy4std`,
        `prompt:${created.sessionId}:hy4std`,
      ])

      // Model-dependent option before first prompt pins model first, then avoids duplicate on prompt.
      events.length = 0
      const withWindow = await conn.newSession('/repo')
      await conn.setConfigOption(withWindow.sessionId, 'context_window', '1000000')
      await conn.prompt(withWindow.sessionId, [{ type: 'text', text: 'after window' }])
      expect(events).toEqual([
        `set:${withWindow.sessionId}:model=hy4std`,
        `set:${withWindow.sessionId}:context_window=1000000`,
        `prompt:${withWindow.sessionId}:hy4std`,
      ])

      // Explicit model switch before first prompt skips any extra initial model sync.
      events.length = 0
      const switched = await conn.newSession('/repo')
      await conn.setConfigOption(switched.sessionId, 'model', 'glm-5.3-flash')
      await conn.prompt(switched.sessionId, [{ type: 'text', text: 'switched' }])
      expect(events).toEqual([
        `set:${switched.sessionId}:model=glm-5.3-flash`,
        `prompt:${switched.sessionId}:glm-5.3-flash`,
      ])
    } finally {
      conn.close()
    }
  })

  it('retries transient CodeBuddy model sync once, fails prompt on persistent RPC error, and proceeds on -32601 over ACP v2 (#6970)', async () => {
    const modelConfig = (value: string) => [
      {
        configId: 'model',
        name: 'Model',
        category: 'model' as const,
        type: 'select' as const,
        currentValue: value,
        options: [
          { value: 'hy4std', name: 'Hy4' },
          { value: 'hy4flash-free', name: 'Hy4 Flash' },
        ],
      },
    ]

    const emitPromptDone = (
      ctx: {
        params: { sessionId: string }
        client: { notify: (method: string, params: unknown) => Promise<void> }
      },
      msgId: string,
    ) => {
      queueMicrotask(() => {
        void (async () => {
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: { sessionUpdate: 'state_update', state: 'running' },
          })
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
          })
        })()
      })
      return { messageId: msgId }
    }

    // 1. Transient failure succeeds on automatic single retry.
    {
      let setAttempts = 0
      const runtimeModels = new Map<string, string>()
      const prompts: string[] = []
      const app = v2Agent({ name: 'codebuddy-v2-retry' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'CodeBuddy', version: '2.191.3' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 'cb-v2-retry-1',
          configOptions: modelConfig('hy4std'),
        }))
        .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
          setAttempts++
          if (setAttempts === 1) {
            throw new V2RequestError(-32603, 'transient v2 model sync error')
          }
          runtimeModels.set(ctx.params.sessionId, String(ctx.params.value))
          return { configOptions: modelConfig(String(ctx.params.value)) }
        })
        .onRequest(v2Methods.agent.session.prompt, (ctx) => {
          prompts.push(runtimeModels.get(ctx.params.sessionId) ?? 'hy4flash-free')
          return emitPromptDone(ctx, 'u-retry-1')
        })

      const conn = AcpV2Connection.connect(inProcessTransport(app), {
        agentId: 'codebuddy',
        name: 'Codebuddy Code',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      })
      try {
        await conn.initialize('0.1.83')
        const opened = await conn.newSession('/repo')
        const res = await conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
        expect(res.stopReason).toBe('end_turn')
        expect(setAttempts).toBe(2)
        expect(prompts).toEqual(['hy4std'])
      } finally {
        conn.close()
      }
    }

    // 2. Persistent RPC error fails first prompt after one retry without calling session/prompt;
    // manual retry succeeds once sync recovers.
    {
      let setAttempts = 0
      const runtimeModels = new Map<string, string>()
      const prompts: string[] = []
      const app = v2Agent({ name: 'codebuddy-v2-fail' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'CodeBuddy', version: '2.191.3' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 'cb-v2-fail-1',
          configOptions: modelConfig('hy4std'),
        }))
        .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
          setAttempts++
          if (setAttempts <= 2) {
            throw new V2RequestError(-32603, 'persistent v2 model sync error')
          }
          runtimeModels.set(ctx.params.sessionId, String(ctx.params.value))
          return { configOptions: modelConfig(String(ctx.params.value)) }
        })
        .onRequest(v2Methods.agent.session.prompt, (ctx) => {
          prompts.push(runtimeModels.get(ctx.params.sessionId) ?? 'hy4flash-free')
          return emitPromptDone(ctx, 'u-fail-retry-1')
        })

      const conn = AcpV2Connection.connect(inProcessTransport(app), {
        agentId: 'codebuddy',
        name: 'Codebuddy Code',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      })
      try {
        await conn.initialize('0.1.83')
        const opened = await conn.newSession('/repo')
        await expect(
          conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }]),
        ).rejects.toMatchObject({
          kind: 'agent_error',
          message: expect.stringContaining('hy4std'),
        })
        expect(setAttempts).toBe(2)
        expect(prompts).toEqual([])

        const retried = await conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
        expect(retried.stopReason).toBe('end_turn')
        expect(setAttempts).toBe(3)
        expect(prompts).toEqual(['hy4std'])
      } finally {
        conn.close()
      }
    }

    // 3. Method not found (-32601) does not retry and allows prompt to proceed, and cancel during sync aborts cleanly.
    {
      let setAttempts = 0
      const prompts: string[] = []
      const app = v2Agent({ name: 'codebuddy-v2-unsupported' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'CodeBuddy', version: '2.191.3' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 'cb-v2-unsup-1',
          configOptions: modelConfig('hy4std'),
        }))
        .onRequest(v2Methods.agent.session.setConfigOption, () => {
          setAttempts++
          throw new V2RequestError(-32601, 'Method not found')
        })
        .onRequest(v2Methods.agent.session.prompt, (ctx) => {
          prompts.push(ctx.params.sessionId)
          return emitPromptDone(ctx, `u-unsup-${prompts.length}`)
        })

      const conn = AcpV2Connection.connect(inProcessTransport(app), {
        agentId: 'codebuddy',
        name: 'Codebuddy Code',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      })
      try {
        await conn.initialize('0.1.83')
        const opened = await conn.newSession('/repo')
        await conn.prompt(opened.sessionId, [{ type: 'text', text: 'first' }])
        await conn.prompt(opened.sessionId, [{ type: 'text', text: 'second' }])
        expect(setAttempts).toBe(1)
        expect(prompts).toEqual(['cb-v2-unsup-1', 'cb-v2-unsup-1'])
      } finally {
        conn.close()
      }
    }

    // 4. Cancel during CodeBuddy model sync aborts cleanly without retrying or sending session/prompt.
    {
      let enteredSync!: () => void
      const syncEntered = new Promise<void>((resolve) => {
        enteredSync = resolve
      })
      let releaseSync!: () => void
      const syncGate = new Promise<void>((resolve) => {
        releaseSync = resolve
      })
      let setAttempts = 0
      const prompts: string[] = []
      const app = v2Agent({ name: 'codebuddy-v2-cancel-sync' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'CodeBuddy', version: '2.191.3' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 'cb-v2-cancel-1',
          configOptions: modelConfig('hy4std'),
        }))
        .onRequest(v2Methods.agent.session.setConfigOption, async () => {
          setAttempts++
          enteredSync()
          await syncGate
          throw new V2RequestError(-32603, 'late failure after cancel')
        })
        .onRequest(v2Methods.agent.session.prompt, (ctx) => {
          prompts.push(ctx.params.sessionId)
          return emitPromptDone(ctx, 'u-cancel-1')
        })

      const conn = AcpV2Connection.connect(inProcessTransport(app), {
        agentId: 'codebuddy',
        name: 'Codebuddy Code',
        traffic: () => {},
        account: () => {},
        ignored: () => {},
        log: () => {},
      })
      try {
        await conn.initialize('0.1.83')
        const opened = await conn.newSession('/repo')
        const prompting = conn.prompt(opened.sessionId, [{ type: 'text', text: 'cancel me' }])
        await syncEntered
        await conn.cancel(opened.sessionId)
        expect((await prompting).stopReason).toBe('cancelled')
        releaseSync()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(setAttempts).toBe(1)
        expect(prompts).toEqual([])
      } finally {
        releaseSync()
        conn.close()
      }
    }
  })

  it('enforces acpModel and GEMINI_MODEL across new, load, resume, fork, hidden tasks, and missing model options (#7540)', async () => {
    const WANTED = 'kettu-1a2b3c/model-v1'
    const GEMINI_WANTED = 'gemini-3.5-flash'
    const v2ModelOption = (current: string, extra?: { value: string; name: string }) => ({
      configId: 'model',
      name: 'Model',
      category: 'model',
      type: 'select' as const,
      currentValue: current,
      options: [
        { value: 'auto', name: 'Auto' },
        { value: WANTED, name: 'model-v1' },
        ...(extra ? [extra] : []),
      ],
    })
    const v2EffortOption = () => ({
      configId: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      type: 'select' as const,
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
      ],
    })

    const connectV2 = (opts: {
      agentId: 'qoder' | 'gemini'
      initialConfig?: ReturnType<typeof v2ModelOption>[] | ReturnType<typeof v2EffortOption>[]
      switchTo: (sessionId: string, value: string) => string | null
    }) => {
      const setCalls: { sessionId: string; configId: string; value: string }[] = []
      const initial = opts.initialConfig ?? [
        v2ModelOption('auto', { value: GEMINI_WANTED, name: 'Gemini 3.5 Flash' }),
      ]
      const app = v2Agent({ name: `provider-v2-${opts.agentId}` })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'Harness', version: '2.0.0' },
          capabilities: { session: { resume: {}, fork: {} } },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 'v2-new',
          configOptions: initial,
        }))
        .onRequest(v2Methods.agent.session.resume, async (ctx) => {
          if (ctx.params.replayFrom) {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: { sessionUpdate: 'replay_complete' as const },
            })
          }
          return { configOptions: initial }
        })
        .onRequest(v2Methods.agent.session.fork, () => ({
          sessionId: 'v2-fork',
          configOptions: initial,
        }))
        .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
          const val = String(ctx.params.value)
          setCalls.push({
            sessionId: ctx.params.sessionId,
            configId: ctx.params.configId,
            value: val,
          })
          const next = opts.switchTo(ctx.params.sessionId, val)
          if (next === null) throw new V2RequestError(-32602, 'Invalid or unavailable model')
          return {
            configOptions: [
              v2ModelOption(next, { value: GEMINI_WANTED, name: 'Gemini 3.5 Flash' }),
            ],
          }
        })
      const { hooks, logs } = makeHooks({ agentId: opts.agentId, name: opts.agentId })
      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      return { conn, setCalls, logs }
    }

    // 1. Required acpModel switches cleanly on newSession, loadSession, resumeSession, forkSession, and hidden tasks.
    {
      const { conn, setCalls } = connectV2({
        agentId: 'qoder',
        switchTo: (_id, value) => value,
      })
      try {
        await conn.initialize('0.1.85')
        const launch = { providerLaunch: { env: {}, acpModel: WANTED } }

        const opened = await conn.newSession('/work', launch)
        expect(opened.config.find((o) => o.id === 'model')?.value).toBe(WANTED)

        const loaded = await conn.loadSession('v2-load', '/work', launch)
        expect(loaded.config.find((o) => o.id === 'model')?.value).toBe(WANTED)

        const resumed = await conn.resumeSession('v2-resume', '/work', launch)
        expect(resumed.config.find((o) => o.id === 'model')?.value).toBe(WANTED)

        const forked = await conn.forkSession('v2-new', '/work', launch)
        expect(forked.config.find((o) => o.id === 'model')?.value).toBe(WANTED)

        const hiddenTitle = await conn.newSession('/work', { ...launch, hidden: 'titles' })
        expect(hiddenTitle.config.find((o) => o.id === 'model')?.value).toBe(WANTED)

        const hiddenFork = await conn.forkSession('v2-new', '/work', { ...launch, hidden: 'side' })
        expect(hiddenFork.config.find((o) => o.id === 'model')?.value).toBe(WANTED)

        expect(setCalls).toEqual([
          { sessionId: 'v2-new', configId: 'model', value: WANTED },
          { sessionId: 'v2-load', configId: 'model', value: WANTED },
          { sessionId: 'v2-resume', configId: 'model', value: WANTED },
          { sessionId: 'v2-fork', configId: 'model', value: WANTED },
          { sessionId: 'v2-new', configId: 'model', value: WANTED },
          { sessionId: 'v2-fork', configId: 'model', value: WANTED },
        ])
      } finally {
        conn.close()
      }
    }

    // 2. Fails closed when harness rejects the model or reports another model after setConfigOption.
    {
      const refusing = connectV2({ agentId: 'qoder', switchTo: () => null })
      try {
        await refusing.conn.initialize('0.1.85')
        await expect(
          refusing.conn.newSession('/work', { providerLaunch: { env: {}, acpModel: WANTED } }),
        ).rejects.toThrow(/did not take the model kettu-1a2b3c\/model-v1/)
        await expect(
          refusing.conn.newSession('/work', {
            hidden: 'titles',
            providerLaunch: { env: {}, acpModel: WANTED },
          }),
        ).rejects.toThrow(/did not take the model/)
      } finally {
        refusing.conn.close()
      }

      const silentFallback = connectV2({ agentId: 'qoder', switchTo: () => 'auto' })
      try {
        await silentFallback.conn.initialize('0.1.85')
        await expect(
          silentFallback.conn.resumeSession('v2-s1', '/work', {
            providerLaunch: { env: {}, acpModel: WANTED },
          }),
        ).rejects.toThrow(/did not take the model/)
      } finally {
        silentFallback.conn.close()
      }
    }

    // 3. Fails closed when required acpModel is set but the harness returns no selectable model option.
    {
      const missingModel = connectV2({
        agentId: 'qoder',
        initialConfig: [v2EffortOption()],
        switchTo: (_id, value) => value,
      })
      try {
        await missingModel.conn.initialize('0.1.85')
        const launch = { providerLaunch: { env: {}, acpModel: WANTED } }
        await expect(missingModel.conn.newSession('/work', launch)).rejects.toThrow(
          /did not take the model/,
        )
        await expect(
          missingModel.conn.newSession('/work', { ...launch, hidden: 'titles' }),
        ).rejects.toThrow(/did not take the model/)
        await expect(missingModel.conn.loadSession('v2-s1', '/work', launch)).rejects.toThrow(
          /did not take the model/,
        )
        await expect(missingModel.conn.resumeSession('v2-s1', '/work', launch)).rejects.toThrow(
          /did not take the model/,
        )
        await expect(missingModel.conn.forkSession('v2-s1', '/work', launch)).rejects.toThrow(
          /did not take the model/,
        )

        // Hidden probes without providerLaunch still succeed with no model option.
        const probe = await missingModel.conn.newSession('/work', { hidden: 'options' })
        expect(probe.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
      } finally {
        missingModel.conn.close()
      }
    }

    // 4. GEMINI_MODEL aligns Gemini CLI across open/load/resume/fork/hidden tasks, degrades softly on error/missing option, and does not apply to non-Gemini agents.
    {
      const gemini = connectV2({
        agentId: 'gemini',
        switchTo: (_id, value) => value,
      })
      try {
        await gemini.conn.initialize('0.1.85')
        const launch = { providerLaunch: { env: { GEMINI_MODEL: GEMINI_WANTED } } }
        expect((await gemini.conn.newSession('/work', launch)).config[0]?.value).toBe(GEMINI_WANTED)
        expect((await gemini.conn.loadSession('g-load', '/work', launch)).config[0]?.value).toBe(
          GEMINI_WANTED,
        )
        expect(
          (await gemini.conn.resumeSession('g-resume', '/work', launch)).config[0]?.value,
        ).toBe(GEMINI_WANTED)
        expect((await gemini.conn.forkSession('v2-new', '/work', launch)).config[0]?.value).toBe(
          GEMINI_WANTED,
        )
        expect(
          (await gemini.conn.newSession('/work', { ...launch, hidden: 'titles' })).config[0]?.value,
        ).toBe(GEMINI_WANTED)
      } finally {
        gemini.conn.close()
      }

      const geminiSoftError = connectV2({ agentId: 'gemini', switchTo: () => null })
      try {
        await geminiSoftError.conn.initialize('0.1.85')
        const opened = await geminiSoftError.conn.newSession('/work', {
          providerLaunch: { env: { GEMINI_MODEL: GEMINI_WANTED } },
        })
        expect(opened.config[0]?.value).toBe('auto')
        expect(geminiSoftError.logs.some((entry) => entry.level === 'warn')).toBe(true)
      } finally {
        geminiSoftError.conn.close()
      }

      const geminiMissingModel = connectV2({
        agentId: 'gemini',
        initialConfig: [v2EffortOption()],
        switchTo: (_id, value) => value,
      })
      try {
        await geminiMissingModel.conn.initialize('0.1.85')
        const opened = await geminiMissingModel.conn.newSession('/work', {
          providerLaunch: { env: { GEMINI_MODEL: GEMINI_WANTED } },
        })
        expect(opened.config.find((o) => o.id === 'thought_level')?.value).toBe('medium')
      } finally {
        geminiMissingModel.conn.close()
      }

      const nonGemini = connectV2({ agentId: 'qoder', switchTo: (_id, value) => value })
      try {
        await nonGemini.conn.initialize('0.1.85')
        const opened = await nonGemini.conn.newSession('/work', {
          providerLaunch: { env: { GEMINI_MODEL: GEMINI_WANTED } },
        })
        expect(nonGemini.setCalls).toEqual([])
        expect(opened.config[0]?.value).toBe('auto')
      } finally {
        nonGemini.conn.close()
      }

      // Already on wanted model: does not issue a redundant setConfigOption call.
      const alreadyAligned = connectV2({
        agentId: 'qoder',
        initialConfig: [v2ModelOption(WANTED)],
        switchTo: () => null,
      })
      try {
        await alreadyAligned.conn.initialize('0.1.85')
        const opened = await alreadyAligned.conn.newSession('/work', {
          providerLaunch: { env: {}, acpModel: WANTED },
        })
        expect(alreadyAligned.setCalls).toEqual([])
        expect(opened.config[0]?.value).toBe(WANTED)
      } finally {
        alreadyAligned.conn.close()
      }

      // 5. Driver-owned provider launches (such as Cline SDK) fail closed on ACP v2 too.
      const clineBlocked = connectV2({
        agentId: 'qoder',
        switchTo: (_id, value) => value,
      })
      try {
        await clineBlocked.conn.initialize('0.1.85')
        const clineLaunch = {
          providerLaunch: {
            env: {},
            clineProvider: {
              providerId: 'openai-compatible' as const,
              name: 'Custom',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'sk-test',
              headers: {},
              model: WANTED,
              models: [{ id: WANTED, name: 'model-v1', reasoning: false, images: false }],
            },
          },
        }
        await expect(clineBlocked.conn.newSession('/work', clineLaunch)).rejects.toThrow()
        await expect(clineBlocked.conn.loadSession('v2-s1', '/work', clineLaunch)).rejects.toThrow()
        await expect(
          clineBlocked.conn.resumeSession('v2-s1', '/work', clineLaunch),
        ).rejects.toThrow()
        await expect(clineBlocked.conn.forkSession('v2-s1', '/work', clineLaunch)).rejects.toThrow()
      } finally {
        clineBlocked.conn.close()
      }
    }
  })

  it('tags agy type=command skills via disk scan across setup backfill, updates, subagents, hidden probes, and hooks.env.HOME (#7865)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-v2-skills-'))
    try {
      const cwd = path.join(root, 'repo')
      const home = path.join(root, 'home')
      await mkdir(path.join(cwd, '.gemini', 'config', 'skills', 'agy-local'), { recursive: true })
      await writeFile(
        path.join(cwd, '.gemini', 'config', 'skills', 'agy-local', 'SKILL.md'),
        '---\nname: agy-local\ndescription: Agy workspace config skill\n---\nBody',
      )
      await mkdir(path.join(cwd, '.agent', 'skills', 'agy-agent-dir'), { recursive: true })
      await writeFile(
        path.join(cwd, '.agent', 'skills', 'agy-agent-dir', 'SKILL.md'),
        '---\nname: agy-agent-dir\ndescription: Agy workspace .agent skill\n---\nBody',
      )
      await mkdir(path.join(home, '.gemini', 'config', 'skills', 'agy-global'), { recursive: true })
      await writeFile(
        path.join(home, '.gemini', 'config', 'skills', 'agy-global', 'SKILL.md'),
        '---\nname: agy-global\ndescription: Agy user config skill\n---\nBody',
      )

      let clientCtx: { notify: (method: string, params: unknown) => Promise<void> } | null = null
      let newCount = 0
      const app = v2Agent({ name: 'antigravity' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'antigravity', version: '2.0.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, (ctx) => {
          clientCtx = ctx.client
          return {
            sessionId: `s-antigravity-${++newCount}`,
            availableCommands: [
              { name: 'agy-local', description: 'local', type: 'command' },
              { name: 'agy-agent-dir', description: 'agent dir', type: 'command' },
              { name: 'agy-global', description: 'global', type: 'command' },
              { name: 'plan', description: 'builtin cmd', type: 'command' },
            ],
          }
        })
        .onRequest(v2Methods.agent.session.resume, (ctx) => {
          clientCtx = ctx.client
          if (ctx.params.sessionId === 's-empty-antigravity') return {}
          return {
            availableCommands: [
              { name: 'agy-global', description: 'global', type: 'command' },
              { name: 'compact', description: 'builtin cmd', type: 'command' },
            ],
          }
        })
        .onRequest(v2Methods.agent.session.fork, (ctx) => {
          clientCtx = ctx.client
          return {
            sessionId: 's-antigravity-fork',
            availableCommands: [
              { name: 'agy-global', description: 'global', type: 'command' },
              { name: 'plan', description: 'builtin cmd', type: 'command' },
            ],
          }
        })

      const { hooks } = makeHooks({ agentId: 'antigravity', env: { HOME: home } })
      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      try {
        await conn.initialize('2.0.0')
        const { sessionId } = await conn.newSession(cwd)
        const { target, context } = makeTarget()
        conn.register(sessionId, target)

        await vi.waitFor(() => {
          const actual = Object.fromEntries(
            context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          )
          expect(actual).toEqual({
            'agy-local': 'skill',
            'agy-agent-dir': 'skill',
            'agy-global': 'skill',
            plan: undefined,
          })
        })

        await clientCtx!.notify(v2Methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'agy-global', description: 'global', type: 'command' },
              { name: 'compact', description: 'builtin cmd', type: 'command' },
            ],
          },
        })
        await vi.waitFor(() => {
          const actual = Object.fromEntries(
            context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          )
          expect(actual).toEqual({ 'agy-global': 'skill', compact: undefined })
        })

        // Registered subagents inherit their parent session's cwd for skill tagging.
        await clientCtx!.notify(v2Methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 's-child',
          },
        })
        const childTarget = makeTarget()
        conn.register('s-child', childTarget.target)
        await clientCtx!.notify(v2Methods.client.session.update, {
          sessionId: 's-child',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'agy-local', description: 'local', type: 'command' },
              { name: 'plan', description: 'cmd', type: 'command' },
            ],
          },
        })
        await vi.waitFor(() => {
          const actual = Object.fromEntries(
            childTarget.context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          )
          expect(actual).toEqual({ 'agy-local': 'skill', plan: undefined })
        })

        // Hidden probe and fork sessions also tag discovered skills.
        const hiddenProbe = await conn.newSession(cwd, { hidden: 'options' })
        const hiddenTarget = makeTarget()
        conn.register(hiddenProbe.sessionId, hiddenTarget.target)
        expect(
          Object.fromEntries(
            hiddenTarget.context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          ),
        ).toEqual({
          'agy-local': 'skill',
          'agy-agent-dir': 'skill',
          'agy-global': 'skill',
          plan: undefined,
        })

        const forked = await conn.forkSession(sessionId, cwd)
        const forkTarget = makeTarget()
        conn.register(forked.sessionId, forkTarget.target)
        expect(
          Object.fromEntries(
            forkTarget.context().thread.session.commands.map((cmd) => [cmd.name, cmd.kind]),
          ),
        ).toEqual({ 'agy-global': 'skill', plan: undefined })

        const emptyId = 's-empty-antigravity'
        const emptyTarget = makeTarget()
        await conn.resumeSession(emptyId, cwd)
        conn.register(emptyId, emptyTarget.target)
        expect(emptyTarget.context().thread.session.commands).toEqual([])
      } finally {
        conn.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('re-tags mid-resume v2 commands once when resumeSession hits an existing disk cache (#7865)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-v2-skills-cache-'))
    try {
      const cwd = path.join(root, 'repo')
      const home = path.join(root, 'home')
      await mkdir(path.join(cwd, '.gemini', 'config', 'skills', 'cached-skill'), {
        recursive: true,
      })
      await writeFile(
        path.join(cwd, '.gemini', 'config', 'skills', 'cached-skill', 'SKILL.md'),
        '---\nname: cached-skill\ndescription: Cached agy skill\n---\nBody',
      )

      const app = v2Agent({ name: 'antigravity' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'antigravity', version: '2.0.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 's-warm',
          availableCommands: [{ name: 'cached-skill', description: 'skill', type: 'command' }],
        }))
        .onRequest(v2Methods.agent.session.resume, async (ctx) => {
          await ctx.client.notify(v2Methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                { name: 'cached-skill', description: 'skill', type: 'command' },
                { name: 'plan', description: 'cmd', type: 'command' },
              ],
            },
          })
          return {
            availableCommands: [
              { name: 'cached-skill', description: 'skill', type: 'command' },
              { name: 'plan', description: 'cmd', type: 'command' },
            ],
          }
        })

      const { hooks } = makeHooks({ agentId: 'antigravity', env: { HOME: home } })
      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      try {
        await conn.initialize('2.0.0')
        const warm = await conn.newSession(cwd)
        const warmTarget = makeTarget()
        conn.register(warm.sessionId, warmTarget.target)
        await vi.waitFor(() => {
          expect(warmTarget.context().thread.session.commands).toEqual([
            { name: 'cached-skill', description: 'skill', kind: 'skill' },
          ])
        })

        const secondTarget = makeTarget()
        const appliedSnapshots: unknown[] = []
        const wrappedTarget: SessionTarget = {
          ...secondTarget.target,
          apply: (output) => {
            for (const patch of output.patches) {
              if (patch.op === 'session.update' && patch.changes.commands) {
                appliedSnapshots.push(patch.changes.commands)
              }
            }
            secondTarget.target.apply(output)
          },
        }
        conn.register('s-2', wrappedTarget)
        await conn.resumeSession('s-2', cwd)
        expect(appliedSnapshots).toEqual([
          [
            { name: 'cached-skill', description: 'skill', kind: 'skill' },
            { name: 'plan', description: 'cmd' },
          ],
          [
            { name: 'cached-skill', description: 'skill', kind: 'skill' },
            { name: 'plan', description: 'cmd' },
          ],
        ])
        expect(secondTarget.context().thread.session.commands).toEqual([
          { name: 'cached-skill', description: 'skill', kind: 'skill' },
          { name: 'plan', description: 'cmd' },
        ])
      } finally {
        conn.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('tags plugin-provided agy skills and _meta skill commands in ACP v2 without scan race (#7234)', async () => {
    const mappedMeta = mapV2Commands(
      [
        { name: 'compact', description: 'Compact', type: 'command' },
        {
          name: 'meta-skill',
          description: 'Meta skill',
          type: 'command',
          _meta: { kind: 'skill' },
        } as unknown as Parameters<typeof mapV2Commands>[0] extends
          readonly (infer U)[] | null | undefined
          ? U
          : never,
        { name: 'dup-skill', description: 'First copy', type: 'command' },
        { name: 'dup-skill', description: 'Second copy', type: 'skill' },
      ],
      undefined,
    )
    expect(mappedMeta).toEqual([
      { name: 'compact', description: 'Compact' },
      { name: 'meta-skill', description: 'Meta skill', kind: 'skill' },
      { name: 'dup-skill', description: 'First copy', kind: 'skill' },
    ])

    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-v2-plugin-skills-'))
    try {
      const cwd = path.join(root, 'bot-workspace')
      const home = path.join(root, 'home')
      const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'team-kit')
      await mkdir(cwd, { recursive: true })
      await mkdir(path.join(pluginDir, 'skills', 'triage-s'), { recursive: true })
      await writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'team-kit' }))
      await writeFile(
        path.join(pluginDir, 'skills', 'triage-s', 'SKILL.md'),
        '---\nname: issue-triage\ndescription: Triage issues\n---\nBody',
      )

      const app = v2Agent({ name: 'antigravity' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'antigravity', version: '2.0.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 's-v2-plug',
          availableCommands: [
            { name: 'compact', description: 'Compact', type: 'command' },
            { name: 'issue-triage', description: 'Triage issues', type: 'command' },
            { name: 'team-kit:issue-triage', description: 'Qualified triage', type: 'command' },
          ],
        }))

      const { hooks } = makeHooks({ agentId: 'antigravity', env: { HOME: home } })
      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      try {
        await conn.initialize('2.0.0')
        const { sessionId } = await conn.newSession(cwd)
        const { target, context } = makeTarget()
        conn.register(sessionId, target)
        // Cold newSession already awaited the disk scan, so commands are tagged immediately on register.
        expect(context().thread.session.commands).toEqual([
          { name: 'compact', description: 'Compact' },
          { name: 'issue-triage', description: 'Triage issues', kind: 'skill' },
          { name: 'team-kit:issue-triage', description: 'Qualified triage', kind: 'skill' },
        ])
      } finally {
        conn.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    [
      '<SYSTEM_MESSAGE> blocks (#7856)',
      [
        'user',
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
        '',
        '<SYSTEM_MESSAGE>',
        '[Message] timestamp=2026-12-07T13:37:52Z sender=s-v2/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task finished',
        '</SYSTEM_MESSAGE>',
      ].join('\n'),
      0,
    ],
    [
      'made-up user turns (#8579)',
      [
        '<USER_REQUEST>',
        'Kettu: the turn (round 1) you asked the Codex session s-fake for has ended.',
        '</USER_REQUEST>',
        '<ADDITIONAL_METADATA>',
        'The current local time is: 2026-01-02T03:04:05+08:00.',
        '</ADDITIONAL_METADATA>',
      ].join('\n'),
      3,
    ],
  ])(
    'strips leaked %s in ACP v2 streaming, whole messages, and replay only for Antigravity',
    async (_name, leaked, removed) => {
      const fencedExample = ['```text', leaked, '```'].join('\n')

      async function runWithAgent(agentId: 'antigravity' | 'gemini') {
        let promptCalls = 0
        const app = v2Agent({ name: 'ACP v2 Test Agent' })
          .onRequest(v2Methods.agent.initialize, () => ({
            protocolVersion: 2,
            info: { name: 'ACP v2 Test Agent', version: '2.0.0' },
            capabilities: { session: {} },
          }))
          .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-v2-sys' }))
          .onRequest(v2Methods.agent.session.resume, async (ctx) => {
            if (ctx.params.replayFrom) {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'agent_message',
                  messageId: 'm-replay',
                  content: [{ type: 'text', text: `Replayed text.\n${leaked}` }],
                },
              })
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: { sessionUpdate: 'replay_complete' },
              })
            }
            return {}
          })
          .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
            promptCalls += 1
            const call = promptCalls
            setTimeout(() => {
              void (async () => {
                if (call === 1) {
                  const payload = `Done:\n${fencedExample}\n${leaked}`
                  for (let i = 0; i < payload.length; i += 9) {
                    await ctx.client.notify(v2Methods.client.session.update, {
                      sessionId: ctx.params.sessionId,
                      update: {
                        sessionUpdate: 'agent_message_chunk',
                        messageId: 'm-1',
                        content: { type: 'text', text: payload.slice(i, i + 9) },
                      },
                    })
                  }
                } else {
                  await ctx.client.notify(v2Methods.client.session.update, {
                    sessionId: ctx.params.sessionId,
                    update: {
                      sessionUpdate: 'agent_message',
                      messageId: 'm-2',
                      content: [{ type: 'text', text: `Whole message.\n${leaked}` }],
                    },
                  })
                }
                await ctx.client.notify(v2Methods.client.session.update, {
                  sessionId: ctx.params.sessionId,
                  update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
                })
              })()
            }, 0)
            return { messageId: `u-${call}` }
          })

        const state = makeTarget()
        const { hooks, logs } = makeHooks({ agentId })
        const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
        try {
          await conn.initialize('2.0.0')
          const { sessionId } = await conn.newSession('/repo')
          conn.register(sessionId, state.target)
          await conn.prompt(sessionId, [{ type: 'text', text: 'turn 1' }])
          await conn.prompt(sessionId, [{ type: 'text', text: 'turn 2' }])

          const replayState = makeTarget()
          const replayTarget: SessionTarget = {
            ...replayState.target,
            context: () => ({ ...replayState.target.context(), replaying: true }),
          }
          conn.register('s-v2-replay', replayTarget)
          await conn.loadSession('s-v2-replay', '/repo')

          const markdowns = (t: ReturnType<typeof makeTarget>) =>
            t
              .entries()
              .filter((e): e is Extract<typeof e, { kind: 'agent' }> => e.kind === 'agent')
              .map((e) => e.markdown)

          const counts = logs
            .filter((entry) => entry.message === 'agy made-up user turns removed')
            .map((entry) => entry.data?.['count'] as number)
          expect(JSON.stringify(logs)).not.toContain('s-fake')
          return {
            live: markdowns(state),
            replay: markdowns(replayState),
            removed: counts.reduce((sum, count) => sum + count, 0),
          }
        } finally {
          conn.close()
        }
      }

      const agyResult = await runWithAgent('antigravity')
      expect(agyResult.live).toEqual([`Done:\n${fencedExample}`, 'Whole message.'])
      expect(agyResult.replay).toEqual(['Replayed text.'])
      expect(agyResult.removed).toBe(removed)

      const geminiResult = await runWithAgent('gemini')
      expect(geminiResult.live).toEqual([
        `Done:\n${fencedExample}\n${leaked}`,
        'Whole message.\n' + leaked,
      ])
      expect(geminiResult.removed).toBe(0)
      expect(geminiResult.replay).toEqual([`Replayed text.\n${leaked}`])
    },
  )

  it('strips <USER_SETTINGS_CHANGE> in ACP v2, warns once when empty or > 4 KB, and avoids double-counting full snapshots (#11690)', async () => {
    const settingsBlock = [
      '<USER_SETTINGS_CHANGE>',
      'The user changed setting `Model Selection` from None to Gemini.',
      '</USER_SETTINGS_CHANGE>',
    ].join('\n')
    const mediumFlood = `${settingsBlock}\n`.repeat(25) // ~2.8 KB (< 4 KB; double-counting would exceed 4 KB)
    const bigFlood = `${settingsBlock}\n`.repeat(60) // > 4 KB
    expect(Buffer.byteLength(mediumFlood, 'utf8')).toBeGreaterThan(2_100)
    expect(Buffer.byteLength(mediumFlood, 'utf8')).toBeLessThan(4_096)
    expect(Buffer.byteLength(bigFlood, 'utf8')).toBeGreaterThan(4_096)

    let promptCalls = 0
    const app = v2Agent({ name: 'ACP v2 Test Agent' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'ACP v2 Test Agent', version: '2.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-v2-11690' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        promptCalls += 1
        const call = promptCalls
        setTimeout(() => {
          void (async () => {
            if (call === 1) {
              // Stream ~2.8 KB then send a full agent_message snapshot for the SAME messageId.
              const payload = `Reply 1.\n${mediumFlood}`
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'm-same',
                  content: { type: 'text', text: payload },
                },
              })
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'agent_message',
                  messageId: 'm-same',
                  content: [{ type: 'text', text: payload }],
                },
              })
            } else if (call === 2) {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'm-empty',
                  content: { type: 'text', text: `${settingsBlock}\n` },
                },
              })
            } else {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'm-big',
                  content: { type: 'text', text: `Reply 3.\n${bigFlood}` },
                },
              })
            }
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: `u-${call}` }
      })

    const state = makeTarget()
    const { hooks } = makeHooks({ agentId: 'antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    try {
      await conn.initialize('2.0.0')
      const { sessionId } = await conn.newSession('/repo')
      conn.register(sessionId, state.target)

      const warnings = () =>
        state
          .entries()
          .filter(
            (e): e is Extract<typeof e, { kind: 'notice' }> =>
              e.kind === 'notice' && e.severity === 'warning',
          )

      // Turn 1: ~2.8 KB streamed + replaced by same-messageId snapshot stays quiet (not double-counted).
      await conn.prompt(sessionId, [{ type: 'text', text: 'turn 1' }])
      expect(warnings()).toHaveLength(0)

      // Turn 2: stripping leaves nothing -> emits 1 warning notice.
      await conn.prompt(sessionId, [{ type: 'text', text: 'turn 2' }])
      expect(warnings()).toHaveLength(1)
      expect(warnings()[0]!.description).toContain('/compact')

      // Turn 3: > 4 KB flood alongside reply -> emits 1 warning notice.
      await conn.prompt(sessionId, [{ type: 'text', text: 'turn 3' }])
      expect(warnings()).toHaveLength(2)
      expect(warnings()[1]!.description).toContain('/compact')
    } finally {
      conn.close()
    }
  })

  it('preserves full PowerShell hook failure command, exit code, and stderr from rawOutput when ACP v2 omits content (#7029)', () => {
    const state = makeTarget()
    const fullCommand =
      'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\alice\\hooks\\check-workflow.ps1"'
    const stderr = 'Execution policy blocked check-workflow.ps1'

    const mapped = mapV2SessionUpdate(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'v2-hook-fail',
        title: 'Hook failed: powershell.exe -NoProfile -NonInterac…',
        kind: 'other',
        status: 'failed',
        content: [],
        rawOutput: {
          hookEvent: 'PreToolUse',
          command: fullCommand,
          exitCode: 1,
          stderr,
        },
      } as unknown as Parameters<typeof mapV2SessionUpdate>[0],
      state.context(),
    )
    state.target.apply(mapped)

    const entry = state.entries()[0]
    expect(entry).toMatchObject({
      kind: 'tool',
      status: 'failed',
      rawInput: fullCommand,
    })
    if (entry?.kind === 'tool') {
      const markdown = entry.content[0]?.type === 'markdown' ? entry.content[0].markdown : ''
      expect(markdown).toContain('Hook: PreToolUse')
      expect(markdown).toContain('Exit code: 1')
      expect(markdown).toContain(stderr)
    }
  })

  it('normalizes Antigravity ACP v2 MCP tool calls with kind execute and empty {} args (#8342)', async () => {
    const app = v2Agent({ name: 'Antigravity ACP Server' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '2.0.0' },
        capabilities: { session: {}, mcp: { http: {} } },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-v2-mcp' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'v2-mcp-1',
                name: 'mcp_my_docs_list_pages',
                title: 'Run mcp_my_docs_list_pages',
                kind: 'execute',
                status: 'in_progress',
                rawInput: {},
              } as never,
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'v2-mcp-2',
                name: 'call_mcp_tool',
                title: 'Run call_mcp_tool',
                kind: 'execute',
                status: 'in_progress',
                rawInput: {
                  ServerName: 'figma',
                  ToolName: 'get_file',
                  Arguments: {},
                },
              } as never,
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'v2-mcp-2',
                kind: 'execute',
                status: 'completed',
              } as never,
            })
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: 'u-1' }
      })

    const state = makeTarget()
    const { hooks } = makeHooks({ agentId: 'antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    try {
      await conn.initialize('2.0.0')
      const { sessionId } = await conn.newSession('/repo', {
        mcpServers: [{ type: 'http', name: 'my_docs', url: 'http://127.0.0.1:1/mcp', headers: [] }],
      })
      conn.register(sessionId, state.target)
      await conn.prompt(sessionId, [{ type: 'text', text: 'go' }])

      expect(
        state
          .entries()
          .map((entry) =>
            entry.kind === 'tool'
              ? { title: entry.title, toolKind: entry.toolKind, rawInput: entry.rawInput }
              : entry.kind,
          ),
      ).toEqual([
        { title: 'mcp__my_docs__list_pages', toolKind: 'other', rawInput: '{}' },
        { title: 'mcp__figma__get_file', toolKind: 'other', rawInput: '{}' },
      ])
    } finally {
      conn.close()
    }
  })

  it('forwards mcpTool provenance on Antigravity ACP v2 permission requests (#8541)', async () => {
    const app = v2Agent({ name: 'Antigravity ACP Server' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'Antigravity ACP Server', version: '2.0.0' },
        capabilities: { session: {}, mcp: { http: {} } },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 's-v2-mcp-perm' }))
      .onRequest(v2Methods.agent.session.prompt, async (ctx) => {
        setTimeout(() => {
          void (async () => {
            await ctx.client.request(v2Methods.client.session.requestPermission, {
              sessionId: ctx.params.sessionId,
              title: 'Run mcp_my_docs_list_pages',
              subject: {
                type: 'tool_call',
                toolCall: {
                  toolCallId: 'v2-perm-1',
                  name: 'mcp_my_docs_list_pages',
                  title: 'Run mcp_my_docs_list_pages',
                  kind: 'execute',
                  rawInput: { page: 1 },
                },
              },
              options: [
                { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
              ],
            } as never)
            await ctx.client.request(v2Methods.client.session.requestPermission, {
              sessionId: ctx.params.sessionId,
              title: 'Run call_mcp_tool',
              subject: {
                type: 'tool_call',
                toolCall: {
                  toolCallId: 'v2-perm-2',
                  name: 'call_mcp_tool',
                  title: 'Run call_mcp_tool',
                  kind: 'execute',
                  rawInput: {
                    ServerName: 'figma',
                    ToolName: 'get_file',
                    Arguments: { fileKey: 'abc' },
                  },
                },
              },
              options: [
                { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
              ],
            } as never)
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: 'u-1' }
      })

    const state = makeTarget({
      onPermission: async () => ({ optionId: 'allow' }),
    })
    const { hooks } = makeHooks({ agentId: 'antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    try {
      await conn.initialize('2.0.0')
      const { sessionId } = await conn.newSession('/repo', {
        mcpServers: ['my_docs', 'figma'].map((name) => ({
          type: 'http' as const,
          name,
          url: 'http://127.0.0.1:1/mcp',
          headers: [],
        })),
      })
      conn.register(sessionId, state.target)
      await conn.prompt(sessionId, [{ type: 'text', text: 'go' }])

      expect(state.permissions.map((p) => p.mcpTool)).toEqual([
        { server: 'my_docs', tool: 'list_pages', rawInput: { page: 1 } },
        { server: 'figma', tool: 'get_file', rawInput: { fileKey: 'abc' } },
      ])
    } finally {
      conn.close()
    }
  })

  it('forces clean session/resume with fresh mcpServers before next turn after an unexpected agy v2 server restart (#11321)', async () => {
    const RESTART_TEXT =
      '[Notice] All your subagents and background tasks have been stopped due to server restart.'
    const kettuServer = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:43125/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer kettu-v2-token' }],
    }
    const resumeCalls: Array<{ sessionId: string; mcpServers: unknown; replayFrom: unknown }> = []
    const events: string[] = []
    let promptCount = 0

    const app = v2Agent({ name: 'antigravity-v2-restart' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'antigravity', version: '2.0.0' },
        capabilities: {
          session: { mcp: { http: {} } },
        },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({
        sessionId: 'agy-v2-restart-1',
      }))
      .onRequest(v2Methods.agent.session.resume, (ctx) => {
        events.push('resume')
        resumeCalls.push({
          sessionId: ctx.params.sessionId,
          mcpServers: ctx.params.mcpServers,
          replayFrom: ctx.params.replayFrom,
        })
        return {}
      })
      .onRequest(v2Methods.agent.session.prompt, (ctx) => {
        promptCount++
        const turn = promptCount
        events.push(`prompt-${turn}`)
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            if (turn === 1) {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'session_message',
                  messageId: 'v2-restart-1',
                  content: [{ type: 'text', text: RESTART_TEXT }],
                },
              })
            } else if (turn === 2) {
              // Spurious notice from the cleanly re-attached server must not loop re-attach.
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'notice',
                  severity: 'warning',
                  title: RESTART_TEXT,
                },
              })
            }
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: `u-${turn}` }
      })
      .onRequest(v2Methods.agent.session.close, () => ({}))

    const state = makeTarget()
    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    try {
      await conn.initialize('2.0.0')
      const { sessionId } = await conn.newSession('/repo', { mcpServers: [kettuServer] })
      conn.register(sessionId, state.target)

      await conn.prompt(sessionId, [{ type: 'text', text: 'turn 1' }])
      expect(resumeCalls).toHaveLength(0)

      await conn.prompt(sessionId, [{ type: 'text', text: 'turn 2' }])
      expect(resumeCalls).toHaveLength(1)
      expect(resumeCalls[0]).toEqual({
        sessionId: 'agy-v2-restart-1',
        mcpServers: [
          {
            type: 'http',
            name: 'kettu',
            url: 'http://127.0.0.1:43125/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer kettu-v2-token' }],
          },
        ],
        replayFrom: undefined,
      })
      expect(events).toEqual(['prompt-1', 'resume', 'prompt-2'])

      await conn.prompt(sessionId, [{ type: 'text', text: 'turn 3' }])
      expect(resumeCalls).toHaveLength(1)
      expect(events).toEqual(['prompt-1', 'resume', 'prompt-2', 'prompt-3'])
    } finally {
      conn.close()
    }
  })

  it('falls back to muted replayFrom start with fresh mcpServers during agy v2 restart re-attach (#11321)', async () => {
    const RESTART_TEXT =
      'All your subagents and background tasks have been stopped due to server restart.'
    const kettuServer = {
      type: 'http' as const,
      name: 'kettu',
      url: 'http://127.0.0.1:43126/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer kettu-v2-fallback' }],
    }
    const resumeCalls: Array<{ replayFrom: unknown; mcpServers: unknown }> = []
    let promptCount = 0

    const app = v2Agent({ name: 'antigravity-v2-restart-fallback' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'antigravity', version: '2.0.0' },
        capabilities: {
          session: { mcp: { http: {} } },
        },
      }))
      .onRequest(v2Methods.agent.session.new, () => ({ sessionId: 'agy-v2-fallback-1' }))
      .onRequest(v2Methods.agent.session.resume, async (ctx) => {
        resumeCalls.push({
          replayFrom: ctx.params.replayFrom,
          mcpServers: ctx.params.mcpServers,
        })
        if (!ctx.params.replayFrom) {
          throw new V2RequestError(
            -32603,
            `Failed to read session ${ctx.params.sessionId}; retry, or load it with session/load`,
          )
        }
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'replayed-1',
            content: { type: 'text', text: 'Replayed history text' },
          },
        })
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: { sessionUpdate: 'replay_complete' },
        })
        return {}
      })
      .onRequest(v2Methods.agent.session.prompt, (ctx) => {
        promptCount++
        const turn = promptCount
        setTimeout(() => {
          void (async () => {
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'running' },
            })
            if (turn === 1) {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'notice',
                  severity: 'warning',
                  title: RESTART_TEXT,
                },
              })
            } else {
              await ctx.client.notify(v2Methods.client.session.update, {
                sessionId: ctx.params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'fresh-2',
                  content: { type: 'text', text: 'Fresh v2 reply' },
                },
              })
            }
            await ctx.client.notify(v2Methods.client.session.update, {
              sessionId: ctx.params.sessionId,
              update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
            })
          })()
        }, 0)
        return { messageId: `u-${turn}` }
      })
      .onRequest(v2Methods.agent.session.close, () => ({}))

    const state = makeTarget()
    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    try {
      await conn.initialize('2.0.0')
      const { sessionId } = await conn.newSession('/repo', { mcpServers: [kettuServer] })
      conn.register(sessionId, state.target)

      await conn.prompt(sessionId, [{ type: 'text', text: 'turn 1' }])
      await conn.prompt(sessionId, [{ type: 'text', text: 'turn 2' }])

      expect(resumeCalls).toHaveLength(2)
      expect(resumeCalls[1]).toEqual({
        replayFrom: { type: 'start' },
        mcpServers: [
          {
            type: 'http',
            name: 'kettu',
            url: 'http://127.0.0.1:43126/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer kettu-v2-fallback' }],
          },
        ],
      })
      expect(
        state
          .entries()
          .filter((e) => e.kind === 'agent')
          .map((e) => e.markdown),
      ).toEqual(['Fresh v2 reply'])
    } finally {
      conn.close()
    }
  })

  it('replays bare /compact as a compaction divider with pending usage in agy v2', async () => {
    const app = v2Agent({ name: 'antigravity-v2-replay-compact' })
      .onRequest(v2Methods.agent.initialize, () => ({
        protocolVersion: 2,
        info: { name: 'antigravity', version: '2.0.0' },
        capabilities: { session: {} },
      }))
      .onRequest(v2Methods.agent.session.resume, async (ctx) => {
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'user_message',
            messageId: 'u-1',
            content: [{ type: 'text', text: 'First question' }],
          },
        })
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a-1',
            content: { type: 'text', text: 'First answer' },
          },
        })
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'user_message',
            messageId: 'u-compact',
            content: [{ type: 'text', text: '/compact' }],
          },
        })
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 492_000,
            size: 1_048_576,
          },
        })
        await ctx.client.notify(v2Methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: { sessionUpdate: 'replay_complete' },
        })
        return {}
      })
      .onRequest(v2Methods.agent.session.close, () => ({}))

    let replaying = true
    const state = makeTarget()
    const origCtx = state.target.context.bind(state.target)
    state.target.context = () => ({ ...origCtx(), replaying })
    const { hooks } = makeHooks({ agentId: 'antigravity', name: 'Google Antigravity' })
    const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
    try {
      await conn.initialize('2.0.0')
      conn.register('agy-v2-compact-1', state.target)
      await conn.loadSession('agy-v2-compact-1', '/repo')
      replaying = false
      expect(state.entries().map((entry) => entry.kind)).toEqual(['user', 'agent', 'compaction'])
      expect(state.entries()[2]).toMatchObject({
        kind: 'compaction',
        status: 'completed',
        summary: '',
      })
      expect(state.target.context().thread.session.usage).toMatchObject({
        used: 0,
        size: 1_048_576,
        pending: true,
      })
    } finally {
      conn.close()
    }
  })

  it('filters Factory Droid no-plan customModels on ACP v2 open and restores official choices on plan promotion', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-v2-droid-'))
    try {
      await mkdir(path.join(root, '.factory'), { recursive: true })
      await writeFile(
        path.join(root, '.factory', 'settings.json'),
        JSON.stringify({
          customModels: [
            {
              id: 'custom:v2-relay',
              model: 'deepseek-v3',
              displayName: 'V2 Relay DeepSeek',
              baseUrl: 'https://relay.example.com/v1',
              provider: 'generic-chat-completion-api',
            },
          ],
        }),
        'utf8',
      )

      const setOptionCalls: Array<{ configId: string; value: string }> = []
      const initialConfigOptions = [
        {
          configId: 'model',
          name: 'Model',
          category: 'model' as const,
          type: 'select' as const,
          currentValue: 'claude-opus-4-6',
          options: [
            { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
            { value: 'gpt-5.4', name: 'GPT-5.4' },
            { value: 'custom:v2-relay', name: 'deepseek-v3' },
          ],
        },
      ]
      const app = v2Agent({ name: 'droid-v2-custom-models' })
        .onRequest(v2Methods.agent.initialize, () => ({
          protocolVersion: 2,
          info: { name: 'droid', version: '1.42.0' },
          capabilities: { session: {} },
        }))
        .onRequest(v2Methods.agent.session.new, () => ({
          sessionId: 'droid-v2-s1',
          configOptions: initialConfigOptions,
        }))
        .onRequest(v2Methods.agent.session.setConfigOption, (ctx) => {
          const params = ctx.params as { configId: string; value: string }
          setOptionCalls.push({ configId: params.configId, value: params.value })
          return {
            configOptions: [
              {
                ...initialConfigOptions[0]!,
                currentValue: params.value,
              },
            ],
          }
        })
        .onRequest(v2Methods.agent.session.close, () => ({}))

      let hasPlan = false
      let reconciler: (() => Promise<void>) | null = null
      const state = makeTarget()
      const { hooks } = makeHooks({
        agentId: 'droid',
        name: 'Factory Droid',
        home: root,
        env: { HOME: root, USERPROFILE: root },
        platform: process.platform as 'win32' | 'darwin' | 'linux',
        hasDroidPlan: () => hasPlan,
        registerDroidReconciler: (fn) => {
          reconciler = fn
          return () => {
            if (reconciler === fn) reconciler = null
          }
        },
      })

      const conn = AcpV2Connection.connect(inProcessTransport(app), hooks)
      try {
        await conn.initialize('2.0.0')
        const opened = await conn.newSession('/repo')
        // No-plan open filters choices to customModels and auto-switches away from official model.
        expect(setOptionCalls).toEqual([{ configId: 'model', value: 'custom:v2-relay' }])
        expect(opened.config.find((o) => o.category === 'model')?.value).toBe('custom:v2-relay')
        expect(
          opened.config.find((o) => o.category === 'model')?.choices?.map((c) => c.value),
        ).toEqual(['custom:v2-relay'])

        // Attach target with opened config, then promote plan and trigger live reconciliation.
        state.target.apply({
          patches: [{ op: 'session.update', changes: { config: opened.config } }],
          effects: [],
        })
        conn.register(opened.sessionId, state.target)
        hasPlan = true
        expect(reconciler).not.toBeNull()
        await reconciler!()
        expect(
          state
            .thread()
            .session.config.find((o) => o.category === 'model')
            ?.choices?.map((c) => c.value),
        ).toEqual(['claude-opus-4-6', 'gpt-5.4', 'custom:v2-relay'])
      } finally {
        conn.close()
      }
      expect(reconciler).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
