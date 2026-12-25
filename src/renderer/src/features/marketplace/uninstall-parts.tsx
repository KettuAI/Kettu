// What an uninstall confirmation lists: everything that goes with the item, and how Undo works.

import type { IconSvgElement } from '@hugeicons/react'

export interface RemovedRow {
  key: string
  icon: IconSvgElement
  title: string
  note?: string
}
