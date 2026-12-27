// Regression tests for #12669: Codex CLOSING wait-and-retry handling across thread operations
// that can race with thread teardown (turn/start with re-resume, thread/fork, thread/read,
// thread/settings/update).

import os from 'node:os'
import { describe, expect, it } from 'vitest'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import type { ConnectionHooks, SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import { FakeAppServer, FakeRpcError, threadResponse, turn } from '../testing/fake-app-server'
import { CodexConnection } from './connection'

const SPEC = {
  command: '/opt/codex/bin/codex',
  args: ['app-server'],
  env: { CODEX_MANAGED_BY_NPM: '1' },
  shell: false,
  display: { command: '/opt/codex/bin/codex', args: ['app-server'], env: {} },
}

async function connect() {
  const server = new FakeAppServer()
  const logs: string[] = []
  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: (_level, message) => logs.push(message),
  }
  const connection = new CodexConnection(server.transport, hooks, {
    spec: SPEC,
    env: { HOME: '/home' },
    platform: 'darwin',
  })
  await connection.initialize('1.2.3')
  return { server, connection, logs }
}

function makeTarget(sessionId: string): SessionTarget {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'codex',
      projectPath: os.tmpdir(),
      acpSessionId: sessionId,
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
  return {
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
    },
    requestPermission: async () => 'cancelled',
    send: () => {},
    startMode: () => null,
  }
}

