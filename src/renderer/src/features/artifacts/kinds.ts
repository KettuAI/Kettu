import {
  BrowserIcon,
  File01Icon,
  GridTableIcon,
  PaintBoardIcon,
  Presentation01Icon,
} from '@hugeicons/core-free-icons'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import type { ArtifactKind } from './model'

/** Each kind's icon on the Artifacts page: its tabs, menus and the kinds to ask for. */
export const KIND_ICON: Record<ArtifactKind, NonNullable<MenuItem['icon']>> = {
  document: File01Icon,
  slides: Presentation01Icon,
  sheet: GridTableIcon,
  web: BrowserIcon,
  canvas: PaintBoardIcon,
}
