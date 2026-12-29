// Side chats: conversations the user has beside a session, in a fork of it. A side chat is a real
// session of the host's, which every list leaves out: the session it belongs to shows it. It forks
// only once its first question is asked, so an open window costs nothing.

import type { SessionSummary } from './agent-host'
import { harnessOf, isExternalAgent } from './agents'
import { isRankedHarness, safeUnrankedModeValue } from './permission-modes'
import type { AgentId, ConfigOption } from './thread'

/** What its agent may do: only look, ask before edits, or what the session it belongs to lets it do. */
export type SideAccess = 'read' | 'ask' | 'follow'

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
  /** Whether this side chat's own agent can be held to read-only. */
  readOnly?: boolean
  /** Whether this side chat's own agent has an asking mode when it cannot be held to read-only. */
  canAsk?: boolean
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

/** Whether Kettu can hold `agentId` to read-only in a side chat. */
export function canHoldSideReadOnly(agentId: AgentId): boolean {
  return stopsTools(agentId) || lookingMode(agentId) !== null
}

/**
 * Whether `agentId` has an asking permission mode when it cannot be held to read-only.
 * Ranked harnesses always offer a rank-1 asking mode; unranked harnesses depend on their offered
 * mode choices.
 */
export function canAskBeforeEdit(agentId: AgentId, config?: readonly ConfigOption[]): boolean {
  if (canHoldSideReadOnly(agentId)) return true
  if (isRankedHarness(harnessOf(agentId))) return true
  if (!config || config.length === 0) return false
  const mode = config.find((option) => option.category === 'mode' && option.type === 'select')
  if (!mode || !mode.choices?.length) return false
  return safeUnrankedModeValue(mode.choices.map((choice) => choice.value)) !== null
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

/** What a client asks the host about side chats, and the side questions the phone apps ask. */
export interface SideContract {
  // Asks a side question, answered beside the session; the answer arrives in `sideChat` patches.
  // While an answer is running, `mode: 'steer'` attempts live steering into the active turn (Codex)
  // and safely falls back to queuing when steering is unavailable or fails; otherwise it queues.
  // `agentId` picks the answering agent (persisted for `none` sessions; routes cross-agent overrides
  // to the hidden path). Optional `model`, `effort` and `fast` override the session's active config.
  'sessions.sideAsk': {
    params: {
      sessionId: string
      question: string
      quote?: string
      agentId?: AgentId
      model?: string
      effort?: string
      fast?: boolean
      mode?: 'queue' | 'steer'
      images?: SideChatImageInput[]
      requestId?: string
    }
    result: SideChatAskResult
  }
  // Removes a pending question from the session's side-chat queue.
  'sessions.sideUnqueue': {
    params: { sessionId: string; itemId: string }
    result: { removed: boolean }
  }
  // Steers a queued side question into the running Codex side-chat turn, or keeps it queued.
  'sessions.sideSteer': {
    params: { sessionId: string; itemId: string }
    result: { outcome: 'steered' | 'queued' }
  }
  // Stops the side question being answered.
  'sessions.sideStop': { params: { sessionId: string }; result: void }
  // Empties the side chat, or with `undo` brings back what the last clear emptied.
  'sessions.sideClear': { params: { sessionId: string; undo?: boolean }; result: void }
  // The agents on this host that can answer side questions for a session whose own cannot.
  'sessions.sideAgents': { params: { sessionId: string }; result: { agents: SideChatAgent[] } }
  // The session's side chats, each a session of its own, and how a new one would answer.
  'sessions.sides': { params: { sessionId: string }; result: SideSessions }
  // A blank side chat of the session, the one it has already or a new one. It forks the session
  // with its first question, which goes through `sessions.prompt` like any other.
  'sessions.sideOpen': { params: { sessionId: string }; result: SessionSummary }
  // What a side chat's agent may do from its next tool on.
  'sessions.sideAccess': { params: { sessionId: string; access: SideAccess }; result: void }
  // Notes the passage of the main conversation a side chat is asked about.
  'sessions.sideMark': { params: { sessionId: string; passage: SidePassage }; result: void }
  // Turns a side chat into a session of its own, listed like any other.
  'sessions.sideKeep': { params: { sessionId: string }; result: SessionSummary }
  // A short summary of a side chat, written by the light model, for the main conversation.
  'sessions.sideDigest': {
    params: { sessionId: string; language?: string }
    result: { text: string }
  }
  // A listed session given the conversation as text, for an agent that cannot fork it.
  'sessions.sideApart': { params: { sessionId: string }; result: SessionSummary }
}

export const SIDE_METHODS = [
  'sessions.sideAsk',
  'sessions.sideUnqueue',
  'sessions.sideSteer',
  'sessions.sideStop',
  'sessions.sideClear',
  'sessions.sideAgents',
  'sessions.sides',
  'sessions.sideOpen',
  'sessions.sideAccess',
  'sessions.sideMark',
  'sessions.sideKeep',
  'sessions.sideDigest',
  'sessions.sideApart',
] as const satisfies readonly (keyof SideContract)[]
