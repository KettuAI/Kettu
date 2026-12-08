// Tests for New session's agent menu tags and secondary-line row metadata.

import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { modelOptionForValue } from '@shared/plan-limits'
import { agentPickerRow, agentTag } from '@renderer/features/session/new-session/agent-tag'
import { i18n } from '@renderer/lib/i18n'

const initialLanguage = i18n.language
const NOW = Date.UTC(2026, 11, 7, 10, 0, 0)
const GEMINI_MODEL = modelOptionForValue(undefined, 'gemini-4-neon')

afterEach(async () => {
  if (i18n.language !== initialLanguage) {
    await i18n.changeLanguage(initialLanguage)
  }
})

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

describe('agentTag()', () => {
  it('formats zh-CN low-limit tags with spacing and compact remaining percent', async () => {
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
    expect(tag?.text).toBe('5 小时 Gemini 剩 8%')
    expect(tag?.scope).toEqual({
      before: '5 小时 ',
      name: 'Gemini',
      after: ' 剩 8%',
    })
    expect(tag?.compact).toBe('剩 8%')
    expect(tag?.title).toContain('8%')
  })

  it('formats English left and used compact percent tags', async () => {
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
    expect(leftTag?.title).toContain('8%')

    const usedTag = agentTag(status, {
      now: NOW,
      view: 'used',
      limits: [makeLimit({ usedPercent: 92 })],
      model: GEMINI_MODEL,
    })
    expect(usedTag?.text).toBe('5h Gemini 92%')
    expect(usedTag?.compact).toBe('92% used')
  })

  it('formats unscoped plan windows in zh-CN left and used views', async () => {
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

    const usedTag = agentTag(status, {
      now: NOW,
      view: 'used',
      limits: [plainLimit],
      model: undefined,
    })
    expect(usedTag?.text).toBe('5 小时 92%')
    expect(usedTag?.compact).toBe('已用 92%')
  })

  it('returns compact labels for reached limits and extra usage', async () => {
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

    const usedUpWithReset = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ state: 'reached', usedPercent: 100, resetsAt: NOW + 3 * 60 * 60_000 })],
      model: GEMINI_MODEL,
    })
    expect(usedUpWithReset?.tone).toBe('danger')
    expect(usedUpWithReset?.compact).toBe('已用完')
    expect(usedUpWithReset?.title).toBeTruthy()

    const extraUsage = agentTag(status, {
      now: NOW,
      view: 'left',
      limits: [makeLimit({ state: 'reached', usedPercent: 100, extraUsage: true })],
      model: GEMINI_MODEL,
    })
    expect(extraUsage?.tone).toBe('attention')
    expect(extraUsage?.compact).toBe('额外用量')
  })

  it('leaves compact null for non-limit status tags', async () => {
    await i18n.changeLanguage('zh-CN')
    const signInTag = agentTag(makeStatus({ signIn: 'required' }), {
      now: NOW,
      view: 'left',
      limits: [],
      model: undefined,
    })
    expect(signInTag?.text).toBe('登录')
    expect(signInTag?.compact).toBeNull()
  })
})

describe('agentPickerRow()', () => {
  it('returns tier, email and full plan tooltip for a subscription with email', () => {
    const row = agentPickerRow(
      makeStatus({
        account: {
          kind: 'account',
          label: 'Claude Max',
          tier: '20x',
          email: 'work@acme.dev',
        },
      }),
    )
    expect(row).toEqual({
      tier: 'Ultra',
      account: 'work@acme.dev',
      signedOut: false,
      tooltip: 'work@acme.dev · Claude Ultra',
    })
  })

  it('maps subscription tiers through planTier and omits account when email is absent', () => {
    expect(
      agentPickerRow(
        makeStatus({
          account: { kind: 'account', label: 'Claude Max', tier: '5x', email: 'me@example.com' },
        }),
      ),
    ).toEqual({
      tier: 'Max',
      account: 'me@example.com',
      signedOut: false,
      tooltip: 'me@example.com · Claude Max',
    })

    expect(
      agentPickerRow(
        makeStatus({
          account: { kind: 'account', label: 'Google AI Ultra', email: null },
        }),
      ),
    ).toEqual({
      tier: 'AI Ultra',
      account: null,
      signedOut: false,
      tooltip: 'Google AI Ultra',
    })

    expect(
      agentPickerRow(
        makeStatus({
          account: { kind: 'account', label: 'ChatGPT Plus', email: 'plus@example.com' },
        }),
      ),
    ).toEqual({
      tier: 'Plus',
      account: 'plus@example.com',
      signedOut: false,
      tooltip: 'plus@example.com · ChatGPT Plus',
    })
  })

  it('shows account.label for API key, gateway and external sign-ins', () => {
    expect(
      agentPickerRow(
        makeStatus({
          account: { kind: 'api_key', label: 'Anthropic API key', email: null },
        }),
      ),
    ).toEqual({
      tier: null,
      account: 'Anthropic API key',
      signedOut: false,
      tooltip: 'Anthropic API key',
    })

    expect(
      agentPickerRow(
        makeStatus({
          account: { kind: 'gateway', label: 'Magpie Gateway', email: null },
        }),
      ),
    ).toEqual({
      tier: null,
      account: 'Magpie Gateway',
      signedOut: false,
      tooltip: 'Magpie Gateway',
    })

    expect(
      agentPickerRow(
        makeStatus({
          account: { kind: 'external', label: 'GitHub CLI · @devuser', email: null },
        }),
      ),
    ).toEqual({
      tier: null,
      account: 'GitHub CLI · @devuser',
      signedOut: false,
      tooltip: 'GitHub CLI · @devuser',
    })
  })

  it('marks signed out when no account or kind none requires sign-in', () => {
    expect(
      agentPickerRow(
        makeStatus({
          signIn: 'required',
          account: null,
        }),
      ),
    ).toEqual({
      tier: null,
      account: null,
      signedOut: true,
      tooltip: null,
    })

    expect(
      agentPickerRow(
        makeStatus({
          signIn: 'required',
          account: { kind: 'none', label: '', email: null },
        }),
      ),
    ).toEqual({
      tier: null,
      account: null,
      signedOut: true,
      tooltip: null,
    })
  })

  it('returns empty line-two metadata when an agent has no account at all', () => {
    expect(
      agentPickerRow(
        makeStatus({
          id: 'pi',
          name: 'Pi',
          harnessId: 'pi',
          harnessName: 'Pi',
          signIn: 'unknown',
          account: null,
          modelProviders: [{ id: 'anthropic', models: 4 }],
        }),
      ),
    ).toEqual({
      tier: null,
      account: null,
      signedOut: false,
      tooltip: null,
    })

    expect(
      agentPickerRow(
        makeStatus({
          id: 'pi',
          name: 'Pi',
          harnessId: 'pi',
          harnessName: 'Pi',
          signIn: 'required',
          account: null,
          modelProviders: [],
        }),
      ),
    ).toEqual({
      tier: null,
      account: null,
      signedOut: false,
      tooltip: null,
    })
  })
})
