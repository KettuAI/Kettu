// Sends a run's result to the chat its owner picked, and notes on the run's record what became of
// it. The notice of the run goes out either way.

import type { RunDelivery } from '@shared/routine-delivery'
import type { Routine, RoutineRun } from '@shared/routines'
import type { LogFn } from '../storage'
import type { RoutineCalls } from './calls'
import type { RoutineBotBridge } from './manager'
import { unstartedText } from './results'

interface Deliverer {
  bots: Pick<RoutineBotBridge, 'deliverResult'> | undefined
  log: LogFn
  now(): number
  note(params: RoutineCalls['deliver']['params']): Promise<RoutineRun | null>
}

/** Resolves with the run as its record now has it, or null when nothing was to be sent or noted. */
export async function deliverRun(
  { bots, log, now, note }: Deliverer,
  routine: Routine,
  run: RoutineRun,
  text: string,
): Promise<RoutineRun | null> {
  const { deliverTo } = routine
  const missed = run.status === 'failed' || run.status === 'timed_out'
  // One that never got a session is told all the same: nothing else in the chat would say so.
  const told = missed || (run.status === 'succeeded' && run.sessionId !== null)
  if (!deliverTo || !bots?.deliverResult || !told) return null
  const { direct, channelTitle, chatTitle } = deliverTo
  let delivery: RunDelivery
  try {
    delivery = await bots.deliverResult(
      { ...routine, deliverTo },
      run,
      run.sessionId ? text : unstartedText(run, text),
    )
  } catch (error) {
    delivery = { direct, channelTitle, chatTitle, state: 'failed', error: reason(error), at: now() }
  }
  try {
    return await note({ runId: run.id, delivery })
  } catch (error) {
    log('warn', `Could not note where a result went: ${reason(error)}`)
    return null
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
