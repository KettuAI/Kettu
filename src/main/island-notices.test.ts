import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentOptions, AgentStatus, PlanLimit, SessionSummary } from '@shared/agent-host'
import { attentionTarget } from '@shared/attention'
import type { LimitView } from '@shared/plan-limits'
import type { HostAttention } from '@shared/remote/host-admin'
import type { UpdateStatus } from '@shared/updates'
import { LimitNotices, limitNoticeText } from '../agent-host/limit-notices'
import type { PlacedEntry } from '@shared/plugin-placed'
import { setLocale } from './i18n'
import { COALESCE_MS, IslandBridge, type HelperProcess } from './island/bridge'
import { buildNotices } from './island/notices'
import { ISLAND_PROTOCOL, type IslandToMain, type MainToIsland } from './island/protocol'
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

function makeRemoteHost(id: string, agents: AgentStatus[], offline: boolean, name = id): HostState {
  return {
    key: id,
    host: { id, name, offline },
    sessions: new Map(),
    agents: new Map(agents.map((a) => [a.id, a])),
    options: new Map(),
    requests: new Map(),
    tasks: new Map(),
    botNames: new Map(),
  }
}

afterEach(() => {
  vi.useRealTimers()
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
      text: '剩 82%',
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
      text: '剩 70%',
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

  it('ignores stale official plan limits when officialDisabled is true (#6702)', () => {
    const disabledOfficial = makeAgent({
      id: 'codex',
      harnessId: 'codex',
      name: 'Codex',
      officialDisabled: true,
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
      limits: [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 95,
          resetsAt: NOW + 2 * DAY,
          state: 'warning',
        }),
      ],
    })

    expect(buildNotices(null, [makeHost([disabledOfficial])], NOW, 'used').notices).toEqual([])
    const tracker = new LimitNotices()
    expect(tracker.observe(disabledOfficial, NOW)).toEqual([])
  })

  it('suppresses LimitNotices reached/reset alerts while extraUsage covers an exhausted window and resumes once revoked (#6812)', () => {
    const tracker = new LimitNotices()
    const baseAgent = (limit: PlanLimit) =>
      makeAgent({
        id: 'codex',
        harnessId: 'codex',
        name: 'Codex',
        account: { kind: 'account', label: 'ChatGPT Pro 200', email: 'pro@example.com' },
        limits: [limit],
      })

    const reachedUncovered = makeLimit({
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt: NOW + 4 * DAY,
      state: 'reached',
    })
    const coveredByCredits = makeLimit({
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 100,
      resetsAt: NOW + 4 * DAY,
      state: 'reached',
      extraUsage: true,
    })

    // First sight is quiet.
    expect(tracker.observe(baseAgent(reachedUncovered), NOW)).toEqual([])
    // Switching to credit overage must NOT emit a false "reset" or "reached" notification.
    expect(tracker.observe(baseAgent(coveredByCredits), NOW + 1_000)).toEqual([])
    // Once credits run out or overage is turned off, a fresh "reached" notification fires.
    const revoked = tracker.observe(baseAgent(reachedUncovered), NOW + 2_000)
    expect(revoked).toHaveLength(1)
    expect(revoked[0]?.level).toBe('reached')
  })

  it('says each workspace of one email on its own, by the agent that is in it', () => {
    const tracker = new LimitNotices()
    const workspace = (id: 'codex' | 'codex~2', usedPercent: number) =>
      makeAgent({
        id,
        harnessId: 'codex',
        name: id === 'codex' ? 'Codex' : 'Codex Work',
        account: { kind: 'account', label: 'ChatGPT Business', email: 'me@example.com', id },
        limits: [makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent })],
      })
    expect(tracker.observe(workspace('codex', 50), NOW)).toEqual([])
    expect(tracker.observe(workspace('codex~2', 20), NOW)).toEqual([])
    const reached = tracker.observe(workspace('codex', 100), NOW)
    expect(reached.map((notice) => notice.account)).toEqual(['ChatGPT Business · Codex'])
    expect(tracker.observe(workspace('codex~2', 20), NOW)).toEqual([])
    const other = tracker.observe(workspace('codex~2', 100), NOW)
    expect(other.map((notice) => notice.account)).toEqual(['ChatGPT Business · Codex Work'])
    expect(other[0]?.key).not.toBe(reached[0]?.key)
  })

  it('announces a window rounded to 100% before its reset as reached (#9154)', () => {
    const tracker = new LimitNotices()
    const observe = (usedPercent: number, now = NOW) =>
      tracker.observe(
        makeAgent({
          id: 'antigravity',
          harnessId: 'antigravity',
          name: 'Google Antigravity',
          limits: [
            makeLimit({
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini Models',
              usedPercent,
            }),
          ],
        }),
        now,
      )
    expect(observe(80)).toEqual([])
    expect(observe(99.4).map((notice) => notice.level)).toEqual(['near'])
    expect(observe(99.79509334079921).map((notice) => notice.level)).toEqual(['reached'])
    expect(observe(99.9)).toEqual([])
  })

  it('keeps LimitNotices isolated across distinct unidentified email-less agents (#8060)', () => {
    const tracker = new LimitNotices()
    const makeTokenAgent = (id: 'claude-code~a' | 'claude-code~b', usedPercent: number) =>
      makeAgent({
        id,
        harnessId: 'claude-code',
        name: id === 'claude-code~a' ? 'Claude A' : 'Claude B',
        account: { kind: 'account', label: 'Claude', email: null },
        limits: [
          makeLimit({
            window: 'seven_day',
            label: 'Weekly',
            usedPercent,
            resetsAt: NOW + 4 * DAY,
            state: usedPercent >= 100 ? 'reached' : 'ok',
          }),
        ],
      })

    // Seed both unidentified token agents in ok state.
    expect(tracker.observe(makeTokenAgent('claude-code~a', 50), NOW)).toEqual([])
    expect(tracker.observe(makeTokenAgent('claude-code~b', 19), NOW)).toEqual([])

    // Agent A hits 100% -> fires reached for A.
    const reachedA = tracker.observe(makeTokenAgent('claude-code~a', 100), NOW + 1_000)
    expect(reachedA).toHaveLength(1)
    expect(reachedA[0]?.level).toBe('reached')
    expect(reachedA[0]?.agentId).toBe('claude-code~a')

    // Agent B reporting 19% must NOT collide with A or fire a bogus reset alert.
    expect(tracker.observe(makeTokenAgent('claude-code~b', 19), NOW + 2_000)).toEqual([])

    // Agent B independently hitting 100% emits its own reached notice with a distinct key.
    const reachedB = tracker.observe(makeTokenAgent('claude-code~b', 100), NOW + 3_000)
    expect(reachedB).toHaveLength(1)
    expect(reachedB[0]?.level).toBe('reached')
    expect(reachedB[0]?.agentId).toBe('claude-code~b')
    expect(reachedB[0]?.key).not.toBe(reachedA[0]?.key)
  })

  it('scopes LimitNotices by plan and tier within the 200-char key limit (#13923)', () => {
    const tracker = new LimitNotices()
    const base = { kind: 'plan-limit' as const, usedPercent: 100, title: 't', body: 'b' }
    for (const email of ['me@example.com', `${'a'.repeat(157)}@example.com`]) {
      const obs = (id: AgentStatus['id'], label: string, usedPercent: number, tier?: string) => {
        const harnessId = id.startsWith('antigravity') ? 'antigravity' : 'claude-code'
        const account = { kind: 'account' as const, label, email, ...(tier ? { tier } : {}) }
        const limits = [makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent })]
        return tracker.observe(makeAgent({ id, harnessId, name: id, account, limits }), NOW)
      }
      const c = 'claude-code'
      const m = (id: AgentStatus['id'], u: number, tier = '5x') => obs(id, 'Claude Max', u, tier)
      const t = (u: number) => obs(`${c}~team`, 'Claude Team', u)
      expect([...m(c, 50), ...m(`${c}~b`, 50), ...t(20), ...m(`${c}~c`, 20, '20x')]).toEqual([])
      const [max] = m(c, 100)
      expect([...t(20), ...m(`${c}~c`, 20, '20x'), ...m(c, 100), ...m(`${c}~b`, 100)]).toEqual([])
      const [team] = t(100)
      expect(max!.key).not.toBe(team!.key)
      for (const { agentId, level, key } of [max!, team!]) {
        expect(level === 'reached' && key.length <= 200 && key.endsWith(':seven_day')).toBe(true)
        expect(attentionTarget({ ...base, agentId, level, key })).not.toBeNull()
      }
      const a = (u: number, tier: string, id: AgentStatus['id'] = 'antigravity') =>
        obs(id, 'Google AI Ultra', u, tier)
      expect([...a(50, '5x'), ...a(50, '20x', 'antigravity~2')]).toEqual([])
      expect([a(100, '5x').length, a(100, '20x', 'antigravity~2').length]).toEqual([1, 0])
    }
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

