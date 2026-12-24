// How managed SSH reaches the Bots: whose session calls, what its Bot may use, and the cards that
// ask the user for more. The managers are read at each call, since they are made after the tools.

import type { SshVaultSnapshot } from '@shared/ssh-vault'
import type { BotManager } from '../bots/manager'
import type { ArtifactService } from '../artifacts/service'
import { HostError } from '../errors'
import type { SessionManager } from '../sessions'
import type { GivenTools } from '../sessions/tool-reminders'
import { SSH_LIST_SERVERS, type SshToolsDeps } from '../ssh/tools'

export interface BotSshParts {
  readonly sessions: Pick<
    SessionManager,
    'botRefOf' | 'botSshAccessAsked' | 'endSshAsks' | 'turnOrigin'
  >
  readonly bots: Pick<BotManager, 'accessWaitMs' | 'grantSsh' | 'sshGrantsFor'>
}

export function botSshDeps(
  parts: () => BotSshParts,
): Required<Pick<SshToolsDeps, 'askBotAccess' | 'botGrants' | 'endAsk' | 'grantBotAccess'>> {
  return {
    botGrants: (sessionId, standing) => {
      const { bots, sessions } = parts()
      const ref = sessions.botRefOf(sessionId)
      if (!ref) return null
      const outside = standing?.outside ?? sessions.turnOrigin(sessionId) === 'outside'
      return bots.sshGrantsFor(ref, sessionId, outside, standing !== undefined)
    },
    endAsk: (sessionId, entryId) => parts().sessions.endSshAsks({ sessionId, entryId }),
    askBotAccess: (sessionId, draft) => {
      const { bots, sessions } = parts()
      const ref = sessions.botRefOf(sessionId)
      if (!ref) return null
      const { botName } = bots.sshGrantsFor(ref, sessionId)
      return sessions.botSshAccessAsked(
        sessionId,
        { ...draft, botId: ref.botId, botName },
        bots.accessWaitMs(ref, sessionId),
      )
    },
    grantBotAccess: async (sessionId, grant) => {
      const { bots, sessions } = parts()
      const ref = sessions.botRefOf(sessionId)
      if (!ref) throw new HostError('forbidden', 'This session is not a Bot session.')
      await bots.grantSsh(ref, sessionId, grant)
    },
  }
}

/** Kettu's tools as a session's agent has them, and whether they reach a server for it. */
export function givenTools(
  service: Pick<ArtifactService, 'groupsOf' | 'offersTool'>,
  vault: Pick<SshVaultSnapshot, 'enabled' | 'servers'>,
  parts: BotSshParts,
  sessionId: string,
): GivenTools | null {
  const groups = service.groupsOf(sessionId)
  if (!groups) return null
  // A Bot sees only the servers it was granted.
  const bot = botSshDeps(() => parts).botGrants(sessionId)
  const servers =
    vault.enabled &&
    vault.servers.some(({ id }) => !bot || bot.servers.some(({ serverId }) => serverId === id)) &&
    service.offersTool(sessionId, SSH_LIST_SERVERS)
  return { groups, servers }
}
