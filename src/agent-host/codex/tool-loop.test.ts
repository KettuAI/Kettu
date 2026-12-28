// Codex guardrails & config-respect tests covering #11738 (one-time nudge + opt-in hard abort cap)
// and #11226 (respecting config.toml model_reasoning_summary and disabling default_mode_request_user_input in persistent mode).

import os from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  applyPatches,
  threadEntries,
  threadFromSnapshot,
  type ThreadEntry,
  type ThreadState,
} from '@shared/thread'
import type { ConnectionHooks, SessionTarget } from '../connection'
import { newTurnScope, type MapperEffect } from '../session-updates'
import { FAKE_MODELS, FakeAppServer, threadResponse, turn } from '../testing/fake-app-server'
import { CodexConnection } from './connection'
import type { Model } from './protocol'

const SPEC = {
  command: '/opt/codex/bin/codex',
  args: ['app-server'],
  env: {},
  shell: false,
  display: { command: '/opt/codex/bin/codex', args: ['app-server'], env: {} },
}

const PERSISTENT_MODEL: Model = {
  id: 'gpt-6.3-astra',
  displayName: 'gpt-6.3-astra',
  description: 'Long-horizon model',
  supportedReasoningEfforts: [
    { reasoningEffort: 'medium', description: 'Balanced' },
    { reasoningEffort: 'high', description: 'Deep' },
    { reasoningEffort: 'persistent', description: 'Long-horizon' },
  ],
  defaultReasoningEffort: 'medium',
  additionalSpeedTiers: [],
  serviceTiers: [],
  isDefault: true,
}

function makeHooks() {
  const logs: string[] = []
  const value: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: (_level, message) => logs.push(message),
  }
  return { value, logs }
}

async function connect(options: { toolLoopAbortCap?: () => number | null } = {}) {
  const server = new FakeAppServer()
  const { value, logs } = makeHooks()
  const connection = new CodexConnection(
    server.transport,
    value,
    { spec: SPEC, env: { HOME: '/nonexistent-home-for-test' }, platform: 'darwin' },
    options.toolLoopAbortCap ? { toolLoopAbortCap: options.toolLoopAbortCap } : {},
  )
  await connection.initialize('1.2.3')
  return { server, connection, logs }
}

function threadTarget() {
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
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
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
    requestPermission: async () => 'cancelled',
    send: () => {},
    startMode: () => null,
  }
  return { target, entries: (): ThreadEntry[] => threadEntries(thread) }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 2_000 && !check(); i++) await tick()
  if (!check()) throw new Error('timed out')
}

