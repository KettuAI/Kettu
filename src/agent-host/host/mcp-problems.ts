// What keeps library servers, or tools of theirs, from a session's agent, for its thread to say.

import type { MarketServer } from '@shared/marketplace'
import type { McpRunState, McpToolChanges } from '@shared/mcp-insight'
import type { McpSkip } from '../marketplace/servers'
import { heldTools } from '../mcp-router/tool-changes'
import type { McpHanded } from './helpers'

export type McpProblem = { server: string } & (
  { why: McpSkip } | { why: 'held'; tools: string[] } | { why: 'failed'; reason: string }
)

export interface McpProblemsDeps {
  /** The servers the session's agent was handed, by id. */
  handed(sessionId: string): ReadonlyMap<string, McpHanded> | undefined
  server(id: string): MarketServer | undefined
  state(server: MarketServer): McpRunState
  changes(server: MarketServer): McpToolChanges | null
  /** Masks the server's keys in what it answered. */
  mask(id: string): (text: string) => string
}

export class McpProblems {
  private readonly skipped = new Map<string, McpProblem[]>()

  constructor(private readonly deps: McpProblemsDeps) {}

  /** The session's servers are about to be handed anew. */
  start(sessionId: string): void {
    this.skipped.delete(sessionId)
  }

  skip(sessionId: string, server: MarketServer, why: McpSkip): void {
    const list = this.skipped.get(sessionId) ?? []
    this.skipped.set(sessionId, [...list, { server: server.name, why }])
  }

  of(sessionId: string): McpProblem[] {
    const out = [...(this.skipped.get(sessionId) ?? [])]
    for (const [id, { how }] of this.deps.handed(sessionId) ?? []) {
      const server = how === 'agent' ? undefined : this.deps.server(id)
      if (!server) continue
      const state = this.deps.state(server)
      if (state.state === 'needs-sign-in') out.push({ server: server.name, why: 'sign-in' })
      else if (state.state === 'error') {
        const reason = this.deps.mask(id)(state.reason)
        out.push({ server: server.name, why: 'failed', reason })
      }
      const tools = heldTools(server, this.deps.changes(server))
      if (tools.length > 0) out.push({ server: server.name, why: 'held', tools })
    }
    return out
  }
}
