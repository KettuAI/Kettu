// Which runs are sent to the chat a Routine reports to, and what one says that never got a session.

import { describe, expect, it, vi } from 'vitest'
import type { RoutineDelivery, RunDelivery } from '@shared/routine-delivery'
import type { Routine, RoutineRun } from '@shared/routines'
import { deliverRun } from './deliver'

const TO = { botId: 'bot-1', direct: true, channelTitle: 'Chat', chatTitle: null }
const routine = { id: 'r-1', name: 'Daily', deliverTo: TO as RoutineDelivery } as Routine

async function deliver(over: Partial<RoutineRun>, text: string) {
  const run = {
    id: 'run-1',
    status: 'failed',
    sessionId: null,
    scheduledFor: new Date(2026, 11, 24, 9, 5).getTime(),
    startedAt: null,
    endedAt: null,
    ...over,
  } as RoutineRun
  type Send = (routine: Routine, run: RoutineRun, text: string) => Promise<RunDelivery>
  const deliverResult = vi.fn<Send>(async () => ({
    direct: true,
    channelTitle: 'Chat',
    chatTitle: null,
    state: 'sent',
    at: 5,
  }))
  const note = vi.fn(async () => run)
  await deliverRun(
    { bots: { deliverResult }, log: () => {}, now: () => 5, note },
    routine,
    run,
    text,
  )
  return { said: deliverResult.mock.calls[0]?.[2], note }
}

describe('a run without a session', () => {
  it.each(['failed', 'timed_out'] as const)('is told and noted when it %s', async (status) => {
    const { said, note } = await deliver({ status }, 'No such folder')
    expect(said).toMatch(/^Run of .*24.*09:05\n\nNo such folder$/)
    expect(note).toHaveBeenCalledWith({
      runId: 'run-1',
      delivery: expect.objectContaining({ state: 'sent' }) as RunDelivery,
    })
  })

  it('never points to a session for the rest of a long reason', async () => {
    const { said } = await deliver({}, 'x'.repeat(100_000))
    expect(said!.length).toBeLessThan(1_100)
  })

  it.each(['succeeded', 'skipped', 'cancelled'] as const)('is not told when %s', async (status) => {
    const { said, note } = await deliver({ status }, 'Done')
    expect(said).toBeUndefined()
    expect(note).not.toHaveBeenCalled()
  })
})

it('says only what it found when it has a session', async () => {
  expect((await deliver({ sessionId: 's-1' }, 'Upstream 500')).said).toBe('Upstream 500')
})
