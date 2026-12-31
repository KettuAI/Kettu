// Loads the Bots ledger during startup and then verifies pending Bot work folder questions once
// the ledger can answer request states. Kept separate from AgentHost so the bounded startup step
// stays small and cleanup failures cannot block the late-success follow-up.

import { writeLog } from '@shared/log/process-log'

export interface StartupBotsHost {
  readonly bots: {
    load(options?: { deferChannelSync?: boolean }): Promise<void>
    recallBotWorkRequestsForSessions(sessionIds: readonly string[]): Promise<void>
  }
  readonly sessions: {
    pendingBotWorkFolderQuestionIds(): string[]
    recheckFolderQuestions(): void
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
    await host.bots.recallBotWorkRequestsForSessions(pending)
    if (stopping()) return
    host.sessions.recheckFolderQuestions()
  } catch (error) {
    writeLog('warn', 'host', `Could not clean stale Bot folder questions: ${String(error)}`)
  }
}
