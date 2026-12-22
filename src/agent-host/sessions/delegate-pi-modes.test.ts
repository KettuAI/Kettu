import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { SessionOptions } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

const CLAUDE_MODES: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'bypassPermissions',
  choices: [
    { value: 'plan', name: 'Plan' },
    { value: 'default', name: 'Default' },
    { value: 'acceptEdits', name: 'Accept edits' },
    { value: 'bypassPermissions', name: 'Full access' },
  ],
}

const PI_MODES: ConfigOption = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  value: 'default',
  choices: [
    { value: 'plan', name: 'Plan' },
    { value: 'read-only', name: 'Read-only' },
    { value: 'default', name: 'Ask' },
    { value: 'auto', name: 'Auto' },
    { value: 'full-access', name: 'Full access' },
  ],
}

function makeStatus(id: AgentId, name: string, harnessId: 'claude-code' | 'pi'): AgentStatus {
  return {
    id,
    name,
    harnessId,
    harnessName: harnessId === 'pi' ? 'Pi' : 'Claude Code',
    isDefault: id === harnessId,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: { name: harnessId, version: '1.0.0', installed: true },
    capabilities: {
      loadSession: true,
      closeSession: true,
      prompt: { image: false, audio: false, embeddedContext: false },
    },
    limits: [],
    error: null,
  } as unknown as AgentStatus
}

