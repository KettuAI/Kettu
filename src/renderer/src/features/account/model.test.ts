import { describe, expect, it } from 'vitest'
import type { AgentStatus, PlanLimit } from '@shared/agent-host'
import { onHost } from '@renderer/lib/host-paths'
import {
  accountAgents,
  focusUnidentifiedAccounts,
  newestReadings,
  ownKey,
  type HostAgentList,
} from '@renderer/lib/plan-readings'
import { resolveActiveHostId } from '@renderer/lib/active-host'
import {
  currentCard,
  hasModelGroups,
  planCards,
  resolvePlanRingCard,
  ringCard,
  ringCardRef,
  systemName,
} from './model'

const NOW = 1_764_000_000_000
const HOUR = 3_600_000
const REMOTE_HOST = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'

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

describe('account planCards and currentCard host-scoped behavior', () => {
  it('propagates hostScoped on focused unidentified cards and resolves fallback ownKey across hosts', () => {
    const hosts: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAgent(),
          makeAgent({
            id: 'antigravity',
            harnessId: 'antigravity',
            harnessName: 'Google Antigravity',
            name: 'Google Antigravity',
            account: { kind: 'account', label: 'Google AI Ultra', email: null },
            limits: [
              makeLimit({ window: 'five_hour_gemini', label: '5-hour · Gemini', usedPercent: 24 }),
            ],
          }),
        ],
      },
      {
        hostId: 'host-studio',
        agents: [
          makeAgent(),
          makeAgent({
            id: 'antigravity',
            harnessId: 'antigravity',
            harnessName: 'Google Antigravity',
            name: 'Google Antigravity',
            account: { kind: 'account', label: 'Google AI Ultra', email: null },
            limits: [
              makeLimit({ window: 'five_hour_gemini', label: '5-hour · Gemini', usedPercent: 76 }),
            ],
          }),
        ],
      },
    ]

    const focused = focusUnidentifiedAccounts(accountAgents(hosts, newestReadings(hosts)), null)
    const cards = planCards(focused, NOW)
    expect(cards).toHaveLength(2)

    const codex = cards.find((c) => c.agentId === 'codex')!
    const agy = cards.find((c) => c.agentId === 'antigravity')!
    expect(codex.hostScoped).toBe(false)
    expect(agy.hostScoped).toBe(true)
    expect(agy.hostId).toBeNull()

    // Exact match still wins
    expect(currentCard(cards, ownKey(null, 'antigravity'))?.key).toBe(ownKey(null, 'antigravity'))

    // A previously kept unidentified key from another host resolves to the newly focused card
    expect(currentCard(cards, ownKey('host-studio', 'antigravity'))?.key).toBe(
      ownKey(null, 'antigravity'),
    )

    // Identified account keys never fall back to another card
    expect(currentCard(cards, 'account:codex\nother@example.com\nChatGPT Plus\n')).toBeNull()
  })

  it('resolves the active host from the focused session, New session, or global page pane', () => {
    const remotePath = onHost(REMOTE_HOST, '/Users/alex/studio-api')
    const localPath = '/Users/alex/kettu-workbench'

    // Active session on remote host
    expect(
      resolveActiveHostId({
        main: { kind: 'session', sessionId: 's-remote' },
        focusedPaneView: { kind: 'session', sessionId: 's-remote', projectPath: remotePath },
        projectPath: localPath,
        sessionHost: (id) => (id === 's-remote' ? REMOTE_HOST : undefined),
      }),
    ).toBe(REMOTE_HOST)

    // Usage page stays anchored to the focused pane's host
    expect(
      resolveActiveHostId({
        main: { kind: 'usage' },
        focusedPaneView: { kind: 'session', sessionId: 's-remote', projectPath: remotePath },
        projectPath: localPath,
        sessionHost: (id) => (id === 's-remote' ? REMOTE_HOST : undefined),
      }),
    ).toBe(REMOTE_HOST)

    // New session with a local project resolves to local (null)
    expect(
      resolveActiveHostId({
        main: { kind: 'new', agentId: 'antigravity', noProject: false },
        focusedPaneView: {
          kind: 'new',
          agentId: 'antigravity',
          noProject: false,
          projectPath: localPath,
        },
        projectPath: localPath,
        sessionHost: () => undefined,
      }),
    ).toBeNull()

    // Launch with no project or host returns undefined for fallback selection
    expect(
      resolveActiveHostId({
        main: { kind: 'launch' },
        focusedPaneView: { kind: 'new', agentId: null, noProject: false, projectPath: null },
        projectPath: null,
        sessionHost: () => undefined,
      }),
    ).toBeUndefined()
  })
})

