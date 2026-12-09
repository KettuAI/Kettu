import { describe, expect, it } from 'vitest'
import type { AgentAccount } from './agent-host'
import {
  associatedProfilesSummary,
  collectAccountPlaces,
  mergedAccountTitle,
  planAccountKey,
  type PlanAccountAgent,
  type PlanAccountPlace,
} from './plan-accounts'

function makeAgent(
  id: PlanAccountAgent['id'],
  name: string,
  account: AgentAccount | null,
  overrides: Partial<PlanAccountAgent> = {},
): PlanAccountAgent {
  return {
    id,
    name,
    harnessId: 'claude-code',
    account,
    ...overrides,
  }
}

describe('planAccountKey', () => {
  it('normalizes email casing and whitespace around label and tier', () => {
    const a = makeAgent('claude-code', 'Claude A', {
      kind: 'account',
      label: ' Claude Pro ',
      email: ' Alice@Example.COM ',
      tier: ' 5x ',
    })
    const b = makeAgent('claude-code~2', 'Claude B', {
      kind: 'account',
      label: 'Claude Pro',
      email: 'alice@example.com',
      tier: '5x',
    })
    expect(planAccountKey(a)).toBe('claude-code\nalice@example.com\nClaude Pro\n5x')
    expect(planAccountKey(a)).toBe(planAccountKey(b))
  })

  it('keeps distinct harnesses, emails, plans, and tiers separate', () => {
    const claudePro = planAccountKey(
      makeAgent('claude-code', 'Claude Pro', {
        kind: 'account',
        label: 'Claude Pro',
        email: 'alice@example.com',
      }),
    )
    const claudeMax = planAccountKey(
      makeAgent('claude-code~2', 'Claude Max', {
        kind: 'account',
        label: 'Claude Max',
        email: 'alice@example.com',
        tier: '5x',
      }),
    )
    const codexPlus = planAccountKey(
      makeAgent(
        'codex',
        'Codex',
        { kind: 'account', label: 'ChatGPT Plus', email: 'alice@example.com' },
        { harnessId: 'codex' },
      ),
    )
    const otherUser = planAccountKey(
      makeAgent('claude-code~3', 'Claude Bob', {
        kind: 'account',
        label: 'Claude Pro',
        email: 'bob@example.com',
      }),
    )

    expect(new Set([claudePro, claudeMax, codexPlus, otherUser]).size).toBe(4)
  })

  it('returns null for non-subscription sign-ins or accounts without an email', () => {
    expect(planAccountKey(makeAgent('claude-code', 'Claude', null))).toBeNull()
    expect(
      planAccountKey(
        makeAgent('claude-code', 'Claude', {
          kind: 'api_key',
          label: 'Anthropic API key',
          email: 'alice@example.com',
        }),
      ),
    ).toBeNull()
    expect(
      planAccountKey(
        makeAgent('claude-code', 'Claude', {
          kind: 'account',
          label: 'Claude Pro',
          email: '   ',
        }),
      ),
    ).toBeNull()
  })
})

describe('collectAccountPlaces', () => {
  it('collects all active profiles sharing an account across hosts without dropping or duplicating', () => {
    const shared: AgentAccount = {
      kind: 'account',
      label: 'Claude Pro',
      email: 'alice@example.com',
    }
    const localMain = makeAgent('claude-code', 'Claude Main', shared)
    const remoteWork = makeAgent('claude-code', 'Claude Work', shared)
    const remotePersonal = makeAgent('claude-code~2', 'Claude Personal', shared)
    const disabledProfile = makeAgent('claude-code~3', 'Claude Disabled', shared, {
      disabled: true,
    })
    const unregisteredProfile = makeAgent('claude-code~4', 'Claude Removed', shared, {
      registered: false,
    })
    const apiKeyAgent = makeAgent('claude-code~5', 'Claude API', {
      kind: 'api_key',
      label: 'Anthropic API key',
      email: null,
    })
    const openCodeProviderAgent = makeAgent('opencode', 'OpenCode', shared, {
      harnessId: 'opencode',
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          methods: [],
          accounts: [],
          loginCommand: '',
          usage: {
            limits: [
              {
                window: 'five_hour',
                label: '5-hour',
                usedPercent: 10,
                resetsAt: null,
                state: 'ok',
                observedAt: 1000,
              },
            ],
            balances: [],
            state: 'ready',
            observedAt: 1000,
            error: null,
          },
        },
      ],
    })

    const collected = collectAccountPlaces([
      { hostId: null, agents: [localMain, localMain, disabledProfile, openCodeProviderAgent] },
      { hostId: 'host-b', agents: [remoteWork, remotePersonal, unregisteredProfile, apiKeyAgent] },
    ])

    const key = planAccountKey(localMain)!
    expect(collected.get(key)).toEqual([
      { hostId: null, agentId: 'claude-code', agentName: 'Claude Main' },
      { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Work' },
      { hostId: 'host-b', agentId: 'claude-code~2', agentName: 'Claude Personal' },
    ])
    expect(collected.size).toBe(1)
  })

  it('merges 9 configured agents across two hosts into 8 accounts with profiles attached only to the shared card', () => {
    const hostAAgents: PlanAccountAgent[] = Array.from({ length: 6 }, (_, i) =>
      makeAgent(`claude-code~a${i + 1}`, `Host A Agent ${i + 1}`, {
        kind: 'account',
        label: 'Claude Pro',
        email: `a${i + 1}@example.com`,
      }),
    )
    const sharedB: AgentAccount = {
      kind: 'account',
      label: 'Claude Pro',
      email: 'shared-b@example.com',
    }
    const hostBAgents: PlanAccountAgent[] = [
      makeAgent('claude-code', 'Claude Work', sharedB),
      makeAgent('claude-code~2', 'Claude Personal', sharedB),
      makeAgent(
        'codex',
        'Codex B',
        { kind: 'account', label: 'ChatGPT Plus', email: 'codex-b@example.com' },
        { harnessId: 'codex' },
      ),
    ]

    const collected = collectAccountPlaces([
      { hostId: null, agents: hostAAgents },
      { hostId: 'host-b', agents: hostBAgents },
    ])

    expect(collected.size).toBe(8)
    const summaries = [...collected.values()]
      .map((places) =>
        associatedProfilesSummary(places, (id) => (id === null ? 'Host A' : 'Host B')),
      )
      .filter((summary) => summary !== null)

    expect(summaries).toEqual([
      {
        count: 2,
        crossHost: false,
        entries: [
          { name: 'Claude Personal', hostName: null },
          { name: 'Claude Work', hostName: null },
        ],
      },
    ])
  })
})

