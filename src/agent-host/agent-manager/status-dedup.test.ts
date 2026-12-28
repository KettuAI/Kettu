import { describe, expect, it } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { ExternalQuotaSnapshot } from '@shared/external-quotas'
import {
  agentStatusBroadcastKey,
  externalQuotaBroadcastKey,
  sameProviderBalanceContent,
} from './status-dedup'

function makeAgentStatus(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'claude-code',
    harnessId: 'claude-code',
    harnessName: 'Claude Code',
    isDefault: true,
    name: 'Claude Code',
    hidden: false,
    apiKey: null,
    state: 'available',
    version: null,
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: true,
    account: { kind: 'account', label: 'Claude Max', email: 'u@example.com' },
    limits: [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 35,
        resetsAt: 2_000_000,
        state: 'ok',
        observedAt: 1_000_000,
      },
    ],
    resets: { count: 1, observedAt: 1_000_000 },
    balance: {
      state: 'ready',
      limits: [],
      balances: [{ label: 'Credit', amount: 12, currency: 'USD' }],
      observedAt: 1_000_000,
      error: null,
    },
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: 'claude',
    binaryOverride: null,
    binaryCommand: 'claude',
    update: null,
    updateCheckedAt: 1_000_000,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: null },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: false,
      forkSession: false,
      forkAtMessage: false,
      steering: false,
      reports: true,
      context: true,
      liveContext: false,
      account: true,
      mcpHttp: true,
      prompt: null,
    },
    ...overrides,
  }
}

describe('status-dedup', () => {
  it('ignores pure check timestamps while detecting real quota or reset transitions', () => {
    const base = makeAgentStatus()
    const onlyTimestampsChanged = makeAgentStatus({
      limits: [{ ...base.limits[0]!, observedAt: 1_500_000 }],
      resets: { count: 1, observedAt: 1_500_000 },
      balance: { ...base.balance!, observedAt: 1_500_000 },
      updateCheckedAt: 1_500_000,
    })

    expect(agentStatusBroadcastKey(onlyTimestampsChanged)).toBe(agentStatusBroadcastKey(base))

    // Changing usedPercent must produce a different broadcast key.
    const percentChanged = makeAgentStatus({
      limits: [{ ...base.limits[0]!, usedPercent: 40, observedAt: 1_500_000 }],
    })
    expect(agentStatusBroadcastKey(percentChanged)).not.toBe(agentStatusBroadcastKey(base))

    // Crossing resetsAt (expired window observed post-reset) must produce a different key.
    const crossedReset = makeAgentStatus({
      limits: [{ ...base.limits[0]!, observedAt: 2_000_100 }],
    })
    expect(agentStatusBroadcastKey(crossedReset)).not.toBe(agentStatusBroadcastKey(base))

    // Transitioning updateCheckedAt from null to a timestamp is meaningful.
    const neverChecked = makeAgentStatus({ updateCheckedAt: null })
    expect(agentStatusBroadcastKey(neverChecked)).not.toBe(agentStatusBroadcastKey(base))
  })

  it('ignores ExternalQuotaSnapshot check timestamps and transient reading state', () => {
    const snap1: ExternalQuotaSnapshot = {
      updatedAt: 1_000,
      sources: [
        {
          sourceKey: 'provider:p1',
          kind: 'provider',
          id: 'p1',
          providerId: 'p1',
          title: 'P1',
          description: null,
          state: 'ready',
          readAt: 1_000,
          error: null,
          minRefreshSeconds: 60,
        },
      ],
      cards: [
        {
          key: 'ext:provider:p1:c1',
          id: 'c1',
          sourceKey: 'provider:p1',
          sourceKind: 'provider',
          sourceTitle: 'P1',
          title: 'P1',
          brand: null,
          tier: null,
          pooled: null,
          accountIdentityHash: null,
          state: 'ready',
          error: null,
          observedAt: 1_000,
          route: null,
          limits: [
            {
              window: 'daily',
              label: 'Daily',
              usedPercent: 25,
              resetsAt: 9_000,
              state: 'ok',
              observedAt: 1_000,
            },
          ],
          balances: [],
        },
      ],
    }

    const snap2: ExternalQuotaSnapshot = {
      ...snap1,
      updatedAt: 5_000,
      sources: [{ ...snap1.sources[0]!, readAt: 5_000, state: 'reading' }],
      cards: [
        {
          ...snap1.cards[0]!,
          observedAt: 5_000,
          limits: [{ ...snap1.cards[0]!.limits[0]!, observedAt: 5_000 }],
        },
      ],
    }

    expect(externalQuotaBroadcastKey(snap2)).toBe(externalQuotaBroadcastKey(snap1))

    const snapChanged: ExternalQuotaSnapshot = {
      ...snap2,
      cards: [
        {
          ...snap2.cards[0]!,
          limits: [{ ...snap2.cards[0]!.limits[0]!, usedPercent: 30 }],
        },
      ],
    }
    expect(externalQuotaBroadcastKey(snapChanged)).not.toBe(externalQuotaBroadcastKey(snap1))
  })

  it('compares model provider balances ignoring fetchedAt', () => {
    expect(
      sameProviderBalanceContent(
        { total: 10, currency: 'USD', fetchedAt: 1_000, error: null },
        { total: 10, currency: 'USD', fetchedAt: 9_000, error: null },
      ),
    ).toBe(true)
    expect(
      sameProviderBalanceContent(
        { total: 10, currency: 'USD', fetchedAt: 1_000, error: null },
        { total: 7, currency: 'USD', fetchedAt: 9_000, error: null },
      ),
    ).toBe(false)
  })
})
