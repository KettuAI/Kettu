// Loads the Bots ledger during startup and then verifies pending Bot work folder questions once
// the ledger can answer request states. Kept separate from AgentHost so the bounded startup step
// stays small and cleanup failures cannot block the late-success follow-up.

import { writeLog } from '@shared/log/process-log'
import type { BoundedStepResult, StartupRunner } from './startup'

export interface StartupBotsHost {
  readonly bots: {
    load(options?: { deferChannelSync?: boolean }): Promise<void>
    recallBotWorkRequestsForSessions(
      sessionIds: readonly string[],
      stopping?: () => boolean,
    ): Promise<void>
    syncChannels(): Promise<void>
  }
  readonly sessions: {
    pendingBotWorkFolderQuestionIds(): string[]
    recheckFolderQuestions(sessionIds?: readonly string[]): void
  }
}

export async function loadBotsForStartup(
  host: StartupBotsHost,
  stopping: () => boolean,
): Promise<void> {
  await host.bots.load({ deferChannelSync: true })
  if (stopping()) return
  try {
    const pending = host.sessions.pendingBotWorkFolderQuestionIds()
    if (pending.length === 0) return
    await host.bots.recallBotWorkRequestsForSessions(pending, stopping)
    if (stopping()) return
    host.sessions.recheckFolderQuestions()
  } catch (error) {
    writeLog('warn', 'host', `Could not clean stale Bot folder questions: ${String(error)}`)
  }
}

export async function startBots(
  startup: Pick<StartupRunner, 'run'>,
  host: StartupBotsHost,
  housekeeping: { sendFolders(): void },
  stopping: () => boolean,
): Promise<BoundedStepResult<void>> {
  return startup.run('bots', () => loadBotsForStartup(host, stopping), {
    onLateSuccess: () => {
      if (stopping()) return
      housekeeping.sendFolders()
      void host.bots.syncChannels()
    },
  })
}
