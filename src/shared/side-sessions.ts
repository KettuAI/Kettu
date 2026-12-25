// Side chats: conversations the user has beside a session, in a fork of it. A side chat is a real
// session of the host's, which every list leaves out: the session it belongs to shows it. It forks
// only once its first question is asked, so an open window costs nothing.

import type { SessionSummary } from './agent-host'
import { harnessOf, isExternalAgent } from './agents'
import type { AgentId } from './thread'

/** What its agent may do: only look, or what the session it belongs to lets it do. */
export type SideAccess = 'read' | 'follow'

/** A passage of the session a side chat was asked about, which the session's thread marks. */
export interface SidePassage {
  /** The agent message it is in, and where in its text. */
  entryId: string
  start: number
  end: number
}

/** What makes a session a side chat; a subagent of one carries it too. */
export interface SideSession {
  /** The session it belongs to. */
  of: string
  access: SideAccess
  /** When its agent last read the main conversation; null until its first question. */
  readAt: number | null
  passages?: SidePassage[]
}

/**
 * What its first question gets of the main conversation: a fork that reads the prompt cache, a
 * fork whose agent reads it all again, only its text in a session of its own, or nothing.
 */
export type SideWay = 'cached' | 'uncached' | 'separate' | 'none'

/** The side chats of a session and how a new one would answer. */
export interface SideSessions {
  way: SideWay
  /** Whether Kettu can hold its agent to only looking. */
  readOnly: boolean
  /** The tokens the first question reads again when `way` is `uncached`; null when unknown. */
  rereads: number | null
  /** Those that were asked something and the blank one, oldest first. */
  sides: SessionSummary[]
}

/** The passages one side chat keeps at most. */
export const SIDE_PASSAGES = 50

/** Whether Kettu stops a tool of the agent before it runs, whatever the agent's mode lets it do. */
export function stopsTools(agentId: AgentId): boolean {
  const harness = harnessOf(agentId)
  return harness === 'claude-code' || harness === 'pi'
}

/** The permission mode that keeps an agent Kettu cannot stop from changing anything unasked. */
export function lookingMode(agentId: AgentId): string | null {
  switch (harnessOf(agentId)) {
    case 'codex':
      return 'read-only'
    case 'antigravity':
      return 'default'
    default:
      return null
  }
}

export function sideWay(agentId: AgentId, forks: boolean): SideWay {
  if (isExternalAgent(agentId)) return 'none'
  if (!forks) return 'separate'
  // Measured: the first question of a fork reads the session's cache with these alone.
  const harness = harnessOf(agentId)
  return harness === 'claude-code' || harness === 'codex' ? 'cached' : 'uncached'
}

/** Whether a session is in a side chat, which no list of sessions shows. */
export const isAside = (session: { side?: SideSession | null }): boolean => Boolean(session.side)

// Side questions, which the phone apps still ask: answered beside a session, never sessions.

/** An agent that can answer side questions for a session whose own agent cannot. */
export interface SideChatAgent {
  agentId: AgentId
  name: string
}

/** An image attached to `sessions.sideAsk`: base64 bytes, or a session blob hash for retry/undo. */
export type SideChatImageInput =
  | {
      mimeType: string
      /** Base64-encoded image bytes without a data URL prefix. */
      data: string
      name?: string
      thumb?: string | null
    }
  | {
      /** SHA-256 hex hash of an image already kept in this session's thread blob store. */
      blob: string
      mimeType: string
      name?: string
      thumb?: string | null
    }

/** How `sessions.sideAsk` handled a side question. */
export interface SideChatAskResult {
  outcome: 'started' | 'queued' | 'steered'
  /** The queued item id when `outcome === 'queued'`. */
  itemId?: string
}
