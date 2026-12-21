import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId, ConfigOption, PermissionOption, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type {
  AgentConnection,
  PermissionRequest,
  PromptBlock,
  PromptResult,
  SessionTarget,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile, type SessionRecord } from '../storage'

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

const ALLOW_AND_DENY: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
]

function permissionRequest(id: string, file: string): PermissionRequest {
  const entry: ToolEntry = {
    kind: 'tool',
    id,
    title: 'Edit',
    toolKind: 'edit',
    status: 'pending',
    content: [],
    locations: [{ path: file }],
    permission: null,
    permissionResult: null,
  }
  return {
    toolCallId: `call-${id}`,
    toolEntryId: id,
    options: ALLOW_AND_DENY,
    output: { patches: [{ op: 'entry.add', entry }], effects: [] },
  }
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

async function createSettleHarness(existing?: {
  dir: string
  repoDir: string
  clock?: () => number
}) {
  const dir = existing?.dir ?? (await mkdtemp(path.join(os.tmpdir(), 'kettu-session-settle-')))
  if (!existing) tempDirs.push(dir)
  const repoDir = existing?.repoDir ?? path.join(dir, 'repo')
  if (!existing) await mkdir(repoDir, { recursive: true })

  let seq = 0
  let nowValue = 10_000
  const clock = existing?.clock ?? (() => ++nowValue)
  const targets = new Map<string, SessionTarget>()
  const prompts: {
    acpSessionId: string
    blocks: readonly PromptBlock[]
    done: Deferred<PromptResult>
  }[] = []
  const summaries: SessionSummary[] = []

  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++seq}`, config: makeConfig() }),
    resumeSession: async (acpSessionId) => ({ sessionId: acpSessionId, config: makeConfig() }),
    setConfigOption: async () => makeConfig(),
    prompt: async (acpSessionId, blocks: readonly PromptBlock[]) => {
      const done = deferred<PromptResult>()
      prompts.push({ acpSessionId, blocks, done })
      return done.promise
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

  const runtime = {
    init: { capabilities: { steering: false, resumeSession: true, closeSession: true } },
    connection,
  }

  const file = sessionsFile(dir, () => {})
  const sessions = new SessionManager({
    platform: 'darwin',
    now: clock,
    agents: {
      has: (id: AgentId) => id === 'pi',
      name: () => 'Pi',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      contains: () => true,
      has: () => true,
      touch: async () => {},
      resolve: () => repoDir,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: {
      has: (folder: string) => folder.startsWith(path.join(dir, 'scratch')),
      contains: (folder: string) => folder.startsWith(path.join(dir, 'scratch')),
      create: async () => path.join(dir, 'scratch', `s-${++seq}`),
      remove: async () => {},
    } as unknown as ScratchFolders,
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, {
      get: (_target, name) =>
        name === 'summary' ? (summary: SessionSummary) => summaries.push(summary) : () => {},
    }),
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)

  return {
    dir,
    repoDir,
    file,
    sessions,
    prompts,
    targets,
    summaries,
  }
}

function makeRecord(
  overrides: Partial<SessionRecord> & { id: string; projectPath: string },
): SessionRecord {
  return {
    agentId: 'pi',
    acpSessionId: `acp-${overrides.id}`,
    title: `Session ${overrides.id}`,
    createdAt: 100,
    updatedAt: 200,
    lastViewedAt: 200,
    parentId: null,
    origin: 'user',
    description: null,
    branch: null,
    ...overrides,
  }
}

describe('SessionManager manual settle (#3439)', () => {
  it('persists settledAt across restart/reload and broadcasts summary updates on settle and unsettle', async () => {
    const h = await createSettleHarness()
    const scratchPath = path.join(h.dir, 'scratch', 'solo')
    await mkdir(scratchPath, { recursive: true })
    h.file.save({
      version: 1,
      sessions: [
        makeRecord({ id: 'proj-1', projectPath: h.repoDir, pinnedAt: 500, pinScope: 'project' }),
        makeRecord({ id: 'scratch-1', projectPath: scratchPath, scratch: true }),
      ],
    })
    await h.file.flush()
    await h.sessions.load()

    expect(h.sessions.summary('proj-1').settledAt).toBeNull()
    expect(h.sessions.summary('scratch-1').settledAt).toBeNull()

    // Settling clears pin state, sets settledAt, and emits a summary update.
    h.summaries.length = 0
    h.sessions.settle('proj-1', true)
    const settledAt = h.sessions.summary('proj-1').settledAt
    expect(typeof settledAt).toBe('number')
    expect(h.sessions.summary('proj-1').pinnedAt).toBeNull()
    expect(h.sessions.summary('proj-1').pinScope).toBeUndefined()
    expect(h.summaries.at(-1)).toMatchObject({ id: 'proj-1', settledAt, pinnedAt: null })

    // Scratch (No-project) user sessions can also be settled.
    h.sessions.settle('scratch-1', true)
    const scratchSettledAt = h.sessions.summary('scratch-1').settledAt
    expect(typeof scratchSettledAt).toBe('number')
    await h.sessions.flush()

    // Survives full restart/reload from disk.
    const reloaded = await createSettleHarness({ dir: h.dir, repoDir: h.repoDir })
    await reloaded.sessions.load()
    expect(reloaded.sessions.summary('proj-1').settledAt).toBe(settledAt)
    expect(reloaded.sessions.summary('scratch-1').settledAt).toBe(scratchSettledAt)

    // Unsettling clears settledAt on disk and broadcasts summary update.
    reloaded.summaries.length = 0
    reloaded.sessions.settle('proj-1', false)
    expect(reloaded.sessions.summary('proj-1').settledAt).toBeNull()
    expect(reloaded.summaries.at(-1)).toMatchObject({ id: 'proj-1', settledAt: null })
    await reloaded.sessions.flush()

    const afterUnsettle = await createSettleHarness({ dir: h.dir, repoDir: h.repoDir })
    await afterUnsettle.sessions.load()
    expect(afterUnsettle.sessions.summary('proj-1').settledAt).toBeNull()
    expect(afterUnsettle.sessions.summary('scratch-1').settledAt).toBe(scratchSettledAt)

    // Pinning a settled session clears settledAt; archiving a settled session also clears settledAt.
    afterUnsettle.sessions.pin('scratch-1', true, 'global')
    expect(afterUnsettle.sessions.summary('scratch-1').settledAt).toBeNull()
    expect(afterUnsettle.sessions.summary('scratch-1').pinnedAt).not.toBeNull()

    afterUnsettle.sessions.settle('scratch-1', true)
    expect(afterUnsettle.sessions.summary('scratch-1').settledAt).not.toBeNull()
    await afterUnsettle.sessions.archive('scratch-1')
    expect(afterUnsettle.sessions.summary('scratch-1').settledAt).toBeNull()
    expect(afterUnsettle.sessions.summary('scratch-1').archivedAt).not.toBeNull()
  })

  it('rejects settling sessions waiting for approval (directly or in a child) and ineligible sessions', async () => {
    const h = await createSettleHarness()
    h.file.save({
      version: 1,
      sessions: [
        makeRecord({ id: 'parent', projectPath: h.repoDir }),
        makeRecord({ id: 'child', projectPath: h.repoDir, parentId: 'parent' }),
        makeRecord({ id: 'archived', projectPath: h.repoDir, archivedAt: 300 }),
        makeRecord({ id: 'routine-run', projectPath: h.repoDir, origin: 'routine' }),
      ],
    })
    await h.file.flush()
    await h.sessions.load()

    // Ineligible targets are rejected cleanly on the host side.
    expect(() => h.sessions.settle('child', true)).toThrow(HostError)
    expect(() => h.sessions.settle('archived', true)).toThrow(HostError)
    expect(() => h.sessions.settle('routine-run', true)).toThrow(HostError)

    // Start a turn on `parent` and trigger a pending permission approval.
    await h.sessions.prompt('parent', [{ type: 'text', text: 'Run edit' }])
    await vi.waitFor(() => expect(h.prompts.length).toBeGreaterThanOrEqual(1))
    const parentTarget = h.targets.get('acp-parent')
    expect(parentTarget).toBeDefined()
    const abort = new AbortController()
    const permPromise = parentTarget!.requestPermission(
      permissionRequest('tool-1', path.join(h.repoDir, 'a.ts')),
      abort.signal,
    )
    await vi.waitFor(() => expect(h.sessions.summary('parent').permissionCount).toBe(1))

    // Host rejects settling while waiting for approval.
    let err: unknown = null
    try {
      h.sessions.settle('parent', true)
    } catch (caught) {
      err = caught
    }
    expect(err).toBeInstanceOf(HostError)
    expect((err as HostError).code).toBe('conflict')
    expect(h.sessions.summary('parent').settledAt).toBeNull()

    // Resolve permission and finish the turn -> now settling succeeds.
    abort.abort()
    await permPromise.catch(() => {})
    h.prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.sessions.summary('parent').status).toBe('ready'))

    // Even while `parent` is idle, a child sub-session waiting for approval blocks settling `parent`.
    await h.sessions.prompt('child', [{ type: 'text', text: 'Child edit' }])
    await vi.waitFor(() => expect(h.prompts.length).toBeGreaterThanOrEqual(2))
    const childTarget = h.targets.get('acp-child')
    expect(childTarget).toBeDefined()
    const childAbort = new AbortController()
    const childPerm = childTarget!.requestPermission(
      permissionRequest('tool-child', path.join(h.repoDir, 'b.ts')),
      childAbort.signal,
    )
    await vi.waitFor(() => expect(h.sessions.summary('child').permissionCount).toBe(1))
    expect(() => h.sessions.settle('parent', true)).toThrow(HostError)

    childAbort.abort()
    await childPerm.catch(() => {})
    h.prompts[1]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.sessions.summary('child').status).toBe('ready'))

    h.sessions.settle('parent', true)
    expect(h.sessions.summary('parent').settledAt).not.toBeNull()
  })

  it('clears settledAt on the host side when sending a user message (prompt, queue, or sub-session)', async () => {
    const h = await createSettleHarness()
    h.file.save({
      version: 1,
      sessions: [
        makeRecord({ id: 's-prompt', projectPath: h.repoDir, settledAt: 5_000 }),
        makeRecord({ id: 's-queue', projectPath: h.repoDir, settledAt: 5_100 }),
        makeRecord({ id: 's-root', projectPath: h.repoDir, settledAt: 5_200 }),
        makeRecord({ id: 's-sub', projectPath: h.repoDir, parentId: 's-root' }),
      ],
    })
    await h.file.flush()
    await h.sessions.load()

    // 1. Direct prompt on a cold settled session revives it, clears settledAt, and emits summary update.
    h.summaries.length = 0
    await h.sessions.prompt('s-prompt', [{ type: 'text', text: 'Follow up feedback' }])
    expect(h.sessions.summary('s-prompt').settledAt).toBeNull()
    expect(h.summaries.some((s) => s.id === 's-prompt' && s.settledAt === null)).toBe(true)
    await vi.waitFor(() => expect(h.prompts.length).toBeGreaterThanOrEqual(1))
    h.prompts[0]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.sessions.summary('s-prompt').status).toBe('ready'))

    // 2. Sending a queued user message while a settled session is running clears settledAt immediately.
    await h.sessions.prompt('s-queue', [{ type: 'text', text: 'First turn' }])
    await vi.waitFor(() => expect(h.prompts.length).toBeGreaterThanOrEqual(2))
    h.sessions.settle('s-queue', true)
    expect(h.sessions.summary('s-queue').settledAt).not.toBeNull()
    h.summaries.length = 0
    await h.sessions.queue('s-queue', [{ type: 'text', text: 'Queued follow up' }])
    expect(h.sessions.summary('s-queue').settledAt).toBeNull()
    expect(h.summaries.some((s) => s.id === 's-queue' && s.settledAt === null)).toBe(true)
    h.prompts[1]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.prompts.length).toBeGreaterThanOrEqual(3))
    h.prompts[2]!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.sessions.summary('s-queue').status).toBe('ready'))

    // 3. Sending a user message in a sub-session of a settled root also brings the root back.
    h.summaries.length = 0
    await h.sessions.prompt('s-sub', [{ type: 'text', text: 'Child follow up' }])
    expect(h.sessions.summary('s-root').settledAt).toBeNull()
    expect(h.summaries.some((s) => s.id === 's-root' && s.settledAt === null)).toBe(true)
    await vi.waitFor(() => expect(h.prompts.length).toBeGreaterThanOrEqual(4))
    h.prompts.at(-1)!.done.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
    await vi.waitFor(() => expect(h.sessions.summary('s-sub').status).toBe('ready'))

    // Verify cleared state persisted to disk across reload.
    await h.sessions.flush()
    const reloaded = await createSettleHarness({ dir: h.dir, repoDir: h.repoDir })
    await reloaded.sessions.load()
    expect(reloaded.sessions.summary('s-prompt').settledAt).toBeNull()
    expect(reloaded.sessions.summary('s-queue').settledAt).toBeNull()
    expect(reloaded.sessions.summary('s-root').settledAt).toBeNull()
  })
})
