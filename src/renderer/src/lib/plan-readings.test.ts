import { describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { planReset, planResetShort } from '@renderer/features/sidebar/plan-usage'
import {
  cardRings,
  cardSections,
  nearestReset,
  orderCardsForGrid,
  usageCards,
  windowPace,
} from '@renderer/features/usage/plan-cards'
import {
  accountAgents,
  accountCardKey,
  accountKey,
  focusUnidentifiedAccounts,
  limitWays,
  newestReadings,
  ownKey,
  tightestAccountOf,
  type HostAgentList,
} from './plan-readings'

const NOW = 1_764_000_000_000
const HOUR = 3_600_000

function makeLimit(overrides: Partial<PlanLimit> = {}): PlanLimit {
  return {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 30,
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
      usedPercent: 25,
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

describe('plan-readings multi-host account identity and compact focus', () => {
  it('continues merging identified accounts across hosts with their newest reading', () => {
    const localCodex = makeAgent({
      limits: [makeLimit({ usedPercent: 38, observedAt: NOW - 2 * 60_000 })],
    })
    const remoteCodex = makeAgent({
      limits: [makeLimit({ usedPercent: 52, observedAt: NOW - 10_000 })],
    })
    const hosts: HostAgentList[] = [
      { hostId: null, agents: [localCodex] },
      { hostId: 'host-studio', agents: [remoteCodex] },
    ]

    const readings = newestReadings(hosts)
    const accounts = accountAgents(hosts, readings)
    expect(accounts).toHaveLength(1)
    expect(accounts[0]!.key).toBe(accountCardKey(accountKey(localCodex)!))
    expect(accounts[0]!.hostIds).toEqual([null, 'host-studio'])
    expect(accounts[0]!.limits[0]!.usedPercent).toBe(52)

    const focused = focusUnidentifiedAccounts(accounts, null)
    expect(focused).toHaveLength(1)
    expect(focused[0]!.hostIds).toEqual([null, 'host-studio'])
    expect(focused[0]!.hostScoped).toBeUndefined()
  })

  it('never guesses cross-host identity by resetsAt for unidentified accounts', () => {
    const sharedReset = NOW + 3 * HOUR
    const localAgy = makeAntigravity({}, [
      makeLimit({
        window: 'five_hour_gemini',
        label: '5-hour · Gemini',
        usedPercent: 24,
        resetsAt: sharedReset,
        observedAt: NOW - 60_000,
      }),
    ])
    const remoteAgy = makeAntigravity({}, [
      makeLimit({
        window: 'five_hour_gemini',
        label: '5-hour · Gemini',
        usedPercent: 24,
        resetsAt: sharedReset,
        observedAt: NOW - 10_000,
      }),
    ])
    const hosts: HostAgentList[] = [
      { hostId: null, agents: [localAgy] },
      { hostId: 'host-studio', agents: [remoteAgy] },
    ]

    expect(accountKey(localAgy)).toBeNull()
    expect(accountKey(remoteAgy)).toBeNull()
    expect(newestReadings(hosts).size).toBe(0)

    const accounts = accountAgents(hosts, newestReadings(hosts))
    expect(accounts).toHaveLength(2)
    expect(accounts.map((a) => a.key)).toEqual([
      ownKey(null, 'antigravity'),
      ownKey('host-studio', 'antigravity'),
    ])
    expect(accounts.map((a) => a.hostIds)).toEqual([[null], ['host-studio']])
  })

  it('focuses unidentified multi-host harnesses onto the active host while keeping identified accounts merged', () => {
    const hosts: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAgent({ limits: [makeLimit({ usedPercent: 38, observedAt: NOW - 60_000 })] }),
          makeAntigravity({}, [
            makeLimit({
              window: 'five_hour_claude',
              label: '5-hour · Claude',
              usedPercent: 42,
              observedAt: NOW - 60_000,
            }),
          ]),
        ],
      },
      {
        hostId: 'host-studio',
        agents: [
          makeAgent({ limits: [makeLimit({ usedPercent: 30, observedAt: NOW - 120_000 })] }),
          makeAntigravity({}, [
            makeLimit({
              window: 'five_hour_claude',
              label: '5-hour · Claude',
              usedPercent: 82,
              observedAt: NOW - 30_000,
              state: 'warning',
            }),
          ]),
        ],
      },
    ]

    const accounts = accountAgents(hosts, newestReadings(hosts))
    expect(accounts).toHaveLength(3)

    // Active host = local (This Mac)
    const onLocal = focusUnidentifiedAccounts(accounts, null)
    expect(onLocal).toHaveLength(2)
    expect(onLocal[0]!.agent.harnessId).toBe('codex')
    expect(onLocal[0]!.hostScoped).toBeUndefined()
    expect(onLocal[1]!.key).toBe(ownKey(null, 'antigravity'))
    expect(onLocal[1]!.hostId).toBeNull()
    expect(onLocal[1]!.limits[0]!.usedPercent).toBe(42)
    expect(onLocal[1]!.hostScoped).toBe(true)

    // Active host = remote (Mac Studio)
    const onRemote = focusUnidentifiedAccounts(accounts, 'host-studio')
    expect(onRemote).toHaveLength(2)
    expect(onRemote[1]!.key).toBe(ownKey('host-studio', 'antigravity'))
    expect(onRemote[1]!.hostId).toBe('host-studio')
    expect(onRemote[1]!.limits[0]!.usedPercent).toBe(82)
    expect(onRemote[1]!.hostScoped).toBe(true)
  })

  it('falls back to local host, then most recently read host when active host has no matching unidentified harness', () => {
    const hostsWithLocal: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAntigravity({}, [makeLimit({ usedPercent: 20, observedAt: NOW - 5 * 60_000 })]),
        ],
      },
      {
        hostId: 'host-studio',
        agents: [makeAntigravity({}, [makeLimit({ usedPercent: 75, observedAt: NOW - 10_000 })])],
      },
    ]
    const accountsWithLocal = accountAgents(hostsWithLocal, newestReadings(hostsWithLocal))

    // Undefined active host falls back to local
    const fallbackLocalUndefined = focusUnidentifiedAccounts(accountsWithLocal, undefined)
    expect(fallbackLocalUndefined).toHaveLength(1)
    expect(fallbackLocalUndefined[0]!.hostId).toBeNull()
    expect(fallbackLocalUndefined[0]!.hostScoped).toBe(true)

    // Active host without this harness falls back to local
    const fallbackLocalOther = focusUnidentifiedAccounts(accountsWithLocal, 'host-linux')
    expect(fallbackLocalOther).toHaveLength(1)
    expect(fallbackLocalOther[0]!.hostId).toBeNull()
    expect(fallbackLocalOther[0]!.hostScoped).toBe(true)

    // Two remote hosts only (no local): falls back to the most recently read host
    const remoteOnlyHosts: HostAgentList[] = [
      {
        hostId: 'host-a',
        agents: [
          makeAntigravity({}, [makeLimit({ usedPercent: 30, observedAt: NOW - 10 * 60_000 })]),
        ],
      },
      {
        hostId: 'host-b',
        agents: [makeAntigravity({}, [makeLimit({ usedPercent: 60, observedAt: NOW - 30_000 })])],
      },
    ]
    const remoteAccounts = accountAgents(remoteOnlyHosts, newestReadings(remoteOnlyHosts))
    const fallbackNewest = focusUnidentifiedAccounts(remoteAccounts, null)
    expect(fallbackNewest).toHaveLength(1)
    expect(fallbackNewest[0]!.hostId).toBe('host-b')
    expect(fallbackNewest[0]!.hostScoped).toBe(true)
  })

  it('preserves multiple unidentified profiles on the chosen host and leaves single-host harnesses unflagged', () => {
    const singleHost: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAntigravity({ id: 'antigravity', name: 'Google Antigravity' }),
          makeAntigravity({ id: 'antigravity~work', name: 'Antigravity Work' }),
        ],
      },
    ]
    const singleAccounts = accountAgents(singleHost, newestReadings(singleHost))
    const singleFocused = focusUnidentifiedAccounts(singleAccounts, null)
    expect(singleFocused).toHaveLength(2)
    expect(singleFocused.every((a) => !a.hostScoped)).toBe(true)

    const multiHost: HostAgentList[] = [
      ...singleHost,
      {
        hostId: 'host-studio',
        agents: [makeAntigravity({ id: 'antigravity', name: 'Google Antigravity' })],
      },
    ]
    const multiAccounts = accountAgents(multiHost, newestReadings(multiHost))
    const multiFocused = focusUnidentifiedAccounts(multiAccounts, null)
    expect(multiFocused).toHaveLength(2)
    expect(multiFocused.every((a) => a.hostId === null && a.hostScoped === true)).toBe(true)
  })

  it('scopes TightestLimit to the active host for unidentified multi-host harnesses', () => {
    const hosts: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAgent({
            limits: [makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 52 })],
          }),
          makeAntigravity({}, [
            makeLimit({ window: 'five_hour_claude', label: '5-hour · Claude', usedPercent: 42 }),
          ]),
        ],
      },
      {
        hostId: 'host-studio',
        agents: [
          makeAgent({
            limits: [
              makeLimit({
                window: 'seven_day',
                label: 'Weekly',
                usedPercent: 48,
                observedAt: NOW - 10 * 60_000,
              }),
            ],
          }),
          makeAntigravity({}, [
            makeLimit({
              window: 'five_hour_claude',
              label: '5-hour · Claude',
              usedPercent: 82,
              state: 'warning',
            }),
          ]),
        ],
      },
    ]
    const accounts = accountAgents(hosts, newestReadings(hosts))

    // Focused on local: Mac Studio's 82% unidentified card does not hijack the sidebar hint
    const localTightest = tightestAccountOf(accounts, NOW, null)
    expect(localTightest?.account.agent.harnessId).toBe('codex')
    expect(localTightest?.limit.usedPercent).toBe(52)

    // Focused on Mac Studio: Mac Studio's 82% card wins
    const remoteTightest = tightestAccountOf(accounts, NOW, 'host-studio')
    expect(remoteTightest?.account.hostId).toBe('host-studio')
    expect(remoteTightest?.account.hostScoped).toBe(true)
    expect(remoteTightest?.limit.usedPercent).toBe(82)
  })

  it('hides reset timestamps once the reset time has already passed', () => {
    // 重置时间已过（含刚好到达重置时刻）时返回 null，避免误显示今天已过去的时刻。
    expect(planReset(NOW, NOW)).toBeNull()
    expect(planReset(NOW - 30 * 60_000, NOW)).toBeNull()
    expect(planReset(NOW - 4 * HOUR, NOW)).toBeNull()
    expect(planResetShort(NOW, NOW)).toBeNull()
    expect(planResetShort(NOW - 30 * 60_000, NOW)).toBeNull()

    // 未来的重置时间正常返回格式化文本。
    expect(planReset(NOW + 2 * HOUR, NOW)).toBeTruthy()
    expect(planReset(NOW + 48 * HOUR, NOW)).toBeTruthy()
    expect(planResetShort(NOW + 2 * HOUR, NOW)).toBeTruthy()
  })

  it('按稳定账号身份合并同邮箱不同读取阶段的 Profile，并择优保留完整套餐档位', () => {
    const partialProfile = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude', email: 'Alice@Example.com' },
      limits: [],
    })
    const richProfile = makeAgent({
      id: 'claude-code~work',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: {
        kind: 'account',
        label: 'Claude Ultra',
        email: 'alice@example.com',
        tier: '20x',
        accountId: 'acc-1',
      },
      limits: [makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 78 })],
    })
    const hosts: HostAgentList[] = [{ hostId: null, agents: [partialProfile, richProfile] }]
    const accounts = accountAgents(hosts, newestReadings(hosts))
    expect(accounts).toHaveLength(1)
    expect(accounts[0]!.agent.account).toMatchObject({
      label: 'Claude Ultra',
      tier: '20x',
      accountId: 'acc-1',
    })
    expect(accounts[0]!.limits[0]!.usedPercent).toBe(78)
  })

  it('同邮箱不同组织 orgId 保持独立，同名不同账号自动使用邮箱消歧', () => {
    const personal = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: {
        kind: 'account',
        label: 'Claude Pro',
        email: 'alice@example.com',
        orgId: 'org-personal',
      },
    })
    const company = makeAgent({
      id: 'claude-code~team',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: {
        kind: 'account',
        label: 'Claude Team',
        email: 'alice@example.com',
        orgId: 'org-company',
      },
    })
    const otherUser = makeAgent({
      id: 'claude-code~bob',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude Ultra', email: 'bob@example.com' },
    })
    const hosts: HostAgentList[] = [{ hostId: null, agents: [personal, company, otherUser] }]
    const accounts = accountAgents(hosts, newestReadings(hosts))
    expect(accounts).toHaveLength(3)
    expect(accounts.map((entry) => entry.name)).toEqual([
      'alice@example.com',
      'alice@example.com',
      'bob@example.com',
    ])
  })

  it('limitWays 跳过走第三方网关、外部云商或默认静态服务商且无已读限额的配置', () => {
    const gatewayClaude = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      account: { kind: 'gateway', label: 'Custom model gateway', email: null },
      limits: [],
    })
    const customProviderCodex = makeAgent({
      id: 'codex',
      harnessId: 'codex',
      account: null,
      usesCustomProvider: true,
      limits: [],
    })
    const officialClaude = makeAgent({
      id: 'claude-code~official',
      harnessId: 'claude-code',
      account: { kind: 'account', label: 'Claude Ultra', email: 'alice@example.com' },
      limits: [],
    })
    const ways = limitWays(
      [{ hostId: null, agents: [gatewayClaude, customProviderCodex, officialClaude] }],
      () => true,
    )
    expect([...ways.keys()]).toEqual([accountCardKey(accountKey(officialClaude)!)])
  })
})

