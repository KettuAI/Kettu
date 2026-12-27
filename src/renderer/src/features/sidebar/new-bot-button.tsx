import { useState, type ReactElement, type ReactNode } from 'react'
import { Add01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostPlatform } from '@renderer/lib/platform'
import { useOtherHost } from '@renderer/stores/hosts'
import { openBotEditor, THIS_COMPUTER } from '@renderer/stores/view'
import { useNewBotTarget } from './bot-group-hooks'
import { useHostLabel } from './host-label'

export function HostPickerMenuItem({
  hostId,
  onSelect,
}: {
  hostId: string | null
  onSelect: () => void
}) {
  const other = useOtherHost(hostId)
  const label = useHostLabel(hostId)
  const system = hostId === null ? hostPlatform() : (other?.platform ?? 'linux')
  return (
    <DropdownMenuItem onClick={onSelect}>
      <HostIcon platform={system} className="size-3.5 shrink-0" />
      <span className="truncate">{label}</span>
    </DropdownMenuItem>
  )
}

/**
 * "New Bot" trigger for multi-host global Bot headers: opens a small host picker when more than
 * one shown host is online, creates directly on the only online host when one is online, and hides
 * when no shown host is online.
 */
export function NewBotHostPickerButton({
  hosts,
  buttonClassName,
  align = 'start',
  withTooltip = false,
  label: named,
  groupName,
  onOpenChange,
}: {
  hosts: readonly (string | null)[]
  buttonClassName: string
  align?: 'start' | 'end'
  withTooltip?: boolean
  label?: string
  /** The sidebar group the new Bot goes into. */
  groupName?: string
  onOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('bots')
  const target = useNewBotTarget(hosts)

  if (target.kind === 'none') return null

  const label = named ?? t('sidebar.add')

  if (target.kind === 'direct') {
    const button = (
      <button
        type="button"
        tabIndex={-1}
        aria-label={label}
        title={withTooltip ? undefined : label}
        onClick={() => openBotEditor(null, { hostId: target.hostId, groupName })}
        className={buttonClassName}
      >
        <Glyph icon={Add01Icon} size={14} />
      </button>
    )
    if (!withTooltip) return button
    return (
      <Tooltip>
        <TooltipTrigger delay={400} render={button} />
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    )
  }

  return (
    <NewBotHostMenu
      hostIds={target.hostIds}
      align={align}
      groupName={groupName}
      onOpenChange={onOpenChange}
      trigger={
        <button
          type="button"
          tabIndex={-1}
          aria-label={label}
          title={label}
          className={buttonClassName}
        />
      }
    >
      <Glyph icon={Add01Icon} size={14} />
    </NewBotHostMenu>
  )
}

/** Asks which online computer the new Bot goes on. */
function NewBotHostMenu({
  hostIds,
  align,
  groupName,
  onOpenChange,
  trigger,
  children,
}: {
  hostIds: readonly (string | null)[]
  align: 'start' | 'end'
  groupName?: string
  onOpenChange?: (open: boolean) => void
  trigger: ReactElement
  children: ReactNode
}) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setMounted(true)
        onOpenChange?.(next)
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setMounted(false)
      }}
    >
      <DropdownMenuTrigger render={trigger}>{children}</DropdownMenuTrigger>
      {mounted && (
        <DropdownMenuContent align={align}>
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t('sidebar.newOnHostTitle')}</DropdownMenuLabel>
            {hostIds.map((hostId) => (
              <HostPickerMenuItem
                key={hostId ?? THIS_COMPUTER}
                hostId={hostId}
                onSelect={() => openBotEditor(null, { hostId, groupName })}
              />
            ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      )}
    </DropdownMenu>
  )
}

/**
 * The place an empty Bot section holds, shaped like a Bot's row: New Bot and a line on what a Bot
 * is. Nothing while no shown computer is online.
 */
export function NewBotSlot({ hosts }: { hosts: readonly (string | null)[] }) {
  const { t } = useTranslation('bots')
  const target = useNewBotTarget(hosts)
  if (target.kind === 'none') return null

  const row = {
    type: 'button',
    'data-sidebar-row': '',
    'data-new-bot-slot': '',
    tabIndex: -1,
    title: t('sidebar.add'),
    className: 'ui-as-side__item ui-as-chat-folder kettu-bot-row__item',
  } as const
  const face = (
    <>
      <span className="kettu-bot-row__avatar-wrap">
        <span className="kettu-bot-card__avatar kettu-bot-slot__mark" aria-hidden>
          <Glyph icon={Add01Icon} size={16} />
        </span>
      </span>
      <span className="kettu-bot-row__text">
        <span className="kettu-bot-row__head">
          <span className="ui-as-side__text kettu-bot-row__name">{t('sidebar.add')}</span>
        </span>
        <span className="kettu-bot-row__sub">{t('sidebar.empty')}</span>
      </span>
    </>
  )
  return (
    <div className="kettu-bot-list">
      <div className="ui-as-chat-folder-row kettu-bot-row">
        {target.kind === 'direct' ? (
          <button {...row} onClick={() => openBotEditor(null, { hostId: target.hostId })}>
            {face}
          </button>
        ) : (
          <NewBotHostMenu hostIds={target.hostIds} align="start" trigger={<button {...row} />}>
            {face}
          </NewBotHostMenu>
        )}
      </div>
    </div>
  )
}
