// What the routines ask of the Bots.

import type { BotManager } from '../bots/manager'
import type { RoutineBotBridge } from '../routines/manager'

/** `bots` is read at each call, since the routines are made before the Bots. */
export function routineBots(bots: () => BotManager): RoutineBotBridge {
  return {
    resolveAgent: (botId, routine) => bots().resolveRoutineAgent(botId, routine),
    limitOf: (botId) => bots().routineLimit(botId),
    prepareRun: (botId, routine) => bots().prepareRoutineRun(botId, routine),
    recordRun: (params) => bots().recordRoutineRun(params),
    notifyRunEnded: (botId, routine, run) => bots().notifyRoutineRunEnded(botId, routine, run),
    hasOpenChildWork: (botId, runId) => bots().hasOpenRoutineChildWork(botId, runId),
    settledChildWorkOutcome: (botId, runId) => bots().settledRoutineChildWorkOutcome(botId, runId),
    deliverResult: (routine, run, text) => bots().routineResults.send(routine, run, text),
  }
}
