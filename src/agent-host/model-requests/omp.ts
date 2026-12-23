// Reads an OMP session's requests from the `.jsonl` OMP keeps of it, as Pi's are, so they are
// there after a restart. Until OMP has written a request, or when the file cannot be read, the
// messages Kettu exchanged with it stand in. Secrets are masked as in Kettu's log.

import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import type { Env } from '../find-command'
import { t } from '../i18n'
import { ompTimes, ompTokens } from '../omp/session-log'
import { findOmpSessionFile } from '../omp/session-restore'
import { maskStrings, type Mask } from './mask'
import { piLogRequests } from './pi'
import {
  MEMORY_RAW_PREFIX,
  RECORD_RAW_PREFIX,
  tagPage,
  type ModelRequestsReader,
  type RequestsTarget,
} from './reader'

export function ompModelRequests(deps: {
  platform: Platform
  home: string
  env(agentId: AgentId): Promise<Env>
  /** The messages kept in memory. */
  memory: ModelRequestsReader
  mask: Mask
}): ModelRequestsReader {
  const { memory, mask } = deps
  const record = piLogRequests(
    { source: 'omp', tokens: ompTokens, times: ompTimes, mask },
    async (target: RequestsTarget) => {
      // Looked for each time: a session may go on in another file.
      const located = await findOmpSessionFile({
        sessionId: target.acpSessionId,
        cwd: target.cwd,
        env: await deps.env(target.agentId),
        home: deps.home,
        platform: deps.platform,
      })
      return located?.file ?? null
    },
  )

  return {
    async page(target, before) {
      if (before !== null) {
        const older = await record.page(target, before)
        // The messages in memory are no older part of what the file held.
        if (!older) throw new Error(t('modelRequest.noSessionFile'))
        return tagPage(older, RECORD_RAW_PREFIX)
      }
      const page = await record.page(target, null).catch(() => null)
      if (page?.turns.some((turn) => turn.requests.length > 0)) {
        return tagPage(page, RECORD_RAW_PREFIX)
      }
      const kept = await memory.page(target, null)
      if (page && !kept?.turns.length) return tagPage(page, RECORD_RAW_PREFIX)
      return kept && tagPage({ ...kept, turns: maskStrings(kept.turns, mask) }, MEMORY_RAW_PREFIX)
    },

    async summary(target) {
      const summary = await record.summary(target).catch(() => null)
      return summary?.requests ? summary : memory.summary(target)
    },

    async raw(target, raw, full) {
      const read = raw.startsWith(MEMORY_RAW_PREFIX)
        ? await memory.raw(target, raw.slice(MEMORY_RAW_PREFIX.length), full)
        : await record.raw(
            target,
            raw.startsWith(RECORD_RAW_PREFIX) ? raw.slice(RECORD_RAW_PREFIX.length) : raw,
            full,
          )
      return { ...read, records: maskStrings(read.records, mask) }
    },
  }
}
