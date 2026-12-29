// Parses and validates the 3-part `summary` argument for top-level user self-archive (`archive_session`).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  AGENT_INBOX_LIMITS,
  isSafeAgentInboxUrl,
  validateAgentInboxContext,
  validateAgentInboxNotDone,
  validateAgentInboxSuggestions,
  validateAgentInboxTitle,
  type AgentInboxArtifact,
  type AgentInboxFact,
  type AgentInboxLink,
} from '@shared/agent-inbox'
import { normalizeArchiveNotDone } from '@shared/session-auto-archive'
import { cutText } from '@shared/whole-text'
import type { Caller } from '../artifacts/tools'
import { invalid, SessionToolError } from './errors'
import type { SessionToolsDeps, ToolSession } from './types'

export interface ParsedArchiveSummary {
  title: string
  context: string
  notDone?: string
  facts?: AgentInboxFact[]
  artifacts?: AgentInboxArtifact[]
  link?: AgentInboxLink
  suggestions?: string[]
}

/** Validates summary, persists Inbox entry first, and arms turn-end archive for top-level user sessions. */
export async function selfArchiveSession(
  deps: SessionToolsDeps,
  caller: Caller,
  session: ToolSession,
  agentName: string,
  rawSummary: unknown,
  reply: (text: string, data: Record<string, unknown>) => CallToolResult,
): Promise<CallToolResult> {
  const isTopLevelUser =
    (session.origin ?? 'user') === 'user' && session.parentId === null && session.startedBy === null
  if (isTopLevelUser) {
    const parsedSummary = await parseArchiveSummary(caller, rawSummary, deps.resolveArtifactInfo)
    if (deps.postAutoArchiveSummary) {
      let inboxItemId: string
      try {
        const posted = await deps.postAutoArchiveSummary(session.id, parsedSummary)
        inboxItemId = posted.id
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new SessionToolError(
          'unavailable',
          `Could not write Inbox summary, so session ${session.id} was not archived: ${detail}`,
        )
      }
      deps.archiveAfterTurn(session.id, agentName, { inboxItemId })
      return reply(
        `Summary posted to Inbox (${inboxItemId}). Session ${session.id} will be archived when its turn ends cleanly, unless user input, waiting items, or background work intervene.`,
        { id: session.id, archived: 'after_turn', inboxItemId },
      )
    }
  }
  deps.archiveAfterTurn(session.id, agentName)
  return reply(
    `Session ${session.id} will be archived when its turn ends, unless the turn leaves work running.`,
    { id: session.id, archived: 'after_turn' },
  )
}

