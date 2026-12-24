// One shared Pin menu used by row `...`, right-click menus, and the hover pin popover.
// Places always appear in fixed order: Pin in project, Pin on this computer, Pin globally;
// the checked row carries its tick at the row's end with no shortcut and nothing in front.

import { PinIcon, PinOffIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PinMenuPlan, PinPlace } from '@shared/sidebar-pin-model'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { formatShortcut, isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { runSessionMenuAccelerator } from './session-menu-model'

function placeLabelKey(
  place: PinPlace,
): 'pinned.pinInProject' | 'pinned.pinOnComputer' | 'pinned.pinGlobally' {
  switch (place) {
    case 'project':
      return 'pinned.pinInProject'
    case 'host':
      return 'pinned.pinOnComputer'
    case 'sidebar':
      return 'pinned.pinGlobally'
  }
}

/**
 * The list of pin places inside the `Pin ›` submenu (DropdownMenu items), also used as the
 * shared model for the hover pin popover.
 */
export function PinSubMenuItems({
  plan,
  hostName,
  onChoose,
}: {
  plan: PinMenuPlan
  /** Computer name shown in "Update <computer> first" when a host lacks `sidebarPins`. */
  hostName: string
  onChoose: (place: PinPlace | null) => void
}) {
  const { t } = useTranslation('sidebar')
  return (
    <>
      {plan.options.map((opt) => {
        const showReason = opt.disabled && opt.reason === 'update_host'
        return (
          <DropdownMenuItem
            key={opt.place}
            role="menuitemradio"
            aria-checked={opt.checked}
            disabled={opt.disabled}
            data-pin-place={opt.place}
            data-accelerator={opt.shortcut}
            data-reason={showReason ? '' : undefined}
            className={cn(showReason && 'h-auto items-start py-1.5')}
            onClick={() => onChoose(opt.place)}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{t(placeLabelKey(opt.place))}</span>
              {showReason && (
                <span className="mt-0.5 text-caption leading-snug text-tertiary">
                  {t('pinned.updateHostFirst', { name: hostName })}
                </span>
              )}
            </span>
            {opt.checked ? (
              <span className="ml-auto flex shrink-0 items-center pl-4 text-primary">
                <Glyph icon={Tick02Icon} size={14} />
              </span>
            ) : (
              opt.shortcut && (
                <DropdownMenuShortcut>{formatShortcut(opt.shortcut)}</DropdownMenuShortcut>
              )
            )}
          </DropdownMenuItem>
        )
      })}
      {plan.canUnpin && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={plan.unpinDisabled}
            data-pin-place=""
            data-accelerator={plan.unpinShortcut}
            onClick={() => onChoose(null)}
          >
            <span className="min-w-0 flex-1 truncate">{t('pinned.unpin')}</span>
            {plan.unpinShortcut && (
              <DropdownMenuShortcut>{formatShortcut(plan.unpinShortcut)}</DropdownMenuShortcut>
            )}
          </DropdownMenuItem>
        </>
      )}
    </>
  )
}

/**
 * The Pin entry inside a row's `...` or context menu:
 * - `mode === 'none'`: renders nothing.
 * - `mode === 'single'`: one plain `Pin` / `Unpin` item, no submenu.
 * - `mode === 'submenu'`: `Pin ›` submenu holding `PinSubMenuItems`.
 */
export function PinMenuEntry({
  plan,
  hostName,
  onChoose,
}: {
  plan: PinMenuPlan
  hostName: string
  onChoose: (place: PinPlace | null) => void
}) {
  const { t } = useTranslation('sidebar')
  if (plan.mode === 'none') return null
  if (plan.mode === 'single' && plan.single) {
    const { pinned, place, disabled, reason } = plan.single
    const showReason = disabled && reason === 'update_host'
    return (
      <DropdownMenuItem
        disabled={disabled}
        data-pin-place={pinned ? '' : place}
        data-accelerator={pinned ? plan.unpinShortcut : plan.options[0]?.shortcut}
        data-reason={showReason ? '' : undefined}
        className={cn(showReason && 'h-auto items-start py-1.5')}
        onClick={() => onChoose(pinned ? null : place)}
      >
        <Glyph
          icon={pinned ? PinOffIcon : PinIcon}
          size={15}
          className={cn('shrink-0 text-icon', showReason && 'mt-0.5')}
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{t(pinned ? 'pinned.unpin' : 'pinned.pin')}</span>
          {showReason && (
            <span className="mt-0.5 text-caption leading-snug text-tertiary">
              {t('pinned.updateHostFirst', { name: hostName })}
            </span>
          )}
        </span>
        {(pinned ? plan.unpinShortcut : plan.options[0]?.shortcut) && (
          <DropdownMenuShortcut>
            {formatShortcut((pinned ? plan.unpinShortcut : plan.options[0]?.shortcut)!)}
          </DropdownMenuShortcut>
        )}
      </DropdownMenuItem>
    )
  }

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <MenuGlyph icon={PinIcon} />
        {t('pinned.pin')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}>
        <PinSubMenuItems plan={plan} hostName={hostName} onChoose={onChoose} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}
