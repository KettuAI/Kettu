import { describe, expect, it } from 'vitest'
import {
  backgroundWorkState,
  hasActiveBackgroundWork,
  isScheduledOnlyBackground,
  sessionBackgroundWorkState,
  type StillRunning,
} from './agent-host'
import {
  earliestScheduledFireAt,
  isQuotaLimitedTurn,
  isScheduledTask,
  resolveScheduledFireAt,
} from './scheduled-tasks'

describe('scheduled task classification and next-fire resolution', () => {
  it('separates waiting scheduled jobs from actively executing background work', () => {
    const scheduledOnly: StillRunning = {
      commands: 0,
      subagents: 0,
      scheduled: 1,
      nextScheduledAt: 1_800_000_000_000,
      reportsBack: true,
    }
    expect(backgroundWorkState(scheduledOnly)).toBe('scheduled')
    expect(isScheduledOnlyBackground(scheduledOnly)).toBe(true)
    expect(
      sessionBackgroundWorkState({
        status: 'ready',
        phase: null,
        stillRunning: scheduledOnly,
      }),
    ).toBe('scheduled')
    expect(
      hasActiveBackgroundWork({
        status: 'ready',
        phase: null,
        stillRunning: scheduledOnly,
      }),
    ).toBe(false)
    expect(
      hasActiveBackgroundWork({
        status: 'running',
        phase: 'waiting_background',
        stillRunning: scheduledOnly,
      }),
    ).toBe(false)

    const mixed: StillRunning = {
      commands: 1,
      subagents: 0,
      scheduled: 1,
      reportsBack: true,
    }
    expect(backgroundWorkState(mixed)).toBe('running')
    expect(isScheduledOnlyBackground(mixed)).toBe(false)
    expect(
      hasActiveBackgroundWork({
        status: 'ready',
        phase: null,
        stillRunning: mixed,
      }),
    ).toBe(true)

    expect(backgroundWorkState(null)).toBe('none')
    expect(
      sessionBackgroundWorkState({
        status: 'running',
        phase: 'waiting_background',
        stillRunning: null,
      }),
    ).toBe('none')
    // Older host without `stillRunning` falls back to `waiting_background`.
    expect(
      sessionBackgroundWorkState({
        status: 'running',
        phase: 'waiting_background',
        stillRunning: undefined,
      }),
    ).toBe('running')
  })

  it('resolves explicit timer/one-shot fireAt and computes next occurrence for cron jobs', () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0)
    expect(isScheduledTask({ schedule: { mode: 'timer', fireAt: now + 60_000 } })).toBe(true)
    expect(isScheduledTask({ schedule: { mode: 'cron', cron: '*/15 * * * *' } })).toBe(true)
    expect(isScheduledTask({ schedule: { mode: 'timeout', durationSeconds: 90 } })).toBe(false)
    expect(isScheduledTask({})).toBe(false)

    const cronNext = resolveScheduledFireAt(
      { mode: 'cron', cron: '*/15 * * * *', recurring: true },
      now,
    )
    expect(cronNext).toBe(now + 15 * 60_000)

    // Recurring cron with a stale past fireAt recomputes the next future occurrence.
    const refreshed = resolveScheduledFireAt(
      { mode: 'cron', cron: '*/15 * * * *', recurring: true, fireAt: now - 60_000 },
      now,
    )
    expect(refreshed).toBe(now + 15 * 60_000)

    // One-shot cron keeps its explicit fireAt.
    expect(
      resolveScheduledFireAt(
        { mode: 'cron', cron: '0 18 * * *', recurring: false, fireAt: now + 5_000 },
        now,
      ),
    ).toBe(now + 5_000)

    const earliest = earliestScheduledFireAt(
      [
        { status: 'running', schedule: { mode: 'timer', fireAt: now + 30 * 60_000 } },
        { status: 'running', schedule: { mode: 'cron', cron: '*/15 * * * *', recurring: true } },
        { status: 'completed', schedule: { mode: 'timer', fireAt: now + 1_000 } },
        { status: 'running', schedule: { mode: 'timeout', fireAt: now + 500 } },
      ],
      now,
    )
    expect(earliest).toBe(now + 15 * 60_000)

    expect(isQuotaLimitedTurn(null, now)).toBe(false)
    expect(isQuotaLimitedTurn({ reason: 'end_turn' }, now)).toBe(false)
    expect(isQuotaLimitedTurn({ reason: 'limit' }, now)).toBe(true)
    expect(isQuotaLimitedTurn({ reason: 'limit', limit: { resetsAt: now + 60_000 } }, now)).toBe(
      true,
    )
    expect(isQuotaLimitedTurn({ reason: 'limit', limit: { resetsAt: now - 1 } }, now)).toBe(false)
  })
})
