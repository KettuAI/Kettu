// What the lists that set one computer beside another share: a thing's tile and the page it opens.

import { PackageIcon } from '@hugeicons/core-free-icons'
import { Icon } from '@renderer/components/affect/app-shell'
import type { ThingRead } from './computer-things'
import { NativePluginIcon } from './native-plugin-icon'
import { ItemTile } from './tiles'

/** A thing's own tile; a plain one when only its name is known, such as after a failed install. */
export function ThingTile({ read }: { read: ThingRead | null }) {
  if (!read) {
    return (
      <span className="k-mkt-tile mkt-glyph" aria-hidden="true">
        <Icon icon={PackageIcon} size={18} />
      </span>
    )
  }
  if ('native' in read.tile) return <NativePluginIcon id={read.tile.native} size="row" />
  return <ItemTile subject={read.tile} />
}
