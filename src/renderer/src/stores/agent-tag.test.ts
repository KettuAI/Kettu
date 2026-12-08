// 验证智能体选择下拉框的限额标签（中英文文案间距、紧凑百分比、窗口明细拆分）与单/双行布局判定逻辑。

import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { modelOptionForValue } from '@shared/plan-limits'
import { agentPickerRowModel, agentTag } from '@renderer/features/session/new-session/agent-tag'
import { i18n } from '@renderer/lib/i18n'

const initialLanguage = i18n.language
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0)
const GEMINI_MODEL = modelOptionForValue(undefined, 'gemini-4-neon')

afterEach(async () => {
  if (i18n.language !== initialLanguage) {
    await i18n.changeLanguage(initialLanguage)
  }
})

/** 构造用于测试 agentTag 与 agentPickerRowModel 的最小 AgentStatus。 */
function makeStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'antigravity',
    name: 'Google Antigravity',
    harnessId: 'antigravity',
    harnessName: 'Google Antigravity',
    isDefault: true,
    hidden: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'Google AI Pro', email: null },
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: '',
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    capabilities: { reports: true, sessions: true },
    task: null,
    ...overrides,
  } as AgentStatus
}

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour_gemini_models',
    label: '5-hour · Gemini Models',
    usedPercent: 92,
    resetsAt: NOW + 2 * 60 * 60_000,
    state: 'warning',
    observedAt: NOW,
    ...overrides,
  }
}

describe('agentTag() 限额文案间距与主副分层拆分', () => {
  it('简体中文下低限额拼接保留清晰空格，并拆分为第一行紧凑剩余百分比与第二行窗口明细', async () => {
    await i18n.changeLanguage('zh-CN')
    const status = makeStatus()
    const tag = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ usedPercent: 92 })],
      model: GEMINI_MODEL,
    })

    expect(tag).not.toBeNull()
    expect(tag?.tone).toBe('attention')
    // 模型池名称与「剩 8%」之间有空格，截断后不再出现「G…剩 8%」粘连。
    expect(tag?.text).toBe('5 小时 Gemini 剩 8%')
    expect(tag?.scope).toEqual({
      before: '5 小时 ',
      name: 'Gemini',
      after: ' 剩 8%',
    })
    expect(tag?.compact).toBe('剩 8%')
    expect(tag?.detail).toBe('5 小时 · Gemini')
    expect(tag?.detailScope).toEqual({
      before: '5 小时 · ',
      name: 'Gemini',
      after: '',
    })
    expect(tag?.title).toContain('8%')
  })

  it('英文界面下正确拆分剩余/已用紧凑百分比与窗口模型池明细', async () => {
    await i18n.changeLanguage('en')
    const status = makeStatus()
    const leftTag = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ usedPercent: 92 })],
      model: GEMINI_MODEL,
    })
    expect(leftTag?.text).toBe('5h Gemini 8% left')
    expect(leftTag?.compact).toBe('8% left')
    expect(leftTag?.detail).toBe('5-hour · Gemini')
    expect(leftTag?.detailScope).toEqual({
      before: '5-hour · ',
      name: 'Gemini',
      after: '',
    })

    const usedTag = agentTag(status, {
      now: NOW,
      view: 'used',
      limits: [makeLimit({ usedPercent: 92 })],
      model: GEMINI_MODEL,
    })
    expect(usedTag?.text).toBe('5h Gemini 92%')
    expect(usedTag?.compact).toBe('92% used')
    expect(usedTag?.detail).toBe('5-hour · Gemini')
  })

  it('简体中文已用视图与无模型池的全量套餐窗口均展示清晰的紧凑态与明细文案', async () => {
    await i18n.changeLanguage('zh-CN')
    const status = makeStatus({
      id: 'claude-code',
      name: 'Claude Code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
    })
    const plainLimit = makeLimit({
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 92,
    })

    const leftTag = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [plainLimit],
      model: undefined,
    })
    expect(leftTag?.text).toBe('5 小时 剩 8%')
    expect(leftTag?.compact).toBe('剩 8%')
    expect(leftTag?.detail).toBe('5 小时限额')
    expect(leftTag?.detailScope).toBeNull()

    const usedTag = agentTag(status, {
      now: NOW,
      view: 'used',
      limits: [plainLimit],
      model: undefined,
    })
    expect(usedTag?.text).toBe('5 小时 92%')
    expect(usedTag?.compact).toBe('已用 92%')
    expect(usedTag?.detail).toBe('5 小时限额')
  })

  it('限额已用完（含/不含重置时间）与额外用量兜底正确拆分第一行核心态与第二行明细', async () => {
    await i18n.changeLanguage('zh-CN')
    const status = makeStatus()

    const usedUpNoReset = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ state: 'reached', usedPercent: 100, resetsAt: null })],
      model: GEMINI_MODEL,
    })
    expect(usedUpNoReset?.tone).toBe('danger')
    expect(usedUpNoReset?.text).toBe('5 小时 Gemini 已用完')
    expect(usedUpNoReset?.scope).toEqual({
      before: '5 小时 ',
      name: 'Gemini',
      after: ' 已用完',
    })
    expect(usedUpNoReset?.compact).toBe('已用完')
    expect(usedUpNoReset?.detail).toBe('5 小时 · Gemini')

    const usedUpWithReset = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ state: 'reached', usedPercent: 100, resetsAt: NOW + 3 * 60 * 60_000 })],
      model: GEMINI_MODEL,
    })
    expect(usedUpWithReset?.tone).toBe('danger')
    expect(usedUpWithReset?.compact).toBe('已用完')
    expect(usedUpWithReset?.detail).toMatch(/^5 小时 · Gemini · .+$/)
    expect(usedUpWithReset?.detailScope?.before).toBe('5 小时 · ')
    expect(usedUpWithReset?.detailScope?.name).toBe('Gemini')
    expect(usedUpWithReset?.detailScope?.after).toMatch(/^ · .+$/)

    const extraUsage = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ state: 'reached', usedPercent: 100, extraUsage: true })],
      model: GEMINI_MODEL,
    })
    expect(extraUsage?.tone).toBe('attention')
    expect(extraUsage?.compact).toBe('额外用量')
    expect(extraUsage?.detail).toBe('5 小时 · Gemini')
  })

  it('非限额类状态标签（如需要登录、启动失败）不拆出第二行明细', async () => {
    await i18n.changeLanguage('zh-CN')
    const signInTag = agentTag(makeStatus({ signIn: 'required' }), {
      now: NOW,
      view: 'left',
      limits: [],
      model: undefined,
    })
    expect(signInTag?.text).toBe('登录')
    expect(signInTag?.compact).toBeNull()
    expect(signInTag?.detail).toBeNull()
    expect(signInTag?.detailScope).toBeNull()
  })
})

