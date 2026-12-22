// The overview's cards and rows as a theme may draw them: what each hands its template.

import type { ComponentProps, ReactElement, ReactNode } from 'react'
import type { ComponentData } from '@shared/theme-components/catalog'
import {
  buttonAction,
  buttonData,
  known,
  type PartButton,
} from '@renderer/features/theme-components/data'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { ThemePart } from '@renderer/features/theme-components/theme-part'

type Row = ComponentData<'overview.row'>
type Card = ComponentData<'overview.card'>

const NO_BUTTONS: readonly PartButton[] = []

/** A row of the overview; `children` is Kettu's own drawing of it. */
export function OverviewRow({
  place,
  kind,
  title,
  tone,
  code = false,
  selected = false,
  chosen = false,
  busy = false,
  buttons = NO_BUTTONS,
  onCheck,
  onOpen,
  mark,
  activity,
  root,
  element,
  children,
  ...said
}: Pick<Row, 'place' | 'kind' | 'title' | 'tone'> &
  Partial<Pick<Row, 'code' | 'selected' | 'chosen' | 'busy'>> & {
    [K in 'status' | 'project' | 'host' | 'who' | 'time' | 'detail' | 'badge']?: string | null
  } & {
    buttons?: readonly PartButton[]
    onCheck?: () => void
    onOpen?: () => void
    mark: ReactNode
    activity?: ReactNode
    /** What else the row's element has, such as its key for the arrow keys. */
    root?: ComponentProps<'div'> & { [data: `data-${string}`]: string | true | undefined }
    /** What it is drawn in, where a press does something of its own, such as follow a link. */
    element?: ReactElement
    children: ReactNode
  }) {
  return (
    <ThemePart
      id="overview.row"
      draw={() => ({
        data: {
          ...known(said),
          place,
          kind,
          title,
          tone,
          code,
          selected,
          choice: onCheck !== undefined,
          chosen,
          busy,
          buttons: buttons.map(buttonData),
        },
        actions: { check: onCheck },
        actionOf: buttonAction(buttons),
        parts: { mark, activity },
        root: {
          render: element ?? <div {...(onOpen && opensOnPress(onOpen))} {...root} />,
          'data-selected': selected || undefined,
        },
      })}
    >
      {children}
    </ThemePart>
  )
}

/** A card at the top of the overview, drawn in `element`, which does what a press on it does. */
export function OverviewCard({
  element,
  children,
  unit,
  percent,
  ...card
}: Pick<Card, 'id' | 'title' | 'value' | 'detail' | 'tone' | 'meters'> & {
  unit?: string | null
  percent?: number | null
  element: ReactElement
  children: ReactNode
}) {
  return (
    <ThemePart
      id="overview.card"
      draw={() => ({ data: { ...card, ...known({ unit, percent }) }, root: { render: element } })}
    >
      {children}
    </ThemePart>
  )
}
