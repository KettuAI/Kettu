import { useEffect } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AgentStatus } from '@shared/agent-host'
import { needsAgentSignInPrompt } from '@shared/agent-availability'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { updateCardLabel, type UpdateCard } from '@renderer/features/updates/card-model'
import { deriveFleetViewModel } from '@renderer/features/updates/fleet-view-model'
import { useUpdates } from '@renderer/features/updates/use-updates'
import { i18n } from '@renderer/lib/i18n'
import { useClock } from '@renderer/lib/use-now'
import { hostProviderStateOf, useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { useAgentsStore } from '@renderer/stores/agents'
import { useFleetSidebarSummary, type FleetSidebarState } from '@renderer/stores/fleet-updates'
import { clearSignInDismissed, useSignInNotice } from '@renderer/stores/sign-in-notice'

/** What the footer's notices show, each empty while it has nothing to say. */
export interface Notices {
  /** The agents that need sign-in and have not been dismissed. */
  signIn: AgentStatus[]
  /** The one update card, for Kettu and the harnesses alike. */
  update: UpdateCard | null
  /** Active multi-host fleet update label when remote clients or harnesses participate. */
  fleetLabel?: string | null
}

/** What the collapsed sidebar's toggle says of the notices it hides. */
export interface NoticeSummary {
  /** Each notice's words, in the footer's order. */
  labels: string[]
  /** The notices in one sentence, which lists them. */
  name: string
}

/** "Codex needs you to sign in"、模型厂商配置提示，或汇总需要登录的智能体数量。 */
export function signInLabel(
  agents: readonly Pick<AgentStatus, 'name' | 'modelProviders'>[],
): string {
  if (agents.length === 1) {
    const agent = agents[0]!
    return i18n.t(
      usesModelProviders(agent) ? 'sidebar:footer.signInProviderOne' : 'sidebar:footer.signInOne',
      { name: agent.name },
    )
  }
  return i18n.t('sidebar:footer.signInMany', { count: agents.length })
}

/** The notices' words and their sentence; null while no notice shows. */
export function noticeSummary({ signIn, update, fleetLabel }: Notices): NoticeSummary | null {
  const labels = [
    signIn.length > 0 ? signInLabel(signIn) : null,
    fleetLabel ?? (update ? updateCardLabel(update) : null),
  ].filter((label) => label !== null)
  if (labels.length === 0) return null
  return {
    labels,
    name: i18n.t('sidebar:footer.noticesName', {
      list: labels.join(i18n.t('sidebar:footer.listSeparator')),
    }),
  }
}

const MINUTE = 60_000

function fleetNoticeLabel(fleet: FleetSidebarState | null, now: number): string | null {
  if (!fleet) return null
  return deriveFleetViewModel(fleet, {
    now,
    t: i18n.getFixedT(null, 'updates'),
  }).sidebarTitle
}

/** The sign-in and update notices, from the agents and the updater, and their summary. */
export function useNotices(): Notices & { summary: NoticeSummary | null } {
  const localProviders = useAgentProvidersStore((s) => hostProviderStateOf(s.byHost, null))
  const requiredSignIn = useAgentsStore(
    useShallow((s) =>
      s.order.flatMap((id) => {
        const status = s.byId[id]
        return status && needsAgentSignInPrompt(status, localProviders) ? [status] : []
      }),
    ),
  )
  const dismissedSignIn = useSignInNotice((s) => s.dismissed)
  const signedInAgain = useAgentsStore(
    useShallow((s) => dismissedSignIn.filter((id) => s.byId[id]?.signIn === 'signed-in')),
  )
  useEffect(() => {
    if (signedInAgain.length > 0) clearSignInDismissed(signedInAgain)
  }, [signedInAgain])
  const signIn = requiredSignIn.filter((status) => !dismissedSignIn.includes(status.id))
  const now = useClock((at) => Math.floor(at / MINUTE)) * MINUTE
  const fleet = useFleetSidebarSummary()
  const notices: Notices = {
    signIn,
    update: useUpdates().card,
    fleetLabel: fleetNoticeLabel(fleet, now),
  }
  return { ...notices, summary: noticeSummary(notices) }
}
