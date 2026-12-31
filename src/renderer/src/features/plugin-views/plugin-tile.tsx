// A plugin's tile: the icon its package carries, else a glyph on a color its name picks, as the
// Marketplace draws it. Small, for a tab, a row of the side panel's list and a group of Search.

import { PuzzleIcon } from '@hugeicons/core-free-icons'
import { SiteIconImage } from '@renderer/components/site-icon-image'
import { tileColorFor } from '@renderer/features/marketplace/tile-color'
import { Glyph } from '@renderer/features/shell/glyph'
import './plugin-views.css'

export function PluginTile({
  name,
  icon,
  size = 16,
}: {
  /** The package's name, which picks the color when there is no icon. */
  name: string
  /** The package's icon as a data URL. */
  icon: string | null
  size?: number
}) {
  if (icon) {
    return (
      <span aria-hidden className="kpv-tile" style={{ width: size, height: size }}>
        <SiteIconImage className="kpv-tile__logo" src={icon} />
      </span>
    )
  }
  return (
    <span
      aria-hidden
      className="kpv-tile"
      data-filled=""
      style={{ width: size, height: size, background: tileColorFor(name) }}
    >
      <Glyph icon={PuzzleIcon} size={Math.round(size * 0.66)} />
    </span>
  )
}
