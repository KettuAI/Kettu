import { useLayoutEffect, useRef, useState } from 'react'
import { harnessOf, type AgentId } from '@shared/thread'
import { requestSeparateAgent } from '@renderer/features/settings/add-agent-request'
import { agentsOn, checkSharedAccount, useAgentsStore } from '@renderer/stores/agents'
import { useStableCallback } from './use-stable-callback'

/** What a check was made for; its answer counts for nothing else. */
interface Target {
  scope: string
  hostId: string | null
  agentId: AgentId
}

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
  /** Sends the held message, its account just checked. */
  onContinue: () => void
}) {
  const [asked, setAsked] = useState<(Target & { account: string }) | null>(null)
  const [busy, setBusy] = useState(false)
  const checking = useRef<Target | null>(null)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const isTarget = (target: Target): boolean =>
    target.scope === scope && target.hostId === hostId && target.agentId === agentId
  const isCurrent = useStableCallback(isTarget)
  const go = useStableCallback(onContinue)

  /** Whether the message has to wait for `ready`, read as it is sent. */
  const applies = (): boolean =>
    agentId !== null &&
    harnessOf(agentId) === 'antigravity' &&
    agentsOn(useAgentsStore.getState(), hostId).byId[agentId]?.sharesSignIn === true

  /**
   * False when the message stays in the composer: the account needs an answer, a check for the same
   * target is under way, or the composer closed or turned to another target meanwhile.
   */
  const ready = async (accept?: string): Promise<boolean> => {
    if (agentId === null || !applies()) return true
    if (checking.current && isCurrent(checking.current)) return false
    const target: Target = { scope, hostId, agentId }
    checking.current = target
    try {
      const account = await checkSharedAccount(hostId, agentId, accept)
      // A later check took over, so going back to this target must not send twice.
      if (checking.current !== target || !mounted.current || !isCurrent(target)) return false
      setAsked(account === null ? null : { ...target, account })
      return account === null
    } finally {
      if (checking.current === target) checking.current = null
    }
  }

  const shown = asked && isTarget(asked) ? asked : null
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
