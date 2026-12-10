import { afterEach, describe, expect, it } from 'vitest'
import type { AgentOptions, AgentStatus, PlanLimit, SessionSummary } from '@shared/agent-host'
import { setLocale } from './i18n'
import { buildNotices } from './island/notices'
import { buildView, type HostState } from './island/view'

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0)
const HOUR = 60 * 60_000
const DAY = 24 * HOUR

function makeLimit(overrides: Partial<PlanLimit> & Pick<PlanLimit, 'window' | 'label'>): PlanLimit {
  return {
    usedPercent: 20,
    resetsAt: NOW + 4 * HOUR,
    state: 'ok',
    observedAt: NOW - 60_000,
    ...overrides,
  }
}

function makeAgent(
  overrides: Partial<AgentStatus> & Pick<AgentStatus, 'id' | 'harnessId' | 'name'>,
): AgentStatus {
  return {
    harnessName: overrides.name,
    isDefault: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.5.22',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: { kind: 'account', label: 'Google AI Pro', email: 'dev@example.com' },
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: overrides.harnessId,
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

function makeHost(
  agents: AgentStatus[],
  sessions: SessionSummary[] = [],
  options: [AgentStatus['id'], AgentOptions][] = [],
): HostState {
  return {
    key: 'local',
    host: null,
    sessions: new Map(sessions.map((s) => [s.id, s])),
    agents: new Map(agents.map((a) => [a.id, a])),
    options: new Map(options),
    requests: new Map(),
    tasks: new Map(),
    botNames: new Map(),
  }
}

afterEach(() => {
  setLocale('en')
})

describe('Dynamic Island limit notices for Antigravity model pools', () => {
  const antigravityWithExhaustedClaude = makeAgent({
    id: 'antigravity',
    harnessId: 'antigravity',
    name: 'Google Antigravity',
    limits: [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 18,
        resetsAt: NOW + 3 * HOUR,
        state: 'ok',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      }),
      makeLimit({
        window: 'seven_day_gemini_models',
        label: 'Weekly · Gemini Models',
        usedPercent: 45,
        resetsAt: NOW + 5 * DAY,
        state: 'ok',
        models: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
      }),
      makeLimit({
        window: 'seven_day_claude_and_gpt_models',
        label: 'Weekly · Claude and GPT models',
        usedPercent: 100,
        resetsAt: NOW + 4 * DAY,
        state: 'reached',
        models: ['Claude Opus 4.6', 'GPT-OSS 120B'],
      }),
    ],
  })

  it('shows Gemini 5-hour primary meter with restrained Claude/GPT warning in English', () => {
    setLocale('en')
    const built = buildNotices(null, [makeHost([antigravityWithExhaustedClaude])], NOW, 'used')
    expect(built.notices).toHaveLength(1)
    const notice = built.notices[0]!
    expect(notice.kind).toBe('limit')
    expect(notice.title).toBe('Google AI Pro')
    expect(notice.detail).toBe('5-hour · Gemini')
    expect(notice.meter).toEqual({
      percent: 18,
      reached: false,
      text: '18%',
      level: 'ok',
    })
    expect(notice.trailing).toBe('Claude and GPT weekly used up')
    expect(notice.trailingTone).toBe('warn')
  })

  it('respects left limitView and zh-CN localization without reporting 0% or Used up', () => {
    setLocale('zh-CN')
    const built = buildNotices(null, [makeHost([antigravityWithExhaustedClaude])], NOW, 'left')
    expect(built.notices).toHaveLength(1)
    const notice = built.notices[0]!
    expect(notice.detail).toBe('5 小时 · Gemini')
    expect(notice.meter).toEqual({
      percent: 82,
      reached: false,
      text: '82%',
      level: 'ok',
    })
    expect(notice.trailing).toBe('Claude and GPT 每周已用完')
    expect(notice.trailingTone).toBe('warn')
  })

  it('falls back to Gemini weekly window when no 5-hour Gemini window exists', () => {
    setLocale('zh-CN')
    const weeklyOnly = makeAgent({
      id: 'antigravity',
      harnessId: 'antigravity',
      name: 'Google Antigravity',
      limits: [
        makeLimit({
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 30,
          resetsAt: NOW + 5 * DAY,
          state: 'ok',
        }),
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 100,
          resetsAt: NOW + 4 * DAY,
          state: 'reached',
        }),
      ],
    })

    const built = buildNotices(null, [makeHost([weeklyOnly])], NOW, 'left')
    expect(built.notices).toHaveLength(1)
    expect(built.notices[0]?.detail).toBe('每周 · Gemini')
    expect(built.notices[0]?.meter).toEqual({
      percent: 70,
      reached: false,
      text: '70%',
      level: 'ok',
    })
    expect(built.notices[0]?.trailing).toBe('Claude and GPT 每周已用完')
    expect(built.notices[0]?.trailingTone).toBe('warn')
  })

  it('stays quiet when Gemini primary is healthy and secondary pools are not exhausted or expired', () => {
    const healthy = makeAgent({
      id: 'antigravity',
      harnessId: 'antigravity',
      name: 'Google Antigravity',
      limits: [
        makeLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 25,
          state: 'ok',
        }),
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 95,
          state: 'warning',
        }),
        makeLimit({
          window: 'seven_day_other_models',
          label: 'Weekly · Other models',
          usedPercent: 100,
          resetsAt: NOW - 1_000,
          state: 'reached',
        }),
      ],
    })

    expect(buildNotices(null, [makeHost([healthy])], NOW, 'used').notices).toEqual([])
  })

  it('reports Used up when Gemini primary itself is exhausted', () => {
    setLocale('zh-CN')
    const geminiExhausted = makeAgent({
      id: 'antigravity',
      harnessId: 'antigravity',
      name: 'Google Antigravity',
      limits: [
        makeLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 100,
          resetsAt: NOW + 2 * HOUR,
          state: 'reached',
        }),
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 100,
          resetsAt: NOW + 4 * DAY,
          state: 'reached',
        }),
      ],
    })

    const built = buildNotices(null, [makeHost([geminiExhausted])], NOW, 'left')
    expect(built.notices).toHaveLength(1)
    expect(built.notices[0]?.meter).toEqual({
      percent: 100,
      reached: true,
      text: '用完了',
      level: 'bad',
    })
    expect(built.notices[0]?.trailingTone).toBeUndefined()
  })

  it('ranks a genuinely near/reached primary pool on another agent above secondary-only exhaustion', () => {
    const claudeNear = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude Max', email: 'dev@example.com' },
      limits: [
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 94,
          resetsAt: NOW + HOUR,
          state: 'warning',
        }),
      ],
    })

    const built = buildNotices(
      null,
      [makeHost([antigravityWithExhaustedClaude, claudeNear])],
      NOW,
      'used',
    )
    expect(built.notices).toHaveLength(1)
    expect(built.notices[0]?.title).toBe('Claude Max')
    expect(built.notices[0]?.meter).toEqual({
      percent: 94,
      reached: false,
      text: '94%',
      level: 'bad',
    })
  })

  it('keeps per-session model limit checks isolated in buildView', () => {
    const options: AgentOptions = {
      agentId: 'antigravity',
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'gemini-4-neon',
          choices: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
          ],
        },
      ],
      levels: {},
      remembered: {},
      observedAt: NOW,
    }

    const baseSession = (id: string, model: string): SessionSummary => ({
      id,
      projectPath: '/tmp/project',
      scratch: false,
      agentId: 'antigravity',
      title: id,
      status: 'ready',
      attention: 'none',
      permissionCount: 0,
      model,
      origin: 'user',
      routine: null,
      description: null,
      missing: false,
      branch: null,
      pr: null,
      cache: null,
      parentId: null,
      createdAt: NOW - 10 * 60_000,
      updatedAt: NOW - 60_000,
      pinnedAt: null,
      archivedAt: null,
      acpSessionId: null,
    })

    const host = makeHost(
      [antigravityWithExhaustedClaude],
      [baseSession('s-gemini', 'gemini-4-neon'), baseSession('s-claude', 'claude-opus-4-6')],
      [['antigravity', options]],
    )

    const built = buildView([host], NOW, null, 'left')
    const geminiRow = built.view.rows.find((row) => row.sessionId === 's-gemini')
    const claudeRow = built.view.rows.find((row) => row.sessionId === 's-claude')

    expect(geminiRow?.status).toBe('idle')
    expect(geminiRow?.limit).toBeNull()
    expect(claudeRow?.status).toBe('limited')
    expect(claudeRow?.limit?.label).toBe('Weekly · Claude and GPT models')
  })
})