describe('mergedAccountTitle', () => {
  it('keeps the agent name when profiles agree on one display name', () => {
    const places: PlanAccountPlace[] = [
      { hostId: null, agentId: 'claude-code', agentName: 'Claude Code' },
      { hostId: 'host-b', agentId: 'claude-code', agentName: ' claude code ' },
    ]
    expect(mergedAccountTitle('Claude Code', 'alice@example.com', places)).toBe('Claude Code')
  })

  it('switches to email when merged profiles have distinct display names', () => {
    const places: PlanAccountPlace[] = [
      { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Work' },
      { hostId: 'host-b', agentId: 'claude-code~2', agentName: 'Claude Personal' },
    ]
    expect(mergedAccountTitle('Claude Work', 'alice@example.com', places)).toBe('alice@example.com')
  })

  it('falls back to default name when email is absent', () => {
    const places: PlanAccountPlace[] = [
      { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Work' },
      { hostId: 'host-b', agentId: 'claude-code~2', agentName: 'Claude Personal' },
    ]
    expect(mergedAccountTitle('Claude Work', null, places)).toBe('Claude Work')
  })
})

describe('associatedProfilesSummary', () => {
  it('returns null for empty, single-profile, or duplicate-instance cards', () => {
    expect(associatedProfilesSummary([])).toBeNull()
    expect(
      associatedProfilesSummary([
        { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Code' },
      ]),
    ).toBeNull()
    expect(
      associatedProfilesSummary([
        { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Code' },
        { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Code' },
      ]),
    ).toBeNull()
  })

  it('deduplicates and naturally sorts >= 2 profiles on the same host without host suffixes', () => {
    const places: PlanAccountPlace[] = [
      { hostId: 'host-b', agentId: 'claude-code~10', agentName: 'Claude 10' },
      { hostId: 'host-b', agentId: 'claude-code~2', agentName: 'Claude 2' },
      { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Alpha' },
      { hostId: 'host-b', agentId: 'claude-code~dup', agentName: ' claude alpha ' },
    ]

    const summary = associatedProfilesSummary(places, () => 'Computer B')
    expect(summary).toEqual({
      count: 4,
      crossHost: false,
      entries: [
        { name: 'Claude 2', hostName: null },
        { name: 'Claude 10', hostName: null },
        { name: 'Claude Alpha', hostName: null },
      ],
    })
  })

  it('distinguishes hosts concisely when >= 2 profiles span multiple hosts', () => {
    const hostLabel = (hostId: string | null) =>
      hostId === null ? 'Mac Studio' : hostId === 'host-b' ? 'MacBook' : 'Linux Box'

    const sameNameAcrossHosts = associatedProfilesSummary(
      [
        { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Code' },
        { hostId: null, agentId: 'claude-code', agentName: 'Claude Code' },
      ],
      hostLabel,
    )
    expect(sameNameAcrossHosts).toEqual({
      count: 2,
      crossHost: true,
      entries: [
        { name: 'Claude Code', hostName: 'Mac Studio' },
        { name: 'Claude Code', hostName: 'MacBook' },
      ],
    })

    const mixedAcrossHosts = associatedProfilesSummary(
      [
        { hostId: 'host-b', agentId: 'claude-code~2', agentName: 'Claude Work' },
        { hostId: null, agentId: 'claude-code', agentName: 'Claude Main' },
        { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude Personal' },
      ],
      hostLabel,
    )
    expect(mixedAcrossHosts).toEqual({
      count: 3,
      crossHost: true,
      entries: [
        { name: 'Claude Main', hostName: 'Mac Studio' },
        { name: 'Claude Personal', hostName: 'MacBook' },
        { name: 'Claude Work', hostName: 'MacBook' },
      ],
    })
  })

  it('falls back to agentId when display name is blank and handles missing host resolver', () => {
    const summary = associatedProfilesSummary([
      { hostId: null, agentId: 'claude-code~2', agentName: '   ' },
      { hostId: 'host-b', agentId: 'claude-code', agentName: 'Claude B' },
    ])
    expect(summary).toEqual({
      count: 2,
      crossHost: true,
      entries: [
        { name: 'Claude B', hostName: null },
        { name: 'claude-code~2', hostName: null },
      ],
    })
  })
})
