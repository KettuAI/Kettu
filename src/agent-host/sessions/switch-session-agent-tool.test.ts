// Integration tests for in-place session agent/model switching via `switch_session_agent`
// and `SessionManager.switchAgentFromTool` (#7573).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { pluginCallerId } from '@shared/plugin-caller'
import { DEFAULT_STARTED_LIMITS } from '@shared/started-sessions'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptBlock, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps } from '../session-tools/types'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import { priceFor } from '../usage/model'
import { ThreadDb } from '../threads/db'
import { EMPTY_SESSION, type ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'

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

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createSwitchToolHarness(options?: {
  onPrompt?: (
    agentId: AgentId,
    acpId: string,
    text: string,
    target: SessionTarget | undefined,
  ) => Promise<PromptResult>
}) {
  const dir = await makeTempDir('kettu-switch-tool-')
  const repoDir = path.join(dir, 'repo')
  const wtDir = path.join(dir, 'worktree-child')
  await mkdir(repoDir, { recursive: true })
  await mkdir(wtDir, { recursive: true })

  let acpSeq = 0
  let msgSeq = 0
  const targets = new Map<string, SessionTarget>()
  const sessionConfigs = new Map<string, ConfigOption[]>()
  const promptCalls: { agentId: AgentId; acpId: string; text: string }[] = []
  const setConfigCalls: { agentId: AgentId; acpId: string; id: string; value: string | boolean }[] =
    []

  const emitReply = (target: SessionTarget | undefined, markdown: string) => {
    target?.apply({
      patches: [
        {
          op: 'entry.add',
          entry: {
            kind: 'agent',
            id: `m:reply-${++msgSeq}`,
            markdown,
            attachments: [],
            streaming: false,
          },
        },
      ],
      effects: [],
    })
  }

  const baseConfigFor = (agentId: AgentId): ConfigOption[] =>
    agentId === 'claude-code'
      ? [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: 'default',
            choices: [
              { value: 'default', name: 'Ask' },
              { value: 'acceptEdits', name: 'Accept edits' },
              { value: 'auto', name: 'Auto' },
              { value: 'bypassPermissions', name: 'Full access' },
            ],
          },
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'claude-sonnet-4-6',
            choices: [
              { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
              { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
            ],
          },
          {
            id: 'effort',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            value: 'medium',
            choices: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ]
      : [
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            value: 'read-only',
            choices: [
              { value: 'read-only', name: 'Read only' },
              { value: 'workspace-write', name: 'Workspace write' },
              { value: 'agent', name: 'Agent' },
              { value: 'agent-full-access', name: 'Full access' },
            ],
          },
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            value: 'gpt-5.4',
            choices: [
              { value: 'gpt-5.4', name: 'GPT-5.4' },
              { value: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
            ],
          },
          {
            id: 'reasoning_effort',
            name: 'Reasoning effort',
            category: 'thought_level',
            type: 'select',
            value: 'medium',
            choices: [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
        ]

  const runtimeFor = (agentId: AgentId) => {
    const connection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async () => {
        const acpId = `acp-${agentId}-${++acpSeq}`
        const cfg = baseConfigFor(agentId).map((o) => ({ ...o }))
        sessionConfigs.set(acpId, cfg)
        return { sessionId: acpId, config: cfg }
      },
      resumeSession: async (acpSessionId) => {
        const cfg = (sessionConfigs.get(acpSessionId) ?? baseConfigFor(agentId)).map((o) => ({
          ...o,
        }))
        sessionConfigs.set(acpSessionId, cfg)
        return { sessionId: acpSessionId, config: cfg }
      },
      setConfigOption: async (acpSessionId, optionId, value) => {
        setConfigCalls.push({ agentId, acpId: acpSessionId, id: optionId, value })
        const prev = sessionConfigs.get(acpSessionId) ?? baseConfigFor(agentId)
        const next = prev.map((opt) => (opt.id === optionId ? { ...opt, value } : opt))
        sessionConfigs.set(acpSessionId, next)
        return next
      },
      prompt: async (acpId, blocks: readonly PromptBlock[]) => {
        const text = blocks
          .flatMap((b) => (b.type === 'text' ? [b.text] : []))
          .join('\n')
          .trim()
        promptCalls.push({ agentId, acpId, text })
        if (options?.onPrompt) {
          return options.onPrompt(agentId, acpId, text, targets.get(acpId))
        }
        emitReply(targets.get(acpId), `Reply from ${agentId}`)
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      register: (acpId, target) => {
        targets.set(acpId, target)
      },
      unregister: (acpId) => {
        targets.delete(acpId)
      },
      reopen: () => {},
      closeSession: async () => {},
    }
    return {
      init: { capabilities: { resumeSession: true, closeSession: true } },
      connection,
    }
  }

  const runtimes = new Map<AgentId, ReturnType<typeof runtimeFor>>([
    ['claude-code', runtimeFor('claude-code')],
    ['codex', runtimeFor('codex')],
  ])

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  optionsStore.started('claude-code', baseConfigFor('claude-code'))
  optionsStore.started('codex', baseConfigFor('codex'))

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => (id === 'claude-code' ? 'Claude Code' : 'Codex'),
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      offersFullAccess: () => true,
      status: () => ({
        capabilities: { steering: false },
        signIn: 'signed-in',
      }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: (id: AgentId) => runtimes.get(id),
      ensureReady: async (id: AgentId) => runtimes.get(id)!,
      authRequired: vi.fn(),
      signedIn: vi.fn(),
    } as unknown as AgentManager,
    options: optionsStore,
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
    settings: () => ({ startModes: {}, startedSessions: DEFAULT_STARTED_LIMITS }) as never,
  })
  managers.push(sessions)

  const agentStatuses = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      state: 'ready',
      signIn: 'signed-in',
    },
    {
      id: 'codex',
      name: 'Codex',
      harnessId: 'codex',
      harnessName: 'Codex',
      state: 'ready',
      signIn: 'signed-in',
    },
  ] as unknown as AgentStatus[]

  const toolDeps = {
    info: (id) => sessions.sessionInfo(id),
    list: (project) => sessions.toolSessions(project),
    listAll: () => sessions.allToolSessions(),
    lastReply: (id) => sessions.lastReply(id),
    history: (id, before, limit) => sessions.historyTurnPage(id, before, limit),
    rename: (id, title, opts) => sessions.renameByAgent(id, title, opts),
    work: (id) => sessions.runningWork([id]),
    archiveAfterTurn: (id, agentName) => sessions.archiveWhenIdle(id, agentName),
    archiveNow: (id, agentName) => sessions.archiveStarted(id, agentName),
    unarchive: (id) => sessions.unarchive(id),
    markRead: (id, opts) => sessions.markReadFromTool(id, opts),
    start: (callerId, params) => sessions.startFromTool(callerId, params),
    carried: (callerId, agentId) => sessions.carriedOptions(callerId, agentId),
    agentOptions: (agentId) => optionsStore.get(agentId),
    readOptions: async () => {},
    choices: (id) => sessions.toolChoices(id),
    held: (id) => sessions.firstHeld(id),
    send: (id, text, from, now) => sessions.sendFromTool(id, text, from, now),
    switchAgent: (id, params) => sessions.switchAgentFromTool(id, params),
    stop: (id, cascade) => sessions.stopFromTool(id, cascade),
    started: (callerId) => sessions.startedBy(callerId),
    limits: () => DEFAULT_STARTED_LIMITS,
    name: (id) => sessions.toolName(id),
    agentName: (id) => sessions.agentName(id),
    agentLabel: (id) => (id === 'claude-code' ? 'Claude Code' : 'Codex'),
    agents: () => agentStatuses,
    roles: async () => [],
    role: async () => null,
    mode: (id) => sessions.toolMode(id),
    starterRank: (id) => (sessions.has(id) ? sessions.starterRank(id) : null),
    inheritanceScope: (id, target) => sessions.inheritanceScope(id, target),
    offersFullAccess: () => true,
    startMode: () => undefined,
    plugins: () => sessions.steering,
  } satisfies SessionToolsDeps
  const tools = new SessionTools(toolDeps)

  return {
    sessions,
    tools,
    toolDeps,
    optionsStore,
    repoDir,
    wtDir,
    promptCalls,
    setConfigCalls,
    emitReply,
    targets,
  }
}

