import { describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { newestReadings, ownKey, type HostAgentList } from '@renderer/lib/plan-readings'
import { cardRings, usageCards } from './plan-cards'

const NOW = 1_764_000_000_000
const HOUR = 3_600_000

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 35,
    resetsAt: NOW + 2 * HOUR,
    observedAt: NOW - 60_000,
    state: 'ok',
    ...overrides,
  }
}

function makeAgent(overrides: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id: 'codex',
    harnessId: 'codex',
    harnessName: 'Codex',
    name: 'Codex',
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
    account: { kind: 'account', label: 'ChatGPT Plus', email: 'alex@example.com' },
    limits: [makeLimit()],
    balances: [],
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

function makeAntigravity(
  overrides: Partial<AgentStatus> = {},
  limits: PlanLimit[] = [
    makeLimit({
      window: 'five_hour_gemini',
      label: '5-hour · Gemini',
      usedPercent: 24,
      resetsAt: NOW + 3 * HOUR,
    }),
  ],
): AgentStatus {
  return makeAgent({
    id: 'antigravity',
    harnessId: 'antigravity',
    harnessName: 'Google Antigravity',
    name: 'Google Antigravity',
    account: { kind: 'account', label: 'Google AI Ultra', email: null },
    limits,
    ...overrides,
  })
}

describe('usageCards multi-host unidentified account disambiguation', () => {
  it('labels unidentified multi-host cards with showHostLabel while keeping identified accounts merged', () => {
    const sharedReset = NOW + 3 * HOUR
    const hosts: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAgent({ limits: [makeLimit({ usedPercent: 38, observedAt: NOW - 60_000 })] }),
          makeAntigravity({}, [
            makeLimit({
              window: 'five_hour_gemini',
              label: '5-hour · Gemini',
              usedPercent: 24,
              resetsAt: sharedReset,
            }),
          ]),
        ],
      },
      {
        hostId: 'host-studio',
        agents: [
          makeAgent({ limits: [makeLimit({ usedPercent: 31, observedAt: NOW - 180_000 })] }),
          makeAntigravity({}, [
            makeLimit({
              window: 'five_hour_gemini',
              label: '5-hour · Gemini',
              usedPercent: 68,
              resetsAt: sharedReset,
            }),
          ]),
        ],
      },
    ]

    const { cards } = usageCards(hosts, newestReadings(hosts), {}, {}, NOW)
    expect(cards).toHaveLength(3)

    const codex = cards.find((c) => c.harnessId === 'codex')!
    expect(codex.email).toBe('alex@example.com')
    expect(codex.places.map((p) => p.hostId)).toEqual([null, 'host-studio'])
    expect(codex.showHostLabel).toBe(false)

    const agyCards = cards.filter((c) => c.harnessId === 'antigravity')
    expect(agyCards).toHaveLength(2)
    expect(agyCards.map((c) => c.key)).toEqual([
      ownKey(null, 'antigravity'),
      ownKey('host-studio', 'antigravity'),
    ])
    expect(agyCards.map((c) => c.hostId)).toEqual([null, 'host-studio'])
    expect(agyCards.every((c) => c.showHostLabel)).toBe(true)
    expect(agyCards.map((c) => c.rings[0]!.percent)).toEqual([24, 68])
  })

  it('omits showHostLabel in single-host views and when only one host has an unidentified harness', () => {
    const singleHost: HostAgentList[] = [
      {
        hostId: null,
        agents: [makeAgent(), makeAntigravity()],
      },
    ]
    const singleResult = usageCards(singleHost, newestReadings(singleHost), {}, {}, NOW)
    expect(singleResult.cards).toHaveLength(2)
    expect(singleResult.cards.every((c) => !c.showHostLabel)).toBe(true)

    const onlyOneHostHasAgy: HostAgentList[] = [
      { hostId: null, agents: [makeAgent(), makeAntigravity()] },
      { hostId: 'host-studio', agents: [makeAgent()] },
    ]
    const mixedResult = usageCards(
      onlyOneHostHasAgy,
      newestReadings(onlyOneHostHasAgy),
      {},
      {},
      NOW,
    )
    expect(mixedResult.cards).toHaveLength(2)
    expect(mixedResult.cards.every((c) => !c.showHostLabel)).toBe(true)
  })

  it('omits showHostLabel when multiple unidentified agents of the same harness live on the same host', () => {
    const sameHost: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAntigravity({ id: 'antigravity', name: 'Google Antigravity' }),
          makeAntigravity({ id: 'antigravity~work', name: 'Antigravity Work' }),
        ],
      },
      { hostId: 'host-studio', agents: [makeAgent()] },
    ]
    const { cards } = usageCards(sameHost, newestReadings(sameHost), {}, {}, NOW)
    const agyCards = cards.filter((c) => c.harnessId === 'antigravity')
    expect(agyCards).toHaveLength(2)
    expect(agyCards.every((c) => !c.showHostLabel)).toBe(true)
  })

  it('marks matching OpenCode providers across hosts with showHostLabel but not distinct providers', () => {
    const opencodeLocal = makeAgent({
      id: 'opencode',
      harnessId: 'opencode',
      harnessName: 'OpenCode',
      name: 'OpenCode',
      account: null,
      limits: [],
      providers: [
        {
          id: 'copilot',
          name: 'GitHub Copilot',
          methods: [],
          accounts: [],
          loginCommand: 'opencode auth login',
          usage: {
            state: 'ready',
            limits: [makeLimit({ usedPercent: 20 })],
            balances: [],
            observedAt: NOW,
            error: null,
          },
        },
        {
          id: 'zai',
          name: 'Z.AI',
          methods: [],
          accounts: [],
          loginCommand: 'opencode auth login',
          usage: {
            state: 'ready',
            limits: [makeLimit({ usedPercent: 10 })],
            balances: [],
            observedAt: NOW,
            error: null,
          },
        },
      ],
    })
    const opencodeRemote = makeAgent({
      id: 'opencode',
      harnessId: 'opencode',
      harnessName: 'OpenCode',
      name: 'OpenCode',
      account: null,
      limits: [],
      providers: [
        {
          id: 'copilot',
          name: 'GitHub Copilot',
          methods: [],
          accounts: [],
          loginCommand: 'opencode auth login',
          usage: {
            state: 'ready',
            limits: [makeLimit({ usedPercent: 70 })],
            balances: [],
            observedAt: NOW,
            error: null,
          },
        },
      ],
    })
    const hosts: HostAgentList[] = [
      { hostId: null, agents: [opencodeLocal] },
      { hostId: 'host-studio', agents: [opencodeRemote] },
    ]
    const { cards } = usageCards(hosts, newestReadings(hosts), {}, {}, NOW)
    const copilotCards = cards.filter((c) => c.plan === 'GitHub Copilot')
    const zaiCards = cards.filter((c) => c.plan === 'Z.AI')
    expect(copilotCards).toHaveLength(2)
    expect(copilotCards.every((c) => c.showHostLabel)).toBe(true)
    expect(zaiCards).toHaveLength(1)
    expect(zaiCards[0]!.showHostLabel).toBe(false)
  })
})