describe('Codex tool-call loop guardrail (#11738)', () => {
  it('injects a one-time corrective nudge by default without hard-killing the turn', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)

    const prompt = connection.prompt(opened.sessionId, [{ type: 'text', text: 'fix the bug' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })

    // Emit 7 consecutive identical collaboration.list_agents calls interleaved with reasoning items.
    for (let i = 1; i <= 7; i++) {
      server.notify('item/completed', {
        threadId: opened.sessionId,
        turnId: 'turn-1',
        item: { type: 'reasoning', id: `r-${i}`, summary: ['I need functions.exec'], content: [] },
      })
      server.notify('item/completed', {
        threadId: opened.sessionId,
        turnId: 'turn-1',
        item: {
          type: 'collabAgentToolCall',
          id: `c-${i}`,
          tool: 'list_agents',
          status: 'completed',
          senderThreadId: opened.sessionId,
          receiverThreadIds: [],
          prompt: null,
          agentsStates: { '/root': { status: 'running', message: null } },
        },
      })
    }

    await until(() => server.sent('turn/steer').length === 1)
    await tick()
    await tick()
    // Strictly one corrective nudge, and zero turn/interrupt calls by default.
    expect(server.sent('turn/steer')).toHaveLength(1)
    expect(server.sent('turn/steer')[0]).toMatchObject({
      threadId: opened.sessionId,
      expectedTurnId: 'turn-1',
      input: [
        {
          type: 'text',
          text: expect.stringContaining('list_agents'),
        },
      ],
    })
    expect(server.sent('turn/interrupt')).toEqual([])

    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('aborts the turn and posts a notice once the opt-in hard abort cap is reached', async () => {
    let cap: number | null = 6
    const { server, connection } = await connect({ toolLoopAbortCap: () => cap })
    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)

    const prompt = connection.prompt(opened.sessionId, [{ type: 'text', text: 'run tests' }])
    await until(() => server.sent('turn/start').length === 1)
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-1') })

    for (let i = 1; i <= 6; i++) {
      server.notify('item/completed', {
        threadId: opened.sessionId,
        turnId: 'turn-1',
        item: { type: 'sleep', id: `s-${i}`, durationMs: 300 },
      })
    }

    await until(() => server.sent('turn/interrupt').length === 1)
    expect(server.sent('turn/steer')).toHaveLength(1)
    expect(server.sent('turn/interrupt')).toEqual([
      { threadId: opened.sessionId, turnId: 'turn-1' },
    ])
    expect(
      t
        .entries()
        .some((entry) => entry.kind === 'notice' && entry.description?.includes('clock.sleep')),
    ).toBe(true)

    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'interrupted'),
    })
    await expect(prompt).resolves.toMatchObject({ stopReason: 'cancelled' })

    // Turning the cap off again disables hard aborts on the next turn.
    cap = null
    const prompt2 = connection.prompt(opened.sessionId, [{ type: 'text', text: 'try again' }])
    await until(() => server.sent('turn/start').length === 2)
    server.notify('turn/started', { threadId: opened.sessionId, turn: turn('turn-2') })
    for (let i = 1; i <= 7; i++) {
      server.notify('item/completed', {
        threadId: opened.sessionId,
        turnId: 'turn-2',
        item: { type: 'sleep', id: `s2-${i}`, durationMs: 300 },
      })
    }
    await until(() => server.sent('turn/steer').length === 2)
    await tick()
    expect(server.sent('turn/interrupt')).toHaveLength(1)
    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await expect(prompt2).resolves.toMatchObject({ stopReason: 'end_turn' })
  })
})

