// How a Codex thread is titled in lists, and which thread spawned a subagent's.

import type { SubAgentSource, SubAgentThreadSpawnSource, Thread, UserInput } from './protocol'
import {
  cleanCodexTitle,
  isReservedCodexTitle,
  normalizeSubagentTitle,
  subagentPathTitle,
} from './mapper'
function subAgentSource(thread: Thread): SubAgentSource | null {
  const source = thread.source
  if (!source || typeof source !== 'object') return null
  return source.subAgent ?? source.sub_agent ?? null
}

function threadSpawnSource(thread: Thread): SubAgentThreadSpawnSource | null {
  const subAgent = subAgentSource(thread)
  if (!subAgent || typeof subAgent !== 'object') return null
  return subAgent.thread_spawn ?? subAgent.threadSpawn ?? null
}

export function subagentParentId(thread: Thread): string | null {
  if (typeof thread.parentThreadId === 'string' && thread.parentThreadId.trim() !== '') {
    return thread.parentThreadId
  }
  const spawn = threadSpawnSource(thread)
  const fromSpawn = spawn?.parent_thread_id ?? spawn?.parentThreadId
  return typeof fromSpawn === 'string' && fromSpawn.trim() !== '' ? fromSpawn : null
}

export function subagentTitle(thread: Thread): string | null {
  const spawn = threadSpawnSource(thread)
  const candidates: Array<string | null> = [
    normalizeSubagentTitle(thread.name),
    normalizeSubagentTitle(thread.title),
    normalizeSubagentTitle(thread.agentNickname),
    normalizeSubagentTitle(thread.agentRole),
    normalizeSubagentTitle(spawn?.agent_nickname ?? spawn?.agentNickname),
    normalizeSubagentTitle(spawn?.agent_role ?? spawn?.agentRole),
    subagentPathTitle(spawn?.agent_path ?? spawn?.agentPath),
    normalizeSubagentTitle(thread.preview),
  ]
  for (const candidate of candidates) {
    if (candidate) return candidate
  }
  const subAgent = subAgentSource(thread)
  if (typeof subAgent === 'string') return normalizeSubagentTitle(subAgent)
  if (subAgent && typeof subAgent === 'object') return normalizeSubagentTitle(subAgent.other)
  return null
}

export function firstUserItemText(content: readonly UserInput[]): string | null {
  const text = content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join(' ')
    .trim()
  return text === '' ? null : text
}

export function listedTitle(thread: Thread): string | null {
  for (const title of [thread.name, thread.preview]) {
    if (!title) continue
    const collapsed = cleanCodexTitle(title).replace(/\s+/g, ' ').trim()
    if (collapsed !== '' && !isReservedCodexTitle(collapsed)) return collapsed
  }
  return null
}
