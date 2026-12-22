import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { PermissionOption, StopReason, ToolEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PermissionRequest, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

const ALLOW_AND_DENY: PermissionOption[] = [
  { id: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { id: 'reject-once', name: 'Deny', kind: 'reject_once' },
]

function editRequest(id: string, file: string): PermissionRequest {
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

describe('AutoFix permission answers', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-autofix-perm-'))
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

  function createHarness() {
    let target: SessionTarget | null = null
    // A task's sessions are left out of list(), so their summaries are read from the events.
    const summaries: SessionSummary[] = []
    let endTurn!: () => void
    const turnHeld = new Promise<void>((resolve) => {
      endTurn = resolve
    })
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      register: (_acpId: string, t: SessionTarget) => {
        target = t
      },
      unregister: () => {},
      newSession: async () => ({ sessionId: 'acp-autofix', config: [], commands: [] }),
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
          name === 'summary' ? (summary: SessionSummary) => summaries.push(summary) : () => {},
      }),
      settings: () => ({ startModes: {} }) as never,
    })
    managers.push(sessions)
    return { sessions, getTarget: () => target, endTurn, summaries }
  }

  it('records its automatic answers as the AutoFix task, never as a routine', async () => {
    const { sessions, getTarget, endTurn, summaries } = createHarness()
    await sessions.load()
    const run = sessions.runAutoFixTurn({
      agentId: 'claude-code',
      projectPath: projectDir,
      title: 'AutoFix #42',
      prompt: 'Fix the failing check',
      timeoutMs: 10_000,
    })
    await vi.waitFor(() => expect(getTarget()).not.toBeNull())
    const target = getTarget()!
    const sessionId = summaries.find((summary) => summary.title === 'AutoFix #42')?.id
    expect(sessionId).toBeTruthy()

    const inside = await target.requestPermission(
      editRequest('tool-inside', path.join(projectDir, 'src', 'fix.ts')),
      new AbortController().signal,
    )
    expect(inside).toEqual({ optionId: 'allow-once' })
    const outside = await target.requestPermission(
      editRequest('tool-outside', path.join(tmpDir, 'elsewhere', 'notes.md')),
      new AbortController().signal,
    )
    expect(outside).toEqual({ optionId: 'reject-once' })

    const entries = (await sessions.snapshot(sessionId!)).entries
    expect(entries.find((entry) => entry.id === 'tool-inside')).toMatchObject({
      permissionResult: { kind: 'allow_once', by: 'task' },
    })
    expect(entries.find((entry) => entry.id === 'tool-outside')).toMatchObject({
      permissionResult: { kind: 'reject_once', by: 'task' },
    })

    endTurn()
    await expect(run).resolves.toMatchObject({ ok: true })
  })
})