describe('manual delegation with Pi permission modes opt-in (#5492)', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-delegate-pi-'))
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

  function createHarness(initialPiPermissionModes: boolean) {
    let piModes = initialPiPermissionModes
    let nextAcp = 0
    const createdOptions: Array<{ agentId: AgentId; opts: SessionOptions }> = []
    const setConfigCalls: Array<{ agentId: AgentId; optionId: string; value: string }> = []

    const makeRuntime = (agentId: AgentId) => {
      const connection = {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        register: () => {},
        unregister: () => {},
        newSession: async (_cwd: string, opts: SessionOptions = {}) => {
          createdOptions.push({ agentId, opts })
          const config = agentId === 'claude-code' ? [CLAUDE_MODES] : piModes ? [PI_MODES] : []
          return { sessionId: `acp-${agentId}-${++nextAcp}`, config, commands: [] }
        },
        loadSession: async () => ({ config: [], commands: [] }),
        setConfigOption: async (_sessionId: string, optionId: string, value: string) => {
          setConfigCalls.push({ agentId, optionId, value })
          const base = agentId === 'claude-code' ? CLAUDE_MODES : PI_MODES
          return [{ ...base, value }]
        },
        prompt: async () => ({ stopReason: 'end_turn' as StopReason, tokens: null, models: [] }),
        cancel: async () => {},
        closeSession: async () => {},
      }
      return {
        agentId,
        init: {
          capabilities: {
            loadSession: true,
            closeSession: true,
            prompt: { image: false, audio: false, embeddedContext: false },
          },
        },
        connection,
      }
    }

    const runtimes = new Map<AgentId, ReturnType<typeof makeRuntime>>()
    const runtimeOf = (agentId: AgentId) => {
      let rt = runtimes.get(agentId)
      if (!rt) {
        rt = makeRuntime(agentId)
        runtimes.set(agentId, rt)
      }
      return rt
    }

    const sessions = new SessionManager({
      platform: 'darwin',
      agents: {
        has: () => true,
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: (agentId: AgentId) => ({
          capabilities: runtimeOf(agentId).init.capabilities,
          limits: [],
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: (agentId: AgentId) => runtimeOf(agentId),
        ensureReady: async (agentId: AgentId) => runtimeOf(agentId),
        name: (agentId: AgentId) => (agentId.startsWith('pi') ? 'Pi' : 'Claude Code'),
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
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () =>
        ({
          ...DEFAULT_SETTINGS,
          agents: {
            ...DEFAULT_SETTINGS.agents,
            pi: { permissionModes: piModes },
          },
        }) as unknown as HostSettings,
    })
    managers.push(sessions)

    return {
      sessions,
      createdOptions,
      setConfigCalls,
      setPiPermissionModes: (enabled: boolean) => {
        piModes = enabled
      },
    }
  }

  it('hides Pi permission modes in delegateAgents and rejects explicit mode in delegate when opt-in is off, then restores both when turned on', async () => {
    const fx = createHarness(false)
    await fx.sessions.load()

    const parent = await fx.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
    })
    await vi.waitFor(async () => {
      expect((await fx.sessions.snapshot(parent.id)).session.status).toBe('ready')
    })

    const statuses: AgentStatus[] = [
      makeStatus('claude-code', 'Claude Code', 'claude-code'),
      makeStatus('pi', 'Pi', 'pi'),
      makeStatus('pi~work', 'Pi Work', 'pi'),
    ]

    // 1. With Pi permission modes disabled, Pi and pi~work return no modes and no inheritedMode,
    //    while ranked agents like Claude Code still inherit Full access.
    const disabledResult = await fx.sessions.delegateAgents(parent.id, statuses)
    expect(disabledResult.canDelegate).toBe(true)
    const claudeEntry = disabledResult.agents.find((a) => a.id === 'claude-code')
    const piEntry = disabledResult.agents.find((a) => a.id === 'pi')
    const piWorkEntry = disabledResult.agents.find((a) => a.id === 'pi~work')

    expect(claudeEntry?.inheritedMode).toEqual({ id: 'bypassPermissions', name: 'Full access' })
    expect(claudeEntry?.modes.length).toBeGreaterThan(0)
    expect(piEntry).toMatchObject({ modes: [], inheritedMode: null })
    expect(piWorkEntry).toMatchObject({ modes: [], inheritedMode: null })

    // 2. Explicit `mode` on sessions.delegate targeting Pi is rejected with invalid_params.
    await expect(
      fx.sessions.delegate(
        {
          sessionId: parent.id,
          agentId: 'pi',
          content: [{ type: 'text', text: 'check repo' }],
          mode: 'full-access',
        },
        statuses,
      ),
    ).rejects.toMatchObject({ name: 'HostError', code: 'invalid_params' })

    // 3. Delegating to native Pi without `mode` succeeds and never forwards fullAccess or mode config.
    const nativeChild = await fx.sessions.delegate(
      {
        sessionId: parent.id,
        agentId: 'pi',
        content: [{ type: 'text', text: 'check repo natively' }],
      },
      statuses,
    )
    await vi.waitFor(async () => {
      expect((await fx.sessions.snapshot(nativeChild.id)).session.status).toBe('ready')
    })
    const piStart = fx.createdOptions.find((item) => item.agentId === 'pi')
    expect(piStart?.opts.fullAccess).not.toBe(true)
    expect(fx.setConfigCalls.filter((c) => c.agentId === 'pi')).toEqual([])

    // 4. Re-enabling Pi permission modes restores Pi's inherited mode and explicit mode selection.
    fx.setPiPermissionModes(true)
    const enabledResult = await fx.sessions.delegateAgents(parent.id, statuses)
    const piEnabled = enabledResult.agents.find((a) => a.id === 'pi')
    const piWorkEnabled = enabledResult.agents.find((a) => a.id === 'pi~work')

    expect(piEnabled?.inheritedMode).toEqual({ id: 'full-access', name: 'Full access' })
    expect(piEnabled?.modes.map((m) => m.id)).toContain('full-access')
    expect(piWorkEnabled?.inheritedMode).toEqual({ id: 'full-access', name: 'Full access' })

    const managedChild = await fx.sessions.delegate(
      {
        sessionId: parent.id,
        agentId: 'pi',
        content: [{ type: 'text', text: 'run with managed mode' }],
        mode: 'auto',
      },
      statuses,
    )
    await vi.waitFor(async () => {
      expect((await fx.sessions.snapshot(managedChild.id)).session.status).toBe('ready')
    })
    expect(fx.setConfigCalls).toContainEqual({ agentId: 'pi', optionId: 'mode', value: 'auto' })
  })
})
