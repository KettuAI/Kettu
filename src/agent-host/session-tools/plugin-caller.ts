// A plugin that calls the session tools. It has no session whose mode or project could decide how
// far what it starts goes, so what the user set for it on its page does, as for the calls of the
// plugin API that do the same.

import { pluginOfStarter } from '@shared/plugin-caller'
import { workflowPermissionForRank } from '@shared/permission-modes'
import type { AgentId } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import { askedByHeld } from '../plugin-runtime/asked'
import type { ModeRank, StartedScope } from '../started-mode'

/** What the user lets a plugin do with sessions, as `PluginSteering` answers it. */
export interface PluginSessionReach {
  /** Throws for a session no plugin may act on. */
  reach(sessionId: string): unknown
  /** The widest rank of a session it starts here, in a project or in none. */
  ceiling(pluginId: string, agentId: AgentId, projectPath: string | null): Promise<ModeRank>
  /** The widest rank it may put this session in. */
  ceilingOn(pluginId: string, sessionId: string, agentId: AgentId): Promise<ModeRank>
  /** The widest rank of a session on another computer. */
  ceilingElsewhere(pluginId: string, agentId: AgentId): Promise<ModeRank>
}

/** Where the session is, or will be, that a caller starts or switches. */
export interface StandingTarget {
  projectPath?: string | null
  hostId?: string | null
  /** A session that is there already, on this computer. */
  sessionId?: string
}

/** How far a caller's sessions may go: the rank it holds them to, and what that counts for. */
export interface Standing {
  starter: ModeRank | null
  scope: StartedScope
}

/** The plugin that calls; null for a session, and for a client outside Kettu. */
export function callingPlugin(caller: Caller): string | null {
  return caller.external?.transport === 'plugin' ? pluginOfStarter(caller.external.starterId) : null
}

/** Whether a plugin may act on a session that is there. */
export function pluginReaches(reach: PluginSessionReach | undefined, sessionId: string): boolean {
  try {
    return reach?.reach(sessionId) !== undefined
  } catch {
    return false
  }
}

/** A plugin's standing; where nothing says what the user set, the least. */
export async function pluginStanding(
  reach: PluginSessionReach | undefined,
  pluginId: string,
  agentId: AgentId,
  target: StandingTarget,
): Promise<Standing & { starter: ModeRank }> {
  const starter = !reach
    ? 1
    : target.hostId != null
      ? await reach.ceilingElsewhere(pluginId, agentId)
      : target.sessionId !== undefined
        ? await reach.ceilingOn(pluginId, target.sessionId, agentId)
        : await reach.ceiling(pluginId, agentId, target.projectPath || null)
  return { starter, scope: 'same-scope' }
}

/** What a mode past `ceiling` does, for the error that names the mode. */
export function pastCeiling(caller: Caller, ceiling: ModeRank): string {
  if (callingPlugin(caller) === null) return "exceeds your session's permission ceiling"
  const widest = workflowPermissionForRank(ceiling)
  return askedByHeld()
    ? `is wider than "${widest}", as far as the session this plugin works for may go`
    : `is wider than "${widest}", the widest mode the user lets this plugin set; ` +
        "they can change it on the plugin's page"
}
