// The sent copies of attachments the sessions refer to beyond their stored threads: threads in
// memory, whose last messages are not stored yet, and queued, set-aside and returned messages.

import type { SessionSentRefs } from '../sent-copies'
import type { LoadStatus, SessionRecord } from '../storage'
import { addSentHashes } from '../threads/sent-refs'
import type { Live } from './live'

export interface SentRefsHost {
  /** How the session list and the returned messages were read. */
  statuses: readonly LoadStatus[]
  records: ReadonlyMap<string, SessionRecord>
  live: ReadonlyMap<string, Live>
  /** Other messages kept in memory. */
  kept: Iterable<unknown>
}

/** Bytes in base64, which hold no path. */
const BYTES: ReadonlySet<string> = new Set(['data', 'thumb'])

function addFrom(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') addSentHashes(value, into)
  else if (Array.isArray(value)) for (const item of value) addFrom(item, into)
  else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) if (!BYTES.has(key)) addFrom(item, into)
  }
}

export function sessionSentRefs(host: SentRefsHost): SessionSentRefs {
  const hashes = new Set<string>()
  const stored = new Set<string>()
  for (const record of host.records.values()) {
    addFrom([record.queue, record.pendingInterSession, record.rewound], hashes)
    const live = host.live.get(record.id)
    // A session that never reached its agent stores no thread, and sent nothing.
    if (record.hasMessages && record.acpSessionId && (!live || live.replaying)) {
      stored.add(record.id)
    }
  }
  for (const live of host.live.values()) {
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'user') addFrom(entry.content, hashes)
    }
    for (const { entry } of live.setAside ?? []) {
      if (entry.kind === 'user') addFrom(entry.content, hashes)
    }
    addFrom(
      [
        live.thread.session.queue,
        live.pendingInterSession,
        live.first?.content,
        live.turn?.content,
        live.turn?.written,
      ],
      hashes,
    )
  }
  for (const message of host.kept) addFrom(message, hashes)
  const lost = host.statuses.find((status) => status === 'corrupt' || status === 'newer')
  return { status: lost ?? host.statuses[0]!, hashes, stored }
}
