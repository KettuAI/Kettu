import { describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { limitReaders, limitRows, reachedLimit } from './session-groups'

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0)

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'seven_day',
    label: 'Weekly',
    usedPercent: 95,
    resetsAt: NOW + 3_600_000,
    state: 'warning',
    observedAt: NOW - 60_000,
    ...overrides,
  }
}

function makeAgent(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'codex',
    name: 'Codex',
    harnessId: 'codex',
    harnessName: 'Codex',
    isDefault: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
    limits: [makeLimit()],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'codex',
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
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: true,
      context: false,
      liveContext: false,
      account: true,
      mcpHttp: null,
      prompt: null,
    },
    ...overrides,
  }
}

describe('session-groups officialDisabled filtering (#6702)', () => {
  it('excludes officialDisabled agents from limitReaders, limitRows, and reachedLimit', () => {
    const disabledCodex = makeAgent({
      id: 'codex',
      officialDisabled: true,
      limits: [makeLimit({ usedPercent: 100, state: 'reached' })],
    })
    const activeClaude = makeAgent({
      id: 'claude-code',
      name: 'Claude Code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      limits: [makeLimit({ usedPercent: 40, state: 'ok' })],
    })

    expect(limitReaders([disabledCodex, activeClaude])).toEqual(['claude-code'])
    expect(limitRows([disabledCodex, activeClaude], NOW).map((row) => row.agent.id)).toEqual([
      'claude-code',
    ])
    expect(reachedLimit(disabledCodex, undefined, NOW)).toBeNull()
  })
})