describe('usageCards 零空卡白名单、同账号聚合与卡片分组排序', () => {
  const DAY = 24 * HOUR

  it('第三方网关、API Key、外部云商与静态第三方服务商绝不产生空卡，也不污染顶部提示', () => {
    const gatewayClaude = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: { kind: 'gateway', label: 'Custom model gateway', email: null },
      limits: [],
    })
    const externalClaude = makeAgent({
      id: 'claude-code~bedrock',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Bedrock',
      account: { kind: 'external', label: 'AWS Bedrock', email: null },
      limits: [],
    })
    const staticProviderCodex = makeAgent({
      id: 'codex',
      harnessId: 'codex',
      harnessName: 'Codex',
      name: 'Codex',
      account: null,
      usesCustomProvider: true,
      limits: [],
    })
    const pi = makeAgent({
      id: 'pi',
      harnessId: 'pi',
      harnessName: 'Pi',
      name: 'Pi',
      account: null,
      limits: [],
      capabilities: {
        ...makeAgent().capabilities,
        reports: false,
      },
    })
    const hosts: HostAgentList[] = [
      { hostId: null, agents: [gatewayClaude, externalClaude, staticProviderCodex, pi] },
    ]
    const result = usageCards(
      hosts,
      newestReadings(hosts),
      { '': ['claude-code', 'claude-code~bedrock', 'codex', 'pi'] },
      {},
      NOW,
    )
    expect(result.cards).toHaveLength(0)
    // 只有原生架构不支持限额的 Pi 进入轻量提示，第三方模型全部静默。
    expect(result.unreported.map((agent) => agent.id)).toEqual(['pi'])
  })

  it('双栖配置（官方订阅 + 默认第三方静态服务商）有官方额度时正常展示，无额度时不画空卡', () => {
    const hybridEmpty = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude Pro', email: 'empty@example.com' },
      usesCustomProvider: true,
      limits: [],
    })
    const hybridWithLimits = makeAgent({
      id: 'claude-code~with-limits',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Official',
      account: { kind: 'account', label: 'Claude Ultra', email: 'active@example.com' },
      usesCustomProvider: true,
      limits: [makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 62 })],
    })
    const hosts: HostAgentList[] = [{ hostId: null, agents: [hybridEmpty, hybridWithLimits] }]
    const result = usageCards(
      hosts,
      newestReadings(hosts),
      { '': ['claude-code', 'claude-code~with-limits'] },
      {},
      NOW,
    )
    expect(result.cards).toHaveLength(1)
    expect(result.cards[0]!.email).toBe('active@example.com')
  })

  it('同一账号不同读取阶段与多 Profile 合并为单卡，择优保留档位并兼容同名消歧', () => {
    const incomplete = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude', email: 'alice@example.com' },
      limits: [],
    })
    const complete = makeAgent({
      id: 'claude-code~second',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude Ultra', email: 'alice@example.com', tier: '20x' },
      limits: [makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 78 })],
    })
    const anotherAccount = makeAgent({
      id: 'claude-code~bob',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude Pro', email: 'bob@example.com' },
      limits: [makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 12 })],
    })
    const hosts: HostAgentList[] = [
      { hostId: null, agents: [incomplete, complete, anotherAccount] },
    ]
    const result = usageCards(hosts, newestReadings(hosts), {}, {}, NOW)
    expect(result.cards).toHaveLength(2)
    expect(result.cards[0]!.places).toHaveLength(2)
    expect(result.cards[0]!.plan).toBe('Claude Ultra')
    expect(result.cards[0]!.tier).toBe('Ultra')
    expect(result.cards[0]!.state).toBe('ready')
    expect(result.cards[0]!.name).toBe('alice@example.com')
    expect(result.cards[1]!.name).toBe('bob@example.com')
  })

  it('多模型多周期账号拆分为双栏宽卡，单池账号保持单卡', () => {
    const agyRings = cardRings(
      [
        makeLimit({
          window: 'seven_day_gemini',
          label: 'Weekly · Gemini',
          usedPercent: 63,
          resetsAt: NOW + 3 * DAY,
        }),
        makeLimit({
          window: 'five_hour_gemini',
          label: '5-hour · Gemini',
          usedPercent: 0,
          resetsAt: NOW + 4 * HOUR,
        }),
        makeLimit({
          window: 'seven_day_claude_and_gpt',
          label: 'Weekly · Claude and GPT',
          usedPercent: 69,
          resetsAt: NOW + 3 * DAY,
        }),
        makeLimit({
          window: 'five_hour_claude_and_gpt',
          label: '5-hour · Claude and GPT',
          usedPercent: 0,
          resetsAt: NOW + 4 * HOUR,
        }),
      ],
      NOW,
    )
    const agySections = cardSections(agyRings)
    expect(agySections.double).toBe(true)
    expect(agySections.sections.map((section) => section.heading)).toEqual([
      'Gemini',
      'Claude and GPT',
    ])

    const claudeRings = cardRings(
      [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 78,
          resetsAt: NOW + 3 * DAY,
        }),
        makeLimit({
          window: 'seven_day_fable',
          label: 'Weekly · Fable',
          usedPercent: 0,
          resetsAt: NOW + 3 * DAY,
        }),
      ],
      NOW,
    )
    const claudeSections = cardSections(claudeRings)
    expect(claudeSections.double).toBe(false)
    expect(claudeSections.sections).toHaveLength(1)
  })

  it('orderCardsForGrid 将双卡排在前面，风险排序下已用尽优先于高占比', () => {
    const lowSingle = makeAgent({
      id: 'codex',
      harnessId: 'codex',
      name: 'Codex',
      account: { kind: 'account', label: 'ChatGPT Free', email: 'a@example.com' },
      limits: [
        makeLimit({
          window: 'monthly',
          label: 'Monthly',
          usedPercent: 20,
          resetsAt: NOW + 10 * DAY,
        }),
      ],
    })
    const reachedSingle = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: { kind: 'account', label: 'Claude Ultra', email: 'b@example.com' },
      limits: [
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 100,
          state: 'reached',
          resetsAt: NOW + 3 * DAY,
        }),
      ],
    })
    const doubleCard = makeAgent({
      id: 'antigravity',
      harnessId: 'antigravity',
      name: 'Main',
      account: { kind: 'account', label: 'Google AI Ultra', email: 'c@example.com' },
      limits: [
        makeLimit({
          window: 'seven_day_gemini',
          label: 'Weekly · Gemini',
          usedPercent: 24,
          resetsAt: NOW + 3 * DAY,
        }),
        makeLimit({
          window: 'five_hour_gemini',
          label: '5-hour · Gemini',
          usedPercent: 2,
          resetsAt: NOW + 4 * HOUR,
        }),
      ],
    })
    const hosts: HostAgentList[] = [
      { hostId: null, agents: [lowSingle, reachedSingle, doubleCard] },
    ]
    const { cards } = usageCards(hosts, newestReadings(hosts), {}, {}, NOW)
    const ordered = orderCardsForGrid(cards, 'risk', NOW)
    expect(ordered.map((item) => item.card.name)).toEqual(['Main', 'Claude Code', 'Codex'])
  })

  it('nearestReset 优先展示有消耗的活跃窗口，windowPace 提高门槛防止周期初期误报', () => {
    const agy = makeAgent({
      id: 'antigravity',
      harnessId: 'antigravity',
      name: 'Main',
      account: { kind: 'account', label: 'Google AI Ultra', email: 'c@example.com' },
      limits: [
        makeLimit({
          window: 'five_hour_gemini',
          label: '5-hour · Gemini',
          usedPercent: 0,
          resetsAt: NOW + HOUR,
        }),
        makeLimit({
          window: 'seven_day_gemini',
          label: 'Weekly · Gemini',
          usedPercent: 65,
          resetsAt: NOW + 6 * HOUR,
        }),
      ],
    })
    const hosts: HostAgentList[] = [{ hostId: null, agents: [agy] }]
    const { cards } = usageCards(hosts, newestReadings(hosts), {}, {}, NOW)
    expect(nearestReset(cards, NOW)?.ring.limit.window).toBe('seven_day_gemini')

    expect(
      windowPace(
        makeLimit({ window: 'seven_day', usedPercent: 50, resetsAt: NOW + 7 * DAY * 0.9 }),
        NOW,
      )?.outAt,
    ).toBeNull()
    expect(
      windowPace(
        makeLimit({ window: 'seven_day', usedPercent: 30, resetsAt: NOW + 7 * DAY * 0.8 }),
        NOW,
      )?.outAt,
    ).toBeNull()
    expect(
      windowPace(
        makeLimit({ window: 'seven_day', usedPercent: 60, resetsAt: NOW + 7 * DAY * 0.75 }),
        NOW,
      )?.outAt,
    ).not.toBeNull()
  })
})
