import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlanLimit, SessionSummary } from '@shared/agent-host'
import type { GitStatus } from '@shared/git'
import { SPEED_BASIS, type OutputSpeed } from '@shared/output-speed'
import { DEFAULT_SETTINGS, type TurnUsageDisplay, type UsageIndicator } from '@shared/settings'
import type { AgentId, SessionView as ThreadSessionView, ThreadEntry } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { BotWorkBar } from '@renderer/features/session/bot-work-bar'
import { SessionView } from '@renderer/features/session/session-view'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentsStore } from '@renderer/stores/agents'
import { useGitStore } from '@renderer/stores/git'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const BOT_WORK_ID = 'bot-work-stats'
const USER_SESSION_ID = 'user-session-stats'
const PROJECT_PATH = '/Users/me/code/app'
const AGENT_ID = 'claude-code' as AgentId

function makeSpeed(rateTokens: number, ms: number): OutputSpeed {
  const rate = Math.round(((rateTokens * 1000) / ms) * 10) / 10
  return {
    basis: SPEED_BASIS,
    last: { tokens: rateTokens, ms, approx: false, firstTokenMs: 400 },
    recent: [{ rate, approx: false, tokens: rateTokens }],
    turn: { since: 1, tokens: rateTokens, ms, requests: 1, approx: 0 },
    session: { tokens: rateTokens, ms, requests: 1, approx: 0 },
  }
}

function makeLimits(now: number): PlanLimit[] {
  return [
    {
      window: '5h',
      label: '5-hour limit',
      usedPercent: 35,
      resetsAt: now + 3_600_000,
      state: 'ok',
      observedAt: now,
    },
  ]
}

function makeSummary(
  id: string,
  origin: 'bot_work' | 'user',
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  const base = useSessionsStore.getState().byId['running']!
  return {
    ...base,
    id,
    agentId: AGENT_ID,
    projectPath: PROJECT_PATH,
    scratch: false,
    title: origin === 'bot_work' ? 'Investigate build issue' : 'Regular session',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    parentId: null,
    origin,
    ...(origin === 'bot_work'
      ? {
          bot: {
            botId: 'release-bot',
            botName: 'Release Bot',
            role: 'work' as const,
            visibility: 'bot_private' as const,
          },
        }
      : { bot: undefined }),
    ...overrides,
  }
}

function seedThread(
  id: string,
  origin: 'bot_work' | 'user',
  sessionOverrides: Partial<ThreadSessionView> = {},
  entries: ThreadEntry[] = [],
): void {
  const session: ThreadSessionView = {
    id,
    acpSessionId: null,
    agentId: AGENT_ID,
    projectPath: PROJECT_PATH,
    status: 'ready',
    origin,
    parentId: null,
    title: id,
    commands: [],
    config: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        value: 'claude-sonnet-4-6',
        choices: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
      },
    ],
    usage: null,
    error: null,
    queue: [],
    queuePaused: false,
    turnStartedAt: null,
    turnStartUsed: null,
    createdAt: 1,
    updatedAt: 1,
    subagent: null,
    routine: null,
    ...(origin === 'bot_work'
      ? {
          bot: {
            botId: 'release-bot',
            botName: 'Release Bot',
            role: 'work' as const,
            visibility: 'bot_private' as const,
          },
        }
      : {}),
    ...sessionOverrides,
  }
  const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]))
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [id]: {
        status: 'ready',
        error: null,
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        plan: null,
        state: {
          order: entries.map((entry) => entry.id),
          byId,
          session,
        },
      } as never,
    },
  }))
}

function setUsageSettings(patch: {
  indicators?: UsageIndicator[]
  tokenUnit?: 'locale' | 'kmb'
  turnDisplay?: TurnUsageDisplay
}): void {
  useSettingsStore.setState((s) => ({
    settings: {
      ...s.settings,
      usage: {
        ...s.settings.usage,
        ...patch,
      },
    },
  }))
}

function seedAgentAccountAndLimits(limits: PlanLimit[]): void {
  useAgentsStore.setState((s) => ({
    byId: {
      ...s.byId,
      [AGENT_ID]: {
        ...s.byId[AGENT_ID]!,
        account: limits.length > 0 ? { kind: 'account', label: 'Pro', email: null } : null,
        limits,
      },
    },
  }))
}

