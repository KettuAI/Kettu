// Which account a turn goes to, when a plugin with `routing.choose` has a say in it. Only accounts
// the user lets stand in for each other are offered: the same agent on the same model, while
// Settings has accounts take over from each other. What the user picked for the turn wins, and a
// plugin is asked once per turn.

import { harnessOf } from '@shared/agents'
import type { SessionSummary } from '@shared/agent-host'
import type { SelectedLimitBackupAccount } from '@shared/limit-account-fallback'
import type { AgentId } from '@shared/thread'
import { accountLabel, limitWindows } from '../plugin-runtime/usage-api'
import type { PluginRoute, RouteCandidate } from '../plugin-runtime/hooks'
import type { SessionManagerDeps } from './deps'

export interface PluginRoutingHost {
  readonly deps: Pick<SessionManagerDeps, 'plugins' | 'agents'>
  /** Sessions of the account with a turn under way. */
  running(agentId: AgentId): number
}

export interface RoutedAccount {
  route: PluginRoute
  backup: SelectedLimitBackupAccount
}

export class PluginRouting {
  /** The sessions whose agent, model or settings the user changed since their last turn. */
  private readonly picked = new Set<string>()
  /** The sessions a plugin is asked about, or was asked about for the turn to come. */
  private readonly asked = new Map<string, 'waiting' | 'done'>()

  constructor(private readonly host: PluginRoutingHost) {}

  get wanted(): boolean {
    return this.host.deps.plugins?.wants('session.beforeRoute') === true
  }

  /** The user chose what the session's next turn runs on. */
  userPicked(sessionId: string): void {
    this.picked.add(sessionId)
  }

  /** A turn started, or the session is gone, so the next one is asked about anew. */
  turnStarted(sessionId: string): void {
    this.picked.delete(sessionId)
    this.asked.delete(sessionId)
  }

  /** Whether the session's next turn waits for a plugin's answer. */
  waiting(sessionId: string): boolean {
    return this.asked.get(sessionId) === 'waiting'
  }

  /** Whether a plugin is still to be asked about the session's next turn. */
  due(sessionId: string): boolean {
    return this.wanted && !this.picked.has(sessionId) && !this.asked.has(sessionId)
  }

  /**
   * Asks where a turn goes, of the account it would go to and the ones that may stand in for it.
   * Null when it stays there. `session` is null for one that is about to start.
   */
  async choose(
    session: SessionSummary | null,
    current: { agentId: AgentId; model: string | null },
    standIns: readonly SelectedLimitBackupAccount[],
  ): Promise<RoutedAccount | null> {
    const { plugins } = this.host.deps
    if (!plugins || standIns.length === 0) {
      if (session) this.asked.set(session.id, 'done')
      return null
    }
    if (session) this.asked.set(session.id, 'waiting')
    try {
      const route = await plugins.route(session, {
        current: this.candidate(current.agentId, current.model),
        candidates: standIns.map((one) => this.candidate(one.agentId, one.modelValue)),
      })
      const backup = standIns.find((one) => one.agentId === route?.use)
      return route && backup ? { route, backup } : null
    } finally {
      // A turn that started meanwhile was not waiting for the answer.
      if (session && this.waiting(session.id)) this.asked.set(session.id, 'done')
    }
  }

  private candidate(agentId: AgentId, model: string | null): RouteCandidate {
    const { agents } = this.host.deps
    const status = agents.has(agentId) ? agents.status(agentId) : null
    return {
      agent: agentId,
      name: accountLabel(status?.name) ?? harnessOf(agentId),
      model,
      running: this.host.running(agentId),
      limits: limitWindows(status?.limits ?? []),
    }
  }
}