describe('ringCard strict per-agent visibility and OpenCode persisted fallback (#3188)', () => {
  it('hides the ring on agents without limits and clears kept instead of falling back to another agent', () => {
    const hosts: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAgent({
            id: 'claude-code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            name: 'Claude Code',
            account: {
              kind: 'account',
              label: 'Claude Max',
              tier: '5x',
              email: 'alex@example.com',
            },
            limits: [makeLimit({ usedPercent: 20 })],
          }),
          makeAgent({
            id: 'codex',
            harnessId: 'codex',
            harnessName: 'Codex',
            name: 'Codex',
            account: { kind: 'account', label: 'ChatGPT Plus', email: 'alex@example.com' },
            limits: [makeLimit({ usedPercent: 60 })],
          }),
          makeAgent({
            id: 'antigravity',
            harnessId: 'antigravity',
            harnessName: 'Google Antigravity',
            name: 'Google Antigravity',
            account: { kind: 'account', label: 'Google AI Ultra', email: null },
            limits: [],
          }),
        ],
      },
    ]

    const cards = planCards(accountAgents(hosts, newestReadings(hosts)), NOW)
    const claudeCard = cards.find((c) => c.agentId === 'claude-code')!

    const onClaude = resolvePlanRingCard(cards, claudeCard.key, null, true)
    expect(onClaude.card?.key).toBe(claudeCard.key)
    expect(onClaude.kept?.key).toBe(claudeCard.key)

    // A page without an agent keeps the last card shown, through a read that briefly lacks it.
    const onOverview = resolvePlanRingCard(cards, null, onClaude.kept, false)
    expect(onOverview.card?.key).toBe(claudeCard.key)
    const withoutClaude = cards.filter((c) => c.key !== claudeCard.key)
    const gap = resolvePlanRingCard(withoutClaude, null, onOverview.kept, false)
    expect(gap).toEqual({ card: null, kept: onOverview.kept })
    expect(resolvePlanRingCard(cards, null, gap.kept, false).card?.key).toBe(claudeCard.key)

    // An agent without limits shows nothing, not another agent's card, and leaves nothing to keep.
    const onAntigravity = resolvePlanRingCard(
      cards,
      ownKey(null, 'antigravity'),
      onOverview.kept,
      true,
    )
    expect(onAntigravity).toEqual({ card: null, kept: null })
    expect(resolvePlanRingCard(cards, null, onAntigravity.kept, false)).toEqual({
      card: null,
      kept: null,
    })

    // A session or New session whose agent is not known yet shows nothing either.
    expect(ringCard(cards, null, ringCardRef(claudeCard), true)).toBeNull()

    // A page without an agent and nothing kept shows nothing, not the first card.
    expect(ringCard(cards, null, null, false)).toBeNull()
  })

  it('follows the same host agent across account key enrichment without dropping the ring or switching to another agent', () => {
    const beforeAccount: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAgent({
            id: 'codex',
            harnessId: 'codex',
            account: null,
            limits: [makeLimit({ usedPercent: 18 })],
          }),
          makeAgent({
            id: 'claude-code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            name: 'Claude Code',
            account: { kind: 'account', label: 'Claude Pro', email: 'alex@example.com' },
            limits: [makeLimit({ usedPercent: 80 })],
          }),
        ],
      },
    ]
    const initialCards = planCards(accountAgents(beforeAccount, newestReadings(beforeAccount)), NOW)
    const initialCodex = initialCards.find((c) => c.agentId === 'codex')!
    expect(initialCodex.key).toBe(ownKey(null, 'codex'))

    // Account metadata arrives later and changes Codex's key from `/codex` to `account:codex...`.
    const afterAccount: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAgent({
            id: 'codex',
            harnessId: 'codex',
            account: { kind: 'account', label: 'ChatGPT Plus', email: 'alex@example.com' },
            limits: [makeLimit({ usedPercent: 18 })],
          }),
          makeAgent({
            id: 'claude-code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            name: 'Claude Code',
            account: { kind: 'account', label: 'Claude Pro', email: 'alex@example.com' },
            limits: [makeLimit({ usedPercent: 80 })],
          }),
        ],
      },
    ]
    const enrichedCards = planCards(accountAgents(afterAccount, newestReadings(afterAccount)), NOW)
    const enrichedCodex = enrichedCards.find((c) => c.agentId === 'codex')!
    expect(enrichedCodex.key).not.toBe(initialCodex.key)

    // On a page without an agent, the kept ref still finds the enriched Codex card.
    expect(ringCard(enrichedCards, null, ringCardRef(initialCodex), false)?.key).toBe(
      enrichedCodex.key,
    )

    // A different email on the same agent slot is another account: nothing shows, not Claude Code.
    const switchedAccount: HostAgentList[] = [
      {
        hostId: null,
        agents: [
          makeAgent({
            id: 'codex',
            harnessId: 'codex',
            account: { kind: 'account', label: 'ChatGPT Plus', email: 'other@example.com' },
            limits: [makeLimit({ usedPercent: 18 })],
          }),
          makeAgent({
            id: 'claude-code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            name: 'Claude Code',
            account: { kind: 'account', label: 'Claude Pro', email: 'alex@example.com' },
            limits: [makeLimit({ usedPercent: 80 })],
          }),
        ],
      },
    ]
    const switchedCards = planCards(
      accountAgents(switchedAccount, newestReadings(switchedAccount)),
      NOW,
    )
    expect(ringCard(switchedCards, null, ringCardRef(enrichedCodex), false)).toBeNull()
  })

  it('rebuilds OpenCode provider cards from persisted limits before providers refresh and keeps expired windows visible', () => {
    const expiredReset = NOW - 60_000
    const persistedOpenCode = makeAgent({
      id: 'opencode',
      harnessId: 'opencode',
      harnessName: 'OpenCode',
      name: 'OpenCode',
      account: { kind: 'external', label: 'Z.ai Coding Plan', email: null },
      providers: [],
      limits: [
        makeLimit({
          window: 'zai-coding-plan:five_hour',
          label: 'Z.ai Coding Plan · 5-hour',
          usedPercent: 45,
          resetsAt: expiredReset,
          observedAt: expiredReset - 60_000,
        }),
        makeLimit({
          window: 'zai-coding-plan:seven_day',
          label: 'Z.ai Coding Plan · Weekly',
          usedPercent: 30,
          resetsAt: NOW + 4 * 24 * HOUR,
        }),
      ],
    })
    const hosts: HostAgentList[] = [{ hostId: null, agents: [persistedOpenCode] }]
    const cards = planCards(accountAgents(hosts, newestReadings(hosts)), NOW)
    expect(cards).toHaveLength(1)
    expect(cards[0]!.key).toBe(`${ownKey(null, 'opencode')}:zai-coding-plan`)
    expect(cards[0]!.name).toBe('Z.ai Coding Plan')
    // Expired 5-hour window resets to 0% rather than disappearing, ordered outermost first.
    expect(cards[0]!.windows).toEqual([
      expect.objectContaining({ id: 'seven_day', percent: 30, level: 'ok' }),
      expect.objectContaining({ id: 'five_hour', percent: 0, level: 'ok' }),
    ])
  })
})

