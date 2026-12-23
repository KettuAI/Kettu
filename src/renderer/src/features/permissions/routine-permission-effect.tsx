// What a routine's runs may do, by whichever of its permission scope and session mode is in effect.

import { useTranslation } from 'react-i18next'
import type { BotGrantLevel } from '@shared/bots'
import { offersFullAccess, routineEffect } from '@shared/permission-effects'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { PermissionScope } from '@shared/routines'
import type { AgentId } from '@shared/thread'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { PermissionEffect } from './permission-effect'
import { usePermissionsKnown } from './permissions-known'

const MODE_NAMES = {
  ask: 'permission.mode.ask',
  'accept-edits': 'permission.mode.acceptEdits',
  auto: 'permission.mode.auto',
  'full-access': 'permission.mode.fullAccess',
} as const satisfies Record<WorkflowPermissionMode, string>

export function RoutinePermissionEffect({
  hostId,
  agentId,
  scope,
  permissionMode,
  bot,
}: {
  hostId: string | null
  agentId: AgentId | null
  scope: PermissionScope
  permissionMode: WorkflowPermissionMode | null
  /** The Bot that runs it; null without one. */
  bot: { grantLevel: BotGrantLevel | null; workspace: boolean } | null
}) {
  const { t } = useTranslation(['permissions', 'routines'])
  const known = usePermissionsKnown(hostId)
  const allowFullAccess = useAgentOptionsStore((s) =>
    agentId === null ? true : offersFullAccess(optionsOn(s, hostId)[agentId]?.config),
  )
  if (!known || agentId === null) return null
  const result = routineEffect({ agentId, scope, permissionMode, bot, allowFullAccess })
  // A Bot without a grant for the target runs nothing, which the mode's own notice says.
  if (!result) return null
  const { lowered } = result
  const source = lowered
    ? 'scope' in lowered
      ? t('permissions:source.loweredScope', {
          level: t(`routines:permission.level.${lowered.scope}.name`),
        })
      : t('permissions:source.loweredMode', { level: t(`routines:${MODE_NAMES[lowered.mode]}`) })
    : permissionMode !== null
      ? t('permissions:source.mode', { level: t(`routines:${MODE_NAMES[permissionMode]}`) })
      : t('permissions:source.scope', {
          level: t(`routines:permission.level.${scope.level}.name`),
        })
  return <PermissionEffect place="card" effect={result.effect} source={source} />
}
