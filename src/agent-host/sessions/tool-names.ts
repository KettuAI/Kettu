import { t } from '../i18n'
import type { ToolNames } from './live'

/**
 * How the tools differ after a restart, in words; '' when they do not, and null while any
 * server's are unknown, since a count without them would be wrong.
 */
export function toolChange(before: ToolNames | null, after: ToolNames | null): string | null {
  if (!before || !after) return null
  let added = 0
  let removed = 0
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const was = before.has(id) ? before.get(id) : []
    const is = after.has(id) ? after.get(id) : []
    if (!was || !is) return null
    added += is.filter((name) => !was.includes(name)).length
    removed += was.filter((name) => !is.includes(name)).length
  }
  const fewer = removed > 0 ? t('notice.restarted.fewer', { count: removed }) : ''
  if (added === 0) return fewer
  return fewer
    ? fewer + t('notice.restarted.andMore', { count: added })
    : t('notice.restarted.more', { count: added })
}
