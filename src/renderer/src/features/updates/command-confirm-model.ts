// The step before Kettu runs the update of a program the user installed: its command, shown with
// Run and Cancel on every surface that offers the update.

import { create } from 'zustand'
import type { AgentStatus } from '@shared/agent-host'
import { updateOffer } from '@shared/agent-update-offer'
import { collectFleetProgramCommands, type FleetHarnessTarget } from '@shared/fleet-harness-updates'
import { hostDisplayName } from '@shared/remote/hosts'
import type { AgentId } from '@shared/thread'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useHostsStore } from '@renderer/stores/hosts'

/** A program's update command, the harness it updates, and optionally the host it runs on. */
export interface ProgramCommand {
  agentId: AgentId
  name: string
  command: string
  /** Target host id (`null` or omitted for this computer). */
  hostId?: string | null
  /** Target host display name, shown when confirming remote or multi-host commands. */
  hostName?: string | null
}

export interface CommandQuestion {
  commands: ProgramCommand[]
  answer: (run: boolean) => void
}

export const useCommandQuestion = create<{ question: CommandQuestion | null }>(() => ({
  question: null,
}))

/**
 * Shows the commands, deduplicated per `(hostId, command)`, and resolves to whether the user chose
 * Run; true at once when there are none, as for updates of Kettu's own installs.
 */
export function confirmCommands(commands: readonly ProgramCommand[]): Promise<boolean> {
  const unique = collectFleetProgramCommands(
    commands.map((entry) => ({
      hostId: entry.hostId ?? null,
      hostName: entry.hostName ?? null,
      agentId: entry.agentId,
      name: entry.name,
      command: entry.command,
    })),
  )
  if (unique.length === 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    useCommandQuestion.getState().question?.answer(false)
    useCommandQuestion.setState({ question: { commands: unique, answer: resolve } })
  })
}

function hostNameFor(hostId: string | null): string | null {
  const status = useHostsStore.getState().status
  if (hostId === null) return status?.self.name ?? null
  const found = status?.hosts?.find((h) => h.id === hostId)
  return found ? hostDisplayName(found) : null
}

/** The update commands of the user's own programs among these local harnesses' updates on offer. */
export function programCommands(agentIds: readonly AgentId[]): ProgramCommand[] {
  return programCommandsForTargets(agentIds.map((agentId) => ({ hostId: null, agentId })))
}

/** The update commands of the user's own programs across one or more `(hostId, agentId)` targets. */
export function programCommandsForTargets(
  targets: readonly FleetHarnessTarget[],
): ProgramCommand[] {
  const agents = useAgentsStore.getState()
  return targets.flatMap(({ hostId, agentId }) => {
    const status = agentsOn(agents, hostId).byId[agentId]
    const offer = status ? updateOffer(status) : null
    if (!offer?.command) return []
    return [
      {
        hostId,
        hostName: hostNameFor(hostId),
        agentId,
        name: offer.name,
        command: offer.command,
      },
    ]
  })
}

/** Updates the user's own program once they saw its command and chose Run. */
export async function confirmCliUpdate(status: AgentStatus): Promise<void> {
  const update = status.cli?.update
  if (update) {
    const command = { agentId: status.id, name: status.harnessName, command: update.command }
    if (!(await confirmCommands([command]))) return
  }
  await useAgentsStore.getState().updateCli(status.id)
}
