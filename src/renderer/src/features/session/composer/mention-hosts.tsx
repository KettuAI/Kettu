// Computer (host) mention rows, second-level browse header, and first-screen group
// rendered inside the composer `@` mention popover.

import { ArrowRight01Icon, ComputerIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { MentionableHostRow } from '@shared/host-mentions'
import { platformName } from '@shared/platform'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { BrowseHeader, HighlightSubstring } from './mention-popover'

/** Header of the second-level `@` "Computers" view when browsing more than 4 computers. */
export function HostBrowseHeader({
  id,
  query,
  onBack,
}: {
  id: string
  query: string
  onBack: () => void
}) {
  const { t } = useTranslation('composer')
  return (
    <BrowseHeader
      id={id}
      title={t('mentions.computers')}
      query={query}
      onBack={onBack}
      keys={[t('mentions.keysMove'), t('mentions.keysInsert')]}
    />
  )
}

/** Overflow / browse-all row for the Computers group when more than 4 computers are present. */
export function BrowseHostsMentionItem({
  id,
  totalCount,
  moreCount,
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  totalCount: number
  moreCount?: number
  highlighted: boolean
  onHighlight: () => void
  onChoose: () => void
}) {
  const { t } = useTranslation('composer')
  const subtitle =
    moreCount !== undefined
      ? t('mentions.browseComputersMore', { count: moreCount })
      : t('mentions.browseComputersCount', { count: totalCount })
  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted}
      data-highlighted={highlighted ? '' : undefined}
      data-mention-browse-hosts=""
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={onHighlight}
      onClick={onChoose}
      className="flex min-h-7.5 cursor-default items-center gap-2 rounded-md px-2 text-menu outline-none select-none"
    >
      <Glyph icon={ComputerIcon} className="size-3.75 shrink-0 text-icon" />
      <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden whitespace-nowrap">
        <span className="shrink-0 font-medium text-primary">{t('mentions.browseComputers')}</span>
        <span className="min-w-0 truncate text-hint text-tertiary">{subtitle}</span>
      </span>
      <Glyph icon={ArrowRight01Icon} className="ml-4 size-3.5 shrink-0 text-tertiary" />
    </div>
  )
}

/** A single computer row inside the `@` mention popover (offline computers are greyed out and disabled). */
export function HostMentionItem({
  id,
  row,
  query = '',
  highlighted,
  onHighlight,
  onChoose,
}: {
  id: string
  row: MentionableHostRow
  query?: string
  highlighted: boolean
  onHighlight: () => void
  onChoose: (row: MentionableHostRow) => void
}) {
  const { t } = useTranslation('composer')
  const disabled = !row.selectable
  const tooltip = disabled
    ? row.disabledReason === 'unaddressable'
      ? t('mentions.computerUnaddressableTooltip', { name: row.name })
      : row.disabledReason === 'connecting'
        ? t('mentions.computerConnectingTooltip', { name: row.name })
        : t('mentions.computerOfflineTooltip', { name: row.name })
    : [
        row.name,
        row.hostName && row.hostName !== row.name ? row.hostName : null,
        platformName(row.platform),
      ]
        .filter(Boolean)
        .join(' · ')

  const badge = row.isCurrent
    ? t('delegation.current')
    : row.isLocal
      ? t('place.thisComputer')
      : null

  return (
    <div
      role="option"
      id={id}
      aria-selected={highlighted && !disabled}
      aria-disabled={disabled || undefined}
      data-highlighted={highlighted && !disabled ? '' : undefined}
      data-disabled={disabled ? '' : undefined}
      data-mention-host={row.key}
      onMouseDown={(event) => event.preventDefault()}
      onMouseMove={() => {
        if (!disabled) onHighlight()
      }}
      onClick={() => {
        if (!disabled) onChoose(row)
      }}
      title={tooltip}
      className={cn(
        'flex min-h-7.5 cursor-default items-center gap-2 rounded-md px-2 text-menu outline-none select-none',
        disabled && 'opacity-50',
      )}
    >
      <HostIcon platform={row.platform} className="size-3.75 shrink-0 text-icon" />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden whitespace-nowrap">
        <span className="min-w-0 truncate font-medium text-primary">
          <HighlightSubstring text={row.name} query={query} />
        </span>
        {badge && (
          <span className="shrink-0 rounded bg-subtle px-1 py-0.5 text-caption leading-none text-tertiary">
            {badge}
          </span>
        )}
        {row.hostName && row.hostName !== row.name && (
          <span className="min-w-0 truncate text-hint text-tertiary">
            <HighlightSubstring text={row.hostName} query={query} />
          </span>
        )}
      </span>
      <span className="ml-4 flex shrink-0 items-center gap-1.5">
        {row.status === 'online' ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-caption text-success whitespace-nowrap">
            <span aria-hidden className="size-1.5 rounded-full bg-success" />
            <span>{t('crossHostDelegation.hostOnline')}</span>
          </span>
        ) : row.status === 'standby' ? (
          <span className="shrink-0 text-caption text-tertiary whitespace-nowrap">
            {t('mentions.computerStandby')}
          </span>
        ) : row.status === 'connecting' ? (
          <span className="shrink-0 text-caption text-tertiary whitespace-nowrap">
            {t('crossHostDelegation.hostConnecting')}
          </span>
        ) : (
          <span className="shrink-0 text-caption text-tertiary whitespace-nowrap">
            {t('mentions.sessionsOffline')}
          </span>
        )}
      </span>
    </div>
  )
}
