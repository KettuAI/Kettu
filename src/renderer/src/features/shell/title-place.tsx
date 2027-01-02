import { use, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { PaneTitleContext } from './pane-title'

/** Says in the title row what the pane shows, for a pane whose bar says nothing by itself. */
export function TitlePlace({ children }: { children: ReactNode }) {
  const place = use(PaneTitleContext)?.place
  return place ? createPortal(children, place) : null
}
