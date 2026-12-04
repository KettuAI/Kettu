import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin' },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
})

import type { AgentStatus } from '@shared/agent-host'
import {
  HOST_SETTING_KEYS,
  hostSettingsPart,
  splitSettingsPatch,
  withHostSettings,
  type HostSettingsPart,
} from '@shared/remote/host-admin'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { CATALOG, type SettingId } from '@shared/settings-catalog'
import type { AgentId } from '@shared/thread'
import { onHost } from '@renderer/lib/host-paths'
import {
  chooseNewSessionHost,
  chooseNewSessionProject,
  choosePaneAgent,
  openNewSession,
  paneAgent,
  useViewStore,
} from '@renderer/stores/view'
import { resolveHostDefaultAgent } from './default-agent'

const HOST_B = '0123456789abcdef0123456789abcdef'

function agent(id: AgentId, overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id,
    harnessId: id === 'claude-code' || id === 'codex' || id === 'grok' ? id : 'claude-code',
    name: id,
    harnessName: id,
    isDefault: true,
    registered: true,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'ready',
    version: null,
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: id,
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: false,
      listSessions: false,
      resumeSession: false,
      closeSession: false,
      deleteSession: false,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: null,
      prompt: null,
    },
    ...overrides,
  }
}

describe('host-scoped session settings and cross-host defaultAgent (#3028)', () => {
  beforeEach(() => {
    useViewStore.setState(useViewStore.getInitialState(), true)
  })

  it('includes defaultAgent in HOST_SETTING_KEYS, hostSettingsPart, splitSettingsPatch, and withHostSettings', () => {
    expect(HOST_SETTING_KEYS.general).toContain('defaultAgent')

    const local = structuredClone(DEFAULT_SETTINGS)
    local.general.defaultAgent = 'claude-code'
    local.general.language = 'zh-CN'

    const remoteFile = structuredClone(DEFAULT_SETTINGS)
    remoteFile.general.defaultAgent = 'grok'
    const part = hostSettingsPart(remoteFile)
    expect(part.general.defaultAgent).toBe('grok')

    const merged = withHostSettings(local, part)
    expect(merged.general.defaultAgent).toBe('grok')
    expect(merged.general.language).toBe('zh-CN')

    // Older hosts omitting general.defaultAgent fall back to null instead of inheriting local defaultAgent.
    const olderPart = structuredClone(part) as HostSettingsPart
    delete olderPart.general.defaultAgent
    const mergedOlder = withHostSettings(local, olderPart)
    expect(mergedOlder.general.defaultAgent).toBeNull()

    const split = splitSettingsPatch({
      general: { defaultAgent: 'codex', language: 'en' },
    })
    expect(split.host).toEqual({ general: { defaultAgent: 'codex' } })
    expect(split.client).toEqual({ general: { language: 'en' } })
  })

  it('places all host-scoped session & runtime settings under Settings › Agents', () => {
    const movedIds: SettingId[] = [
      'general.default-agent',
      'general.session-titles',
      'general.continue-after-limit',
      'general.prompt-suggestions',
      'general.agent-passwords',
      'general.light-model',
      'general.localize-upstream-titles',
      'general.session-title-constraints',
      'general.thinking-translation-model',
    ]
    for (const id of movedIds) {
      expect(CATALOG[id].section, id).toBe('agents')
      expect(CATALOG[id].group, id).toBe('agents.groups.sessions')
      expect(CATALOG[id].part, id).toBe('host')
    }
  })

  it('resolves the target host defaultAgent and safely falls back when unavailable', () => {
    const agentsState = {
      loaded: true,
      order: ['claude-code', 'codex'] as AgentId[],
      byId: {
        'claude-code': agent('claude-code'),
        codex: agent('codex'),
      },
      hosts: {
        [HOST_B]: {
          order: ['claude-code', 'grok'] as AgentId[],
          byId: {
            'claude-code': agent('claude-code'),
            grok: agent('grok'),
          },
        },
      },
    }

    // Remote host prefers grok even though both hosts have claude-code installed.
    expect(
      resolveHostDefaultAgent(HOST_B, agentsState, {
        defaultAgent: 'grok',
        loaded: true,
        disabled: false,
      }),
    ).toBe('grok')

    // Remote host defaultAgent is missing/unavailable -> falls back to remote's first startable agent.
    expect(
      resolveHostDefaultAgent(HOST_B, agentsState, {
        defaultAgent: 'codex',
        loaded: true,
        disabled: false,
      }),
    ).toBe('claude-code')

    // Remote host settings still loading -> returns null instead of leaking local defaultAgent.
    expect(
      resolveHostDefaultAgent(HOST_B, agentsState, {
        defaultAgent: 'grok',
        loaded: false,
        disabled: false,
      }),
    ).toBeNull()

    // Remote host configured as "Ask each time" (null) with multiple agents -> stays null.
    expect(
      resolveHostDefaultAgent(HOST_B, agentsState, {
        defaultAgent: null,
        loaded: true,
        disabled: false,
      }),
    ).toBeNull()

    // Remote host with only one startable agent auto-selects that sole agent when defaultAgent is null.
    const singleRemote = {
      ...agentsState,
      hosts: {
        [HOST_B]: {
          order: ['claude-code', 'grok'] as AgentId[],
          byId: {
            'claude-code': agent('claude-code', { disabled: true }),
            grok: agent('grok'),
          },
        },
      },
    }
    expect(
      resolveHostDefaultAgent(HOST_B, singleRemote, {
        defaultAgent: null,
        loaded: true,
        disabled: false,
      }),
    ).toBe('grok')

    // Local cold start before agent scan trusts local non-disabled defaultAgent.
    expect(
      resolveHostDefaultAgent(
        null,
        { loaded: false, order: [], byId: {}, hosts: {} },
        { defaultAgent: 'claude-code', loaded: true, disabled: false },
      ),
    ).toBe('claude-code')
  })

  it('resets the pane agent when switching hosts in New session, while keeping it within the same host', () => {
    openNewSession('/local/project-a', 'claude-code')
    const paneId = useViewStore.getState().layout.focus
    expect(paneAgent(useViewStore.getState().layout, paneId)).toBe('claude-code')

    // Switching projects on the same host preserves the chosen agent.
    chooseNewSessionProject('/local/project-b')
    expect(paneAgent(useViewStore.getState().layout, paneId)).toBe('claude-code')

    // Switching to a remote project clears the local agent so the remote host's defaultAgent resolves.
    chooseNewSessionProject(onHost(HOST_B, '/srv/app'))
    expect(paneAgent(useViewStore.getState().layout, paneId)).toBeNull()

    // Picking a remote agent then switching back to local clears the remote agent.
    choosePaneAgent(paneId, 'grok')
    expect(paneAgent(useViewStore.getState().layout, paneId)).toBe('grok')
    chooseNewSessionHost(null, '/local/project-a')
    expect(paneAgent(useViewStore.getState().layout, paneId)).toBeNull()

    // Opening a new session for a remote project while a local draft exists uses the remote default.
    openNewSession('/local/project-a', 'claude-code')
    openNewSession(onHost(HOST_B, '/srv/app'), 'grok')
    expect(paneAgent(useViewStore.getState().layout, useViewStore.getState().layout.focus)).toBe(
      'grok',
    )
  })
})