export async function parseArchiveSummary(
  caller: Caller,
  raw: unknown,
  resolveArtifactInfo?: SessionToolsDeps['resolveArtifactInfo'],
): Promise<ParsedArchiveSummary> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid(
      'Self-archiving a top-level user session requires `summary` with `title`, `done`, `outputs`, and `not_done`. ' +
        'Only call archive_session on a top-level user session when the user explicitly asked to archive when finished.',
    )
  }
  const obj = raw as Record<string, unknown>
  const allowedKeys = new Set(['title', 'done', 'outputs', 'not_done', 'suggestions'])
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) throw invalid(`Unknown key "${key}" in summary.`)
  }
  const titleCheck = validateAgentInboxTitle(obj.title)
  if (!titleCheck.ok) throw invalid(`summary.${titleCheck.error}`)
  if (typeof obj.done !== 'string' || obj.done.trim() === '') {
    throw invalid('summary.done must be a non-empty string explaining what was done.')
  }
  const doneCheck = validateAgentInboxContext(obj.done)
  if (!doneCheck.ok || !doneCheck.value) {
    throw invalid(
      doneCheck.ok ? 'summary.done must not be empty.' : `summary.done: ${doneCheck.error}`,
    )
  }
  if (obj.outputs === undefined) {
    throw invalid(
      'summary.outputs is required (pass an array of outputs/deliverables or a short note such as "None" / []).',
    )
  }
  if (typeof obj.not_done !== 'string') {
    throw invalid(
      'summary.not_done must be a string describing what was not done (use "" only if nothing remains).',
    )
  }
  const notDoneCheck = validateAgentInboxNotDone(obj.not_done)
  if (!notDoneCheck.ok) throw invalid(`summary.not_done: ${notDoneCheck.error}`)

  const suggestionsCheck = validateAgentInboxSuggestions(obj.suggestions)
  if (!suggestionsCheck.ok) throw invalid(`summary.${suggestionsCheck.error}`)

  const facts: AgentInboxFact[] = []
  const artifacts: AgentInboxArtifact[] = []
  let link: AgentInboxLink | undefined

  const linkHost = (url: string): string => {
    try {
      return new URL(url).host
    } catch {
      return url
    }
  }

  const pushFact = (label: string, value = '', url?: string): void => {
    if (facts.length >= AGENT_INBOX_LIMITS.maxFacts) return
    const cleanLabel = cutText(label.trim(), AGENT_INBOX_LIMITS.maxFactLabelChars).trim()
    const cleanValue = cutText(value.trim(), AGENT_INBOX_LIMITS.maxFactValueChars).trim()
    if (cleanLabel) {
      facts.push({ label: cleanLabel, value: cleanValue, ...(url ? { url } : {}) })
    }
  }

  const pushUrlOutput = (label: string, url: string, value?: string): void => {
    if (!link) {
      link = {
        label: cutText(label, AGENT_INBOX_LIMITS.maxLinkLabelChars),
        url,
        ...(value ? { subtitle: cutText(value, AGENT_INBOX_LIMITS.maxLinkSubtitleChars) } : {}),
      }
    } else {
      pushFact(label, value ?? '', url)
    }
  }

  if (typeof obj.outputs === 'string') {
    const trimmed = obj.outputs.trim()
    if (trimmed) {
      if (isSafeAgentInboxUrl(trimmed)) pushUrlOutput(linkHost(trimmed), trimmed)
      else pushFact(trimmed, '')
    }
  } else if (Array.isArray(obj.outputs)) {
    if (obj.outputs.length > AGENT_INBOX_LIMITS.maxFacts) {
      throw invalid(`summary.outputs may contain at most ${AGENT_INBOX_LIMITS.maxFacts} entries.`)
    }
    for (let i = 0; i < obj.outputs.length; i++) {
      const entry = obj.outputs[i]
      if (typeof entry === 'string') {
        const trimmed = entry.trim()
        if (!trimmed) throw invalid(`summary.outputs[${i}] must not be empty.`)
        if (isSafeAgentInboxUrl(trimmed)) {
          pushUrlOutput(linkHost(trimmed), trimmed)
          continue
        }
        const sepMatch = /^([^:：—–-]{1,60})(?::\s+|：\s*|\s+[—–]\s+)(.+)$/.exec(trimmed)
        if (sepMatch) {
          const left = sepMatch[1]!.trim()
          const right = sepMatch[2]!.trim()
          if (isSafeAgentInboxUrl(right)) pushUrlOutput(left || linkHost(right), right)
          else pushFact(left, right)
        } else {
          pushFact(trimmed, '')
        }
        continue
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw invalid(`summary.outputs[${i}] must be a string or an object with label.`)
      }
      const rec = entry as Record<string, unknown>
      if (typeof rec.label !== 'string' || rec.label.trim() === '') {
        throw invalid(`summary.outputs[${i}].label must be a non-empty string.`)
      }
      const label = rec.label.trim()
      const value = typeof rec.value === 'string' ? rec.value.trim() : undefined
      if (typeof rec.artifactId === 'string' && rec.artifactId.trim() !== '') {
        const artId = rec.artifactId.trim()
        const found = await resolveArtifactInfo?.(caller.project, artId).catch(() => null)
        if (artifacts.length < AGENT_INBOX_LIMITS.maxArtifacts) {
          artifacts.push({
            id: artId,
            title: label || found?.title || artId,
            ...(found?.kind ? { kind: found.kind } : {}),
            ...(found?.version ? { version: found.version } : {}),
          })
        }
      } else if (typeof rec.url === 'string' && rec.url.trim() !== '') {
        const url = rec.url.trim()
        if (!isSafeAgentInboxUrl(url)) {
          throw invalid(`summary.outputs[${i}].url must be an http(s) URL.`)
        }
        pushUrlOutput(label, url, value)
      } else {
        pushFact(label, value ?? '')
      }
    }
  } else {
    throw invalid('summary.outputs must be a string or an array.')
  }

  const normalizedNotDone = normalizeArchiveNotDone(notDoneCheck.value)

  return {
    title: titleCheck.value,
    context: doneCheck.value,
    ...(normalizedNotDone !== undefined ? { notDone: normalizedNotDone } : {}),
    ...(facts.length > 0 ? { facts } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(link ? { link } : {}),
    ...(suggestionsCheck.value ? { suggestions: suggestionsCheck.value } : {}),
  }
}
