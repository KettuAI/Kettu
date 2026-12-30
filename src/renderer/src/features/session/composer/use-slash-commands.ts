import { useEffect, useMemo } from 'react'
import { activeSideChatCommands, type SideChatCommandName } from '@shared/slash'
import type { SlashCommand } from '@shared/thread'
import { loadKettuCommands, useKettuCommands } from '@renderer/stores/kettu-commands'
import { mergeCommands } from './slash-list'

/**
 * The commands the composer lists: Kettu's own and the host's, with the agent's. `hostId` is the
 * host the session is on, null being this computer.
 */
export function useSlashCommands(
  hostId: string | null,
  builtin: readonly SlashCommand[],
  agent: readonly SlashCommand[],
  options?: { omitSideChat?: boolean },
): SlashCommand[] {
  const kettu = useKettuCommands(hostId)
  const omitSideChat = options?.omitSideChat === true
  useEffect(() => {
    void loadKettuCommands(hostId)
  }, [hostId])
  return useMemo(
    () => mergeCommands({ builtin, kettu, agent, omitSideChat }),
    [builtin, kettu, agent, omitSideChat],
  )
}

/** Which side-chat command names Kettu handles for this host and session's commands. */
export function useSideChatCommands(
  hostId: string | null,
  agent: readonly SlashCommand[],
): readonly SideChatCommandName[] {
  const kettu = useKettuCommands(hostId)
  return useMemo(() => activeSideChatCommands(kettu, agent), [kettu, agent])
}
