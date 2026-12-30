// What keeps library servers, or tools of theirs, from a session's agent, for its thread to say.

import { createHash } from 'node:crypto'
import type { MarketServer } from '@shared/marketplace'
import type { McpRunState, McpToolChanges } from '@shared/mcp-insight'
import type { McpSkip } from '../marketplace/servers'
import { heldTools, PROJECT_SERVER } from '../mcp-router/tool-changes'
import type { McpHanded } from './helpers'

export type McpProblem = { server: string } & (
  | { why: McpSkip }
  | { why: 'copy'; names: string[] }
  | { why: 'held'; tools: string[]; serverId: string; batch: string; project: boolean }
  | { why: 'failed'; reason: string }
)

export interface McpProblemsDeps {
  /** The servers the session's agent was handed, by id. */
  handed(sessionId: string): ReadonlyMap<string, McpHanded> | undefined
  server(id: string): MarketServer | undefined
  state(server: MarketServer): McpRunState
  changes(server: MarketServer): McpToolChanges | null
  /** The servers turned off for the session, by id. */
  off(sessionId: string): ReadonlySet<string>
  /** Masks the server's keys in what it answered. */
  mask(id: string): (text: string) => string
}

export class McpProblems {
  private readonly skipped = new Map<string, McpProblem[]>()

  constructor(private readonly deps: McpProblemsDeps) {}

  /** The servers of each attached session that its agent runs from its own configuration. */
  private readonly ownRuns = new Map<string, Set<string>>()

  /** The session's servers are about to be handed anew. */
  start(sessionId: string): void {
    this.skipped.delete(sessionId)
    this.ownRuns.delete(sessionId)
  }

  skip(sessionId: string, server: MarketServer, why: McpSkip): void {
    const list = this.skipped.get(sessionId) ?? []
    this.skipped.set(sessionId, [...list, { server: server.name, why }])
  }

  /** Whether Kettu keeps the server, or any of its tools, from the session's agent. */
  holdsBack(sessionId: string, server: MarketServer): boolean {
    return (
      (server.toolsOff?.length ?? 0) > 0 ||
      heldTools(server, this.deps.changes(server)).length > 0 ||
      this.deps.off(sessionId).has(server.id)
    )
  }

  /** The session's agent has the server in its own configuration, and runs that. */
  ownRun(sessionId: string, server: MarketServer): void {
    this.ownRuns.set(sessionId, (this.ownRuns.get(sessionId) ?? new Set()).add(server.id))
  }

  detached(sessionId: string): void {
    this.ownRuns.delete(sessionId)
  }

  /** The agent runs its own copy, which holds back nothing of what Kettu does by now. */
  outdated(sessionId: string, server: MarketServer): boolean {
    return this.ownRuns.get(sessionId)?.has(server.id) === true && this.holdsBack(sessionId, server)
  }

  /** The agent runs copies of its own of a server Kettu holds something back of. */
  copy(sessionId: string, server: MarketServer, names: string[]): void {
    const list = this.skipped.get(sessionId) ?? []
    this.skipped.set(sessionId, [...list, { server: server.name, why: 'copy', names }])
  }

  of(sessionId: string): McpProblem[] {
    const out = [...(this.skipped.get(sessionId) ?? [])]
    for (const [id, { how }] of this.deps.handed(sessionId) ?? []) {
      const server = how === 'agent' || how === 'own' ? undefined : this.deps.server(id)
      if (!server) continue
      const state = this.deps.state(server)
      if (state.state === 'needs-sign-in') out.push({ server: server.name, why: 'sign-in' })
      else if (state.state === 'error') {
        const reason = this.deps.mask(id)(state.reason)
        out.push({ server: server.name, why: 'failed', reason })
      }
      const changes = this.deps.changes(server)
      const tools = heldTools(server, changes)
      if (changes && tools.length > 0) {
        const batch = createHash('sha256')
          .update(JSON.stringify([sessionId, changes.since, changes.revision, tools.toSorted()]))
          .digest('hex')
        const project = id.startsWith(PROJECT_SERVER)
        out.push({ server: server.name, why: 'held', tools, serverId: id, batch, project })
      }
    }
    return out
  }
}