class FakeHelper implements HelperProcess {
  readonly sent: MainToIsland[] = []
  private out: ((chunk: Uint8Array) => void) | null = null
  private err: ((text: string) => void) | null = null
  private exit: ((code: number | null, signal: string | null) => void) | null = null

  write(line: string): void {
    const msg = JSON.parse(line) as MainToIsland
    this.sent.push(msg)
    if (msg.type === 'quit') {
      queueMicrotask(() => this.exit?.(0, null))
    }
  }
  unread(): number {
    return 0
  }
  onStdout(listener: (chunk: Uint8Array) => void): void {
    this.out = listener
  }
  onStderr(listener: (text: string) => void): void {
    this.err = listener
  }
  emitStderr(text: string): void {
    this.err?.(text)
  }
  onExit(listener: (code: number | null, signal: string | null) => void): void {
    this.exit = listener
  }
  kill(): void {
    this.exit?.(null, 'SIGKILL')
  }
  emit(message: IslandToMain): void {
    this.out?.(Buffer.from(`${JSON.stringify(message)}\n`, 'utf8'))
  }
  sayReady(): void {
    this.emit({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '0.1.60' })
  }
}

describe('Dynamic Island quota alerts in remaining mode', () => {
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

  it('formats expanded notice meter text in remaining mode for both en and zh-CN', () => {
    setLocale('en')
    const enNotice = buildNotices(null, [makeHost([claudeNear])], NOW, 'left').notices[0]
    expect(enNotice?.meter).toEqual({
      percent: 6,
      reached: false,
      text: '6% left',
      level: 'bad',
    })

    setLocale('zh-CN')
    const zhNotice = buildNotices(null, [makeHost([claudeNear])], NOW, 'left').notices[0]
    expect(zhNotice?.meter).toEqual({
      percent: 6,
      reached: false,
      text: '剩 6%',
      level: 'bad',
    })
  })

  it('formats limitNoticeText in used vs remaining mode for both en and zh-CN', () => {
    const notice = {
      agentId: 'claude-code' as const,
      level: 'near' as const,
      key: 'claude-code:dev@example.com:five_hour',
      limit: claudeNear.limits[0]!,
      account: 'Claude Max',
    }

    setLocale('en')
    expect(limitNoticeText(notice, null, NOW, 'used').title).toBe('5-hour limit 94% used')
    expect(limitNoticeText(notice, null, NOW, 'left').title).toBe('5-hour limit 6% left')

    setLocale('zh-CN')
    expect(limitNoticeText(notice, null, NOW, 'used').title).toBe('5 小时限额已用 94%')
    expect(limitNoticeText(notice, null, NOW, 'left').title).toBe('5 小时限额剩余 6%')
  })

  it('converts plan-limit pop percent and title in IslandBridge when switched to remaining mode', async () => {
    let currentLimitView: LimitView = 'used'
    let currentLang: 'en' | 'zh-CN' = 'zh-CN'
    setLocale(currentLang)
    const helper = new FakeHelper()

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.60',
      locale: () => currentLang,
      limitView: () => currentLimitView,
      strings: () => ({}),
      spawn: async () => helper,
      connectLocal: () => ({
        request: async (method) => (method === 'agents.list' ? [claudeNear] : []) as never,
        close: () => {},
      }),
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => NOW,
    })

    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()
    helper.sayReady()
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Simulate a plan-limit near attention arriving with "used" wording (e.g. from another host).
    const nearAttention: HostAttention = {
      kind: 'plan-limit',
      agentId: 'claude-code',
      level: 'near',
      key: 'claude-code:dev@example.com:five_hour',
      usedPercent: 94,
      title: '5 小时限额已用 94%',
      body: 'Claude Max · 13:00 重置',
    }

    currentLimitView = 'left'
    bridge.settingsChanged()
    bridge.attention(nearAttention)

    const zhPop = helper.sent.findLast((msg) => msg.type === 'pop')
    expect(zhPop).toMatchObject({
      type: 'pop',
      kind: 'limit-near',
      title: '5 小时限额剩余 6%',
      body: 'Claude Max · 13:00 重置',
      percent: 6,
    })

    currentLang = 'en'
    setLocale('en')
    bridge.settingsChanged()
    bridge.attention(nearAttention)

    const enPop = helper.sent.findLast((msg) => msg.type === 'pop')
    expect(enPop).toMatchObject({
      type: 'pop',
      kind: 'limit-near',
      title: '5-hour limit 6% left',
      percent: 6,
    })

    currentLimitView = 'used'
    bridge.settingsChanged()
    bridge.attention(nearAttention)

    const usedPop = helper.sent.findLast((msg) => msg.type === 'pop')
    expect(usedPop).toMatchObject({
      type: 'pop',
      kind: 'limit-near',
      title: '5-hour limit 94% used',
      percent: 94,
    })

    await bridge.stopAndWait()
  })

  it('demotes routine helper stderr status lines to debug while keeping lifecycle, warnings, and errors visible (#6507)', async () => {
    const helper = new FakeHelper()
    const logs = {
      debug: [] as string[],
      info: [] as string[],
      warn: [] as string[],
      error: [] as string[],
    }

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.78',
      locale: () => 'en',
      strings: () => ({}),
      spawn: async () => helper,
      connectLocal: () => ({
        request: async () => [] as never,
        close: () => {},
      }),
      callRemote: async () => [],
      openRemotes: () => [],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: {
        debug: (message) => logs.debug.push(message),
        info: (message) => logs.info.push(message),
        warn: (message) => logs.warn.push(message),
        error: (message) => logs.error.push(message),
      },
      now: () => NOW,
    })

    bridge.firstWindowShown()
    await Promise.resolve()
    await Promise.resolve()
    helper.sayReady()

    helper.emitStderr(
      [
        'view 157: 20 rows, 0 requests, running 9, waiting 0, failed 0',
        'view 158: 20 rows, 0 requests, running 9, waiting 0, failed 0',
        'change 159: 1 row updated',
        'Ready for Kettu 0.1.78',
        'Warning: could not read notch bounds',
        'Fatal error: unexpected nil in IslandWindow',
      ].join('\n'),
    )

    expect(logs.debug).toEqual([
      'helper: view 157: 20 rows, 0 requests, running 9, waiting 0, failed 0',
      'helper: view 158: 20 rows, 0 requests, running 9, waiting 0, failed 0',
      'helper: change 159: 1 row updated',
    ])
    expect(logs.info).toContain('helper: Ready for Kettu 0.1.78')
    expect(logs.info.some((line) => line.includes('helper: view '))).toBe(false)
    expect(logs.warn).toContain('helper: Warning: could not read notch bounds')
    expect(logs.error).toContain('helper: Fatal error: unexpected nil in IslandWindow')

    await bridge.stopAndWait()
  })
})

