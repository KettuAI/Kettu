// The spot of one entry. What fails in it shows there, small and with the way to its plugin, and
// leaves the bar around it and the other entries as they are.

import type { ReactNode } from 'react'
import { Alert02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import { Glyph } from '@renderer/features/shell/glyph'
import type { SlotEntry, SlotPlugin } from './entry'
import { openPluginHome } from './plugin-home'

export function SlotSpot({
  entry,
  wide = false,
  children,
}: {
  entry: Pick<SlotEntry, 'key' | 'plugin'>
  /** There is room for a line of text, not only an icon. */
  wide?: boolean
  children: ReactNode
}) {
  const { plugin } = entry
  if (!plugin) return children
  return (
    <ErrorBoundary
      label={`slot:${entry.key}`}
      resetKey={plugin.surface.revision}
      fallback={() => <BrokenSpot plugin={plugin} wide={wide} />}
    >
      {children}
    </ErrorBoundary>
  )
}

function BrokenSpot({ plugin, wide }: { plugin: SlotPlugin; wide: boolean }) {
  const { t } = useTranslation('plugin-views')
  const label = t('slots.broken', { plugin: plugin.title })
  if (wide) {
    return (
      <Button
        variant="quiet"
        className="m-2 text-(--tone-amber)"
        onClick={() => openPluginHome(plugin)}
      >
        <Glyph icon={Alert02Icon} size={15} />
        {label}
      </Button>
    )
  }
  return (
    <Button
      variant="quiet"
      size="icon-sm"
      className="text-(--tone-amber)"
      aria-label={label}
      title={label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => openPluginHome(plugin)}
    >
      <Glyph icon={Alert02Icon} size={15} />
    </Button>
  )
}