async function waitForStatus(
  sessions: SessionManager,
  sessionId: string,
  expected: string | readonly string[],
  timeoutMs = 10_000,
): Promise<void> {
  const allowed = Array.isArray(expected) ? expected : [expected]
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = sessions.sessionInfo(sessionId)
    if (info && allowed.includes(info.status)) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(
    `Timed out waiting for ${sessionId} to reach ${allowed.join('/')}; got ${sessions.sessionInfo(sessionId)?.status}`,
  )
}

describe('SessionManager.switchAgentFromTool + switch_session_agent integration (#7573)', () => {
  it.each(['given', 'agent', 'user'] as const)(
    'preserves %s titles across handover (#14711)',
    async (kind) => {
      const h = await createSwitchToolHarness()
      const parent = await h.sessions.create({
        agentId: 'claude-code',
        projectPath: h.repoDir,
      })
      const caller = { sessionId: parent.id, project: h.repoDir }
      const started = await h.tools.call(caller, 'start_session', {
        prompt: 'Investigate',
        title: kind === 'agent' ? undefined : 'Worker',
        agent: 'claude-code',
      })
      expect(started.isError).toBeUndefined()
      const id = started.structuredContent!.id as string
      await waitForStatus(h.sessions, id, 'ready')
      const output = (title: string) => ({
        patches: [{ op: 'session.update' as const, changes: { title } }],
        effects: [{ kind: 'title' as const, title }],
      })
      const target = () => h.targets.get(h.sessions['live'].get(id)!.record.acpSessionId)!
      if (kind === 'agent') target().apply(output('Worker'))
      if (kind === 'user') h.sessions.rename(id, 'User title')
      const expected = kind === 'user' ? 'User title' : 'Worker'
      expect(h.sessions.sessionInfo(id)?.title).toBe(expected)
      const switched = await h.tools.call(caller, 'switch_session_agent', {
        id,
        agent: 'codex',
        text: 'Continue',
      })
      expect(switched.isError).toBeUndefined()
      await waitForStatus(h.sessions, id, 'ready')
      target().apply(output('Automatic title'))
      expect(h.sessions.sessionInfo(id)?.title).toBe(expected)
      const renamed = await h.tools.call(caller, 'rename_session', { id, title: 'Renamed' })
      expect(renamed.isError).toBeUndefined()
      expect(h.sessions.sessionInfo(id)?.title).toBe(kind === 'user' ? expected : 'Renamed')
      expect(h.sessions['live'].get(id)!.record.customTitle).toBe(
        kind === 'user' ? expected : undefined,
      )
    },
  )

  it.each(['notice', 'takeover'] as const)(
    'persists a cleared legacy cost on reopen after %s (#13097)',
    async (kind) => {
      const { sessions, repoDir } = await createSwitchToolHarness()
      const id = 'legacy'
      const head = { agentId: 'claude-code', acpSessionId: 'native' } as const
      const file = path.join(repoDir, 'threads.db')
      const db = ThreadDb.open(file, () => {})
      const usage = { used: 42, size: 100_000, tokens: null, cost: { amount: 8, currency: 'USD' } }
      try {
        db.write(id, {
          head,
          session: { ...EMPTY_SESSION, usage },
          entries: [
            {
              pos: 0,
              entry: { kind: 'user', id: 'u', content: [{ type: 'text', text: 'Start' }] },
            },
            {
              pos: 1,
              entry:
                kind === 'notice'
                  ? {
                      kind,
                      id: 'n',
                      title: 'Switch',
                      severity: 'info',
                      runsOn: { providerId: 'managed' },
                    }
                  : {
                      kind,
                      id: 't',
                      agentId: 'claude-code',
                      turns: 1,
                      omitted: 0,
                      carried: '',
                      after: null,
                    },
            },
          ],
        })
        sessions['records'].set(id, {
          ...head,
          id,
          projectPath: repoDir,
          title: 'History',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: null,
          parentId: null,
          origin: 'user',
          description: null,
          branch: null,
        })
        sessions['deps'].threads = {
          load: async (key: string) => db.load(key),
          write: async (key: string, change: ThreadWrite) => db.write(key, change),
        } as unknown as ThreadStore
        const live = await sessions['revive'](id)
        expect(live.thread.session.usage?.cost).toBeNull()
        sessions['checkpoints'].checkpoint(live, { final: true })
        await live.lastWrite
      } finally {
        sessions['deps'].threads = null
        db.close()
      }
      const raw = new DatabaseSync(file)
      try {
        const row = raw.prepare('SELECT session_json FROM threads WHERE session_id = ?').get(id)
        expect(JSON.parse(String(row?.session_json)).usage).toEqual({ ...usage, cost: null })
      } finally {
        raw.close()
      }
    },
  )

  it.each([10, null])(
    'rejects partial totals after putting back a provider switch with used=%s (#13097)',
    async (used) => {
      const { sessions, repoDir } = await createUsageHarness()
      const { id } = await sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'first' }],
      })
      await waitForStatus(sessions, id, 'ready')
      const live = sessions['live'].get(id)!
      const notice = {
        kind: 'notice' as const,
        id: 'switch',
        severity: 'info' as const,
        title: 'Switch',
      }
      sessions['emit'](live, [
        { op: 'entry.add', entry: notice },
        { op: 'entry.update', id: notice.id, changes: { runsOn: { providerId: 'managed' } } },
      ])
      const usage = { used: 10, size: 100_000, tokens: null, cost: { amount: 2, currency: 'USD' } }
      const truncate = (entryId: string) =>
        live.target.apply({
          patches: [
            { op: 'thread.truncate', id: entryId },
            { op: 'session.update', changes: { usage } },
          ],
          effects: [],
        })
      const first = live.thread.order[0]!
      live.setAside = live.thread.order.map((key) => ({
        pos: live.positions.get(key)!,
        entry: live.thread.byId[key]!,
      }))
      live.record.rewound = {
        entryId: first,
        turns: 1,
        draft: [],
        used,
        point: { ref: 'first', text: 'first', occurrence: 1 },
      }
      truncate(notice.id)
      expect(live.thread.session.usage?.cost).toBeNull()
      truncate(first)
      expect(live.thread.session.usage?.cost).toEqual(usage.cost)
      const update = vi.spyOn(live.queue, 'push')
      await sessions.putBack(id)
      expect(live.thread.byId[notice.id]).toMatchObject({ runsOn: { providerId: 'managed' } })
      expect(live.thread.session.usage?.cost).toBeNull()
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          op: 'session.update',
          changes: expect.objectContaining({ usage: expect.objectContaining({ cost: null }) }),
        }),
      )
      update.mockRestore()
      live.target.apply({ patches: [{ op: 'session.update', changes: { usage } }], effects: [] })
      expect(live.thread.session.usage?.cost).toBeNull()
    },
  )

  it.each([false, true])(
    'keeps ignoring totals when truncating a takeover (partial: %s) (#13097)',
    async (partial) => {
      const { sessions, repoDir } = await createUsageHarness()
      const { id } = await sessions.create({
        agentId: 'codex',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'Start' }],
      })
      await waitForStatus(sessions, id, 'ready')
      await sessions.switchAgentFromTool(id, { agentId: 'claude-code', text: 'Continue' })
      await waitForStatus(sessions, id, 'ready')
      const live = sessions['live'].get(id)!
      const takeover = live.thread.order.find((key) => live.thread.byId[key]?.kind === 'takeover')!
      const first = live.thread.order[0]!
      const cost = { amount: 9, currency: 'USD' }
      const usage = { used: 10, size: 200_000, cost, tokens: null }
      live.partial = partial
      sessions['emit'](live, [
        { op: 'thread.truncate', id: partial ? first : takeover },
        { op: 'session.update', changes: { usage } },
      ])
      expect(live.thread.byId[takeover]).toBeUndefined()
      expect(live.thread.session.usage?.cost).toBeNull()
      if (!partial) {
        sessions['emit'](live, [
          { op: 'thread.truncate', id: first },
          { op: 'session.update', changes: { usage } },
        ])
        expect(live.thread.session.usage?.cost).toEqual(cost)
      }
    },
  )

  it('ignores an agent total during takeover replay (#13097)', async () => {
    const h = await createUsageHarness()
    const { id } = await h.sessions.create({
      agentId: 'codex',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Start' }],
    })
    await waitForStatus(h.sessions, id, 'ready')
    await h.sessions.switchAgentFromTool(id, { agentId: 'claude-code', text: 'Continue' })
    await waitForStatus(h.sessions, id, 'ready')
    const live = h.sessions['live'].get(id)!
    const takeover = live.thread.order.find((key) => live.thread.byId[key]?.kind === 'takeover')!
    expect(takeover).toBeDefined()
    await h.sessions['replays'].load(live, live.connection!, [], true, async () => {
      expect(live.target.context().replaying).toBe(true)
      expect(live.thread.byId[takeover]).toBeUndefined()
      h.sessions['emit'](live, [
        { op: 'entry.add', entry: { kind: 'user', id: 'temporary', content: [] } },
        { op: 'thread.truncate', id: 'temporary' },
      ])
      const cost = { amount: 3, currency: 'USD' }
      const usage = { used: 120, size: 200_000, tokens: null, cost }
      live.target.apply({ patches: [{ op: 'session.update', changes: { usage } }], effects: [] })
      expect(live.thread.session.usage?.cost).toBeNull()
      return { config: live.thread.session.config }
    })
    expect(live.thread.byId[takeover]?.kind).toBe('takeover')
    expect(live.thread.session.usage).toMatchObject({ used: 120, cost: null })
    const amount = 100 * priceFor('gpt-5.4')!.input + 100 * priceFor('claude-sonnet-4-6')!.input
    expect((await h.sessions.usages([id]))[0]!.usage?.cost).toEqual({
      amount,
      currency: 'USD',
      source: 'estimated',
    })
  })

  async function createUsageHarness() {
    const h = await createSwitchToolHarness({
      onPrompt: async (agentId, _id, _text, target) => {
        h.emitReply(target, 'Done')
        const claude = agentId === 'claude-code'
        if (claude) {
          const cost = { amount: 1, currency: 'USD' }
          const usage = { used: 100, size: 200_000, cost, tokens: null }
          target!.apply({ patches: [{ op: 'session.update', changes: { usage } }], effects: [] })
        }
        const tokens = {
          total: 100,
          input: 100,
          output: 0,
          thought: null,
          cacheRead: 0,
          cacheWrite: 0,
        }
        const model = claude ? 'claude-sonnet-4-6' : 'gpt-5.4'
        return { stopReason: 'end_turn', tokens, models: [{ model, tokens }] }
      },
    })
    return h
  }

  it('estimates all turns after switching agents and switching back (#13097)', async () => {
    const h = await createUsageHarness()
    const { id } = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: h.repoDir,
      prompt: [{ type: 'text', text: 'Start' }],
    })
    await waitForStatus(h.sessions, id, 'ready')
    const cost = async () => (await h.sessions.usages([id]))[0]!.usage?.cost
    expect(await cost()).toMatchObject({ amount: 1, source: 'reported' })
    let expected = 100 * priceFor('claude-sonnet-4-6')!.input
    for (const agentId of ['codex', 'claude-code'] as const) {
      await h.sessions.switchAgentFromTool(id, { agentId, text: 'Continue' })
      await waitForStatus(h.sessions, id, 'ready')
      expected += 100 * priceFor(agentId === 'codex' ? 'gpt-5.4' : 'claude-sonnet-4-6')!.input
      expect((await h.sessions.open(id)).session.usage?.cost).toBeNull()
      expect(await cost()).toEqual({ amount: expected, currency: 'USD', source: 'estimated' })
    }
  })

  it('switches a child session to another agent with summarize + follow-up text while preserving id, history, worktree, parent link, and turn-end report', async () => {
    const h = await createSwitchToolHarness()
    const parent = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: h.repoDir,
      options: { mode: 'bypassPermissions' },
    })
    const childId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Investigate test failure',
      title: 'Worker',
      agentId: 'claude-code',
      mode: 'bypassPermissions',
      options: {},
      report: true,
    })
    await waitForStatus(h.sessions, childId, 'ready')

    // Attach an active git worktree record to verify worktree preservation across handover.
    const childLive = (
      h.sessions as unknown as { live: Map<string, { record: Record<string, unknown> }> }
    ).live.get(childId)!
    childLive.record.worktree = {
      path: h.wtDir,
      branch: 'kettu/worker-branch',
      base: 'dev',
    }
    const priorHistory = await h.sessions.historyTurnPage(childId, undefined, 10)
    expect(priorHistory.total).toBe(1)

    const out = await h.tools.call(
      { sessionId: parent.id, project: h.repoDir },
      'switch_session_agent',
      {
        id: childId,
        agent: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        mode: 'full-access',
        summarize: true,
        text: 'Continue the fix on Codex.',
        report: true,
      },
    )
    expect(out.isError).toBeUndefined()
    expect(out.structuredContent).toMatchObject({
      id: childId,
      agent: 'codex',
      previous_agent: 'claude-code',
      switched: true,
      parent_id: parent.id,
      started_by_you: true,
      worktree_path: h.wtDir,
      branch: 'kettu/worker-branch',
      delivered: 'sent',
    })

    await waitForStatus(h.sessions, childId, 'ready')

    // Same session ID, preserved parent-child & worktree, accumulated history, and Codex saw carried context.
    const afterInfo = h.sessions.sessionInfo(childId)!
    expect(afterInfo.id).toBe(childId)
    expect(afterInfo.agentId).toBe('codex')
    expect(afterInfo.parentId).toBe(parent.id)
    expect(afterInfo.startedBy).toBe(parent.id)
    expect(afterInfo.worktreePath).toBe(h.wtDir)
    expect(afterInfo.worktreeBranch).toBe('kettu/worker-branch')

    const afterHistory = await h.sessions.historyTurnPage(childId, undefined, 10)
    expect(afterHistory.total).toBe(2)

    const codexPrompt = h.promptCalls.find((c) => c.agentId === 'codex')
    expect(codexPrompt).toBeDefined()
    expect(codexPrompt!.text).toContain('Investigate test failure')
    expect(codexPrompt!.text).toContain('Continue the fix on Codex.')
    expect(codexPrompt!.text.toLowerCase()).toContain('short summary')

    // Turn-end report was delivered back to the parent session naming Codex.
    let parentPrompt: (typeof h.promptCalls)[number] | undefined
    const reportDeadline = Date.now() + 10_000
    while (Date.now() < reportDeadline) {
      parentPrompt = h.promptCalls.find((c) => c.text.includes(`Codex session ${childId}`))
      if (parentPrompt) break
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    expect(parentPrompt).toBeDefined()
  })

  it('updates model and effort in place on the same agent without tearing down acpSessionId or polluting remembered defaults', async () => {
    const h = await createSwitchToolHarness()
    const parent = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: h.repoDir,
      options: { mode: 'bypassPermissions' },
    })
    const childId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Initial pass',
      agentId: 'claude-code',
      options: {},
      report: false,
    })
    await waitForStatus(h.sessions, childId, 'ready')

    const beforeAcpId = h.sessions.sessionInfo(childId)!.acpSessionId
    const out = await h.tools.call(
      { sessionId: parent.id, project: h.repoDir },
      'switch_session_agent',
      {
        id: childId,
        model: 'claude-opus-4-6',
        effort: 'high',
      },
    )
    expect(out.isError).toBeUndefined()
    expect(out.structuredContent).toMatchObject({
      id: childId,
      agent: 'claude-code',
      previous_agent: 'claude-code',
      switched: true,
      model: { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      effort: { id: 'high', name: 'High' },
    })

    // Native session stayed attached in place and global remembered defaults were NOT overwritten.
    expect(h.sessions.sessionInfo(childId)!.acpSessionId).toBe(beforeAcpId)
    expect(h.setConfigCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: 'claude-code',
          acpId: beforeAcpId,
          id: 'model',
          value: 'claude-opus-4-6',
        }),
        expect.objectContaining({
          agentId: 'claude-code',
          acpId: beforeAcpId,
          id: 'effort',
          value: 'high',
        }),
      ]),
    )
    expect(h.optionsStore.rememberedOf('claude-code')?.model).not.toBe('claude-opus-4-6')
  })

  it('clamps takeover mode to maxRank even when the target agent has Full access remembered in AgentOptionsStore', async () => {
    const h = await createSwitchToolHarness()
    // Simulate the user previously picking Full access on Codex globally.
    const codexModeOpt = h.optionsStore.get('codex')!.config.find((opt) => opt.id === 'mode')!
    h.optionsStore.chose(
      'codex',
      codexModeOpt,
      'agent-full-access',
      h.optionsStore.get('codex')!.config,
    )
    expect(h.optionsStore.rememberedOf('codex')?.mode).toBe('agent-full-access')

    // Parent is in acceptEdits (rank 2).
    const parent = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: h.repoDir,
      options: { mode: 'acceptEdits' },
    })
    const childId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Check files',
      agentId: 'claude-code',
      options: {},
      report: false,
    })
    await waitForStatus(h.sessions, childId, 'ready')

    // Switch child to Codex without specifying mode or text, then send a follow-up later.
    const switched = await h.tools.call(
      { sessionId: parent.id, project: h.repoDir },
      'switch_session_agent',
      { id: childId, agent: 'codex' },
    )
    expect(switched.isError).toBeUndefined()
    expect(switched.structuredContent).toMatchObject({
      id: childId,
      agent: 'codex',
      mode: { id: 'workspace-write', name: expect.any(String) },
    })

    // Triggering the new agent's first turn must apply workspace-write (rank 2), NEVER agent-full-access!
    await h.sessions.sendFromTool(childId, 'Now continue', undefined, false)
    await waitForStatus(h.sessions, childId, 'ready')
    const effectiveMode = await h.sessions.toolMode(childId)
    expect(effectiveMode?.id).toBe('workspace-write')
    expect(
      h.setConfigCalls.some(
        (call) =>
          call.agentId === 'codex' && call.id === 'mode' && call.value === 'agent-full-access',
      ),
    ).toBe(false)
  })

  it('gives a plugin no mode wider than the user lets it set, or than the session has itself', async () => {
    const h = await createSwitchToolHarness()
    const codexMode = h.optionsStore.get('codex')!.config.find((opt) => opt.id === 'mode')!
    h.optionsStore.chose(
      'codex',
      codexMode,
      'agent-full-access',
      h.optionsStore.get('codex')!.config,
    )
    const plugin = {
      sessionId: pluginCallerId('p0123456789ab', 1),
      project: '',
      external: {
        starterId: 'plugin:p0123456789ab',
        label: 'Digest',
        transport: 'plugin' as const,
      },
    }
    const session = async (mode: string) => {
      const { id } = await h.sessions.create({
        agentId: 'claude-code',
        projectPath: h.repoDir,
        options: { mode },
      })
      await waitForStatus(h.sessions, id, 'ready')
      return id
    }
    const change = (id: string, input: Record<string, unknown>) =>
      h.tools.call(plugin, 'switch_session_agent', { id, ...input })

    // Asked for outright, on the same agent and on another, whatever that one worked in before.
    const asking = await session('default')
    for (const input of [
      { agent: 'claude-code', mode: 'bypassPermissions' },
      { agent: 'codex', mode: 'agent-full-access' },
    ]) {
      const refused = await change(asking, input)
      expect(refused.isError, JSON.stringify(input)).toBe(true)
      expect(JSON.stringify(refused.content)).toContain("on the plugin's page")
    }
    expect((await h.sessions.toolMode(asking))?.id).toBe('default')

    // It keeps the mode the user gave it: on another agent one that lets it do no more.
    const moved = await change(asking, { agent: 'codex' })
    expect(moved.isError, JSON.stringify(moved.content)).toBeUndefined()
    await h.sessions.sendFromTool(asking, 'Go on', undefined, false)
    await waitForStatus(h.sessions, asking, 'ready')
    expect((await h.sessions.toolMode(asking))?.id).toBe('read-only')
    expect(h.setConfigCalls.map((call) => String(call.value))).not.toContain('agent-full-access')

    // Without anything that says what the user allows, a plugin gets nowhere.
    const lost = new SessionTools({ ...h.toolDeps, plugins: undefined })
    const nowhere = await lost.call(plugin, 'switch_session_agent', { id: asking, mode: 'ask' })
    expect(nowhere.isError).toBe(true)
  })

  it('rejects switching a session while its turn is actively running and succeeds after stop_session', async () => {
    const gate = deferred<PromptResult>()
    let blockNext = false
    const h = await createSwitchToolHarness({
      onPrompt: async (agentId, _acpId, _text, target) => {
        if (blockNext) {
          blockNext = false
          return gate.promise
        }
        h.emitReply(target, `Reply from ${agentId}`)
        return { stopReason: 'end_turn', tokens: null, models: [] }
      },
    })
    const parent = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: h.repoDir,
      options: { mode: 'bypassPermissions' },
    })
    blockNext = true
    const childId = await h.sessions.startFromTool(parent.id, {
      prompt: 'Long running job',
      agentId: 'claude-code',
      options: {},
      report: false,
    })
    await waitForStatus(h.sessions, childId, 'running')

    const busyRes = await h.tools.call(
      { sessionId: parent.id, project: h.repoDir },
      'switch_session_agent',
      { id: childId, agent: 'codex' },
    )
    expect(busyRes.isError).toBe(true)
    expect(busyRes.structuredContent).toMatchObject({ code: 'busy' })

    // Stop the running session, settle the blocked turn as cancelled, then switch succeeds.
    const stopPromise = h.tools.call({ sessionId: parent.id, project: h.repoDir }, 'stop_session', {
      id: childId,
    })
    gate.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
    const stopRes = await stopPromise
    expect(stopRes.isError).toBeUndefined()
    await waitForStatus(h.sessions, childId, ['ready', 'closed'])

    const okRes = await h.tools.call(
      { sessionId: parent.id, project: h.repoDir },
      'switch_session_agent',
      { id: childId, agent: 'codex', text: 'Resume after stop' },
    )
    expect(okRes.isError).toBeUndefined()
    expect(okRes.structuredContent).toMatchObject({
      id: childId,
      agent: 'codex',
      previous_agent: 'claude-code',
      switched: true,
      delivered: 'sent',
    })
  })
})
