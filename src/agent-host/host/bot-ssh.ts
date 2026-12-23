// How managed SSH reaches the Bots: whose session calls, what its Bot may use, and the cards that
// ask the user for more. The managers are read at each call, since they are made after the tools.

import type { BotManager } from '../bots/manager'
import { HostError } from '../errors'
import type { SessionManager } from '../sessions'
import type { SshToolsDeps } from '../ssh/tools'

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
