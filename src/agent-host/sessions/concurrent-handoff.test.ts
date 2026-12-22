import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

interface RecordedPrompt {
  connectionAgent: AgentId
  acpSessionId: string
  text: string
  gate: Deferred<PromptResult>
}

async function createConcurrentHandoffHarness(options?: {
  onCloseSession?: (agentId: AgentId, acpSessionId: string) => Promise<void> | void
  onResumeSession?: (agentId: AgentId, acpSessionId: string) => Promise<void> | void
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-concurrent-handoff-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let seq = 0
  const prompts: RecordedPrompt[] = []
  const newSessionCalls: AgentId[] = []
  const closeSessionCalls: { agentId: AgentId; acpSessionId: string }[] = []
  const targets = new Map<string, SessionTarget>()

  const makeConfig = (agentId: AgentId): ConfigOption[] => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: `model-${agentId}`,
      choices: [{ value: `model-${agentId}`, name: `Model ${agentId}` }],
    },
  ]

  const runtimeFor = (agentId: AgentId) => {
    const connection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async () => {
        newSessionCalls.push(agentId)
        return { sessionId: `native-${agentId}-${++seq}`, config: makeConfig(agentId) }
      },
      resumeSession: async (acpSessionId) => {
        await options?.onResumeSession?.(agentId, acpSessionId)
        return { sessionId: acpSessionId, config: makeConfig(agentId) }
      },
      setConfigOption: async () => makeConfig(agentId),
      prompt: async (acpSessionId, blocks: readonly PromptBlock[]) => {
        const text = blocks
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('\n')
          .trim()
        const gate = deferred<PromptResult>()
        prompts.push({ connectionAgent: agentId, acpSessionId, text, gate })
        return gate.promise
      },
      cancel: async (acpSessionId) => {
        const running = [...prompts].reverse().find((item) => item.acpSessionId === acpSessionId)
        running?.gate.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
      },
      register: (acpId, target) => {
        targets.set(acpId, target)
      },
      unregister: (acpId) => {
        targets.delete(acpId)
      },
      reopen: () => {},
      closeSession: async (acpSessionId) => {
        closeSessionCalls.push({ agentId, acpSessionId })
        await options?.onCloseSession?.(agentId, acpSessionId)
      },
    }
    return {
      init: { capabilities: { resumeSession: true, closeSession: true } },
      connection,
    }
  }

  const runtimes = new Map<AgentId, ReturnType<typeof runtimeFor>>([
    ['claude-code', runtimeFor('claude-code')],
    ['codex', runtimeFor('codex')],
    ['pi', runtimeFor('pi')],
  ])

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => id,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: (id: AgentId) => runtimes.get(id),
      ensureReady: async (id: AgentId) => runtimes.get(id)!,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  const created = await sessions.create(
    {
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'Initial prompt on A' }],
    },
    'win-1',
  )
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  prompts[0]!.gate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
  await vi.waitFor(() => expect(sessions.summary(created.id).status).toBe('ready'))

  return {
    sessions,
    sessionId: created.id,
    prompts,
    newSessionCalls,
    closeSessionCalls,
    runtimes,
  }
}

