import type { BlockedReason } from '@shared/workflow'

/** Why a step waits, for the agent that reads the task's state. */
export function formatBlockedWaitReason(blocked: BlockedReason): string {
  switch (blocked.kind) {
    case 'limit':
      if (blocked.continuePaused?.reason === 'cold_cache') {
        const suffix =
          typeof blocked.limitResetsAt === 'number'
            ? ` (resets at ${new Date(blocked.limitResetsAt).toISOString()}; automatic continue paused because prompt cache will expire)`
            : ' (automatic continue paused because prompt cache will expire)'
        return `agent ${blocked.agentId} hit its plan limit${suffix}`
      }
      return blocked.resetsAt !== null
        ? `agent ${blocked.agentId} hit its plan limit (resets at ${new Date(blocked.resetsAt).toISOString()})`
        : `agent ${blocked.agentId} hit its plan limit`
    case 'unusable':
      switch (blocked.why) {
        case 'disabled':
          return `agent ${blocked.agentId} is disabled`
        case 'removed':
          return `agent ${blocked.agentId} is not installed or was removed`
        case 'harness':
          return `agent ${blocked.agentId} cannot run workflow steps`
        case 'model':
          return `the selected model for agent ${blocked.agentId} is unavailable`
        case 'effort':
          return `the selected effort for agent ${blocked.agentId} is unavailable`
        case 'no_kettu':
          return `agent ${blocked.agentId} does not have Kettu MCP enabled`
        case 'not_ready':
          return `agent ${blocked.agentId} is not ready`
        default: {
          const exhaustiveWhy: never = blocked.why
          return `agent ${blocked.agentId} is unavailable (${String(exhaustiveWhy)})`
        }
      }
    case 'tools':
      return `required tools are missing (${blocked.missing.join(', ')})`
    case 'no_agent':
      return 'no eligible agent is available'
    case 'no_picker':
      return 'no agent is pinned or picked'
    case 'picking':
      return 'another step is still picking who runs it'
    case 'host_offline':
      return `target host "${blocked.host}" is offline`
    case 'host_unknown':
      return `target host "${blocked.host}" was not found or is not paired`
    case 'project_unknown':
      return `project "${blocked.project}" was not found on host "${blocked.host}"`
    case 'pool_unavailable':
      if (blocked.empty) return 'the Auto model pool is empty'
      if (blocked.issues.length > 0 && blocked.issues.every((issue) => issue.why === 'limit')) {
        return 'all candidates in the Auto model pool hit plan limits'
      }
      return 'no candidate in the Auto model pool is currently available'
    case 'pool_conflict':
      return blocked.conflict === 'review'
        ? 'no eligible Auto pool candidate is available without sharing a model with the reviewed step'
        : "the pinned model is outside the task's Auto model pool"
    default: {
      const exhaustive: never = blocked
      return String(exhaustive)
    }
  }
}
