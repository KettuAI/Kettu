import { useRef, useState } from 'react'
import { harnessOf, type AgentId } from '@shared/thread'
import { requestSeparateAgent } from '@renderer/features/settings/add-agent-request'
import { agentsOn, checkSharedAccount, useAgentsStore } from '@renderer/stores/agents'
import { useStableCallback } from './use-stable-callback'

/**
 * Holds a message while the sign-in its agent shares with the Antigravity app is on an account
 * that was switched outside Kettu, until the user goes on with it or sets up a separate agent.
 */
export function useSharedAccount({
  hostId,
  scope,
  agentId,
  onContinue,
}: {
  hostId: string | null
  /** The session or draft the message is in. */
  scope: string
  /** The agent the message goes to on its own sign-in; null when it goes to none, as over a model API. */
  agentId: AgentId | null
  /** Sends the held message. */
  onContinue: () => void
}) {
  const [asked, setAsked] = useState<{ scope: string; agentId: AgentId; account: string } | null>(
    null,
  )
  const [busy, setBusy] = useState(false)
  const checking = useRef(false)
  const currentScope = useStableCallback(() => scope)
  const go = useStableCallback(onContinue)

  /** Whether the message has to wait for `ready`, read as it is sent. */
  const applies = (): boolean =>
    agentId !== null &&
    harnessOf(agentId) === 'antigravity' &&
    agentsOn(useAgentsStore.getState(), hostId).byId[agentId]?.sharesSignIn === true

  /** False when the message stays in the composer. */
  const ready = async (accept?: string): Promise<boolean> => {
    if (agentId === null || !applies()) return true
    if (checking.current) return false
    checking.current = true
    try {
      const account = await checkSharedAccount(hostId, agentId, accept)
      setAsked(account === null ? null : { scope, agentId, account })
      return account === null && currentScope() === scope
    } finally {
      checking.current = false
    }
  }

  const shown = asked?.scope === scope && asked.agentId === agentId ? asked : null
  const notice = shown && {
    account: shown.account,
    busy,
    onContinue: () => {
      setBusy(true)
      void ready(shown.account)
        .then((accepted) => {
          if (accepted) go()
        })
        .finally(() => setBusy(false))
    },
    onSeparate: () => {
      setAsked(null)
      requestSeparateAgent(hostId, harnessOf(shown.agentId))
    },
  }
  return { applies, ready, notice }
}