describe('SessionManager concurrent agent handoff safety (#5969)', () => {
  it('rejects a competing A -> C switch while A -> B is awaiting closeSession and keeps B connection/turn consistent', async () => {
    const closeStarted = deferred<void>()
    const closeGate = deferred<void>()

    const h = await createConcurrentHandoffHarness({
      onCloseSession: async (agentId) => {
        if (agentId === 'claude-code') {
          closeStarted.resolve()
          await closeGate.promise
        }
      },
    })

    // Start A (claude-code) -> B (codex) switch; pauses inside letGo -> closeSession.
    const switchToB = h.sessions.switchAgent({
      sessionId: h.sessionId,
      agentId: 'codex',
      content: [{ type: 'text', text: 'for B' }],
    })
    await closeStarted.promise

    // Competing switch A -> C (pi) and direct prompt must be rejected while B's handoff is in flight.
    await expect(
      h.sessions.switchAgent({
        sessionId: h.sessionId,
        agentId: 'pi',
        content: [{ type: 'text', text: 'for C' }],
      }),
    ).rejects.toThrow(HostError)

    await expect(
      h.sessions.prompt(h.sessionId, [{ type: 'text', text: 'racy prompt' }]),
    ).rejects.toThrow(HostError)

    // Release closeSession for A and verify only B starts and runs on B's own connection/native id.
    closeGate.resolve()
    await switchToB

    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    const bPrompt = h.prompts[1]!
    expect(bPrompt.connectionAgent).toBe('codex')
    expect(bPrompt.acpSessionId).toMatch(/^native-codex-/)
    expect(bPrompt.text).toContain('for B')
    expect(h.prompts.some((p) => p.connectionAgent === 'pi')).toBe(false)
    expect(h.newSessionCalls).not.toContain('pi')
    expect(h.sessions.summary(h.sessionId).agentId).toBe('codex')
    expect(h.sessions.summary(h.sessionId).status).toBe('running')

    // Finish B's turn cleanly.
    bPrompt.gate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.sessions.summary(h.sessionId).status).toBe('ready'))
  })

  it('aborts an in-flight handoff if the session is deleted while closeSession is pending', async () => {
    const closeStarted = deferred<void>()
    const closeGate = deferred<void>()

    const h = await createConcurrentHandoffHarness({
      onCloseSession: async (agentId) => {
        if (agentId === 'claude-code') {
          closeStarted.resolve()
          await closeGate.promise
        }
      },
    })

    const switchToB = h.sessions.switchAgent({
      sessionId: h.sessionId,
      agentId: 'codex',
      content: [{ type: 'text', text: 'should never send after delete' }],
    })
    await closeStarted.promise

    const deleting = h.sessions.delete(h.sessionId)
    closeGate.resolve()

    await expect(switchToB).rejects.toThrow(HostError)
    await deleting
    expect(h.prompts).toHaveLength(1)
    expect(h.newSessionCalls).not.toContain('codex')
  })

  it('releases the handoff lock after a failure so a subsequent switch succeeds', async () => {
    const h = await createConcurrentHandoffHarness()
    const internal = h.sessions as unknown as {
      ensureWhole: (live: unknown) => Promise<void>
    }
    const originalEnsureWhole = internal.ensureWhole.bind(h.sessions)
    let failOnce = true
    internal.ensureWhole = async (live: unknown) => {
      if (failOnce) {
        failOnce = false
        throw new Error('transient whole-load error')
      }
      return originalEnsureWhole(live)
    }

    await expect(
      h.sessions.switchAgent({
        sessionId: h.sessionId,
        agentId: 'codex',
        content: [{ type: 'text', text: 'first attempt' }],
      }),
    ).rejects.toThrow('transient whole-load error')

    // Subsequent handoff succeeds without getting stuck on a leaked lock.
    await h.sessions.switchAgent({
      sessionId: h.sessionId,
      agentId: 'codex',
      content: [{ type: 'text', text: 'second attempt' }],
    })
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))
    expect(h.prompts[1]!.connectionAgent).toBe('codex')
    expect(h.prompts[1]!.acpSessionId).toMatch(/^native-codex-/)
    expect(h.prompts[1]!.text).toContain('second attempt')
    h.prompts[1]!.gate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
  })

  it('does not reuse a mismatched connection or empty native id when a pre-warm attach races with handoff', async () => {
    const resumeStarted = deferred<void>()
    const resumeGate = deferred<void>()

    const h = await createConcurrentHandoffHarness({
      onResumeSession: async (agentId) => {
        if (agentId === 'claude-code') {
          resumeStarted.resolve()
          await resumeGate.promise
        }
      },
    })

    // Detach agent A so the session is in 'closed' state and start pre-warming A via attachEarly.
    const internal = h.sessions as unknown as {
      live: Map<string, { connection: unknown; thread: { session: { status: string } } }>
      letGo: (live: unknown) => Promise<void>
      update: (live: unknown, changes: Record<string, unknown>) => void
    }
    const live = internal.live.get(h.sessionId)!
    await internal.letGo(live)
    internal.update(live, { status: 'closed' })

    const prewarm = h.sessions.attachEarly(h.sessionId).catch(() => {})
    await resumeStarted.promise

    const switchToB = h.sessions.switchAgent({
      sessionId: h.sessionId,
      agentId: 'codex',
      content: [{ type: 'text', text: 'switch over prewarm' }],
    })
    resumeGate.resolve()

    await Promise.all([prewarm, switchToB])
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2))

    const dispatched = h.prompts[1]!
    expect(dispatched.connectionAgent).toBe('codex')
    expect(dispatched.acpSessionId).toMatch(/^native-codex-/)
    expect(dispatched.text).toContain('switch over prewarm')
    dispatched.gate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
  })
})
