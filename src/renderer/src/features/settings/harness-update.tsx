// A harness's update as Settings draws it in place: on its card, on its own page and on its agents'.

import { useState, type ReactNode } from 'react'
import { Cancel01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { updateOffer } from '@shared/agent-update-offer'
import { fleetHarnessVersionsText } from '@shared/fleet-harness-updates'
import { hostDisplayName } from '@shared/remote/hosts'
import { Icon } from '@renderer/components/affect/app-shell'
import { forgetFleetHarnessUpdate } from '@renderer/features/updates/harness-updates'
import { UpdateNowDialog } from '@renderer/features/updates/update-parts'
import { useHostScope } from '@renderer/stores/host-scope'
import { useHostsStore } from '@renderer/stores/hosts'
import { LoadingDots, Pill, SetButton } from './controls'
import {
  dismissHarnessUpdate,
  retryHarnessUpdate,
  startHarnessUpdate,
  updateTarget,
  useHarnessUpdatePhase,
} from './harness-update-actions'

/** The small x inside a pill that cancels its task or dismisses its failure. */
export function PillClose({
  label,
  tone,
  onClick,
}: {
  label: string
  tone: 'info' | 'error'
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="k-pill-close"
      data-tone={tone}
    >
      <Icon icon={Cancel01Icon} size={10} />
    </button>
  )
}

/** A failed update at the end of a card: retry it, or put it away. */
export function UpdateFailedPill({ status, error }: { status: AgentStatus; error: string | null }) {
  const { hostId, useAgentsStore } = useHostScope()
  const { t } = useTranslation('settings')
  return (
    <Pill tone="error" className="k-badge-error">
      <button
        type="button"
        title={error ?? undefined}
        onClick={() => retryHarnessUpdate(useAgentsStore, hostId, status)}
        className="k-badge-action"
      >
        <Icon icon={RefreshIcon} size={12} />
        {t('agents.update.failed')}
      </button>
      <PillClose
        label={t('agents.task.dismiss')}
        tone="error"
        onClick={() => dismissHarnessUpdate(useAgentsStore, hostId, status)}
      />
    </Pill>
  )
}

/** An update asked for that has not started yet, at the end of a card, with a way out of it. */
export function UpdatePendingPill({
  status,
  phase,
}: {
  status: AgentStatus
  phase: 'waiting' | 'queued'
}) {
  const { hostId, useAgentsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'updates'])
  const waiting = phase === 'waiting'
  return (
    <Pill tone={waiting ? 'warning' : 'neutral'} className="k-badge-pending">
      {t(waiting ? 'agents.update.waitingForSessions' : 'agents.update.queued')}
      <PillClose
        label={t('updates:harness.dontWait')}
        tone="info"
        onClick={() =>
          forgetFleetHarnessUpdate(hostId, updateTarget(useAgentsStore, hostId, status).agentId)
        }
      />
    </Pill>
  )
}

/**
 * The update on offer as a button that starts it in place. Once asked for, the button gives way to
 * where the update is: starting, queued, or waiting for sessions, which it can also stop.
 */
export function HarnessUpdateButton({
  status,
  variant,
  offerOnly,
  children,
}: {
  status: AgentStatus
  variant?: 'primary' | 'secondary'
  /** Nothing once the update was asked for, where a notice on the page says how it is going. */
  offerOnly?: boolean
  /** The button's words, in place of Update. */
  children?: ReactNode
}) {
  const { hostId, useAgentsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'updates'])
  const phase = useHarnessUpdatePhase(status)
  const hostName = useHostsStore((s) => {
    const host = hostId === null ? null : s.status?.hosts?.find((h) => h.id === hostId)
    return host ? hostDisplayName(host) : null
  })
  const [asking, setAsking] = useState(false)
  // Its sessions ended, or it was called off, while the question was open.
  if (asking && phase !== 'waiting') setAsking(false)
  const offer = updateOffer(status)
  if (phase !== null && offerOnly) return null
  if (phase === 'installing') {
    return (
      <span className="k-end k-muted">
        <LoadingDots decorative className="size-3" />
        {t('agents.update.updating')}
      </span>
    )
  }
  if (phase !== null) {
    const target = updateTarget(useAgentsStore, hostId, status)
    return (
      <>
        <Pill tone={phase === 'waiting' ? 'warning' : 'neutral'}>
          {t(phase === 'waiting' ? 'agents.update.waitingForSessions' : 'agents.update.queued')}
        </Pill>
        <SetButton variant="ghost" onClick={() => forgetFleetHarnessUpdate(hostId, target.agentId)}>
          {t('updates:harness.dontWait')}
        </SetButton>
        {phase === 'waiting' && (
          <>
            <SetButton onClick={() => setAsking(true)}>{t('updates:harness.now')}</SetButton>
            <UpdateNowDialog
              agentId={target.agentId}
              name={status.harnessName}
              hostId={hostId}
              hostName={hostName}
              open={asking}
              onOpenChange={setAsking}
            />
          </>
        )}
      </>
    )
  }
  if (!offer) return null
  return (
    <SetButton
      variant={variant}
      title={offer.command ?? fleetHarnessVersionsText(offer.from, offer.to, offer.package)}
      onClick={() => startHarnessUpdate(useAgentsStore, hostId, status)}
    >
      {children ?? t('agents.update.button')}
    </SetButton>
  )
}
