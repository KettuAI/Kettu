import { useMemo, useState } from 'react'
import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { ArrowDown01Icon, ArrowLeft01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { useHeaderChip } from './header-chip'
import { SUBAGENTS_ICON } from './subagent/icon'
import { parentChipText, summarizeFamilyTrigger, type SessionFamily } from './session-family-model'

const SessionFamilyPopoverContent = lazySoon(() =>
  import('./session-family-popover').then((module) => ({
    default: module.SessionFamilyPopoverContent,
  })),
)

/**
 * Header entry for a session family:
 * - `crumb` (when viewing a child/sub-session): replaces the parent crumb at the start of the top
 *   bar, keeping the parent icon and title with a chevron, followed by `/`; a back arrow when narrow.
 * - `chip` (when viewing the root/parent session with children): the sub-agents' icon and how many
 *   run at the right of the bar, which open the same navigation and family usage rollup popover.
 */
export function SessionFamilyMenu({
  family,
  variant,
}: {
  family: SessionFamily
  variant: 'crumb' | 'chip'
}) {
  const { t } = useTranslation('session')
  const chip = useHeaderChip()
  const [open, setOpen] = useState(false)

  const parent = family.parent
  const parentTitle = parent ? sessionTitle(parent) : ''
  const triggerSummary = useMemo(() => summarizeFamilyTrigger(family), [family])
  const chipText = parentChipText(t, triggerSummary)
  const hasActiveChipTone =
    triggerSummary.tone === 'waiting' ||
    triggerSummary.tone === 'running' ||
    triggerSummary.tone === 'background' ||
    triggerSummary.tone === 'error'
  // Only what asks for the user is written out; otherwise the dot says it beside the count.
  const asks = triggerSummary.tone === 'waiting' || triggerSummary.tone === 'error'
  const { running, primaryCount } = triggerSummary
  const count = !asks
    ? running > 0
      ? String(running)
      : undefined
    : running > primaryCount
      ? t('sessionFamily.activity.running', { count: running })
      : undefined
  const chipIcon = (size = 14) => (
    <span aria-hidden className="ks-chip__icon">
      <Icon icon={SUBAGENTS_ICON} size={size} />
      {hasActiveChipTone && (
        <span
          data-kettu-slot="status-dot"
          data-status={triggerSummary.tone}
          className="ks-chip__dot"
          data-tone={triggerSummary.tone}
        />
      )}
    </span>
  )
  const triggerLabel = parent
    ? t('sessionFamily.triggerChild', { title: parentTitle, count: family.members.length })
    : hasActiveChipTone
      ? chipText
      : t('sessionFamily.triggerParent', { count: family.childCount })

  const trigger =
    variant === 'crumb' && parent ? (
      <Button
        variant="quiet"
        size="compact"
        aria-label={triggerLabel}
        title={triggerLabel}
        data-testid="session-family-trigger"
        className="ks-crumb ks-family-trigger h-6.5 min-w-24 shrink-1000 justify-start gap-1.5 pr-1.5 pl-1.5 font-normal"
      >
        {/* A narrow bar keeps only a way back; the parent's mark and title come back with room. */}
        <span aria-hidden className="ks-crumb__back">
          <Glyph icon={ArrowLeft01Icon} size={14} />
        </span>
        <span className="ks-crumb__mark">
          <AgentMark
            agent={parent.agentId}
            size={14}
            hostId={hostOfSession(parent)}
            className="shrink-0"
          />
        </span>
        <span className="ks-crumb__label min-w-0 max-w-40 truncate">{parentTitle}</span>
        <span aria-hidden className="ks-crumb__label inline-flex shrink-0 items-center">
          <Glyph icon={ArrowDown01Icon} size={12} className="shrink-0" />
        </span>
      </Button>
    ) : (
      chip(
        <button
          type="button"
          aria-label={triggerLabel}
          title={triggerLabel}
          data-testid="session-family-trigger"
          className={cn(
            'ks-chip ks-family-chip',
            triggerSummary.tone === 'waiting' && 'ks-family-chip--waiting',
            triggerSummary.tone === 'error' && 'ks-family-chip--error',
          )}
        >
          {chipIcon()}
          {asks ? (
            <>
              <span className="ks-chip__text">{chipText}</span>
              {count && (
                <span aria-hidden className="ks-chip__dim tabular">
                  {count}
                </span>
              )}
            </>
          ) : (
            count && (
              <span aria-hidden className="ks-chip__num tabular">
                {count}
              </span>
            )
          )}
        </button>,
        {
          id: 'family',
          label: triggerLabel,
          tone: hasActiveChipTone ? triggerSummary.tone : undefined,
          text: asks ? chipText : undefined,
          count,
        },
        chipIcon,
      )
    )

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={trigger} />
        <PopoverContent
          align={variant === 'chip' ? 'end' : 'start'}
          sideOffset={8}
          className="ks-family-pop w-[calc(368px*var(--ui-scale))] max-w-[min(400px*var(--ui-scale),calc(100vw-24px))] gap-0 overflow-hidden p-0"
        >
          {open && (
            <PartBoundary>
              <SessionFamilyPopoverContent family={family} onClose={() => setOpen(false)} />
            </PartBoundary>
          )}
        </PopoverContent>
      </Popover>
      {variant === 'crumb' && parent && (
        <span aria-hidden className="mx-1.5 shrink-0 text-ui text-border-strong">
          /
        </span>
      )}
    </>
  )
}

export type { SessionSummary }
