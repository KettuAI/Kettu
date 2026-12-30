// Errors of an agent process as the host reports them.

import type { LimitsErrorAction } from '@shared/agent-host'
import { pluginAgent, type AgentId } from '@shared/agents'
import { classifyTurnError } from '@shared/plan-limits'
import { antigravityLimitsErrorAction } from '../antigravity-usage'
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
