// Render smoke tests for Kimi Code native Goal header chip, 356 px popover,
// continuation-gap / inherited-paused composer bars, and active-goal stop dropdown.

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PortRequestError } from '@shared/port-rpc'
import { computeGoalBudget, type SessionGoal } from '@shared/session-goal'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { GoalComposerBar, GoalStopButton } from '@renderer/features/session/composer/goal-bar'
import { GoalChip } from '@renderer/features/session/goal-chip'
import { GoalPanel } from '@renderer/features/session/goal-panel'
import { applyLanguage } from '@renderer/lib/i18n'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

let guard: ReturnType<typeof mountGuard>
let originalAgents: typeof window.kettu.agents
let rpcCalls: Array<{ method: string; params: unknown }>

function makeGoal(overrides: Partial<SessionGoal> = {}): SessionGoal {
  return {
    goalId: 'goal-1',
    objective: 'Refactor authentication middleware and add coverage',
    completionCriterion: 'All auth unit and integration tests pass with zero warnings',
    status: 'active',
    turnsUsed: 4,
    tokensUsed: 48_000,
    wallClockMs: 135_000,
    wallClockResumedAt: null,
    budget: computeGoalBudget(
      { tokenBudget: 120_000, turnBudget: 12, wallClockBudgetMs: null },
      { tokensUsed: 48_000, turnsUsed: 4, wallClockMs: 135_000 },
    ),
    terminalReason: null,
    actor: 'model',
    updatedAt: 1_770_000_000_000,
    ...overrides,
  }
}

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  guard = mountGuard()
  originalAgents = window.kettu.agents
  rpcCalls = []
  Object.assign(window.kettu, {
    agents: {
      ...originalAgents,
      request: vi.fn(async (method: string, params: unknown) => {
        rpcCalls.push({ method, params })
        return null
      }),
    },
  })
})

afterEach(() => {
  cleanup()
  Object.assign(window.kettu, { agents: originalAgents })
  vi.restoreAllMocks()
  guard.restore()
})

