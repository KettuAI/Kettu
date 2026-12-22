// The way from a plugin's entry to the plugin itself, where it is set up, turned off or removed.

import { PuzzleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { ContextMenuItem } from '@renderer/components/ui/context-menu'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import type { SlotPlugin } from './entry'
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