describe('planCards model-group and single-pool window ordering (#3556)', () => {
  it('groups Antigravity multi-window model pools in upstream order with weekly before 5-hour', () => {
    const antigravity = makeAgent({
      id: 'antigravity',
      harnessId: 'antigravity',
      harnessName: 'Google Antigravity',
      name: 'Google Antigravity',
      account: { kind: 'account', label: 'Google AI Ultra', email: 'alex@example.com' },
      limits: [
        makeLimit({
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 12,
          resetsAt: NOW + 5 * 24 * HOUR,
        }),
        makeLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 24,
          resetsAt: NOW + 3 * HOUR,
        }),
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 40,
          resetsAt: NOW + 5 * 24 * HOUR,
        }),
        makeLimit({
          window: 'five_hour_claude_and_gpt_models',
          label: '5-hour · Claude and GPT models',
          usedPercent: 60,
          resetsAt: NOW + 3 * HOUR,
        }),
      ],
    })

    const hosts: HostAgentList[] = [{ hostId: null, agents: [antigravity] }]
    const [card] = planCards(accountAgents(hosts, newestReadings(hosts)), NOW)
    expect(card).toBeDefined()
    expect(hasModelGroups(card!)).toBe(true)
    expect(card!.windows.map((w) => [w.id, w.model, w.percent])).toEqual([
      ['seven_day_gemini_models', 'Gemini Models', 12],
      ['five_hour_gemini_models', 'Gemini Models', 24],
      ['seven_day_claude_and_gpt_models', 'Claude and GPT models', 40],
      ['five_hour_claude_and_gpt_models', 'Claude and GPT models', 60],
    ])
  })

  it('regroups interleaved model-group limits and preserves expired-window reset handling', () => {
    const antigravity = makeAgent({
      id: 'antigravity',
      harnessId: 'antigravity',
      harnessName: 'Google Antigravity',
      name: 'Google Antigravity',
      account: { kind: 'account', label: 'Google AI Ultra', email: 'alex@example.com' },
      limits: [
        makeLimit({
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 85,
          resetsAt: NOW - 60_000,
          observedAt: NOW - 120_000,
          state: 'warning',
        }),
        makeLimit({
          window: 'five_hour_claude_and_gpt_models',
          label: '5-hour · Claude and GPT models',
          usedPercent: 75,
          resetsAt: NOW + 3 * HOUR,
        }),
        makeLimit({
          window: 'seven_day_gemini_models',
          label: 'Weekly · Gemini Models',
          usedPercent: 18,
          resetsAt: NOW + 5 * 24 * HOUR,
        }),
        makeLimit({
          window: 'seven_day_claude_and_gpt_models',
          label: 'Weekly · Claude and GPT models',
          usedPercent: 92,
          resetsAt: NOW + 5 * 24 * HOUR,
          state: 'warning',
        }),
      ],
    })

    const hosts: HostAgentList[] = [{ hostId: null, agents: [antigravity] }]
    const [card] = planCards(accountAgents(hosts, newestReadings(hosts)), NOW)
    expect(card!.windows.map((w) => [w.id, w.percent, w.level])).toEqual([
      ['seven_day_gemini_models', 18, 'ok'],
      ['five_hour_gemini_models', 0, 'ok'],
      ['seven_day_claude_and_gpt_models', 92, 'bad'],
      ['five_hour_claude_and_gpt_models', 75, 'warn'],
    ])
  })

  it('keeps Claude Code base pool outermost and preserves upstream order across per-model weekly slices', () => {
    const claude = makeAgent({
      id: 'claude-code',
      harnessId: 'claude-code',
      harnessName: 'Claude Code',
      name: 'Claude Code',
      account: {
        kind: 'account',
        label: 'Claude Max',
        tier: '5x',
        email: 'alex@example.com',
      },
      limits: [
        makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 30 }),
        makeLimit({
          window: 'seven_day',
          label: 'Weekly',
          usedPercent: 45,
          resetsAt: NOW + 4 * 24 * HOUR,
        }),
        makeLimit({
          window: 'seven_day_opus',
          label: 'Weekly · Opus',
          usedPercent: 60,
          resetsAt: NOW + 4 * 24 * HOUR,
        }),
        makeLimit({
          window: 'seven_day_sonnet',
          label: 'Weekly · Sonnet',
          usedPercent: 15,
          resetsAt: NOW + 4 * 24 * HOUR,
        }),
      ],
    })

    const hosts: HostAgentList[] = [{ hostId: null, agents: [claude] }]
    const [card] = planCards(accountAgents(hosts, newestReadings(hosts)), NOW)
    expect(hasModelGroups(card!)).toBe(false)
    expect(card!.windows.map((w) => [w.id, w.model])).toEqual([
      ['seven_day', null],
      ['seven_day_opus', 'Opus'],
      ['seven_day_sonnet', 'Sonnet'],
      ['five_hour', null],
    ])
  })

  it('orders multi-period plan-wide pools from longest to shortest (monthly, weekly, 5-hour)', () => {
    const codex = makeAgent({
      limits: [
        makeLimit({ window: 'five_hour', label: '5-hour', usedPercent: 10 }),
        makeLimit({ window: 'monthly', label: 'Monthly', usedPercent: 50 }),
        makeLimit({ window: 'seven_day', label: 'Weekly', usedPercent: 25 }),
      ],
    })
    const hosts: HostAgentList[] = [{ hostId: null, agents: [codex] }]
    const [card] = planCards(accountAgents(hosts, newestReadings(hosts)), NOW)
    expect(card!.windows.map((w) => w.id)).toEqual(['monthly', 'seven_day', 'five_hour'])
  })
})

describe('account systemName formatting', () => {
  it('strips trailing parenthetical details and normalizes legacy Windows 10.0 strings', () => {
    expect(systemName('macOS 26.1 (arm64)')).toBe('macOS 26.1')
    expect(systemName('Windows 11 (26300, x64)')).toBe('Windows 11')
    expect(systemName('Windows 10.0.26300 (x64)')).toBe('Windows 11')
    expect(systemName('Windows 10.0.19045 (x64)')).toBe('Windows 10')
    expect(systemName('Debian GNU/Linux 12 (bookworm) (x64)')).toBe(
      'Debian GNU/Linux 12 (bookworm)',
    )
  })
})