function seedGitBranch(branch: string): void {
  const status: GitStatus = {
    projectPath: PROJECT_PATH,
    repo: { root: PROJECT_PATH, gitDir: `${PROJECT_PATH}/.git` },
    head: { branch, detached: false, oid: 'abc1234' },
    upstream: null,
    base: null,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
    },
    operation: null,
    commits: [],
    remote: null,
    defaultBranch: branch,
    push: null,
    lastFetchedAt: null,
    updatedAt: Date.now(),
    stale: false,
  }
  useGitStore.setState((s) => ({
    status: {
      ...s.status,
      [PROJECT_PATH]: status,
    },
  }))
}

let guard: ReturnType<typeof mountGuard>

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  useSettingsStore.setState({ settings: structuredClone(DEFAULT_SETTINGS) })
  seedGitBranch('main')
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  useThreadsStore.setState({ replicas: {} })
  guard.restore()
})

describe('Bot work session stats', () => {
  it('shows speed, cache, quota, cache hit, and context stats while running, updates live, and keeps final values when finished', async () => {
    const now = Date.now()
    seedAgentAccountAndLimits(makeLimits(now))
    setUsageSettings({ indicators: ['context', 'quota', 'reset', 'cacheHit'], tokenUnit: 'kmb' })

    const runningSummary = makeSummary(BOT_WORK_ID, 'bot_work', { status: 'running' })
    useSessionsStore.getState().upsertMany([runningSummary])
    seedThread(BOT_WORK_ID, 'bot_work', {
      status: 'running',
      turnStartedAt: now - 5_000,
      speed: makeSpeed(420, 10_000), // 42 tok/s
      usage: {
        used: 40_000,
        size: 200_000,
        cost: null,
        tokens: {
          input: 5_000,
          output: 1_200,
          thought: 0,
          cacheRead: 35_000,
          cacheWrite: 500,
          total: 41_700,
        },
        cache: { lastRequestAt: now - 30_000, ttl: 300_000 },
      },
      lastRequest: {
        at: now - 1_000,
        input: 1_000,
        output: 420,
        cacheRead: 9_000,
        cacheWrite: 0,
        ms: 10_000,
      },
      turnCache: {
        since: 1,
        at: now - 1_000,
        input: 1_000,
        cacheRead: 9_000,
        cacheWrite: 0,
        requests: 1,
      },
    })

    const { container, rerender } = render(
      <TooltipProvider>
        <BotWorkBar summary={runningSummary} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('BotWorkBar running with stats')

    // Original read-only bar controls stay intact and branch in tray stays static.
    expect(container.querySelector('.ks-bar')).not.toBeNull()
    expect(container.querySelector('.kettu-branch')?.hasAttribute('data-static')).toBe(true)

    // Speed, cache TTL, cache hit, plan quota, and context ring/percent render.
    const speedBtn = container.querySelector<HTMLButtonElement>('.kettu-tray-link--speed')
    expect(speedBtn).not.toBeNull()
    expect(speedBtn?.textContent).toContain('42')

    const cacheBtn = container.querySelector<HTMLButtonElement>('.kettu-tray-link--cache')
    expect(cacheBtn).not.toBeNull()

    expect(container.querySelector('.kettu-tray-hit')?.textContent).toContain('90%')
    expect(container.querySelector('.kettu-tray-quota')?.textContent).toContain('35%')
    expect(container.querySelector('.kettu-tray-context')?.textContent).toContain('20%')
    expect(container.querySelector('.kettu-tray-context')?.getAttribute('title')).toContain('40K')

    // Live updates while running reflect new speed and context usage.
    act(() => {
      seedThread(BOT_WORK_ID, 'bot_work', {
        status: 'running',
        turnStartedAt: now - 10_000,
        speed: makeSpeed(680, 10_000), // 68 tok/s
        usage: {
          used: 90_000,
          size: 200_000,
          cost: null,
          tokens: {
            input: 10_000,
            output: 2_000,
            thought: 0,
            cacheRead: 80_000,
            cacheWrite: 500,
            total: 92_500,
          },
          cache: { lastRequestAt: now - 10_000, ttl: 300_000 },
        },
        lastRequest: {
          at: now - 500,
          input: 500,
          output: 680,
          cacheRead: 9_500,
          cacheWrite: 0,
          ms: 10_000,
        },
      })
    })
    await settle()
    expect(container.querySelector('.kettu-tray-link--speed')?.textContent).toContain('68')
    expect(container.querySelector('.kettu-tray-context')?.textContent).toContain('45%')
    expect(container.querySelector('.kettu-tray-hit')?.textContent).toContain('95%')

    // Clicking speed, cache, and context meters opens the shared detail popovers.
    fireEvent.click(container.querySelector<HTMLButtonElement>('.kettu-tray-link--speed')!)
    await vi.waitFor(() => {
      expect(document.querySelector('.kettu-speed')).not.toBeNull()
    })

    fireEvent.click(container.querySelector<HTMLButtonElement>('.kettu-tray-link--cache')!)
    await vi.waitFor(() => {
      expect(document.querySelector('.kettu-cache')).not.toBeNull()
    })

    const contextBtn = container.querySelector<HTMLButtonElement>(
      '.kettu-tray-link--meter:not(.kettu-tray-link--speed):not(.kettu-tray-link--cache)',
    )!
    fireEvent.click(contextBtn)
    await vi.waitFor(() => {
      expect(document.querySelector('.kettu-ctx')).not.toBeNull()
      expect(document.querySelector('.kettu-ctx__model')?.textContent).toContain(
        'Claude Sonnet 4.6',
      )
    })
    guard.expectNoCrash('BotWorkBar popovers')

    // After finishing, the final readings remain visible.
    const finishedSummary = makeSummary(BOT_WORK_ID, 'bot_work', { status: 'ready' })
    act(() => {
      useSessionsStore.getState().upsertMany([finishedSummary])
      seedThread(BOT_WORK_ID, 'bot_work', {
        status: 'ready',
        turnStartedAt: null,
        speed: makeSpeed(680, 10_000),
        usage: {
          used: 90_000,
          size: 200_000,
          cost: null,
          tokens: {
            input: 10_000,
            output: 2_000,
            thought: 0,
            cacheRead: 80_000,
            cacheWrite: 500,
            total: 92_500,
          },
          cache: { lastRequestAt: now - 10_000, ttl: 300_000 },
        },
        lastRequest: {
          at: now - 500,
          input: 500,
          output: 680,
          cacheRead: 9_500,
          cacheWrite: 0,
          ms: 10_000,
        },
      })
    })
    rerender(
      <TooltipProvider>
        <BotWorkBar summary={finishedSummary} />
      </TooltipProvider>,
    )
    await settle()
    expect(container.querySelector('.kettu-tray-link--speed')?.textContent).toContain('68')
    expect(container.querySelector('.kettu-tray-context')?.textContent).toContain('45%')
    expect(container.querySelector('.kettu-tray-link--cache')).not.toBeNull()
  })

  it('hides indicators disabled by usage.indicators and respects usage.tokenUnit', async () => {
    const now = Date.now()
    seedAgentAccountAndLimits(makeLimits(now))
    const summary = makeSummary(BOT_WORK_ID, 'bot_work', { status: 'ready' })
    useSessionsStore.getState().upsertMany([summary])
    seedThread(BOT_WORK_ID, 'bot_work', {
      status: 'ready',
      usage: {
        used: 42_000,
        size: 200_000,
        cost: null,
        tokens: null,
      },
      lastRequest: {
        at: now - 1_000,
        input: 1_000,
        output: 300,
        cacheRead: 9_000,
        cacheWrite: 0,
        ms: 4_000,
      },
    })

    // Default indicators omit cacheHit; disabling quota leaves only context.
    setUsageSettings({ indicators: ['context'], tokenUnit: 'locale' })
    applyLanguage('zh-CN')

    const { container } = render(
      <TooltipProvider>
        <BotWorkBar summary={summary} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(container.querySelector('.kettu-tray-hit')).toBeNull()
    expect(container.querySelector('.kettu-tray-quota')).toBeNull()
    const contextEl = container.querySelector('.kettu-tray-context')
    expect(contextEl).not.toBeNull()
    expect(contextEl?.getAttribute('title')).toContain('4.2万')

    // Switching tokenUnit to kmb updates the formatted unit immediately.
    act(() => setUsageSettings({ indicators: ['context'], tokenUnit: 'kmb' }))
    await settle()
    expect(container.querySelector('.kettu-tray-context')?.getAttribute('title')).toContain('42K')

    // Turning off all indicators removes the context meter button completely.
    act(() => setUsageSettings({ indicators: [], tokenUnit: 'kmb' }))
    await settle()
    expect(container.querySelector('.kettu-tray-context')).toBeNull()
    expect(container.querySelector('.kettu-tray-quota')).toBeNull()
    expect(container.querySelector('.kettu-tray-hit')).toBeNull()
    const end = container.querySelector('.kettu-tray__group--end')
    expect([...(end?.children ?? [])].map((one) => one.className)).toEqual([
      expect.stringContaining('kettu-tray-link--ran'),
    ])
  })

  it('renders no meter buttons or zero placeholders when the agent reports no stats', async () => {
    seedAgentAccountAndLimits([])
    const summary = makeSummary(BOT_WORK_ID, 'bot_work', { status: 'ready' })
    useSessionsStore.getState().upsertMany([summary])
    seedThread(BOT_WORK_ID, 'bot_work', {
      status: 'ready',
      speed: undefined,
      usage: null,
      lastRequest: null,
      turnCache: null,
    })

    const { container } = render(
      <TooltipProvider>
        <BotWorkBar summary={summary} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('BotWorkBar without stats')

    expect(container.querySelector('.kettu-tray-link--speed')).toBeNull()
    expect(container.querySelector('.kettu-tray-link--cache')).toBeNull()
    expect(container.querySelector('.kettu-tray-context')).toBeNull()
    expect(container.querySelector('.kettu-tray-quota')).toBeNull()
    expect(container.querySelector('.kettu-tray-hit')).toBeNull()
    expect(container.querySelector('.kettu-tray__group--end')?.textContent).toBe(
      'Claude Sonnet 4.6',
    )
  })

  it('honors usage.turnDisplay in Bot work SessionView replies and leaves ordinary sessions unchanged', async () => {
    const now = Date.now()
    seedAgentAccountAndLimits([])
    setUsageSettings({
      indicators: ['context', 'quota', 'reset'],
      tokenUnit: 'kmb',
      turnDisplay: 'cost',
    })

    const entries: ThreadEntry[] = [
      {
        kind: 'user',
        id: 'u1',
        at: now - 10_000,
        content: [{ type: 'text', text: 'Check tests' }],
      },
      {
        kind: 'agent',
        id: 'a1',
        at: now - 5_000,
        markdown: 'All tests passed.',
        streaming: false,
        attachments: [],
      },
      {
        kind: 'turn_end',
        id: 'e1',
        stopReason: 'end_turn',
        durationMs: 4_000,
        usage: {
          models: [
            {
              model: 'claude-sonnet-4-6',
              input: 2_000,
              output: 500,
              cacheRead: 7_500,
              cacheWrite: 0,
              costUsd: 0.042,
            },
          ],
          costUsd: 0.042,
          subscription: false,
        },
      },
    ]

    const botWorkSummary = makeSummary(BOT_WORK_ID, 'bot_work', { status: 'ready' })
    const userSummary = makeSummary(USER_SESSION_ID, 'user', { status: 'ready' })
    useSessionsStore.getState().upsertMany([botWorkSummary, userSummary])
    const sharedSessionStats: Partial<ThreadSessionView> = {
      status: 'ready',
      speed: makeSpeed(500, 10_000),
      usage: { used: 50_000, size: 200_000, cost: null, tokens: null },
    }
    seedThread(BOT_WORK_ID, 'bot_work', sharedSessionStats, entries)
    seedThread(USER_SESSION_ID, 'user', sharedSessionStats, entries)

    const botView = render(
      <TooltipProvider>
        <SessionView sessionId={BOT_WORK_ID} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('Bot work SessionView')

    // Bot work view shows ComposerFoot stats and ReplyFooter turn usage per usage.turnDisplay.
    expect(botView.container.querySelector('.kettu-tray-link--speed')?.textContent).toContain('50')
    expect(botView.container.querySelector('.kettu-tray-context')?.textContent).toContain('25%')
    const turnCostBtn = botView.container.querySelector<HTMLButtonElement>('.ks-reply-foot__cost')
    expect(turnCostBtn).not.toBeNull()
    expect(turnCostBtn?.textContent).toContain('$0.04')

    act(() => setUsageSettings({ turnDisplay: 'tokens' }))
    await settle()
    expect(botView.container.querySelector('.ks-reply-foot__cost')?.textContent).toContain('10K')

    act(() => setUsageSettings({ turnDisplay: 'both' }))
    await settle()
    const bothText = botView.container.querySelector('.ks-reply-foot__cost')?.textContent ?? ''
    expect(bothText).toContain('10K')
    expect(bothText).toContain('$0.04')

    botView.unmount()

    // Ordinary user session continues rendering the exact same footer stats and interactive branch link.
    const userView = render(
      <TooltipProvider>
        <SessionView sessionId={USER_SESSION_ID} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('Ordinary SessionView')

    expect(userView.container.querySelector('.kettu-tray-link--speed')?.textContent).toContain('50')
    expect(userView.container.querySelector('.kettu-tray-context')?.textContent).toContain('25%')
    expect(userView.container.querySelector('button.kettu-branch')).not.toBeNull()
  })
})