describe('usageCards unreported and limitsOff classification (#3444)', () => {
  it('excludes agents already shown in cards from unreported across multi-host aggregation', () => {
    const localDefault = makeAntigravity({
      id: 'antigravity',
      name: 'Google Antigravity',
      account: { kind: 'account', label: 'Google AI Ultra', email: 'first@example.com' },
    })
    const localSecond = makeAntigravity({
      id: 'antigravity~2nd',
      name: 'Antigravity 2nd',
      account: { kind: 'account', label: 'Google AI Pro', email: 'second@example.com' },
    })
    // Older remote host has historical usage for both names without limits or email identity.
    const remoteDefault = makeAntigravity(
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        account: null,
        limitsReason: 'vendor-disallows',
        capabilities: { ...makeAgent().capabilities, reports: false },
      },
      [],
    )
    const remoteSecond = makeAntigravity(
      {
        id: 'antigravity~win-2nd',
        name: 'Antigravity 2nd',
        account: null,
        limitsReason: 'vendor-disallows',
        capabilities: { ...makeAgent().capabilities, reports: false },
      },
      [],
    )

    const used: Record<string, AgentId[]> = {
      '': ['antigravity', 'antigravity~2nd'],
      'host-win': ['antigravity', 'antigravity~win-2nd'],
    }
    const localFirst: HostAgentList[] = [
      { hostId: null, agents: [localDefault, localSecond] },
      { hostId: 'host-win', agents: [remoteDefault, remoteSecond] },
    ]
    const remoteFirst: HostAgentList[] = [...localFirst].reverse()

    for (const hosts of [localFirst, remoteFirst]) {
      const result = usageCards(hosts, newestReadings(hosts), used, {}, NOW)
      expect(result.cards.map((c) => c.name)).toEqual(['Google Antigravity', 'Antigravity 2nd'])
      expect(result.unreported).toEqual([])
      expect(result.limitsOff).toEqual([])
    }
  })

  it('excludes a host agent from unreported when the same accountKey already has a card', () => {
    const hosts: HostAgentList[] = [
      {
        hostId: 'host-old',
        agents: [
          makeAgent({
            id: 'codex~old',
            name: 'Codex Old',
            account: { kind: 'account', label: 'ChatGPT Plus', email: 'alex@example.com' },
            limits: [],
            capabilities: { ...makeAgent().capabilities, reports: false },
          }),
        ],
      },
      {
        hostId: null,
        agents: [
          makeAgent({
            id: 'codex',
            name: 'Codex Local',
            account: { kind: 'account', label: 'ChatGPT Plus', email: 'alex@example.com' },
            limits: [],
          }),
        ],
      },
    ]
    const result = usageCards(
      hosts,
      newestReadings(hosts),
      { 'host-old': ['codex~old'], '': ['codex'] },
      {},
      NOW,
    )
    expect(result.cards).toHaveLength(1)
    expect(result.unreported).toEqual([])
    expect(result.limitsOff).toEqual([])
  })

  it('routes legacy disabled Antigravity agents to limitsOff instead of unreported', () => {
    const turnedOffByStatus = makeAntigravity(
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        limitsOff: true,
        capabilities: { ...makeAgent().capabilities, reports: false },
      },
      [],
    )
    const statusHosts: HostAgentList[] = [{ hostId: null, agents: [turnedOffByStatus] }]
    const fromStatus = usageCards(
      statusHosts,
      newestReadings(statusHosts),
      { '': ['antigravity'] },
      {},
      NOW,
    )
    expect(fromStatus.cards).toEqual([])
    expect(fromStatus.unreported).toEqual([])
    expect(fromStatus.limitsOff.map((a) => a.name)).toEqual(['Google Antigravity'])
  })

  it('never duplicates an agent in unreported when another host already marks it limitsOff or renders a card', () => {
    const offLocal = makeAntigravity(
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        limitsOff: true,
        capabilities: { ...makeAgent().capabilities, reports: false },
      },
      [],
    )
    const olderRemote = makeAntigravity(
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        account: null,
        capabilities: { ...makeAgent().capabilities, reports: false },
      },
      [],
    )
    const noCardHosts: HostAgentList[] = [
      { hostId: 'host-old', agents: [olderRemote] },
      { hostId: null, agents: [offLocal] },
    ]
    const offOnly = usageCards(
      noCardHosts,
      newestReadings(noCardHosts),
      { 'host-old': ['antigravity'], '': ['antigravity'] },
      {},
      NOW,
    )
    expect(offOnly.cards).toEqual([])
    expect(offOnly.limitsOff.map((a) => a.name)).toEqual(['Google Antigravity'])
    expect(offOnly.unreported).toEqual([])

    const liveRemote = makeAntigravity({
      id: 'antigravity',
      name: 'Google Antigravity',
      account: { kind: 'account', label: 'Google AI Ultra', email: null },
    })
    const cardWinsHosts: HostAgentList[] = [
      { hostId: null, agents: [offLocal] },
      { hostId: 'host-live', agents: [liveRemote] },
    ]
    const cardWins = usageCards(
      cardWinsHosts,
      newestReadings(cardWinsHosts),
      { '': ['antigravity'], 'host-live': ['antigravity'] },
      {},
      NOW,
    )
    expect(cardWins.cards.map((c) => c.name)).toEqual(['Google Antigravity'])
    expect(cardWins.limitsOff).toEqual([])
    expect(cardWins.unreported).toEqual([])
  })

  it('keeps genuinely unsupported harnesses and distinct console-managed accounts in unreported', () => {
    const liveAgy = makeAntigravity({
      id: 'antigravity',
      name: 'Google Antigravity',
      account: { kind: 'account', label: 'Google AI Ultra', email: 'me@example.com' },
    })
    const apiKeyAgy = makeAntigravity(
      {
        id: 'antigravity~api',
        name: 'Antigravity API',
        account: { kind: 'api_key', label: 'Gemini API key', email: null },
        limitsReason: 'console-managed',
        capabilities: { ...makeAgent().capabilities, reports: false },
      },
      [],
    )
    const turnedOffAgy = makeAntigravity(
      {
        id: 'antigravity~2nd',
        name: 'Antigravity 2nd',
        limitsOff: true,
        capabilities: { ...makeAgent().capabilities, reports: false },
      },
      [],
    )
    const gemini = makeAgent({
      id: 'gemini',
      harnessId: 'gemini',
      harnessName: 'Gemini CLI',
      name: 'Gemini CLI',
      account: { kind: 'account', label: 'Google', email: 'me@example.com' },
      limits: [],
      limitsReason: 'vendor-disallows',
      capabilities: { ...makeAgent().capabilities, reports: false },
    })

    const hosts: HostAgentList[] = [
      { hostId: null, agents: [liveAgy, apiKeyAgy, turnedOffAgy, gemini] },
    ]
    const result = usageCards(
      hosts,
      newestReadings(hosts),
      { '': ['antigravity', 'antigravity~api', 'antigravity~2nd', 'gemini'] },
      {},
      NOW,
    )
    expect(result.cards.map((c) => c.name)).toEqual(['Google Antigravity'])
    expect(result.limitsOff.map((a) => a.name)).toEqual(['Antigravity 2nd'])
    expect(result.unreported.map((a) => a.name)).toEqual(['Antigravity API', 'Gemini CLI'])
  })
})