describe('agentPickerRowModel() 四种下拉项状态布局判定', () => {
  it('状态一：单账号无预警的普通智能体保持简洁紧凑单行', () => {
    const status = makeStatus()
    const row = agentPickerRowModel(status, 1, null)
    expect(row).toEqual({
      multiline: false,
      accountLabel: null,
      primaryTagText: null,
      detailText: null,
    })
  })

  it('单账号非限额短状态（如需登录）同样保持单行不增加副行', async () => {
    await i18n.changeLanguage('zh-CN')
    const status = makeStatus({ signIn: 'required' })
    const tag = agentTag(status, { now: NOW, view: 'left', limits: [], model: undefined })
    const row = agentPickerRowModel(status, 1, tag)
    expect(row).toEqual({
      multiline: false,
      accountLabel: null,
      primaryTagText: '登录',
      detailText: null,
    })
  })

  it('状态二：仅存在账号徽章（多账号无低限额）升级为主副双行且与名称同名时隐藏冗余徽章', () => {
    const status = makeStatus({ account: { kind: 'account', label: 'Google AI Pro', email: null } })
    const row = agentPickerRowModel(status, 2, null)
    expect(row).toEqual({
      multiline: true,
      accountLabel: 'Google AI Pro',
      primaryTagText: null,
      detailText: null,
    })

    // 账号标签与智能体名称一致时不重复显示徽章，回落为单行。
    const sameNameStatus = makeStatus({
      name: 'Google AI Pro',
      account: { kind: 'account', label: 'google ai pro', email: null },
    })
    expect(agentPickerRowModel(sameNameStatus, 2, null).multiline).toBe(false)
  })

  it('状态三：仅存在低限额（单账号）升级为主副双行，第一行紧凑百分比、第二行完整窗口与模型池明细', async () => {
    await i18n.changeLanguage('zh-CN')
    const status = makeStatus()
    const tag = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ usedPercent: 92 })],
      model: GEMINI_MODEL,
    })
    const row = agentPickerRowModel(status, 1, tag)
    expect(row).toEqual({
      multiline: true,
      accountLabel: null,
      primaryTagText: '剩 8%',
      detailText: '5 小时 · Gemini',
    })
  })

  it('状态四：账号徽章 + 低限额共存时名称独占第一行主区，第二行同时承载账号徽章与窗口明细', async () => {
    await i18n.changeLanguage('zh-CN')
    const status = makeStatus({ account: { kind: 'account', label: 'Google AI Pro', email: null } })
    const tag = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ usedPercent: 92 })],
      model: GEMINI_MODEL,
    })
    const row = agentPickerRowModel(status, 2, tag)
    expect(row).toEqual({
      multiline: true,
      accountLabel: 'Google AI Pro',
      primaryTagText: '剩 8%',
      detailText: '5 小时 · Gemini',
    })
  })
})
