import { describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { LimitNotices } from './limit-notices'

const NOW = 1_764_000_000_000
const HOUR = 3_600_000

function makeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'antigravity',
    harnessId: 'antigravity',
    harnessName: 'Google Antigravity',
    name: 'Google Antigravity',
    isDefault: true,
    registered: true,
    disabled: false,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'Google AI Ultra', email: null },
    limits: [],
    balances: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'agy',
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: false, active: null },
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
      context: true,
      liveContext: false,
      account: true,
      mcpHttp: null,
      prompt: null,
    },
    ...overrides,
  }
}

function makeLimit(usedPercent: number, state: PlanLimit['state'] = 'ok'): PlanLimit {
  return {
    window: 'seven_day',
    label: 'Weekly',
    usedPercent,
    resetsAt: NOW + 4 * HOUR,
    observedAt: NOW,
    state,
  }
}

describe('LimitNotices 账号去重键一致性', () => {
  it('两个缺少邮箱但套餐标签相同的不同 Profile 绝不误合并通知状态', () => {
    const notices = new LimitNotices()
    // 首次观测两张匿名账号均为正常态。
    expect(
      notices.observe(makeStatus({ id: 'antigravity', limits: [makeLimit(20)] }), NOW),
    ).toEqual([])
    expect(
      notices.observe(
        makeStatus({ id: 'antigravity~main', name: 'Main', limits: [makeLimit(30)] }),
        NOW,
      ),
    ).toEqual([])

    // 两个账号分别触达 92%，应各自发出一条接近上限通知而非互相吞掉。
    const first = notices.observe(makeStatus({ id: 'antigravity', limits: [makeLimit(92)] }), NOW)
    const second = notices.observe(
      makeStatus({ id: 'antigravity~main', name: 'Main', limits: [makeLimit(92)] }),
      NOW,
    )
    expect(first.map((item) => item.level)).toEqual(['near'])
    expect(second.map((item) => item.level)).toEqual(['near'])
  })

  it('同一邮箱即使套餐展示名不同，仍共用同一个通知去重键避免重复提醒', () => {
    const notices = new LimitNotices()
    notices.observe(
      makeStatus({
        id: 'claude-code',
        harnessId: 'claude-code',
        account: { kind: 'account', label: 'Claude', email: 'alice@example.com' },
        limits: [makeLimit(50)],
      }),
      NOW,
    )
    const first = notices.observe(
      makeStatus({
        id: 'claude-code',
        harnessId: 'claude-code',
        account: { kind: 'account', label: 'Claude', email: 'alice@example.com' },
        limits: [makeLimit(95)],
      }),
      NOW,
    )
    const duplicate = notices.observe(
      makeStatus({
        id: 'claude-code~work',
        harnessId: 'claude-code',
        account: {
          kind: 'account',
          label: 'Claude Ultra',
          email: 'alice@example.com',
          tier: '20x',
        },
        limits: [makeLimit(95)],
      }),
      NOW,
    )
    expect(first.map((item) => item.level)).toEqual(['near'])
    expect(duplicate).toEqual([])
  })
})
