// The way from a plugin's entry to the plugin itself, where it is set up, turned off or removed, and
// out of the place it stands in.

import { PuzzleIcon, ViewOffSlashIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { ContextMenuItem } from '@renderer/components/ui/context-menu'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import type { SlotEntry, SlotPlugin } from './entry'
import { openPluginHome } from './plugin-home'

/** An item of the entry's own menu. */
export function PluginHomeItem({ plugin }: { plugin: SlotPlugin }) {
  const { t } = useTranslation('plugin-views')
  return (
    <ContextMenuItem onClick={() => openPluginHome(plugin)}>
      <MenuGlyph icon={PuzzleIcon} />
      {t('slots.home', { plugin: plugin.title })}
    </ContextMenuItem>
  )
}

/** The whole menu of an entry that has none of its own. */
export function EntryMenuItems({
  entry: { plugin, hide },
}: {
  entry: Pick<SlotEntry, 'plugin' | 'hide'>
}) {
  const { t } = useTranslation('plugin-views')
  return (
    <>
      {hide && (
        <ContextMenuItem onClick={hide}>
          <MenuGlyph icon={ViewOffSlashIcon} />
          {t('slots.hide')}
        </ContextMenuItem>
      )}
      {plugin && <PluginHomeItem plugin={plugin} />}
    </>
  )
}

/** A quiet button beside the entry, where it has no menu. */
export function PluginHomeButton({ plugin }: { plugin: SlotPlugin }) {
  const { t } = useTranslation('plugin-views')
  const label = t('slots.home', { plugin: plugin.title })
  return (
    <Button
      variant="quiet"
      size="icon-sm"
      aria-label={label}
      title={label}
      onClick={() => openPluginHome(plugin)}
    >
      <Glyph icon={PuzzleIcon} size={15} />
    </Button>
  )
}
