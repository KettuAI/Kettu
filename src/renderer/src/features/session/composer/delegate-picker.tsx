import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { setDraftDelegateTarget, useDraftDelegateTarget } from './delegation'

/**
 * Removable recipient chip shown above the composer editor while a target agent is selected for
 * manual delegation. Clicking the recipient reopens the picker to switch targets; clicking ×
 * clears the recipient so normal sending to the current session resumes.
 */
export function DelegateRecipientChip({
  draft,
  hostId,
  visible = true,
  onChange,
  onLeave,
}: {
  draft: string
  hostId: string | null
  visible?: boolean
  onChange: () => void
  onLeave: () => void
}) {
  const { t } = useTranslation('composer')
  const target = useDraftDelegateTarget(draft)
  const liveName = useAgentsStore((s) =>
    target ? agentsOn(s, hostId).byId[target.agentId]?.name : undefined,
  )
  if (!visible || !target) return null
  const displayName = liveName ?? target.name

  return (
    <div
      role="region"
      aria-label={t('delegation.recipientLabel')}
      data-composer-own=""
      data-delegate-recipient=""
      className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 pb-1.5"
    >
      <div className="flex h-6.5 max-w-64 min-w-0 animate-in items-center gap-1 rounded-lg bg-subtle pr-0.5 pl-2 text-small text-primary shadow-[inset_0_0_0_var(--hairline)_var(--border-subtle)] transition-shadow duration-(--duration-fast) fade-in animation-duration-(--duration-fast) hover:shadow-[inset_0_0_0_var(--hairline)_var(--border-strong)]">
        <button
          type="button"
          aria-label={t('delegation.changeRecipient', { agent: displayName })}
          data-delegate-change=""
          onClick={onChange}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left outline-none transition-colors duration-(--duration-fast) hover:text-primary focus-ring"
        >
          <AgentMark agent={target.agentId} size={14} hostId={hostId} />
          <span className="min-w-0 truncate font-medium">
            {t('delegation.to', { agent: displayName })}
          </span>
        </button>
        <button
          type="button"
          aria-label={t('delegation.removeRecipient', { agent: displayName })}
          data-delegate-remove=""
          onClick={() => {
            setDraftDelegateTarget(draft, null)
            onLeave()
          }}
          className="flex size-5.5 shrink-0 items-center justify-center rounded-md text-tertiary outline-none transition-colors duration-(--duration-fast) hover:bg-hover hover:text-secondary focus-ring"
        >
          <HugeiconsIcon aria-hidden icon={Cancel01Icon} strokeWidth={1.9} className="size-3.5" />
        </button>
      </div>
      <span className="min-w-0 truncate text-caption text-tertiary">
        {t('delegation.chipHint')}
      </span>
    </div>
  )
}
