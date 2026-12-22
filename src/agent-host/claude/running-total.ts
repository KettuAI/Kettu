// The running total of a session, read from its log. Claude Code writes one when a process ends
// and goes on from it when the session is resumed, so the first turn after that is told apart from
// everything before it by the last one there.

import { eachLine, openLog } from '../usage/lines'
import type { ModelUsage } from './sdk'

const PREFIX = '{"type":"cost-state"'

/** The last running total `sessionId` left in its log, by model; null when there is none. */
export async function lastRunningTotal(
  file: string,
  sessionId: string,
): Promise<Record<string, ModelUsage> | null> {
  const log = await openLog(file)
  let last: Record<string, ModelUsage> | null = null
  await eachLine(
    log.source,
    0,
    (text) => {
      if (!text.startsWith(PREFIX)) return
      try {
        const line = JSON.parse(text) as { sessionId?: unknown; modelUsage?: unknown }
        if (line.sessionId !== sessionId) return
        if (line.modelUsage && typeof line.modelUsage === 'object') {
          last = line.modelUsage as Record<string, ModelUsage>
        }
      } catch {
        // A line being written; the one before it still stands.
      }
    },
    { contains: PREFIX },
  )
  return last
}