describe('Dynamic Island offline remote host notice exclusion (#8413)', () => {
  function makeUpdatableAgent(
    overrides: Partial<AgentStatus> & Pick<AgentStatus, 'id' | 'harnessId' | 'name'>,
  ): AgentStatus {
    return makeAgent({
      package: { name: `@test/${overrides.harnessId}`, version: '1.0.0', installed: true },
      update: { adapterVersion: '1.1.0', cliVersion: '1.1.0' },
      ...overrides,
    })
  }

  const staleRemoteUpdate = makeUpdatableAgent({
    id: 'codex',
    harnessId: 'codex',
    name: 'Codex',
    color: 'rose',
  })

  const staleRemoteLimit = makeAgent({
    id: 'claude-code',
    harnessId: 'claude-code',
    name: 'Claude Code',
    account: { kind: 'account', label: 'Offline Claude Max', email: 'remote@example.com' },
    limits: [
      makeLimit({
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 100,
        resetsAt: NOW + HOUR,
        state: 'reached',
      }),
    ],
  })

  const staleRemoteSecondaryLimit = makeAgent({
    id: 'antigravity',
    harnessId: 'antigravity',
    name: 'Google Antigravity',
    account: { kind: 'account', label: 'Offline Google AI Pro', email: 'remote@example.com' },
    limits: [
      makeLimit({
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 15,
        resetsAt: NOW + 3 * HOUR,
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

  it('excludes offline remote hosts with stale agent updates and plan limits', () => {
    const offlineHost = makeRemoteHost(
      'remote-offline',
      [staleRemoteUpdate, staleRemoteLimit, staleRemoteSecondaryLimit],
      true,
      'Offline Mac Studio',
    )

    const built = buildNotices(null, [makeHost([]), offlineHost], NOW, 'used')
    expect(built.notices).toEqual([])
    expect([...built.actions.entries()]).toEqual([])
  })

  it('keeps local app update notice even when all remote hosts are offline', () => {
    const offlineHost = makeRemoteHost(
      'remote-offline',
      [staleRemoteUpdate, staleRemoteLimit],
      true,
    )
    const appUpdateStatus: UpdateStatus = {
      state: { kind: 'available', version: '0.2.0', mode: 'install' },
      mode: 'install',
      readOnly: false,
      current: '0.1.90',
      updatedFrom: null,
      dismissed: null,
      restartWhenIdle: null,
    }

    const built = buildNotices(appUpdateStatus, [makeHost([]), offlineHost], NOW, 'used')
    expect(built.notices.map((n) => n.key)).toEqual(['app-update'])
    expect(built.actions.get('app-update')).toBe('updates')
  })

  it('names the plugin beside its line, and leaves out one that says nothing', () => {
    const line = (id: string, shows: PlacedEntry['shows']): PlacedEntry => ({
      key: `p0123456789ab/${id}`,
      pluginId: 'p0123456789ab',
      entryId: id,
      plugin: 'Release Watch',
      title: 'Release',
      shows,
    })
    const built = buildNotices(null, [], NOW, 'used', [
      line('build', {
        ok: true,
        items: [{ id: 'b1', text: 'Kettu 9.9 is ready', progress: 41.6 }],
      }),
      line('failed', { ok: false, error: { code: 'timeout' } }),
      line('quiet', { ok: true, items: [] }),
      line('asked', null),
    ])
    expect(built.notices.map(({ title, detail }) => [title, detail])).toEqual([
      ['Kettu 9.9 is ready', '42% · Release Watch'],
      ['Release', "Didn't answer · Release Watch"],
    ])
    expect(built.actions.get('p0123456789ab/build')).toEqual({
      kind: 'plugin',
      entry: 'p0123456789ab/build',
      item: 'b1',
    })
  })

  it('prevents an offline host stale reached limit from shadowing an online or local warning limit', () => {
    const localWarning = makeAgent({
      id: 'codex',
      harnessId: 'codex',
      name: 'Codex',
      account: { kind: 'account', label: 'Local ChatGPT Plus', email: 'local@example.com' },
      limits: [
        makeLimit({
          window: 'five_hour',
          label: '5-hour',
          usedPercent: 92,
          resetsAt: NOW + HOUR,
          state: 'warning',
        }),
      ],
    })
    const onlineRemoteSecondary = makeAgent({
      id: 'antigravity',
      harnessId: 'antigravity',
      name: 'Google Antigravity',
      account: { kind: 'account', label: 'Online Google AI Pro', email: 'online@example.com' },
      limits: [
        makeLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 20,
          resetsAt: NOW + 3 * HOUR,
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

    // Offline host placed first with rank 2000 (reached) must not mask local host warning (rank 1092).
    const withLocal = buildNotices(
      null,
      [makeRemoteHost('remote-offline', [staleRemoteLimit], true), makeHost([localWarning])],
      NOW,
      'used',
    )
    expect(withLocal.notices).toHaveLength(1)
    expect(withLocal.notices[0]?.kind).toBe('limit')
    expect(withLocal.notices[0]?.title).toBe('Local ChatGPT Plus')
    expect(withLocal.notices[0]?.meter?.percent).toBe(92)
    expect(withLocal.notices[0]?.meter?.reached).toBe(false)

    // Offline host placed first with rank 2000 must not mask an online remote host's lower-rank notice.
    const withOnlineRemote = buildNotices(
      null,
      [
        makeRemoteHost('remote-offline', [staleRemoteLimit], true),
        makeRemoteHost('remote-online', [onlineRemoteSecondary], false),
      ],
      NOW,
      'used',
    )
    expect(withOnlineRemote.notices).toHaveLength(1)
    expect(withOnlineRemote.notices[0]?.kind).toBe('limit')
    expect(withOnlineRemote.notices[0]?.title).toBe('Online Google AI Pro')
    expect(withOnlineRemote.notices[0]?.trailingTone).toBe('warn')
  })

  it('excludes offline host agent updates while preserving local and online remote updates and deduplication', () => {
    const localUpdate = makeUpdatableAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      name: 'Claude Code',
      color: 'teal',
    })
    const onlineSameHarnessUpdate = makeUpdatableAgent({
      id: 'codex',
      harnessId: 'codex',
      name: 'Codex',
      color: 'green',
    })
    const offlineOnlyUpdate = makeUpdatableAgent({
      id: 'opencode',
      harnessId: 'opencode',
      name: 'OpenCode',
      color: 'amber',
    })

    // Offline host precedes online host with stale metadata for `codex` and an exclusive `opencode`
    // update: `opencode` must be excluded and `codex` must take the online host's color (`green`),
    // with local host's `claude-code` still ordered first.
    const built = buildNotices(
      null,
      [
        makeRemoteHost('remote-offline', [staleRemoteUpdate, offlineOnlyUpdate], true),
        makeRemoteHost('remote-online', [onlineSameHarnessUpdate], false),
        makeHost([localUpdate]),
      ],
      NOW,
      'used',
    )
    expect(built.notices).toHaveLength(1)
    const notice = built.notices[0]!
    expect(notice.key).toBe('agent-updates')
    expect(notice.kind).toBe('agent_update')
    expect(notice.title).toBe('Claude Code and Codex have updates')
    expect(notice.marks).toEqual([
      { harness: 'claude-code', color: 'teal' },
      { harness: 'codex', color: 'green' },
    ])
    expect(built.actions.get('agent-updates')).toBe('updates')
  })

  it('names a harness once when only its added agents are on (#10128)', () => {
    const agent = (id: string, overrides: Partial<AgentStatus> = {}) =>
      makeUpdatableAgent({
        id: id as AgentStatus['id'],
        harnessId: 'codex',
        harnessName: 'Codex',
        name: id,
        isDefault: false,
        ...overrides,
      })
    const titles = (agents: AgentStatus[]) =>
      buildNotices(null, [makeHost(agents)], NOW, 'used').notices.map((notice) => notice.title)
    const only = titles([agent('codex~1')])
    expect(only).toHaveLength(1)
    const defaultOff = agent('codex', { isDefault: true, registered: false })
    expect(titles([defaultOff, agent('codex~1'), agent('codex~2')])).toEqual(only)
    expect(titles([agent('codex', { isDefault: true }), agent('codex~1')])).toEqual(only)
    expect(titles([defaultOff, agent('codex~1', { disabled: true })])).toEqual([])
    expect(titles([defaultOff, agent('codex~1', { updateChecksOff: true })])).toEqual([])
  })

  it('drops stale remote agent-update and limit notices when IslandBridge receives remoteClosed', async () => {
    vi.useFakeTimers()
    const helper = new FakeHelper()

    const bridge = new IslandBridge({
      enabled: () => true,
      allowed: () => true,
      windowFocused: () => false,
      colorMode: () => 'dark',
      version: '0.1.90',
      locale: () => 'en',
      limitView: () => 'used',
      strings: () => ({}),
      spawn: async () => helper,
      connectLocal: () => ({
        request: async () => [] as never,
        close: () => {},
      }),
      callRemote: async (_hostId, method) => {
        if (method === 'agents.list') return [staleRemoteUpdate, staleRemoteLimit]
        if (method === 'bots.list') return { bots: [] }
        return []
      },
      openRemotes: () => ['remote-1'],
      open: () => {},
      updateStatus: () => null,
      noticeAction: () => {},
      status: () => {},
      log: { info: () => {}, warn: () => {}, error: () => {} },
      now: () => NOW,
    })

    const latestNoticeKeys = (): string[] | undefined => {
      for (let i = helper.sent.length - 1; i >= 0; i--) {
        const msg = helper.sent[i]!
        if (msg.type === 'change' && msg.notices !== undefined) {
          return msg.notices.map((n) => n.key)
        }
        if (msg.type === 'view') {
          return msg.notices.map((n) => n.key)
        }
      }
      return undefined
    }

    bridge.remoteHosts([{ id: 'remote-1', name: 'Linux Box', platform: 'linux' }])
    bridge.firstWindowShown()
    await vi.advanceTimersByTimeAsync(0)
    helper.sayReady()
    helper.emit({ type: 'expanded' })
    await vi.advanceTimersByTimeAsync(COALESCE_MS)

    expect(latestNoticeKeys()).toEqual(['agent-updates', 'limit'])

    // Disconnecting the remote host keeps its cached agents map intact on the HostFeed, but marks
    // host.offline = true; both stale notices must clear immediately on the next view flush.
    bridge.remoteClosed('remote-1')
    await vi.advanceTimersByTimeAsync(COALESCE_MS)

    expect(latestNoticeKeys()).toEqual([])

    // Reconnecting reloads the online host and restores its notices.
    bridge.remoteOpened('remote-1')
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(COALESCE_MS)

    expect(latestNoticeKeys()).toEqual(['agent-updates', 'limit'])

    await bridge.stopAndWait()
  })
})
