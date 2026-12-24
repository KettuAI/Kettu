// Which changes a Bot may make to itself without a card: those that give it nothing more.

import { normalizeBotLimits, type BotChanges, type BotLimits, type BotView } from '@shared/bots'
import { onlyTakesTools } from './tool-list-args'

/** Whether a single limit field was kept the same or strictly tightened (never loosened). */
function isTightenedLimit(before: number | null, after: number | null): boolean {
  if (before === after) return true
  if (after === null) return false
  if (before === null) return true
  return after <= before
}

/** Whether all limit fields in `after` are strictly tightened or unchanged relative to `before`. */
function isStrictlyTightenedLimits(before: BotLimits, after: BotLimits): boolean {
  return (
    isTightenedLimit(before.maxConcurrent, after.maxConcurrent) &&
    isTightenedLimit(before.maxDaily, after.maxDaily) &&
    isTightenedLimit(before.timeLimitMinutes, after.timeLimitMinutes) &&
    isTightenedLimit(before.maxUnattendedRounds, after.maxUnattendedRounds) &&
    isTightenedLimit(before.inactivityLimitMinutes ?? null, after.inactivityLimitMinutes ?? null)
  )
}

const NON_PRIVILEGE_SELF_UPDATE_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'handle',
  'description',
  'avatar',
  'roleMarkdown',
  'model',
  'effort',
  'limits',
  'showWorkInProjects',
  'toolsEdit',
  'installedTools',
])

/**
 * Whether a `update_bot` change set is a non-privilege self-update eligible for direct apply
 * by an owner-direct Full-access `bot_main` session.
 */
export function isNonPrivilegeSelfUpdate(
  callerBotId: string | null,
  existing: BotView,
  changes: BotChanges,
): boolean {
  if (!callerBotId || existing.id !== callerBotId) return false
  if (changes.grants !== undefined || changes.agentId !== undefined) return false
  if (!onlyTakesTools(changes)) return false
  const keys = Object.keys(changes).filter((k) => k !== 'expectedRoleHash')
  if (keys.length === 0) return false
  for (const key of keys) {
    if (!NON_PRIVILEGE_SELF_UPDATE_FIELDS.has(key)) return false
  }
  if (changes.limits !== undefined) {
    const nextLimits = normalizeBotLimits({ ...existing.limits, ...changes.limits })
    if (!isStrictlyTightenedLimits(existing.limits, nextLimits)) return false
  }
  return true
}
