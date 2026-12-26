import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { threadEntries, threadFromSnapshot, type AgentId, type StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PermissionRequest, PromptBlock, SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import type { SessionEvents } from './deps'

interface Sent {
  acpSessionId: string
  text: string
  end: () => void
}

const MODE = {
  id: 'mode',
  name: 'Mode',
  category: 'mode' as const,
  type: 'select' as const,
  value: 'bypassPermissions',
  options: ['default', 'read-only', 'bypassPermissions'].map((value) => ({ value, name: value })),
}

describe('side chats', () => {
  let tmpDir: string
  let projectDir: string
  let clock = 10_000
  const managers: SessionManager[] = []

  beforeEach(async () => {
    clock = 10_000
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-sides-'))
    projectDir = path.join(tmpDir, 'project')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      manager.shutdown()
      await manager.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  function harness(agentId: AgentId = 'claude-code', forks = true) {
    const sent: Sent[] = []
    const targets = new Map<string, SessionTarget>()
    const summaries: SessionSummary[] = []
    let forked = 0
    type Fork = (from: string, cwd: string, options?: SessionOptions, point?: unknown) => unknown
    const forkSession = vi.fn<Fork>(async () => ({
      sessionId: `fork-${++forked}`,
      config: [structuredClone(MODE)],
    }))
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (id: string, target: SessionTarget) => targets.set(id, target),
      unregister: () => {},
      newSession: async () => ({ sessionId: 'acp-main', config: [structuredClone(MODE)] }),
      loadSession: async () => ({ config: [structuredClone(MODE)] }),
      resumeSession: async () => ({ config: [structuredClone(MODE)] }),
      setConfigOption: async (_id: string, _option: string, value: string) => ({
        config: [{ ...structuredClone(MODE), value }],
      }),
      forkSession,
      prompt: (acpSessionId: string, blocks: PromptBlock[]) =>
        new Promise((resolve) => {
          sent.push({
            acpSessionId,
            text: blocks.map((block) => (block.type === 'text' ? block.text : '')).join(''),
            end: () => resolve({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
          })
        }),
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId,
      init: {
        capabilities: {
          loadSession: true,
          resumeSession: true,
          closeSession: true,
          forkSession: forks,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const events = new Proxy({} as SessionEvents, {
      get: (_target, name) =>
        name === 'summary' ? (summary: SessionSummary) => summaries.push(summary) : () => {},
    })
    const file = sessionsFile(tmpDir, () => {})
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: (id: AgentId) => id === agentId,
        ids: () => [agentId],
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_id: AgentId, config: unknown[]) => config,
        status: () => ({
          state: 'ready',
          registered: true,
          capabilities: runtime.init.capabilities,
          limits: [],
        }),
        whileOpening: (_id: AgentId, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Agent',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file,
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => true,
      threads: null,
      git: () => null,
      settings: () => ({ startModes: {} }) as never,
      events,
      diagnostics: new Diagnostics(),
      reportsDir: path.join(tmpDir, 'reports'),
      now: () => clock,
    })
    managers.push(sessions)

    const ask = async (sessionId: string, text: string): Promise<Sent> => {
      const before = sent.length
      await sessions.prompt(sessionId, [{ type: 'text', text }], 'p1')
      await vi.waitFor(() => expect(sent.length).toBe(before + 1))
      return sent[before]!
    }
    const entries = async (sessionId: string) =>
      threadEntries(threadFromSnapshot(await sessions.snapshot(sessionId)))
    const idle = (sessionId: string): Promise<void> =>
      vi.waitFor(() => expect(sessions.summary(sessionId).status).toBe('ready'))
    /** A session whose first turn runs: its agent answered and goes on. */
    const running = async () => {
      const main = await sessions.create({ agentId, projectPath: projectDir })
      const turn = await ask(main.id, 'Fix the parser')
      return { id: main.id, turn }
    }
    return { sessions, sent, targets, summaries, forkSession, file, ask, entries, idle, running }
  }

  const request = (over: Partial<PermissionRequest>): PermissionRequest => ({
    toolCallId: 'call-1',
    toolEntryId: 'tool-call-1',
    output: { patches: [], effects: [] },
    options: [
      { id: 'yes', name: 'Allow', kind: 'allow_once' },
      { id: 'no', name: 'Reject', kind: 'reject_once' },
    ],
    ...over,
  })

  it('opens one blank side chat that no list shows and that forks nothing yet', async () => {
    const h = harness()
    const main = await h.running()
    const side = await h.sessions.sides.open(main.id)
    expect(side.side).toEqual({ of: main.id, access: 'read', readAt: null })
    expect((await h.sessions.sides.open(main.id)).id).toBe(side.id)
    expect(h.forkSession).not.toHaveBeenCalled()

    expect(h.sessions.list().map(({ id }) => id)).toEqual([main.id])
    expect(h.sessions.toolSessions(projectDir).map(({ id }) => id)).toEqual([main.id])
    const list = h.sessions.sides.list(main.id)
    expect(list).toMatchObject({ way: 'cached', readOnly: true, rereads: null })
    expect(list.sides.map(({ id }) => id)).toEqual([side.id])
    // A side chat has none of its own.
    expect(h.sessions.sides.list(side.id).way).toBe('none')
    await expect(h.sessions.sides.open(side.id)).rejects.toThrow()
  })

  it('forks a running session with the first question and leaves that session alone', async () => {
    const h = harness()
    const main = await h.running()
    const before = await h.entries(main.id)
    const side = await h.sessions.sides.open(main.id)
    clock = 20_000
    const question = await h.ask(side.id, 'Why this approach?')

    expect(h.forkSession).toHaveBeenCalledTimes(1)
    const [from, , options, point] = h.forkSession.mock.calls[0]!
    expect(from).toBe('acp-main')
    expect(point).toBeUndefined()
    expect(options?.watchTools).toBe(true)
    expect(question.acpSessionId).toBe('fork-1')
    expect(question.text).toMatch(/^You are in a side chat now/)
    expect(question.text.endsWith('Why this approach?')).toBe(true)

    expect(h.sessions.summary(main.id).status).toBe('running')
    expect(await h.entries(main.id)).toEqual(before)
    expect(h.sessions.summary(side.id).side?.readAt).toBe(20_000)
    const [asked] = await h.entries(side.id)
    expect(asked).toMatchObject({ kind: 'user', read: { at: 20_000 } })
    // What the user wrote is all that shows.
    expect(JSON.stringify(asked)).not.toContain('You are in a side chat')
  })

  it('brings what the main conversation went on to with the next question', async () => {
    const h = harness()
    const main = await h.running()
    const side = await h.sessions.sides.open(main.id)
    ;(await h.ask(side.id, 'First')).end()
    await h.idle(side.id)

    main.turn.end()
    await h.idle(main.id)
    await h.ask(main.id, 'Now the lexer')
    clock = 30_000
    const next = await h.ask(side.id, 'Second')
    expect(h.forkSession).toHaveBeenCalledTimes(1)
    expect(next.acpSessionId).toBe('fork-1')
    expect(next.text).toContain('<main_conversation>')
    expect(next.text).toContain('Now the lexer')
    expect(next.text).not.toContain('You are in a side chat now')
    const asked = (await h.entries(side.id)).filter((entry) => entry.kind === 'user')
    expect(asked[1]).toMatchObject({ read: { at: 30_000, turns: 1 } })
    next.end()
    await h.idle(side.id)

    // Nothing new, so nothing is sent again.
    main.turn.end()
    const third = await h.ask(side.id, 'Third')
    expect(third.text).not.toContain('Fix the parser')
  })

  it('stops what changes things before it runs, until the user allows changes', async () => {
    const h = harness()
    const main = await h.running()
    const side = await h.sessions.sides.open(main.id)
    ;(await h.ask(side.id, 'Look around')).end()
    await h.idle(side.id)
    const target = h.targets.get('fork-1')!
    const { signal } = new AbortController()
    const before = (over: Partial<PermissionRequest>) => target.beforeTool!(request(over), signal)

    expect(target.hasToolPlugins!()).toBe(true)
    expect(await before({ toolName: 'Read' })).toBeNull()
    expect(await before({ toolName: 'Write' })).toMatchObject({ stop: expect.any(String) })
    expect(await before({ toolName: 'SomethingNew' })).toMatchObject({ stop: expect.any(String) })
    expect(await before({ toolName: 'Agent', isolated: true })).toHaveProperty('stop')
    // The session itself is not held to anything.
    expect(h.targets.get('acp-main')!.hasToolPlugins!()).toBe(false)

    await h.sessions.sides.setAccess(side.id, 'follow')
    expect(target.hasToolPlugins!()).toBe(false)
    const next = await h.ask(side.id, 'Change it')
    expect(next.text).toContain('The user changed what this side chat may do')
  })

  it('keeps Codex in its read-only mode and refuses what it asks for', async () => {
    const h = harness('codex')
    const main = await h.running()
    const side = await h.sessions.sides.open(main.id)
    const question = await h.ask(side.id, 'Look around')
    expect(h.forkSession.mock.calls[0]![2]?.initialMode).toBe('read-only')
    const target = h.targets.get('fork-1')!
    const { signal } = new AbortController()
    const answer = await target.requestPermission(request({}), signal)
    expect(answer).toMatchObject({ optionId: 'no' })
    question.end()
  })

  it('shows a fork that fails instead of asking without the conversation', async () => {
    const h = harness()
    const main = await h.running()
    h.forkSession.mockRejectedValueOnce(new Error('broken'))
    const side = await h.sessions.sides.open(main.id)
    await h.sessions.prompt(side.id, [{ type: 'text', text: 'Why?' }], 'p1')
    await vi.waitFor(() => expect(h.sessions.summary(side.id).status).toBe('failed'))
    expect(h.sent).toHaveLength(1)
  })

  it('goes with its session and comes back after a restart', async () => {
    const h = harness()
    const main = await h.running()
    const side = await h.sessions.sides.open(main.id)
    ;(await h.ask(side.id, 'Why?')).end()
    await h.idle(side.id)
    await h.sessions.sides.mark(side.id, { entryId: 'm1', start: 2, end: 9 })
    await h.sessions.flush()
    const stored = (await h.file.load()).sessions.find(({ id }) => id === side.id)
    expect(stored?.side).toMatchObject({
      of: main.id,
      access: 'read',
      told: 'read',
      passages: [{ entryId: 'm1', start: 2, end: 9 }],
    })

    main.turn.end()
    await h.idle(main.id)
    await h.sessions.delete(main.id)
    expect(h.sessions.has(side.id)).toBe(false)
  })

  it('lists one that was kept as a session of its own', async () => {
    const h = harness()
    const main = await h.running()
    const side = await h.sessions.sides.open(main.id)
    ;(await h.ask(side.id, 'Why?')).end()
    await h.idle(side.id)
    const kept = await h.sessions.sides.keep(side.id)
    expect(kept.side ?? null).toBeNull()
    expect(kept.parentId).toBeNull()
    expect(h.sessions.list().map(({ id }) => id)).toContain(side.id)
    expect(h.sessions.sides.list(main.id).sides).toEqual([])
    const next = await h.ask(side.id, 'Go on')
    expect(next.text).toBe('Go on')
  })

  it('starts a listed session with the conversation for an agent that cannot fork', async () => {
    const h = harness('gemini', false)
    const main = await h.running()
    expect(h.sessions.sides.list(main.id)).toMatchObject({ way: 'separate', readOnly: false })
    const apart = await h.sessions.sides.apart(main.id)
    expect(apart.side ?? null).toBeNull()
    const first = await h.ask(apart.id, 'Why?')
    expect(first.text).toContain('Fix the parser')
    expect(h.sessions.list().map(({ id }) => id)).toContain(apart.id)
  })
})
