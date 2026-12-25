// Unified held-turn lock toast shared by all six artifact kinds: names the agent writing or
// holding the piece, states that comments still work, and offers a one-press Follow action.

import type { TFunction } from 'i18next'
import { toast } from '@renderer/components/ui/toast'

export type HeldAction = 'edit' | 'delete'

export interface HeldLockNotice {
  agent: string | null
  where?: string | null
  /** True while the agent's call is actively writing this exact piece; false if it wrote earlier this turn. */
  live?: boolean
  action: HeldAction
  onFollow?: (() => void) | null
}

/** Shows the unified held-turn toast with an optional Follow action button. */
export function showHeldLockToast(t: TFunction<'artifacts'>, info: HeldLockNotice): void {
  const verb = t(info.action === 'delete' ? 'presence.held.verbDelete' : 'presence.held.verbEdit')
  let message: string
  if (!info.agent) {
    message = t('presence.held.unknown', { verb })
  } else if (info.where) {
    message = t(info.live ? 'presence.held.writingWhere' : 'presence.held.wroteWhere', {
      agent: info.agent,
      where: info.where,
      verb,
    })
  } else {
    message = t(info.live ? 'presence.held.writingWhole' : 'presence.held.wroteWhole', {
      agent: info.agent,
      verb,
    })
  }
  toast(
    message,
    info.onFollow
      ? {
          label: t('viewer.follow.follow'),
          onClick: info.onFollow,
        }
      : undefined,
    { tone: 'warning' },
  )
}