describe('cardRings model-group and single-pool ordering (#3556)', () => {
  const DAY = 24 * HOUR

  it('keeps Antigravity model groups in upstream group order with weekly before 5-hour', () => {
    const rings = cardRings(
      [
        makeLimit({
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 10,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 25,
          resetsAt: NOW + 2 * HOUR,
        }),
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 40,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'five_hour_claude_and_gpt_models',
          label: '5-hour · Claude and GPT models',
          usedPercent: 75,
          resetsAt: NOW + 2 * HOUR,
        }),
      ],
      NOW,
    )

    expect(rings.map((ring) => ring.limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
      'seven_day_claude_and_gpt_models',
      'five_hour_claude_and_gpt_models',
    ])
  })

  it('regroups interleaved model-group windows, omits null percentages, and places untimed extras last', () => {
    const rings = cardRings(
      [
        makeLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 20,
          resetsAt: NOW + 2 * HOUR,
        }),
        makeLimit({
          window: 'five_hour_claude_and_gpt_models',
          label: '5-hour · Claude and GPT models',
          usedPercent: 50,
          resetsAt: NOW + 2 * HOUR,
        }),
        makeLimit({
          window: 'overage',
          label: 'Extra usage',
          usedPercent: 12,
          resetsAt: null,
        }),
        makeLimit({
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 5,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 80,
          resetsAt: NOW + 5 * DAY,
        }),
        makeLimit({
          window: 'seven_day_unreported',
          label: 'Weekly · Unreported',
          usedPercent: null,
        }),
      ],
      NOW,
    )

    expect(rings.map((ring) => ring.limit.window)).toEqual([
      'seven_day_gemini_models',
      'five_hour_gemini_models',
      'seven_day_claude_and_gpt_models',
      'five_hour_claude_and_gpt_models',
      'overage',
    ])
  })

  it('preserves single base-pool ordering for Claude Code and Codex accounts', () => {
    const claudeRings = cardRings(
      [
        makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 30 }),
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 55,
          resetsAt: NOW + 4 * DAY,
        }),
        makeLimit({
          window: 'seven_day_opus',
          label: 'Weekly · Opus',
          usedPercent: 70,
          resetsAt: NOW + 4 * DAY,
        }),
        makeLimit({
          window: 'seven_day_sonnet',
          label: 'Weekly · Sonnet',
          usedPercent: 15,
          resetsAt: NOW + 4 * DAY,
        }),
      ],
      NOW,
    )
    expect(claudeRings.map((ring) => ring.limit.window)).toEqual([
      'seven_day',
      'seven_day_opus',
      'seven_day_sonnet',
      'five_hour',
    ])

    const codexRings = cardRings(
      [
        makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 10 }),
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 20,
          resetsAt: NOW + 4 * DAY,
        }),
        makeLimit({
          window: 'gpt_5_3_codex_spark_five_hour',
          label: '5-hour · GPT-5.3-Codex-Spark',
          usedPercent: 5,
        }),
        makeLimit({
          window: 'gpt_5_3_codex_spark_seven_day',
          label: 'Weekly · GPT-5.3-Codex-Spark',
          usedPercent: 15,
          resetsAt: NOW + 4 * DAY,
        }),
      ],
      NOW,
    )
    expect(codexRings.map((ring) => ring.limit.window)).toEqual([
      'seven_day',
      'five_hour',
      'gpt_5_3_codex_spark_five_hour',
      'gpt_5_3_codex_spark_seven_day',
    ])
  })
})
