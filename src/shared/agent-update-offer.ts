// The update a harness offers through one of its agents, which the sidebar's card and the notch
// island both offer.

import type { AgentStatus, ProgramMethod } from './agent-host'
import type { AgentId, HarnessId } from './thread'

/** One harness's update on offer, as the card and its popover name it. */
export interface AgentUpdateOffer {
  agentId: AgentId
  name: string
  /** The version that runs now; null when unknown. */
  from: string | null
  to: string
  /** The command that updates the user's own program; null when Kettu updates its package. */
  command: string | null
  /** How the user installed their program, which the command follows. */
  method: ProgramMethod | null
  /** Kettu's package the update installs; `versions` when `from` and `to` are its own. */
  package: { name: string; versions: boolean } | null
  /** Where the user's program that the command updates is; null when Kettu updates its package. */
  path?: string | null
}

/**
 * Whether the agent's update is listed at all. One turned off in Settings has none to show, unless
 * its update runs now or was already asked for (`requested`: installing, queued or waiting). With
 * the host's checks off none is either, but one the user started stays, failed ones too.
 */
export function listsUpdate(status: AgentStatus, requested: boolean): boolean {
  const update = status.task?.kind === 'update' ? status.task.state : null
  if (requested || update === 'running') return true
  if (status.disabled) return false
  return !status.updateChecksOff || update === 'failed'
}

/**
 * The harnesses whose updates are listed, once each, through one of their agents. A computer has
 * one program per harness, which all its agents run, so its default agent need not be on: the
 * agent an update was asked for (`requested`) comes first, then the default one, then the first
 * that is on. Every entry point, list, notice and count of updates goes by this.
 */
export function updateAgents(
  statuses: Iterable<AgentStatus>,
  requested: (status: AgentStatus) => boolean = () => false,
  lists: (status: AgentStatus, requested: boolean) => boolean = listsUpdate,
): AgentStatus[] {
  const chosen = new Map<HarnessId, { status: AgentStatus; rank: number }>()
  for (const status of statuses) {
    if (status.registered === false) continue
    const asked = requested(status)
    if (!lists(status, asked)) continue
    const rank = asked ? 0 : status.disabled ? 3 : status.isDefault ? 1 : 2
    const known = chosen.get(status.harnessId)
    if (!known || rank < known.rank) chosen.set(status.harnessId, { status, rank })
  }
  return [...chosen.values()].map(({ status }) => status)
}

/**
 * The version on offer that the user skipped on that computer, or null. Its host clears
 * `updateSkipped` once a newer one is out. With the checks off the host sets it for every update,
 * skipped or not, so what a check by hand found then counts as no skip.
 */
export function skippedAgentVersion(status: AgentStatus): string | null {
  if (!status.updateSkipped || status.updateChecksOff) return null
  return updateOffer(status)?.to ?? status.cli?.newerVersion ?? null
}

/** The update a harness offers through this agent, or null when it is up to date. */
export function updateOffer(
  status: AgentStatus,
  route?: 'cli' | 'package' | null,
): AgentUpdateOffer | null {
  if (route === null || status.uninstalled) return null
  const base = { agentId: status.id, name: status.harnessName }
  const cli = status.cli
  if (route !== 'package' && cli?.installed && cli.update) {
    return {
      ...base,
      from: cli.installed?.version ?? null,
      to: cli.update.version,
      command: cli.update.command,
      method: cli.method,
      package: null,
      path: cli.installed?.path ?? null,
    }
  }
  if (route === 'cli') return null
  const { update } = status
  // A release Kettu installed from the registry moves to the version the registry lists.
  if (update && status.release) {
    const { version } = status.release
    return {
      ...base,
      from: version,
      to: update.adapterVersion,
      command: null,
      method: null,
      package: null,
      path: null,
    }
  }
  if (!update || !status.package?.installed) return null
  const current = cli ? (cli.installed?.version ?? null) : status.version
  // An update that brings no newer agent changes only the package, so it names the package's
  // versions.
  const agent = update.cliVersion !== null && update.cliVersion !== current
  return {
    ...base,
    from: agent ? current : status.package.version,
    to: agent ? update.cliVersion! : update.adapterVersion,
    command: null,
    method: null,
    package: { name: status.package.name, versions: !agent },
    path: null,
  }
}

export function retryRoute(status: AgentStatus): 'cli' | 'package' | null {
  const { task, cli } = status
  if (task?.kind === 'update') {
    if (task.updateRoute) return task.updateRoute
    if (task.method || (cli?.update && task.command === cli.update.command)) return 'cli'
    if (status.package?.installed || status.release) return 'package'
  }
  const offer = updateOffer(status)
  return offer ? (offer.command === null ? 'package' : 'cli') : null
}