describe('Kimi Code native Goal desktop UI', () => {
  it('renders header GoalChip and opens the lazy 356 px popover with token-budget fallback', async () => {
    const goal = makeGoal()
    const { getByTestId } = render(
      <TooltipProvider>
        <GoalChip sessionId="s-kimi" goal={goal} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    const trigger = getByTestId('goal-chip-trigger')
    expect(trigger.getAttribute('data-status')).toBe('active')
    expect(trigger.textContent).toContain('Refactor authentication middleware')

    fireEvent.click(trigger)
    await settle()

    await waitFor(() => {
      expect(document.querySelector('[data-testid="goal-popover-body"]')).not.toBeNull()
    })

    const body = document.querySelector('[data-testid="goal-popover-body"]')!
    expect(body.textContent).toContain('Refactor authentication middleware')
    expect(body.textContent).toContain('Token budget')
    expect(body.textContent).toContain('40%')

    fireEvent.click(document.querySelector('[data-testid="goal-action-pause"]')!)
    await waitFor(() => {
      expect(rpcCalls).toContainEqual({
        method: 'sessions.goalAction',
        params: { sessionId: 's-kimi', action: 'pause' },
      })
    })
    guard.expectNoCrash('GoalChip + lazy GoalPanel')
  })

  it('renders segmented per-criterion progress when criteria include completion booleans', async () => {
    const goal = makeGoal({
      status: 'paused',
      terminalReason: 'Paused after interruption',
      actor: 'user',
      criteria: [
        { text: 'Migrate session middleware', completed: true },
        { text: 'Add rate-limit tests', completed: false },
      ],
    })
    const { getByTestId } = render(
      <TooltipProvider>
        <GoalPanel sessionId="s-kimi" goal={goal} open />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(getByTestId('goal-criteria-list').textContent).toContain('Migrate session middleware')
    expect(getByTestId('goal-terminal-reason').textContent).toContain('Paused after interruption')
    expect(getByTestId('goal-popover-body').textContent).toContain('1/2')

    fireEvent.click(getByTestId('goal-action-resume'))
    await waitFor(() => {
      expect(rpcCalls).toContainEqual({
        method: 'sessions.goalAction',
        params: { sessionId: 's-kimi', action: 'resume' },
      })
    })
    guard.expectNoCrash('GoalPanel per-criterion progress')
  })

  it('renders continuation-gap pause bar and inherited-paused confirmation bar above composer', async () => {
    const activeGoal = makeGoal({ status: 'active' })
    const { getByTestId, rerender, queryByTestId } = render(
      <TooltipProvider>
        <GoalComposerBar sessionId="s-kimi" goal={activeGoal} running={false} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    expect(getByTestId('goal-gap-bar')).toBeTruthy()
    fireEvent.click(getByTestId('goal-gap-pause'))
    await waitFor(() => {
      expect(rpcCalls).toContainEqual({
        method: 'sessions.goalAction',
        params: { sessionId: 's-kimi', action: 'pause' },
      })
    })

    // While a turn is actively running, the continuation-gap bar hides.
    rerender(
      <TooltipProvider>
        <GoalComposerBar sessionId="s-kimi" goal={activeGoal} running />
      </TooltipProvider>,
    )
    expect(queryByTestId('goal-gap-bar')).toBeNull()

    // Inherited paused goal shows explicit Resume / Clear confirmation bar.
    const inheritedGoal = makeGoal({ status: 'paused', inherited: true })
    rerender(
      <TooltipProvider>
        <GoalComposerBar sessionId="s-kimi" goal={inheritedGoal} running={false} />
      </TooltipProvider>,
    )
    expect(getByTestId('goal-inherited-bar')).toBeTruthy()
    fireEvent.click(getByTestId('goal-inherited-clear'))
    await waitFor(() => {
      expect(rpcCalls).toContainEqual({
        method: 'sessions.goalAction',
        params: { sessionId: 's-kimi', action: 'cancel' },
      })
    })
    guard.expectNoCrash('GoalComposerBar')
  })

  it('exposes Stop and pause goal and Cancel goal (without Stop this turn only) in GoalStopButton', async () => {
    const onStopAndPause = vi.fn()
    const onCancelGoal = vi.fn()
    const { getByTestId } = render(
      <TooltipProvider>
        <GoalStopButton onStopAndPause={onStopAndPause} onCancelGoal={onCancelGoal} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    // Main stop button defaults to Stop and pause goal.
    fireEvent.click(getByTestId('goal-stop-button'))
    expect(onStopAndPause).toHaveBeenCalledTimes(1)

    // Dropdown has exactly Stop and pause goal + Cancel goal (no "Stop this turn only").
    fireEvent.click(getByTestId('goal-stop-menu-trigger'))
    await waitFor(() => {
      expect(document.querySelector('[data-testid="goal-stop-menu"]')).not.toBeNull()
    })
    const menu = document.querySelector('[data-testid="goal-stop-menu"]')!
    expect(menu.textContent).toContain('Stop and pause goal')
    expect(menu.textContent).toContain('Cancel goal')
    expect(menu.textContent).not.toMatch(/Stop this turn only/i)

    fireEvent.click(document.querySelector('[data-testid="goal-stop-option-cancel"]')!)
    expect(onCancelGoal).toHaveBeenCalledTimes(1)
    guard.expectNoCrash('GoalStopButton')
  })

  it('falls back to sessions.cancel on v0.1.111 unknown_method for Goal pause and shows an upgrade prompt for resume (#13486)', async () => {
    Object.assign(window.kettu, {
      agents: {
        ...originalAgents,
        request: vi.fn(async (method: string, params: unknown) => {
          rpcCalls.push({ method, params })
          if (method === 'sessions.goalAction') {
            throw new PortRequestError({
              code: 'unknown_method',
              message: 'Unknown method "sessions.goalAction"',
            })
          }
          return null
        }),
      },
    })

    const onError = vi.fn()
    const activeGoal = makeGoal({ status: 'active' })
    const { getByTestId, rerender } = render(
      <TooltipProvider>
        <GoalComposerBar sessionId="s-kimi" goal={activeGoal} running={false} onError={onError} />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()

    // Pause degrades seamlessly to sessions.cancel with no error banner.
    fireEvent.click(getByTestId('goal-gap-pause'))
    await waitFor(() => {
      expect(rpcCalls).toContainEqual({
        method: 'sessions.cancel',
        params: { sessionId: 's-kimi' },
      })
    })
    expect(onError).not.toHaveBeenCalled()

    // Resume on an older host shows a clear upgrade prompt mentioning 0.1.112 instead of raw Unknown method.
    const inheritedGoal = makeGoal({ status: 'paused', inherited: true })
    rerender(
      <TooltipProvider>
        <GoalComposerBar
          sessionId="s-kimi"
          goal={inheritedGoal}
          running={false}
          onError={onError}
        />
      </TooltipProvider>,
    )
    fireEvent.click(getByTestId('goal-inherited-resume'))
    await waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1)
    })
    expect(onError.mock.calls[0]![0]).toContain('0.1.112')
    expect(onError.mock.calls[0]![0]).not.toContain('Unknown method')
    guard.expectNoCrash('GoalComposerBar cross-version fallback')
  })
})
