// Which archived `bot_work` sessions stay out of the full-text search index.

import type { SessionRecord } from '../storage'

/**
 * Whether `record` should be excluded from the derived full-text search index (`search-*.db`).
 * Excludes archived `bot_work` sessions (and `subagent` descendants owned by an archived `bot_work`
 * root) when `excludeArchivedBotWork` is enabled, while never excluding user sessions, Bot
 * main/sibling chats, routines, workflow tasks, or active (unarchived) `bot_work` sessions.
 */
export function isBotWorkSearchExcluded(
  record: SessionRecord,
  options: {
    excludeArchivedBotWork: boolean
    isArchived: (record: SessionRecord) => boolean
    parentOf: (parentId: string) => SessionRecord | undefined
  },
): boolean {
  if (!options.excludeArchivedBotWork) return false
  if (record.bot?.role === 'main') return false
  if (record.origin === 'bot_work') {
    return options.isArchived(record)
  }
  if (record.origin !== 'subagent') return false
  if (!options.isArchived(record)) return false

  // Only exclude subagents whose owning root ancestor is a `bot_work` session.
  let current: SessionRecord | undefined = record
  const seen = new Set<string>()
  while (current && current.origin === 'subagent' && current.parentId !== null) {
    if (seen.has(current.id)) return false
    seen.add(current.id)
    current = options.parentOf(current.parentId)
  }
  return current !== undefined && current.origin === 'bot_work' && current.bot?.role !== 'main'
}
