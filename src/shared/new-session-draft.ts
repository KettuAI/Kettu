// Pure agent-selection and reset rules for the in-memory New session draft.

import { hostOfScopedBotId } from '@shared/bot-sidebar-dedupe'
import type { AgentId } from '@shared/thread'

export interface NewSessionDraftLike {
  kind: 'new'
  agentId: AgentId | null
  /** True when the user explicitly chose the agent in the New session screen rather than receiving a default. */
  agentChosen?: boolean
  projectPath: string | null
  /** The project `projectPath` was chosen in, when it is an extra folder of it. */
  projectOwner?: string
  noProject: boolean
  hostId?: string | null
  parentId?: string
  /** Renderer-scoped Bot ID when New session targets a Bot chat directly. */
  botId?: string | null
}

/** Resolves which host (`null` for local) a New session view targets. */
export function newSessionViewHost(
  view: Pick<NewSessionDraftLike, 'noProject' | 'projectPath' | 'hostId' | 'botId'>,
  fallbackProjectPath: string | null,
  hostOfPath: (path: string) => string | null,
): string | null {
  if (view.botId) return hostOfScopedBotId(view.botId)
  if (view.noProject) return view.hostId ?? null
  const projectPath = view.projectPath ?? fallbackProjectPath
  if (projectPath !== null) return hostOfPath(projectPath)
  return view.hostId ?? null
}

/**
 * Decides the initial agent for a newly opened New session view.
 *
 * Preserves the cached draft's agent only when the user explicitly picked it on the same host;
 * otherwise applies the freshly resolved `defaultAgentId` (including `null` for "Ask each time")
 * so changes to `general.defaultAgent` take effect immediately without restarting.
 */
export function resolveNewSessionDraftAgent(input: {
  draft: Pick<NewSessionDraftLike, 'agentId' | 'agentChosen'> | null
  draftHost: string | null | undefined
  nextHost: string | null
  defaultAgentId: AgentId | null
}): { agentId: AgentId | null; agentChosen?: true } {
  const { draft, draftHost, nextHost, defaultAgentId } = input
  if (draft && draftHost === nextHost && draft.agentId !== null && draft.agentChosen === true) {
    return { agentId: draft.agentId, agentChosen: true }
  }
  return { agentId: defaultAgentId }
}

/**
 * Updates a regular New session pane or cached draft when `general.defaultAgent` changes for
 * `changedHostId`.
 *
 * - Sub-session drafts (`parentId` set) and views targeting another host stay untouched.
 * - Cached drafts (`isCachedDraft: true`) always clear their remembered agent so the next New
 *   session uses the newly configured default (while preserving project / host / no-project choice).
 * - Open regular New session panes clear their agent unless the user both explicitly picked an
 *   agent and already has unsent draft content in that pane.
 */
export function resetNewSessionDraftOnDefaultAgentChange<T extends NewSessionDraftLike>(
  view: T,
  options: {
    hostId: string | null
    changedHostId: string | null
    draftEmpty: boolean
    isCachedDraft: boolean
  },
): T {
  if (view.parentId || options.hostId !== options.changedHostId) return view
  if (!options.isCachedDraft && view.agentChosen === true && !options.draftEmpty) return view
  if (view.agentId === null && !view.agentChosen) return view
  const next = { ...view, agentId: null }
  delete next.agentChosen
  return next
}

/**
 * Whether creating a session from `createdView` should clear `newSessionDraft` back to `null`.
 * Sub-session creation leaves the regular draft alone; split layouts with another open regular
 * New session pane keep that pane as the draft.
 */
export function shouldClearNewSessionDraftOnCreate(
  createdView: Pick<NewSessionDraftLike, 'parentId'>,
  hasRemainingRegularNewPane: boolean,
): boolean {
  return !createdView.parentId && !hasRemainingRegularNewPane
}

/** Whether a cached regular `newSessionDraft` still represents a just-submitted New session target. */
export function matchesSubmittedNewSessionDraft(
  draft: NewSessionDraftLike | null,
  draftHost: string | null,
  submitted: { projectPath: string | null; noProject: boolean; hostId: string | null },
): boolean {
  if (!draft || draft.parentId || draft.botId) return false
  if (draftHost !== submitted.hostId) return false
  if (draft.noProject !== submitted.noProject) return false
  if (submitted.noProject) return true
  return draft.projectPath === submitted.projectPath
}
