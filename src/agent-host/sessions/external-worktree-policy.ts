// Security policy deciding whether a `sessions.create({ worktree: { path } })` caller may attach
// to an existing or external linked Git worktree without widening its permission or folder scope.

import type { PermissionScope } from '@shared/routines'
import type { BotSessionRef } from '@shared/bots'
import type { AgentId, FromDevice, FromSession } from '@shared/thread'
import type { RemoteStarterRef } from '@shared/host-dispatch'
import { isReadOnlyModeValue } from '@shared/permission-modes'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'

export interface ExistingWorktreeAccessParams {
  agentId: AgentId
  bot?: BotSessionRef
  parentId?: string
  isScratch: boolean
  options?: Record<string, string | boolean>
  scope?: PermissionScope
  authorizedRoots?: string[]
  stepAllowedPaths?: readonly string[]
  remoteStartedBy?: RemoteStarterRef
  from?: FromSession
  startedBy?: string
  modeStarterId?: string
  registerProject?: boolean
  device?: FromDevice
  projectRegistered: boolean
}

/**
 * Checks whether a caller may attach via `worktree: { path }`, throwing `invalid_params` or
 * `forbidden` when caller rules block existing-worktree attachment, and returning whether
 * unmanaged external linked worktrees are permitted (plus the refusal reason when denied).
 */
export function evaluateExistingWorktreeAccess(params: ExistingWorktreeAccessParams): {
  allowExternal: boolean
  externalDeniedReason?: string
} {
  if (params.bot !== undefined) {
    throw invalidParams('Bot work sessions cannot attach to an existing worktree via worktree.path')
  }
  if (params.parentId !== undefined) {
    throw invalidParams(t('session.worktreeSubSession'))
  }
  if (params.isScratch) {
    throw invalidParams(t('session.worktreeNeedsRepo'))
  }
  if (
    params.authorizedRoots !== undefined ||
    (params.stepAllowedPaths !== undefined && params.stepAllowedPaths.length > 0)
  ) {
    throw new HostError(
      'forbidden',
      'Scoped sessions cannot attach to an existing worktree via worktree.path',
    )
  }
  const rawMode = typeof params.options?.mode === 'string' ? params.options.mode.trim() : null
  const isReadOnlyCreate =
    (rawMode !== null && (isReadOnlyModeValue(rawMode) || rawMode.toLowerCase() === 'plan')) ||
    params.options?.collaboration_mode === 'plan'
  if (params.scope !== undefined || isReadOnlyCreate) {
    return {
      allowExternal: false,
      externalDeniedReason: 'Read-only or scoped sessions cannot attach to an external worktree.',
    }
  }
  if (
    params.remoteStartedBy !== undefined ||
    params.from !== undefined ||
    params.startedBy !== undefined ||
    params.modeStarterId !== undefined
  ) {
    return {
      allowExternal: false,
      externalDeniedReason:
        'Delegated or cross-host sessions cannot attach to an external worktree.',
    }
  }
  if (params.registerProject === false) {
    return {
      allowExternal: false,
      externalDeniedReason: 'Unregistered folder sessions cannot attach to an external worktree.',
    }
  }
  if (params.device !== undefined && !params.projectRegistered) {
    return {
      allowExternal: false,
      externalDeniedReason:
        'Paired computers can only attach to external worktrees of registered projects.',
    }
  }
  return { allowExternal: true }
}
