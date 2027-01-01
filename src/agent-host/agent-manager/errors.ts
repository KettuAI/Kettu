// Errors of an agent process as the host reports them.

import type { LimitsErrorAction } from '@shared/agent-host'
import { pluginAgent, type AgentId } from '@shared/agents'
import { classifyTurnError } from '@shared/plan-limits'
import { antigravityLimitsErrorAction } from '../antigravity-usage'
import { AgyLocalSignInRemovalError } from '../antigravity-token'
import { DELEGATED_SIGN_IN } from '../acp/sign-in'
import type { AgentDefinition } from '../catalog'
import { AgentRequestError } from '../connection'
import {
  hasQuotaOrRateLimitJsonError,
  HostError,
  matchesQuotaOrRateLimitErrorData,
} from '../errors'
import { t } from '../i18n'

/** Whether an agent method hands its sign-in page to the client, rather than opening a browser here. */
export function handsOverPage(def: AgentDefinition, methodId: string): boolean {
  return methodId === DELEGATED_SIGN_IN || (def.pageSignIns?.includes(methodId) ?? false)
}

export function limitsErrorActionOf(error: unknown): LimitsErrorAction | null {
  const direct = antigravityLimitsErrorAction(error)
  if (direct) return direct
  if (error instanceof HostError && error.data && typeof error.data === 'object') {
    const candidate = (error.data as { limitsErrorAction?: unknown }).limitsErrorAction
    if (
      candidate &&
      typeof candidate === 'object' &&
      (candidate as { kind?: unknown }).kind === 'verify-account'
    ) {
      return candidate as LimitsErrorAction
    }
  }
  return null
}

export function agentError(error: unknown): HostError {
  if (error instanceof HostError) return error
  if (error instanceof AgentRequestError) {
    switch (error.kind) {
      case 'auth_required': {
        const classified = classifyTurnError({ message: error.message, data: error.data })
        if (
          hasQuotaOrRateLimitJsonError(error.message) ||
          matchesQuotaOrRateLimitErrorData(error.data) ||
          classified.kind === 'content_restricted' ||
          classified.kind === 'concurrency_limit'
        ) {
          return new HostError('agent_error', error.message, {
            code: error.code,
            ...(error.data !== undefined ? { data: error.data } : {}),
          })
        }
        return new HostError('auth_required', error.message, { code: error.code })
      }
      case 'closed':
        return new HostError('agent_unavailable', t('agent.stoppedBeforeAnswer'))
      default:
        return new HostError('agent_error', error.message, {
          code: error.code,
          ...(error.data !== undefined ? { data: error.data } : {}),
        })
    }
  }
  return new HostError('internal', (error as Error)?.message ?? String(error))
}

/** Why an agent that is not there any more cannot run. */
export function agentGone(agentId: AgentId): HostError {
  const text = pluginAgent(agentId) ? t('agent.pluginGone') : t('agent.removed')
  return new HostError('agent_unavailable', text, { reason: 'agent_gone', agentId })
}

export function agyLocalLogoutError(
  agentName: string,
  error: unknown,
  remote: { remoteLogoutSucceeded: boolean; remoteLogoutError: unknown },
): HostError {
  const failedPaths =
    error instanceof AgyLocalSignInRemovalError ? error.failures.map((failure) => failure.path) : []
  const detail =
    error instanceof AgyLocalSignInRemovalError
      ? error.failures
          .map((failure) =>
            failure.code
              ? `${failure.path} (${failure.code})`
              : `${failure.path} (${failure.message})`,
          )
          .join(', ')
      : error instanceof Error
        ? error.message
        : String(error)
  const data = {
    ...(failedPaths.length > 0 ? { failedPaths } : {}),
    remoteLogoutSucceeded: remote.remoteLogoutSucceeded,
  }
  if (remote.remoteLogoutSucceeded) {
    return new HostError(
      'agent_error',
      t('agent.agyLocalLogoutFailedAfterRemote', { agent: agentName, detail }),
      data,
    )
  }
  if (remote.remoteLogoutError !== null) {
    const remoteError = agentError(remote.remoteLogoutError).message
    return new HostError(
      'agent_error',
      t('agent.agyLocalLogoutFailedWithRemote', { agent: agentName, remoteError, detail }),
      data,
    )
  }
  return new HostError(
    'agent_error',
    t('agent.agyLocalLogoutFailed', { agent: agentName, detail }),
    data,
  )
}

export function agyRemoteLogoutError(agentName: string, error: unknown): HostError {
  const remoteError = agentError(error).message
  return new HostError(
    'agent_error',
    t('agent.agyRemoteLogoutFailedAfterLocal', { agent: agentName, remoteError }),
    { localRemoved: true, remoteLogoutSucceeded: false },
  )
}