describe('Codex config.toml summary and persistent default_mode_request_user_input (#11226)', () => {
  it('omits summary on turn/start and thread/settings/update when model_reasoning_summary is configured in config.toml', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: { model_reasoning_summary: 'detailed' },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: { model_reasoning_summary: 'detailed' },
        },
      ],
    }))

    const opened = await connection.newSession('/project')
    const t = threadTarget()
    connection.register(opened.sessionId, t.target)

    await connection.setConfigOption(opened.sessionId, 'mode', 'workspace-write')
    expect(server.sent('thread/settings/update')[0]).not.toHaveProperty('summary')

    const prompt = connection.prompt(opened.sessionId, [{ type: 'text', text: 'dig deep' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).not.toHaveProperty('summary')

    server.notify('turn/completed', {
      threadId: opened.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await prompt
  })

  it('ignores untrusted project-layer model_reasoning_summary and keeps summary: auto when unset', async () => {
    const { server, connection } = await connect()
    server.on('config/read', () => ({
      config: { model_reasoning_summary: 'detailed' },
      layers: [
        {
          name: { type: 'project', dotCodexFolder: '/project/.codex' },
          config: { model_reasoning_summary: 'detailed' },
        },
      ],
    }))

    // Untrusted project: ignores project layer -> still sends summary: 'auto'.
    const untrusted = await connection.newSession('/project')
    connection.register(untrusted.sessionId, threadTarget().target)
    const p1 = connection.prompt(untrusted.sessionId, [{ type: 'text', text: 'hi' }])
    await until(() => server.sent('turn/start').length === 1)
    expect(server.sent('turn/start')[0]).toMatchObject({ summary: 'auto' })
    server.notify('turn/completed', {
      threadId: untrusted.sessionId,
      turn: turn('turn-1', 'completed'),
    })
    await p1

    // Trusted project: honors project layer -> omits summary.
    const trusted = await connection.newSession('/project', { projectTrusted: true })
    connection.register(trusted.sessionId, threadTarget().target)
    const p2 = connection.prompt(trusted.sessionId, [{ type: 'text', text: 'hi' }])
    await until(() => server.sent('turn/start').length === 2)
    expect(server.sent('turn/start')[1]).not.toHaveProperty('summary')
    server.notify('turn/completed', {
      threadId: trusted.sessionId,
      turn: turn('turn-2', 'completed'),
    })
    await p2
  })

  it('disables default_mode_request_user_input for persistent mode at open and when switching mid-session', async () => {
    const { server, connection } = await connect()
    server.on('model/list', () => ({ data: [PERSISTENT_MODEL, ...FAKE_MODELS], nextCursor: null }))
    server.on('thread/start', (params) =>
      threadResponse('thread-p1', {
        cwd: params.cwd as string,
        model: PERSISTENT_MODEL.id,
        reasoningEffort: 'high',
      }),
    )
    server.on('thread/resume', (params) =>
      threadResponse(params.threadId as string, {
        model: PERSISTENT_MODEL.id,
        reasoningEffort: 'persistent',
      }),
    )

    // 1. Thread opened in non-persistent effort starts with default_mode_request_user_input: true.
    const opened = await connection.newSession('/project')
    expect(server.sent('thread/start')[0]).toMatchObject({
      config: { features: { default_mode_request_user_input: true } },
    })
    connection.register(opened.sessionId, threadTarget().target)

    let turnSeq = 0
    server.on('turn/start', () => {
      const id = `turn-${++turnSeq}`
      queueMicrotask(() =>
        server.notify('turn/completed', {
          threadId: opened.sessionId,
          turn: turn(id, 'completed'),
        }),
      )
      return { turn: turn(id, 'inProgress') }
    })

    // First turn in high effort runs without reloading.
    await connection.prompt(opened.sessionId, [{ type: 'text', text: 'turn 1' }])
    expect(server.sent('thread/resume')).toHaveLength(0)

    // Switching effort to persistent reloads the prompted thread with default_mode_request_user_input: false.
    await connection.setConfigOption(opened.sessionId, 'reasoning_effort', 'persistent')
    await connection.prompt(opened.sessionId, [{ type: 'text', text: 'turn 2' }])
    expect(server.sent('thread/unsubscribe')).toEqual([{ threadId: opened.sessionId }])
    expect(server.sent('thread/resume')).toHaveLength(1)
    expect(server.sent('thread/resume')[0]).toMatchObject({
      threadId: opened.sessionId,
      config: { features: { default_mode_request_user_input: false } },
    })

    // Switching back to high re-enables default_mode_request_user_input: true before the next turn.
    await connection.setConfigOption(opened.sessionId, 'reasoning_effort', 'high')
    await connection.prompt(opened.sessionId, [{ type: 'text', text: 'turn 3' }])
    expect(server.sent('thread/resume')).toHaveLength(2)
    expect(server.sent('thread/resume')[1]).toMatchObject({
      threadId: opened.sessionId,
      config: { features: { default_mode_request_user_input: true } },
    })

    // 2. When config.toml defaults model_reasoning_effort = "persistent", newSession disables it immediately.
    server.on('config/read', () => ({
      config: { model_reasoning_effort: 'persistent' },
      layers: [
        {
          name: { type: 'user', file: '/home/.codex/config.toml' },
          config: { model_reasoning_effort: 'persistent' },
        },
      ],
    }))
    await connection.newSession('/project')
    expect(server.sent('thread/start')[1]).toMatchObject({
      config: { features: { default_mode_request_user_input: false } },
    })
  })
})
