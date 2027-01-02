// The rows of the side panel's list, as the list and the cards of the empty panel both draw them.
// They are elements rather than components, since a theme's template takes the button itself.

import type { ComponentProps, ReactElement } from 'react'
import type { TFunction } from 'i18next'
import { PluginTile } from '@renderer/features/plugin-views/plugin-tile'
import { cn } from '@renderer/lib/utils'
import { PaneIcon } from './panel-button'
import { pluginPaneKey, type PluginPaneChoice, type SurfaceRow } from './surface-rows'

export type RowButton = ReactElement<ComponentProps<'button'>>

const ROW =
  'flex min-h-8.5 w-full items-center gap-2.5 rounded-lg px-2.25 text-left outline-hidden focus-visible:outline-solid focus-visible:outline-offset-[-2px]'
/** A row that can be picked. */
export const ROW_ON = cn(ROW, 'hover:bg-(--bg-hover) focus-visible:bg-(--bg-hover)')

/** A kind: its icon, its name, and the picking letter or why it cannot be picked now. */
export function surfaceRow(
  row: SurfaceRow,
  onPick: () => void,
  t: TFunction<'shell'>,
  themeHover?: string,
): RowButton {
  return (
    <button
      key={row.id}
      type="button"
      role="menuitem"
      aria-disabled={row.off ? true : undefined}
      tabIndex={row.off ? -1 : 0}
      data-opens={row.off ? undefined : `pane:${row.id}`}
      onClick={row.off ? undefined : onPick}
      className={row.off ? cn(ROW, 'cursor-default py-1.5') : ROW_ON}
      {...(themeHover === undefined ? undefined : { 'data-theme-hover': themeHover })}
    >
      <span className={cn('grid shrink-0 text-(--icon-default)', row.off && 'opacity-45')}>
        <PaneIcon icon={row.icon} size={16} />
      </span>
      <span className={cn('flex-1 truncate', row.off && 'shrink-0 flex-none opacity-45')}>
        {row.label}
      </span>
      {row.off ? (
        <span className="min-w-0 flex-1 text-right text-small text-(--text-disabled)">
          {row.off}
        </span>
      ) : (
        <>
          {row.live && (
            <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--attention-dot)_14%,transparent)] px-1.75 text-small text-(--attention)">
              {t('surfaces.list.live')}
            </span>
          )}
          {row.open ? (
            <span className="shrink-0 text-small text-(--text-disabled)">
              {t('surfaces.list.open')}
            </span>
          ) : (
            <kbd className="grid h-4.75 min-w-4.75 shrink-0 place-items-center rounded-[5px] bg-(--bg-selected) px-1.25 text-hint text-secondary">
              {row.key ?? row.shortcut}
            </kbd>
          )}
        </>
      )}
    </button>
  )
}

/** A plugin's pane: the plugin's tile and the pane's name. */
export function pluginRow(
  pane: PluginPaneChoice,
  onPick: () => void,
  t: TFunction<'shell'>,
  themeHover?: string,
): RowButton {
  return (
    <button
      key={pluginPaneKey(pane)}
      type="button"
      role="menuitem"
      data-opens="pane:plugin"
      onClick={onPick}
      className={ROW_ON}
      {...(themeHover === undefined ? undefined : { 'data-theme-hover': themeHover })}
    >
      <span className="grid shrink-0">
        <PluginTile name={pane.plugin.name} icon={pane.plugin.icon} size={16} />
      </span>
      <span className="flex-1 truncate">{pane.label}</span>
      {pane.open && (
        <span className="shrink-0 text-small text-(--text-disabled)">
          {t('surfaces.list.open')}
        </span>
      )}
    </button>
  )
}
