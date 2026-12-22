// Regression tests: surface a clear one-time warning when Google Antigravity completes a turn
// without ever connecting to Kettu's local HTTP MCP server (e.g. Google Workspace Admin Controls
// silently disabling MCP servers).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import type { AgentManager } from '../agents'
import type { AgentConnection, McpServer, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents, SessionMcp } from './deps'
import { returnedFile, sessionsFile } from '../storage'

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

async function createHarness(options: {
  connectedByAgent?: Partial<Record<AgentId, boolean | null>>
  kettuOnByAgent?: Partial<Record<AgentId, boolean>>
  stopReason?: StopReason
}) {
  const dir = await makeTempDir('kettu-agy-mcp-blocked-')
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let acpSeq = 0
  let msgSeq = 0
  const targets = new Map<string, SessionTarget>()
  const grantState = new Map<string, boolean | null>()

  const makeConfig = (modelValue: string): ConfigOption[] => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: modelValue,
      choices: [{ value: modelValue, name: modelValue }],
    },
  ]

  const runtimeFor = (agentId: AgentId) => {
    const modelValue = agentId === 'claude-code' ? 'claude-opus-5-5' : 'gemini-4-neon'
    const connection: Partial<AgentConnection> = {
      isClosed: false,
      newSession: async () => ({
        sessionId: `acp-${agentId}-${++acpSeq}`,
        config: makeConfig(modelValue),
      }),
      resumeSession: async (acpSessionId) => ({
        sessionId: acpSessionId,
        config: makeConfig(modelValue),
      }),
      setConfigOption: async () => makeConfig(modelValue),
      prompt: async (acpId): Promise<PromptResult> => {
        const stopReason = options.stopReason ?? 'end_turn'
        if (stopReason !== 'cancelled') {
          targets.get(acpId)?.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: `m:reply-${++msgSeq}`,
                  markdown: `Reply from ${agentId}`,
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
        }
        return { stopReason, tokens: null, models: [] }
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
      init: { capabilities: { resumeSession: true, closeSession: true, mcpHttp: true } },
      kettu: options.kettuOnByAgent?.[agentId] ?? true,
      connection,
    }
  }

  const agentIds: AgentId[] = ['claude-code', 'antigravity', 'antigravity~work']
  const runtimes = new Map(agentIds.map((id) => [id, runtimeFor(id)]))
  const names: Partial<Record<AgentId, string>> = {
    'claude-code': 'Claude Code',
    antigravity: 'Google Antigravity',
    'antigravity~work': 'Work Antigravity',
  }

  const optionsStore = new AgentOptionsStore({
    file: agentOptionsFile(dir, () => {}),
    changed: () => {},
  })
  await optionsStore.load()
  for (const id of agentIds) {
    optionsStore.started(id, makeConfig(id === 'claude-code' ? 'claude-opus-5-5' : 'gemini-4-neon'))
  }

  const mcp: SessionMcp = {
    servers: (sessionId, record): McpServer[] => {
      const next = options.connectedByAgent?.[record.agentId] ?? false
      grantState.set(sessionId, next)
      return [
        {
          type: 'http',
          name: 'kettu',
          url: `http://127.0.0.1:40000/mcp?session=${sessionId}`,
          headers: [{ name: 'Authorization', value: 'Bearer tok' }],
        },
      ]
    },
    library: () => [],
    detached: (sessionId) => {
      grantState.delete(sessionId)
    },
    hasConnected: (sessionId) => grantState.get(sessionId) ?? null,
    turnEnded: () => {},
    guide: () => 'Kettu guide',
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    agents: {
      has: (id: AgentId) => runtimes.has(id),
      name: (id: AgentId) => names[id] ?? id,
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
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
    mcp,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  const noticesOf = async (sessionId: string) => {
    const snap = await sessions.snapshot(sessionId)
    return snap.entries.filter((entry) => entry.kind === 'notice')
  }

  return { sessions, repoDir, noticesOf }
}

describe('Antigravity silent MCP-block notice', () => {
  it('emits a single warning notice when Antigravity completes a turn without connecting to Kettu MCP', async () => {
    const { sessions, repoDir, noticesOf } = await createHarness({
      connectedByAgent: { 'antigravity~work': false },
    })

    const created = await sessions.create(
      {
        agentId: 'antigravity~work',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'Check reports' }],
      },
      'win-1',
    )
    await vi.waitFor(() => {
      expect(sessions.summary(created.id).status).toBe('ready')
    })

    const afterTurn1 = await noticesOf(created.id)
    expect(afterTurn1).toHaveLength(1)
    expect(afterTurn1[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Work Antigravity did not load MCP tools',
    })
    expect(afterTurn1[0]?.description).toContain('gemini.admin.google.com')

    // A second turn on the same profile does not duplicate the notice.
    await sessions.prompt(created.id, [{ type: 'text', text: 'Try again' }], 'win-1')
    await vi.waitFor(() => {
      expect(sessions.summary(created.id).status).toBe('ready')
    })
    expect(await noticesOf(created.id)).toHaveLength(1)
  })

  it('emits the warning after switching from a connected Claude Code session to a blocked Antigravity profile', async () => {
    const { sessions, repoDir, noticesOf } = await createHarness({
      connectedByAgent: { 'claude-code': true, 'antigravity~work': false },
    })

    const created = await sessions.create(
      {
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'Initial Claude turn' }],
      },
      'win-1',
    )
    await vi.waitFor(() => {
      expect(sessions.summary(created.id).status).toBe('ready')
    })
    expect(await noticesOf(created.id)).toHaveLength(0)

    await sessions.switchAgent(
      {
        sessionId: created.id,
        agentId: 'antigravity~work',
        content: [{ type: 'text', text: 'Continue with reports' }],
      },
      'win-1',
    )
    await vi.waitFor(() => {
      expect(sessions.summary(created.id).status).toBe('ready')
    })

    const notices = await noticesOf(created.id)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      kind: 'notice',
      severity: 'warning',
      title: 'Work Antigravity did not load MCP tools',
    })
  })

  it('does not emit when Antigravity connects normally, when Kettu MCP is off, on cancel, or on non-Antigravity agents', async () => {
    const connected = await createHarness({
      connectedByAgent: { antigravity: true },
    })
    const sConnected = await connected.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: connected.repoDir,
        prompt: [{ type: 'text', text: 'Normal turn' }],
      },
      'win-1',
    )
    await vi.waitFor(() => {
      expect(connected.sessions.summary(sConnected.id).status).toBe('ready')
    })
    expect(await connected.noticesOf(sConnected.id)).toHaveLength(0)

    const mcpOff = await createHarness({
      kettuOnByAgent: { antigravity: false },
      connectedByAgent: { antigravity: false },
    })
    const sOff = await mcpOff.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: mcpOff.repoDir,
        prompt: [{ type: 'text', text: 'MCP disabled turn' }],
      },
      'win-1',
    )
    await vi.waitFor(() => {
      expect(mcpOff.sessions.summary(sOff.id).status).toBe('ready')
    })
    expect(await mcpOff.noticesOf(sOff.id)).toHaveLength(0)

    const cancelled = await createHarness({
      connectedByAgent: { antigravity: false },
      stopReason: 'cancelled',
    })
    const sCancelled = await cancelled.sessions.create(
      {
        agentId: 'antigravity',
        projectPath: cancelled.repoDir,
        prompt: [{ type: 'text', text: 'Cancelled turn' }],
      },
      'win-1',
    )
    await vi.waitFor(() => {
      expect(cancelled.sessions.summary(sCancelled.id).status).toBe('ready')
    })
    expect(await cancelled.noticesOf(sCancelled.id)).toHaveLength(0)

    const claude = await createHarness({
      connectedByAgent: { 'claude-code': false },
    })
    const sClaude = await claude.sessions.create(
      {
        agentId: 'claude-code',
        projectPath: claude.repoDir,
        prompt: [{ type: 'text', text: 'Claude turn' }],
      },
      'win-1',
    )
    await vi.waitFor(() => {
      expect(claude.sessions.summary(sClaude.id).status).toBe('ready')
    })
    expect(await claude.noticesOf(sClaude.id)).toHaveLength(0)
  })
})
