// Pure builders for automatic turn-end (`report`) and turn-failure (`failed`) Agent inbox items.
// Keeps substantive-work filtering and fact extraction cleanly separated from SessionManager.

import {
  AGENT_INBOX_LIMITS,
  isSafeAgentInboxUrl,
  type AgentInboxArtifact,
  type AgentInboxFact,
  type AgentInboxLink,
  type AgentInboxOption,
} from '@shared/agent-inbox'
import type { AgentId, ThreadEntry } from '@shared/thread'
import { extractExitCode, permissionDiffCounts } from '../attention'
import type { CreateAgentInboxItemInput } from './store'

export interface InboxSessionMeta {
  sessionId: string
  taskId?: string
  projectPath?: string
  agentId?: AgentId
  agentName?: string
  harness?: string
  botId?: string
  taskTitle: string
  turnId?: string
}

export interface AutoTurnReportInput {
  meta: InboxSessionMeta
  entries: readonly ThreadEntry[]
  reply: string | null
  changedFileCount: number
  branch: string | null
  unread: boolean
}

export interface AutoTurnFailureInput {
  meta: InboxSessionMeta
  title: string
  description?: string
  error: string
  retryable: boolean
  branch: string | null
  unread: boolean
}

const PR_NUMBER_RE = /\/pull\/(\d+)(?:[/?#]|$)/i

function clamp(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

function firstHeadline(reply: string | null): string | null {
  if (!reply) return null
  const normalized = reply.replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  const sentenceEnd = normalized.search(/[.!?。！？](?:\s|$)/)
  const head =
    sentenceEnd > 0 && sentenceEnd < 140 ? normalized.slice(0, sentenceEnd + 1) : normalized
  return clamp(head, 120)
}

function pullRequestLabel(url: string): string {
  const match = PR_NUMBER_RE.exec(url)
  return match ? `PR #${match[1]}` : 'Pull Request'
}

/**
 * Builds an automatic `report` (`Done`) inbox item when a turn produced substantive work
 * (changed files, opened PR, created/updated artifacts, or completed multi-step plan).
 * Returns `null` for trivial turns such as one-line Q&A so the inbox never gets spammed.
 */
export function buildAutoTurnReport(input: AutoTurnReportInput): CreateAgentInboxItemInput | null {
  const diffPaths = new Set<string>()
  let diffAdded = 0
  let diffRemoved = 0
  let hasDiffStats = false
  const prUrls: string[] = []
  const artifactMap = new Map<string, AgentInboxArtifact>()
  let completedPlanSteps = 0

  for (const entry of input.entries) {
    if (entry.kind === 'tool' && entry.status === 'completed') {
      for (const item of entry.content) {
        if (item.type === 'diff' && item.path) diffPaths.add(item.path)
      }
      const counts = permissionDiffCounts(entry)
      if (counts.diffAdded !== undefined || counts.diffRemoved !== undefined) {
        diffAdded += counts.diffAdded ?? 0
        diffRemoved += counts.diffRemoved ?? 0
        hasDiffStats = true
      }
      continue
    }
    if (entry.kind === 'git' && entry.event === 'pull_request') {
      if (isSafeAgentInboxUrl(entry.url)) prUrls.push(entry.url.trim())
      continue
    }
    if (entry.kind === 'artifact' && entry.action !== 'delete') {
      artifactMap.set(entry.artifactId, {
        id: entry.artifactId,
        title: clamp(entry.title || entry.artifactId, AGENT_INBOX_LIMITS.maxArtifactTitleChars),
        ...(entry.version !== null ? { version: entry.version } : {}),
      })
      continue
    }
    if (entry.kind === 'plan') {
      if (entry.items.length >= 2 && entry.items.every((item) => item.status === 'completed')) {
        completedPlanSteps = entry.items.length
      } else {
        completedPlanSteps = 0
      }
    }
  }

  const changedTotal = Math.max(input.changedFileCount, diffPaths.size)
  const artifacts = [...artifactMap.values()].slice(0, AGENT_INBOX_LIMITS.maxArtifacts)
  const latestPrUrl = prUrls.at(-1)
  const substantive =
    changedTotal > 0 || latestPrUrl !== undefined || artifacts.length > 0 || completedPlanSteps >= 2
  if (!substantive) return null

  const prLabel = latestPrUrl ? pullRequestLabel(latestPrUrl) : null
  const headline = firstHeadline(input.reply)
  const fallbackTitle = prLabel
    ? `Opened ${prLabel}`
    : artifacts.length === 1
      ? `Created ${artifacts[0]!.title}`
      : changedTotal > 0
        ? `Updated ${changedTotal} ${changedTotal === 1 ? 'file' : 'files'}`
        : `Completed ${completedPlanSteps}-step plan`
  const title = clamp(headline ?? fallbackTitle, AGENT_INBOX_LIMITS.maxTitleChars)

  const context =
    input.reply && input.reply.trim() !== '' ? clamp(input.reply.trim(), 1_000) : undefined

  const facts: AgentInboxFact[] = []
  if (changedTotal > 0) {
    const fileWord = changedTotal === 1 ? 'file' : 'files'
    const stat = hasDiffStats ? ` (+${diffAdded} -${diffRemoved})` : ''
    facts.push({ label: 'Changes', value: `${changedTotal} ${fileWord}${stat}`, mono: true })
  }
  if (prLabel) {
    facts.push({ label: 'PR', value: prLabel, mono: true })
  }
  if (artifacts.length > 0) {
    facts.push({
      label: 'Artifacts',
      value:
        artifacts.length === 1
          ? clamp(artifacts[0]!.title, AGENT_INBOX_LIMITS.maxFactValueChars)
          : `${artifacts.length} artifacts`,
    })
  }
  if (completedPlanSteps >= 2) {
    facts.push({
      label: 'Plan',
      value: `${completedPlanSteps}/${completedPlanSteps} completed`,
      mono: true,
    })
  }
  if (input.branch && input.branch.trim() !== '') {
    facts.push({
      label: 'Branch',
      value: clamp(input.branch, AGENT_INBOX_LIMITS.maxFactValueChars),
      mono: true,
    })
  }

  const link: AgentInboxLink | undefined =
    latestPrUrl && prLabel
      ? {
          label: prLabel,
          url: latestPrUrl,
          ...(input.branch
            ? { subtitle: clamp(input.branch, AGENT_INBOX_LIMITS.maxLinkSubtitleChars) }
            : {}),
        }
      : undefined

  return {
    ...input.meta,
    kind: 'report',
    renderKind: 'approval',
    title,
    ...(context !== undefined ? { context } : {}),
    unread: input.unread,
    ...(facts.length > 0 ? { facts: facts.slice(0, AGENT_INBOX_LIMITS.maxFacts) } : {}),
    ...(link ? { link } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    autoGenerated: true,
  }
}

/** Builds an automatic `failed` (`Failed`) inbox item when a turn ends in failure. */
export function buildAutoTurnFailure(input: AutoTurnFailureInput): CreateAgentInboxItemInput {
  const title = clamp(input.title || 'Turn failed', AGENT_INBOX_LIMITS.maxTitleChars)
  const rawContext = input.description?.trim() || input.error.trim()
  const context = rawContext ? clamp(rawContext, 2_000) : undefined
  const facts: AgentInboxFact[] = []
  if (input.error.trim() !== '') {
    facts.push({
      label: 'Error',
      value: clamp(input.error.trim(), AGENT_INBOX_LIMITS.maxFactValueChars),
      mono: true,
    })
  }
  const exitCode = extractExitCode(input.error) ?? extractExitCode(input.description)
  if (exitCode !== undefined) {
    facts.push({ label: 'Exit code', value: String(exitCode), mono: true })
  }
  if (input.branch && input.branch.trim() !== '') {
    facts.push({
      label: 'Branch',
      value: clamp(input.branch, AGENT_INBOX_LIMITS.maxFactValueChars),
      mono: true,
    })
  }

  const options: AgentInboxOption[] | undefined = input.retryable
    ? [
        {
          id: 'retry',
          title: 'Retry turn',
          summary: 'Ask the agent to retry the interrupted work.',
          recommended: true,
        },
      ]
    : undefined

  return {
    ...input.meta,
    kind: 'failed',
    renderKind: options ? 'decision' : 'question',
    title,
    ...(context !== undefined ? { context } : {}),
    unread: input.unread,
    ...(options ? { options } : {}),
    ...(facts.length > 0 ? { facts: facts.slice(0, AGENT_INBOX_LIMITS.maxFacts) } : {}),
    autoGenerated: true,
  }
}
