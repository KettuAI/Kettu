// Plan-mode exit approval options and payload parsing for Pi sessions.

import type { PermissionOption } from '@shared/thread'
import { t } from '../i18n'
import { PI_MODE_KEYS } from './options'

/** Non-plan execution modes offered on Pi's Plan approval card, matching Claude Code and agy. */
export const EXIT_PLAN_BUILD_MODES: Readonly<Record<string, 'default' | 'accept-edits' | 'auto'>> =
  {
    'exit-plan-default': 'default',
    'exit-plan-accept-edits': 'accept-edits',
    'exit-plan-auto': 'auto',
  }

export const KEEP_PLANNING_OPTION_ID = 'keep_planning'

export function buildPiPlanOptions(
  preferred: 'default' | 'accept-edits' | 'auto',
): PermissionOption[] {
  const entries = Object.entries(EXIT_PLAN_BUILD_MODES)
  return [
    ...entries.map(([id, mode]): PermissionOption => {
      const key = PI_MODE_KEYS[mode]
      return {
        id,
        name: t(`pi.mode.${key}.name`),
        description: t(`pi.mode.${key}.description`),
        kind: mode === 'default' ? 'allow_once' : 'allow_always',
        ...(mode === preferred ? { preferred: true } : {}),
      }
    }),
    {
      id: KEEP_PLANNING_OPTION_ID,
      name: t('permission.exitPlan.keepPlanning'),
      kind: 'reject_once',
      note: true,
    },
  ]
}

export function parseExitPlanPayload(
  raw: string | undefined,
): { nonce: string; toolCallId: string; plan: string } | null {
  if (typeof raw !== 'string' || raw === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const o = parsed as Record<string, unknown>
  if (typeof o.nonce !== 'string' || o.nonce === '') return null
  if (typeof o.plan !== 'string' || o.plan.trim() === '') return null
  return {
    nonce: o.nonce,
    toolCallId: typeof o.toolCallId === 'string' ? o.toolCallId : '',
    plan: o.plan,
  }
}
