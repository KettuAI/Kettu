import type { ReactNode } from 'react'
import { ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { DropdownMenuItem } from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { useUnreadMarkBlock, type UnreadMarkTarget } from '@renderer/stores/hosts'
import { useHostLabel } from './host-label'

/** Marks sessions or a task unread, or read; when a host cannot, it is disabled and says why. */
export function UnreadMenuItem({
  targets,
  unread,
  accelerator,
  shortcut,
  onMark,
}: {
  targets: readonly UnreadMarkTarget[]
  /** What it marks them. */
  unread: boolean
  accelerator?: string | undefined
  shortcut?: ReactNode
  onMark: () => void
}) {
  const { t } = useTranslation('sidebar')
  const block = useUnreadMarkBlock(targets, unread)
  const hostName = useHostLabel(block?.hostId ?? null)
  const reason = block && t(`row.unreadBlocked.${block.reason}`, { host: hostName })
  return (
    <DropdownMenuItem
      data-accelerator={accelerator}
      data-reason={reason ? '' : undefined}
      disabled={reason !== null}
      className={cn(reason && 'h-auto items-start py-1.5')}
      onClick={onMark}
    >
      <Glyph icon={ViewIcon} size={15} className={cn('shrink-0 text-icon', reason && 'mt-0.5')} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{unread ? t('row.markUnread') : t('row.markRead')}</span>
        {reason && <span className="mt-0.5 text-caption leading-snug text-tertiary">{reason}</span>}
      </span>
      {!reason && shortcut}
    </DropdownMenuItem>
  )
}