describe('CodexConnection CLOSING wait-and-retry (#12669)', () => {
  it('re-resumes the thread and retries turn/start when turn/start hits a closing thread', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project', {
      role: 'Be concise.',
    })
    const threadId = opened.sessionId
    connection.register(threadId, makeTarget(threadId))

    let turnAttempts = 0
    server.on('turn/start', (params) => {
      turnAttempts++
      if (turnAttempts === 1) {
        setTimeout(() => server.notify('thread/closed', { threadId }), 0)
        throw new FakeRpcError(
          -32600,
          `thread ${threadId} is closing; retry thread/resume after the thread is closed`,
        )
      }
      expect(params.threadId).toBe(threadId)
      queueMicrotask(() =>
        server.notify('turn/completed', { threadId, turn: turn('turn-2', 'completed') }),
      )
      return { turn: turn('turn-2', 'inProgress') }
    })

    let resumeAttempts = 0
    server.on('thread/resume', (params) => {
      resumeAttempts++
      if (resumeAttempts === 1) {
        setTimeout(() => server.notify('thread/closed', { threadId }), 0)
        throw new FakeRpcError(
          -32600,
          `thread ${threadId} is closing; retry thread/resume after the thread is closed`,
        )
      }
      return threadResponse(params.threadId as string)
    })

    const result = await connection.prompt(threadId, [{ type: 'text', text: 'hello' }])
    expect(result.stopReason).toBe('end_turn')
    expect(server.sent('turn/start')).toHaveLength(2)
    expect(server.sent('thread/resume')).toHaveLength(2)
    expect(server.sent('thread/resume')[0]).toMatchObject({
      threadId,
      cwd: '/project',
      developerInstructions: 'Be concise.',
      excludeTurns: true,
    })
  })

  it('stops retrying turn/start cleanly when cancelled while waiting for a closing thread', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const threadId = opened.sessionId
    connection.register(threadId, makeTarget(threadId))

    server.on('turn/start', () => {
      setTimeout(() => {
        void connection.cancel(threadId)
        server.notify('thread/closed', { threadId })
      }, 0)
      throw new FakeRpcError(
        -32600,
        `thread ${threadId} is closing; retry thread/resume after the thread is closed`,
      )
    })

    const result = await connection.prompt(threadId, [{ type: 'text', text: 'cancel me' }])
    expect(result.stopReason).toBe('cancelled')
    expect(server.sent('turn/start')).toHaveLength(1)
    expect(server.sent('thread/resume')).toHaveLength(0)
  })

  it('waits and retries thread/fork when forking or answering a side question hits a closing thread', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const threadId = opened.sessionId
    connection.register(threadId, makeTarget(threadId))

    let forkAttempts = 0
    server.on('thread/fork', (params) => {
      forkAttempts++
      if (forkAttempts === 1 || forkAttempts === 3) {
        const id = params.threadId as string
        setTimeout(() => server.notify('thread/closed', { threadId: id }), 0)
        throw new FakeRpcError(
          -32600,
          `thread ${id} is closing; retry thread/fork after the thread is closed`,
        )
      }
      return threadResponse(`fork-${forkAttempts}`)
    })

    const forked = await connection.forkSession(threadId, '/project')
    expect(forked.sessionId).toBe('fork-2')
    expect(server.sent('thread/fork')).toHaveLength(2)

    server.on('turn/start', (params) => {
      const id = params.threadId as string
      queueMicrotask(() => {
        server.notify('item/agentMessage/delta', { threadId: id, delta: 'Side answer' })
        server.notify('turn/completed', { threadId: id, turn: turn('side-turn', 'completed') })
      })
      return { turn: turn('side-turn', 'inProgress') }
    })
    const side = await connection.sideQuestion(
      threadId,
      { question: 'quick check', history: [] },
      { text: () => {}, step: () => {} },
      new AbortController().signal,
    )
    expect(side.text).toBe('Side answer')
    expect(server.sent('thread/fork')).toHaveLength(4)
  })

  it('waits and retries thread/read across readSessionProvider, canRewind, and legacy replay', async () => {
    const { server, connection } = await connect()

    // 1. readSessionProvider
    let providerReadAttempts = 0
    server.on('thread/read', (params) => {
      providerReadAttempts++
      const id = params.threadId as string
      if (providerReadAttempts === 1) {
        setTimeout(() => server.notify('thread/closed', { threadId: id }), 0)
        throw new FakeRpcError(
          -32600,
          `thread ${id} is closing; retry thread/read after the thread is closed`,
        )
      }
      return {
        thread: {
          id,
          modelProvider: 'kettu_custom',
          model: 'gpt-5-custom',
          historyMode: 'paginated',
          turns: [],
        },
      }
    })
    const info = await connection.readSessionProvider('thread-read-1')
    expect(info).toEqual({ modelProvider: 'kettu_custom', model: 'gpt-5-custom' })
    expect(providerReadAttempts).toBe(2)

    // 2. canRewind
    let rewindReadAttempts = 0
    server.on('thread/read', (params) => {
      rewindReadAttempts++
      const id = params.threadId as string
      if (rewindReadAttempts === 1) {
        setTimeout(() => server.notify('thread/closed', { threadId: id }), 0)
        throw new FakeRpcError(
          -32600,
          `thread ${id} is closing; retry thread/read after the thread is closed`,
        )
      }
      return { thread: { id, historyMode: 'paginated', turns: [] } }
    })
    await expect(connection.canRewind('thread-read-2')).resolves.toBe(true)
    expect(rewindReadAttempts).toBe(2)

    // 3. loadSession legacy history replay via thread/read
    let legacyReadAttempts = 0
    server.on('thread/resume', (params) => {
      const base = threadResponse(params.threadId as string)
      return { ...base, thread: { ...base.thread, historyMode: 'legacy' } }
    })
    server.on('thread/read', (params) => {
      legacyReadAttempts++
      const id = params.threadId as string
      if (legacyReadAttempts === 1) {
        setTimeout(() => server.notify('thread/closed', { threadId: id }), 0)
        throw new FakeRpcError(
          -32600,
          `thread ${id} is closing; retry thread/read after the thread is closed`,
        )
      }
      return {
        thread: {
          id,
          historyMode: 'legacy',
          turns: [
            {
              id: 't-1',
              status: 'completed',
              items: [{ id: 'm-1', type: 'agentMessage', text: 'replayed' }],
            },
          ],
        },
      }
    })
    connection.register('thread-legacy', makeTarget('thread-legacy'))
    await connection.loadSession('thread-legacy', '/project')
    expect(legacyReadAttempts).toBe(2)
  })

  it('waits and retries thread/settings/update for config updates, mode sync, and command turns', async () => {
    const { server, connection } = await connect()
    const opened = await connection.newSession('/project')
    const threadId = opened.sessionId
    connection.register(threadId, makeTarget(threadId))

    // 1. Model config update -> syncThreadSettings
    let settingsAttempts = 0
    server.on('thread/settings/update', (params) => {
      settingsAttempts++
      if (settingsAttempts === 1 || settingsAttempts === 3 || settingsAttempts === 5) {
        const id = params.threadId as string
        setTimeout(() => server.notify('thread/closed', { threadId: id }), 0)
        throw new FakeRpcError(
          -32600,
          `thread ${id} is closing; retry thread/settings/update after the thread is closed`,
        )
      }
      return {}
    })

    const modelOpt = opened.config.find((o) => o.id === 'model')
    const nextModel =
      modelOpt?.choices?.find((c) => c.value !== modelOpt.value)?.value ??
      modelOpt?.choices?.[0]?.value
    expect(nextModel).toBeTruthy()
    await connection.setConfigOption(threadId, 'model', nextModel!)
    expect(settingsAttempts).toBe(2)

    // 2. Permission mode update -> syncModeSettings
    await connection.setConfigOption(threadId, 'mode', 'agent-full-access')
    expect(settingsAttempts).toBe(4)

    // 3. Command turn (/compact) -> commandTurn thread/settings/update
    server.on('thread/compact/start', () => {
      queueMicrotask(() => {
        server.notify('turn/started', { threadId, turn: turn('compact-1', 'inProgress') })
        server.notify('turn/completed', { threadId, turn: turn('compact-1', 'completed') })
      })
      return {}
    })
    const compact = await connection.prompt(threadId, [{ type: 'text', text: '/compact' }])
    expect(compact.stopReason).toBe('end_turn')
    expect(settingsAttempts).toBe(6)
    expect(server.sent('thread/compact/start')).toHaveLength(1)
  })
})
