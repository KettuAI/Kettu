import { describe, expect, it } from 'vitest'
import type { AgentAccount } from './agent-host'
import {
  associatedProfilesSummary,
  collectAccountPlaces,
  currentCardOrder,
  EMPTY_REQUESTED_PLAN_LIMITS,
  mergeRequestedPlanLimits,
  mergedAccountTitle,
  planAccountCardKey,
  planAccountKey,
  planOwnKey,
  selectPlanLimitReads,
  workspaceNames,
  type PlanAccountAgent,
  type PlanAccountPlace,
  type PlanLimitReadAgent,
  type PlanLimitReadHostList,
  type PlanLimitReadWay,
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

  it('ignores optional tier differences for Antigravity while keeping distinct accounts and plans separate (#7316)', () => {
    const agyWith5x = makeAgent(
      'antigravity',
      'Google Antigravity',
      {
        kind: 'account',
        label: 'Google AI Ultra',
        email: 'a@example.test',
        tier: '5x',
      },
      { harnessId: 'antigravity' },
    )
    const agyWithoutTier = makeAgent(
      'antigravity',
      'Google Antigravity',
      {
        kind: 'account',
        label: 'Google AI Ultra',
        email: 'A@Example.Test',
      },
      { harnessId: 'antigravity' },
    )
    const agyWith20x = makeAgent(
      'antigravity',
      'Google Antigravity',
      {
        kind: 'account',
        label: 'Google AI Ultra',
        email: 'a@example.test',
        tier: '20x',
      },
      { harnessId: 'antigravity' },
    )
    const agyOtherEmail = makeAgent(
      'antigravity~2',
      'Google Antigravity Work',
      {
        kind: 'account',
        label: 'Google AI Ultra',
        email: 'b@example.test',
        tier: '5x',
      },
      { harnessId: 'antigravity' },
    )
    const agyOtherPlan = makeAgent(
      'antigravity~3',
      'Google Antigravity Pro',
      {
        kind: 'account',
        label: 'Google AI Pro',
        email: 'a@example.test',
      },
      { harnessId: 'antigravity' },
    )
    const agyUltraLite = makeAgent(
      'antigravity~4',
      'Google Antigravity Lite',
      {
        kind: 'account',
        label: 'Google AI Ultra Lite',
        email: 'a@example.test',
        tier: '5x',
      },
      { harnessId: 'antigravity' },
    )
    const claudeMax5x = makeAgent('claude-code', 'Claude Max 5x', {
      kind: 'account',
      label: 'Claude Max',
      email: 'a@example.test',
      tier: '5x',
    })
    const claudeMax20x = makeAgent('claude-code~2', 'Claude Max 20x', {
      kind: 'account',
      label: 'Claude Max',
      email: 'a@example.test',
      tier: '20x',
    })

    expect(planAccountKey(agyWith5x)).toBe('antigravity\na@example.test\nGoogle AI Ultra\n')
    expect(planAccountKey(agyWithoutTier)).toBe(planAccountKey(agyWith5x))
    expect(planAccountKey(agyWith20x)).toBe(planAccountKey(agyWith5x))
    expect(planAccountKey(agyOtherEmail)).not.toBe(planAccountKey(agyWith5x))
    expect(planAccountKey(agyOtherPlan)).not.toBe(planAccountKey(agyWith5x))
    expect(planAccountKey(agyUltraLite)).not.toBe(planAccountKey(agyWith5x))
    expect(planAccountKey(claudeMax5x)).not.toBe(planAccountKey(claudeMax20x))

    const collected = collectAccountPlaces([
      { hostId: null, agents: [agyWith5x, agyOtherEmail] },
      { hostId: 'host-b', agents: [agyWithoutTier] },
    ])
    expect(collected.size).toBe(2)
    expect(collected.get(planAccountKey(agyWith5x)!)).toEqual([
      { hostId: null, agentId: 'antigravity', agentName: 'Google Antigravity' },
      { hostId: 'host-b', agentId: 'antigravity', agentName: 'Google Antigravity' },
    ])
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

describe('selectPlanLimitReads (#6321)', () => {
  function makeReadAgent(
    id: PlanLimitReadAgent['id'],
    harnessId: PlanLimitReadAgent['harnessId'],
    overrides: Partial<PlanLimitReadAgent> = {},
  ): PlanLimitReadAgent {
    return {
      id,
      harnessId,
      state: 'ready',
      account: null,
      capabilities: { reports: true },
      limits: [],
      ...overrides,
    }
  }

  function buildWays(hosts: readonly PlanLimitReadHostList[]): Map<string, PlanLimitReadWay[]> {
    const ways = new Map<string, PlanLimitReadWay[]>()
    for (const { hostId, agents } of hosts) {
      for (const agent of agents) {
        if (agent.disabled || agent.registered === false) continue
        if (agent.state !== 'ready' && agent.state !== 'available') continue
        if (agent.providers !== undefined) {
          ways.set(planOwnKey(hostId, agent.id), [{ hostId, agentId: agent.id }])
          continue
        }
        if (agent.limits.length === 0 && !agent.capabilities.reports) continue
        const account = planAccountKey(agent)
        const key = account === null ? planOwnKey(hostId, agent.id) : planAccountCardKey(account)
        ways.set(key, [...(ways.get(key) ?? []), { hostId, agentId: agent.id }])
      }
    }
    return ways
  }

  it('reactively enqueues non-OpenCode reporting agents once async page.used arrives and deduplicates subsequent renders', () => {
    const agents: PlanLimitReadAgent[] = [
      makeReadAgent('claude-code', 'claude-code', {
        account: { kind: 'account', label: 'Claude Max', email: 'dev@example.com' },
      }),
      makeReadAgent('codex', 'codex', {
        state: 'available',
        account: { kind: 'account', label: 'ChatGPT Plus', email: 'dev@example.com' },
      }),
      makeReadAgent('antigravity', 'antigravity', {
        account: { kind: 'account', label: 'Google AI Pro', email: 'dev@example.com' },
      }),
      makeReadAgent('copilot', 'copilot'),
      makeReadAgent('cursor', 'cursor'),
      makeReadAgent('opencode', 'opencode', { providers: [] }),
    ]
    const shownHosts: PlanLimitReadHostList[] = [{ hostId: null, agents }]
    const waysByKey = buildWays(shownHosts)
    const emptyReadings = new Map()

    // Initial mount before async page.used resolves: only OpenCode is selected; uncached reporting
    // agents are not yet visible and stay out of the requested ledger.
    const initial = selectPlanLimitReads({
      away: false,
      shownHosts,
      readings: emptyReadings,
      used: {},
      waysByKey,
      requested: EMPTY_REQUESTED_PLAN_LIMITS,
    })
    expect([...initial.keys()]).toEqual([planOwnKey(null, 'opencode')])
    let requested = mergeRequestedPlanLimits(EMPTY_REQUESTED_PLAN_LIMITS, initial)

    // Once page.used arrives asynchronously, all five non-OpenCode reporting agents are enqueued.
    const used = {
      '': ['claude-code', 'codex', 'antigravity', 'copilot', 'cursor'] as const,
    }
    const afterUsed = selectPlanLimitReads({
      away: false,
      shownHosts,
      readings: emptyReadings,
      used,
      waysByKey,
      requested,
    })
    expect([...afterUsed.keys()].sort()).toEqual(
      [
        planAccountCardKey(planAccountKey(agents[0]!)!),
        planAccountCardKey(planAccountKey(agents[1]!)!),
        planAccountCardKey(planAccountKey(agents[2]!)!),
        planOwnKey(null, 'copilot'),
        planOwnKey(null, 'cursor'),
      ].sort(),
    )
    requested = mergeRequestedPlanLimits(requested, afterUsed)

    // Subsequent re-renders (including populated readings or late account-identity discovery on
    // an already-requested agent) must NOT re-enqueue already-requested keys or ways.
    const identifiedCopilot = makeReadAgent('copilot', 'copilot', {
      account: { kind: 'account', label: 'Copilot Pro', email: 'dev@example.com' },
      limits: [
        {
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 12,
          resetsAt: null,
          state: 'ok',
          observedAt: 2000,
        },
      ],
    })
    const updatedHosts: PlanLimitReadHostList[] = [
      { hostId: null, agents: [...agents.slice(0, 3), identifiedCopilot, agents[4]!, agents[5]!] },
    ]
    const secondPass = selectPlanLimitReads({
      away: false,
      shownHosts: updatedHosts,
      readings: emptyReadings,
      used,
      waysByKey: buildWays(updatedHosts),
      requested,
    })
    expect(secondPass.size).toBe(0)

    // Host-switch remount starts with a fresh ledger and enqueues visible agents again.
    const afterRemount = selectPlanLimitReads({
      away: false,
      shownHosts,
      readings: emptyReadings,
      used,
      waysByKey,
      requested: EMPTY_REQUESTED_PLAN_LIMITS,
    })
    expect(afterRemount.size).toBe(6)
  })

  it('respects away hosts without poisoning the ledger and excludes per-request or non-reporting agents', () => {
    const reportingRemote = makeReadAgent('claude-code', 'claude-code', {
      account: { kind: 'account', label: 'Claude Pro', email: 'remote@example.com' },
    })
    const apiKeyAgent = makeReadAgent('codex', 'codex', {
      account: { kind: 'api_key', label: 'OpenAI API key', email: null },
    })
    const nonReportingAgent = makeReadAgent('pi', 'pi', {
      capabilities: { reports: false },
    })
    const shownHosts: PlanLimitReadHostList[] = [
      { hostId: 'remote-1', agents: [reportingRemote, apiKeyAgent, nonReportingAgent] },
    ]
    const used = { 'remote-1': ['claude-code', 'codex', 'pi'] as const }
    const waysByKey = buildWays(shownHosts)
    const emptyReadings = new Map()

    // Away host suppresses reads and leaves requested empty.
    const whileAway = selectPlanLimitReads({
      away: true,
      shownHosts,
      readings: emptyReadings,
      used,
      waysByKey,
      requested: EMPTY_REQUESTED_PLAN_LIMITS,
    })
    expect(whileAway.size).toBe(0)

    // Once reachable, only the reporting subscription agent is selected; api_key and non-reporting
    // agents stay excluded.
    const whenOnline = selectPlanLimitReads({
      away: false,
      shownHosts,
      readings: emptyReadings,
      used,
      waysByKey,
      requested: EMPTY_REQUESTED_PLAN_LIMITS,
    })
    expect([...whenOnline.keys()]).toEqual([planAccountCardKey(planAccountKey(reportingRemote)!)])
  })

  it('excludes officialDisabled agents from associated profile counts and plan-limit reads (#6702)', () => {
    const disabledCodex = makeReadAgent('codex', 'codex', {
      officialDisabled: true,
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'shared@example.com' },
    })
    const activeCodex = makeReadAgent('codex~work', 'codex', {
      account: { kind: 'account', label: 'ChatGPT Plus', email: 'shared@example.com' },
    })
    const soloDisabledClaude = makeReadAgent('claude-code', 'claude-code', {
      officialDisabled: true,
      account: { kind: 'account', label: 'Claude Pro', email: 'disabled@example.com' },
    })

    const places = collectAccountPlaces([
      {
        hostId: null,
        agents: [
          { ...disabledCodex, name: 'Codex' },
          { ...activeCodex, name: 'Codex Work' },
          { ...soloDisabledClaude, name: 'Claude Code' },
        ],
      },
    ])
    const sharedKey = planAccountKey(activeCodex)!
    expect(places.get(sharedKey)).toEqual([
      { hostId: null, agentId: 'codex~work', agentName: 'Codex Work' },
    ])
    expect(places.has(planAccountKey(soloDisabledClaude)!)).toBe(false)

    const shownHosts: PlanLimitReadHostList[] = [
      { hostId: null, agents: [disabledCodex, soloDisabledClaude] },
    ]
    const waysByKey = buildWays(shownHosts)
    const selected = selectPlanLimitReads({
      away: false,
      shownHosts,
      readings: new Map(),
      used: { '': ['codex', 'claude-code'] },
      waysByKey,
      requested: EMPTY_REQUESTED_PLAN_LIMITS,
    })
    expect(selected.size).toBe(0)
  })

  it('keeps unidentified token-auth Claude Code agents separate from identified accounts and from each other (#8060)', () => {
    const accountA = makeReadAgent('claude-code', 'claude-code', {
      account: { kind: 'account', label: 'Claude Max', email: 'alice@example.com', tier: '5x' },
      limits: [
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 19,
          resetsAt: 2_000_000,
          state: 'ok',
          observedAt: 2000,
        },
      ],
    })
    const tokenB = makeReadAgent('claude-code~token-b', 'claude-code', {
      account: { kind: 'account', label: 'Claude', email: null },
      limits: [
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 87,
          resetsAt: 3_000_000,
          state: 'ok',
          observedAt: 1000,
        },
      ],
    })
    const tokenC = makeReadAgent('claude-code~token-c', 'claude-code', {
      account: { kind: 'account', label: 'Claude', email: null },
      limits: [
        {
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 42,
          resetsAt: 4_000_000,
          state: 'ok',
          observedAt: 3000,
        },
      ],
    })

    expect(planAccountKey(accountA)).toBe('claude-code\nalice@example.com\nClaude Max\n5x')
    expect(planAccountKey(tokenB)).toBeNull()
    expect(planAccountKey(tokenC)).toBeNull()

    const places = collectAccountPlaces([
      {
        hostId: null,
        agents: [
          { ...accountA, name: 'Claude Code' },
          { ...tokenB, name: 'Claude Token B' },
          { ...tokenC, name: 'Claude Token C' },
        ],
      },
    ])
    expect([...places.keys()]).toEqual([planAccountKey(accountA)!])
    expect(places.get(planAccountKey(accountA)!)).toEqual([
      { hostId: null, agentId: 'claude-code', agentName: 'Claude Code' },
    ])

    const shownHosts: PlanLimitReadHostList[] = [
      { hostId: null, agents: [accountA, tokenB, tokenC] },
    ]
    const waysByKey = buildWays(shownHosts)
    const selected = selectPlanLimitReads({
      away: false,
      shownHosts,
      readings: new Map(),
      used: {},
      waysByKey,
      requested: EMPTY_REQUESTED_PLAN_LIMITS,
    })
    expect([...selected.keys()]).toEqual([
      planAccountCardKey(planAccountKey(accountA)!),
      planOwnKey(null, 'claude-code~token-b'),
      planOwnKey(null, 'claude-code~token-c'),
    ])
  })
})

