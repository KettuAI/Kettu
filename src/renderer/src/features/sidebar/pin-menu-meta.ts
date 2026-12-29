import type { IconSvgElement } from '@hugeicons/react'
import { Globe02Icon, LaptopIcon } from '@hugeicons/core-free-icons'
import type { PinPlace } from '@shared/sidebar-pin-model'
import { FILES_ICON } from '@renderer/features/files/files-icon'

export function placeLabelKey(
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

export function placeIcon(place: PinPlace): IconSvgElement {
  switch (place) {
    case 'project':
      return FILES_ICON
    case 'host':
      return LaptopIcon
    case 'sidebar':
      return Globe02Icon
  }
}
