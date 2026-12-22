import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { BusyCounts } from '@shared/host-control'
import type { PermissionOption, StopReason, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PermissionRequest, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { sameStillRunning, sameSummaryValue, snapshotSummaryForDiff } from './summary-diff'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

const ALLOW_ONCE: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
]

function makePermissionRequest(id: string, file: string): PermissionRequest {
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
    options: ALLOW_ONCE,
    output: { patches: [{ op: 'entry.add', entry }], effects: [] },
  }
}

describe('sessions summary diff helpers', () => {
  it('compares StillRunning objects structurally without JSON serialization', () => {
    expect(sameStillRunning(null, null)).toBe(true)
    const base = {
      commands: 1,
      subagents: 2,
      monitors: 0,
      scheduled: 1,
      reportsBack: false,
      unnamed: false,
    }
    expect(sameStillRunning(base, null)).toBe(false)
    expect(sameStillRunning(null, base)).toBe(false)
    expect(sameStillRunning(base, { ...base })).toBe(true)
    expect(sameStillRunning(base, { ...base, commands: 2 })).toBe(false)
    expect(sameStillRunning(base, { ...base, subagents: 0 })).toBe(false)
    expect(sameStillRunning(base, { ...base, monitors: 1 })).toBe(false)
    expect(sameStillRunning(base, { ...base, workflows: 1 })).toBe(false)
    expect(sameStillRunning(base, { ...base, scheduled: 0 })).toBe(false)
    expect(sameStillRunning(base, { ...base, reportsBack: true })).toBe(false)
    expect(sameStillRunning(base, { ...base, unnamed: true })).toBe(false)
  })

  it('compares nested SessionSummary values and treats undefined properties as absent', () => {
    expect(sameSummaryValue(1, 1)).toBe(true)
    expect(sameSummaryValue('a', 'b')).toBe(false)
    expect(sameSummaryValue([1, { a: 2 }], [1, { a: 2 }])).toBe(true)
    expect(sameSummaryValue([1, { a: 2 }], [1, { a: 3 }])).toBe(false)
    expect(sameSummaryValue([1], { 0: 1 })).toBe(false)
    expect(sameSummaryValue({ a: 1, b: undefined }, { a: 1 })).toBe(true)
    expect(sameSummaryValue({ a: 1 }, { a: 1, b: undefined })).toBe(true)
    expect(sameSummaryValue({ a: 1, b: null }, { a: 1 })).toBe(false)
  })

  it('decouples mutable nested summary fields in snapshotSummaryForDiff', () => {
    const summary = {
      id: 's1',
      agentId: 'codex',
      projectPath: '/repo',
      status: 'running',
      attention: 'none',
      permissionCount: 0,
      createdAt: 1,
      updatedAt: 2,
      title: 'Test',
      lastTurn: {
        endedAt: 10,
        limit: { kind: 'window', resetAt: 100 },
      },
      bot: { botId: 'b1', role: 'main' },
      activity: { kind: 'tool', label: 'Edit' },
    } as unknown as SessionSummary

    const snap = snapshotSummaryForDiff(summary)
    expect(sameSummaryValue(snap, summary)).toBe(true)

    // Mutate nested fields in place on the original summary; snapshot must remain unaffected.
    ;(summary.lastTurn as { endedAt: number }).endedAt = 20
    expect(sameSummaryValue(snap, summary)).toBe(false)
  })
})

describe('SessionManager incremental running and waiting sets', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-sess-busy-'))
    projectDir = path.join(tmpDir, 'project')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      m.shutdown()
      await m.flush()
    }
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('tracks running and waiting counts incrementally across turn start, permission wait, answer, and end', async () => {
    let target: SessionTarget | null = null
    let endTurn!: () => void
    const turnHeld = new Promise<void>((resolve) => {
      endTurn = resolve
    })
    const busyHistory: BusyCounts[] = []

    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, t: SessionTarget) => {
        target = t
      },
      unregister: () => {},
      newSession: async () => ({ sessionId: 'acp-busy-1', config: [], commands: [] }),
      loadSession: async () => ({ config: [], commands: [] }),
      prompt: async () => {
        await turnHeld
        return { stopReason: 'end_turn' as StopReason, tokens: null, models: [] }
      },
      cancel: async () => {},
      closeSession: async () => {},
    }
    const runtime = {
      agentId: 'claude-code' as const,
      init: {
        capabilities: {
          loadSession: true,
          closeSession: true,
          prompt: { image: false, audio: false, embeddedContext: false },
        },
      },
      connection,
    }
    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({ capabilities: runtime.init.capabilities, limits: [] }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Claude Code',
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
      file: sessionsFile(tmpDir, () => {}),
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, {
        get: (_target, name) =>
          name === 'busy' ? (counts: BusyCounts) => busyHistory.push({ ...counts }) : () => {},
      }),
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)

    await sessions.load()
    const opened = await sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
    })
    const sessionId = opened.id

    const promptPromise = sessions.prompt(sessionId, [{ type: 'text', text: 'do work' }])
    await vi.waitFor(() => expect(target).not.toBeNull())
    await vi.waitFor(() => expect(busyHistory.at(-1)).toEqual({ running: 1, waiting: 0 }))

    // Raising a permission request moves waiting from 0 -> 1 while keeping running = 1.
    const permPromise = target!.requestPermission(
      makePermissionRequest('perm-1', path.join(projectDir, 'a.ts')),
      new AbortController().signal,
    )
    await vi.waitFor(() => expect(busyHistory.at(-1)).toEqual({ running: 1, waiting: 1 }))

    // Answering the permission drops waiting back to 0.
    const snapshot = await sessions.snapshot(sessionId)
    const tool = snapshot.entries.find((e) => e.kind === 'tool' && e.id === 'perm-1')
    const requestId = tool?.kind === 'tool' ? tool.permission?.requestId : null
    expect(requestId).toBeTruthy()
    await sessions.respond(sessionId, requestId!, { optionId: 'allow-once' })
    await permPromise
    await vi.waitFor(() => expect(busyHistory.at(-1)).toEqual({ running: 1, waiting: 0 }))

    // Ending the turn drops running back to 0.
    endTurn()
    await promptPromise
    await vi.waitFor(() => expect(busyHistory.at(-1)).toEqual({ running: 0, waiting: 0 }))
  })
})