describe('an email with several workspaces', () => {
  const codex = (id: 'codex' | 'codex~2' | 'codex~3', workspace: string | null) =>
    makeAgent(
      id,
      id,
      {
        kind: 'account',
        label: 'ChatGPT Business',
        email: 'me@example.com',
        ...(workspace ? { id: workspace } : {}),
      },
      { harnessId: 'codex' },
    )
  const named = (agent: PlanAccountAgent, name: string, plan: string | null) => ({
    key: planAccountKey(agent)!,
    name,
    plan,
    harnessId: agent.harnessId,
    account: agent.account,
  })

  it('is an account per workspace, and one account for a workspace on two computers', () => {
    const places = collectAccountPlaces([
      { hostId: null, agents: [codex('codex', 'a'), codex('codex~2', 'b')] },
      { hostId: 'office', agents: [codex('codex', 'a')] },
    ])
    expect([...places.values()].map((list) => list.length)).toEqual([2, 1])
  })

  it('goes with neither workspace when a computer reports only the email', () => {
    const places = collectAccountPlaces([
      { hostId: null, agents: [codex('codex', 'a'), codex('codex~2', 'b')] },
      { hostId: 'older', agents: [codex('codex', null)] },
    ])
    expect(places.size).toBe(3)
  })

  it('names the plan after each workspace, and a number where they are still alike', () => {
    const [a, b, c] = [codex('codex', 'a'), codex('codex~2', 'b'), codex('codex~3', 'c')]
    const names = workspaceNames([
      named(c, 'Codex', 'Business'),
      named(a, 'Codex', 'Business'),
      named(b, 'Codex', 'Plus'),
    ])
    expect(names.get(planAccountKey(a)!)).toBe('Codex · Business 1')
    expect(names.get(planAccountKey(b)!)).toBe('Codex · Plus')
    expect(names.get(planAccountKey(c)!)).toBe('Codex · Business 2')
    expect(workspaceNames([named(a, 'Codex', 'Business')]).size).toBe(0)
  })

  it('keeps the place of a card saved under its email', () => {
    const cardKey = (agent: PlanAccountAgent) => planAccountCardKey(planAccountKey(agent)!)
    const saved = ['account:x', cardKey(codex('codex', null)), 'account:y']
    const agents = [codex('codex', 'a'), codex('codex~2', 'b')]
    const moved = currentCardOrder(saved, agents)
    expect(moved).toEqual(['account:x', ...agents.map(cardKey), 'account:y'])
    expect(currentCardOrder(moved, agents)).toBe(moved)
    expect(currentCardOrder(saved, [codex('codex', null)])).toBe(saved)
  })
})
