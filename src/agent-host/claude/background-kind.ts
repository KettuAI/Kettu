// What a background task Claude Code reports is, and whether its output can be read.

import type { BackgroundTaskView } from '@shared/thread'

/** 将 Claude Code 的任务类型映射到任务面板分类；原生子代理返回 null（走独立会话）。 */
export function backgroundKind(
  taskType: unknown,
  toolName?: string,
  taskKind?: unknown,
): BackgroundTaskView['kind'] | null {
  const type = typeof taskType === 'string' ? taskType.toLowerCase() : ''
  const explicitKind = typeof taskKind === 'string' ? taskKind.toLowerCase() : ''
  if (type === 'local_agent' || type === 'subagent') return null
  // 内置 Monitor 工具在线上发送 task_type: 'local_bash'，需结合工具名或 kind 映射为 monitor。
  if (toolName === 'Monitor' || explicitKind === 'monitor' || type.includes('monitor')) {
    return 'monitor'
  }
  if (type.includes('bash') || type.includes('shell')) return 'shell'
  if (type.includes('workflow')) return 'workflow'
  return 'other'
}

/** Claude Code gives the output of shell and Monitor tasks only, not of a workflow. */
export const readsOutput = (kind: BackgroundTaskView['kind']): boolean =>
  kind === 'shell' || kind === 'monitor'
