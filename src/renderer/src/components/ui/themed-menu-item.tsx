// An entry of a menu drawn with the theme's template. Kettu keeps the entry itself, so its keys,
// typing ahead, its role and what a press does stay the same.

import {
  Children,
  Fragment,
  isValidElement,
  type ElementType,
  type ReactElement,
  type ReactNode,
} from 'react'
import { cn } from 'cn'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { leavesOut } from '@renderer/features/theme-components/placed'

const ICONS = "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.75"

const piecesOf = (children: ReactNode): ReactNode[] =>
  Children.toArray(children).flatMap((child) =>
    isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment
      ? piecesOf(child.props.children)
      : [child],
  )

/** What Kettu's menus write into an entry, taken apart: a leading icon, its words and its keys. */
function takeApart(children: ReactNode, shortcut: ElementType | undefined) {
  const pieces = piecesOf(children)
  const isShortcut = (piece: ReactNode) => isValidElement(piece) && piece.type === shortcut
  const words = pieces.filter((piece) => !isShortcut(piece))
  const [first] = words
  const hasIcon =
    words.length > 1 &&
    isValidElement(first) &&
    (typeof first.type !== 'string' || first.type === 'svg' || first.type === 'img')
  return {
    icon: hasIcon ? first : null,
    // A list of its own, so that entries of a fragment do not share a key with the rest.
    label: Children.toArray((hasIcon ? words.slice(1) : words).map((piece) => [piece])),
    shortcut: Children.toArray(
      pieces
        .filter(isShortcut)
        .map((piece) => [(piece as ReactElement<{ children?: ReactNode }>).props.children]),
    ),
  }
}

export function ThemedMenuItem({
  of,
  kind,
  item,
  group,
  className,
  danger = false,
  disabled = false,
  inset = false,
  shortcut,
  check,
  fallback,
  children,
}: {
  of: ActiveComponent<'menu.item'>
  kind: 'action' | 'check' | 'radio' | 'submenu' | 'option'
  /** Base UI's item, without a class. */
  item: ReactElement
  /** The name its content may follow the entry's state by. */
  group?: string
  /** How a caller lays its words out. */
  className?: Parameters<typeof cn>[number]
  danger?: boolean
  disabled?: boolean
  inset?: boolean
  /** The component the menu writes its keys with. */
  shortcut?: ElementType
  /** The mark of a chosen entry. */
  check?: ReactNode
  /** Kettu's own drawing, should the template fail. */
  fallback: ReactNode
  children: ReactNode
}) {
  const { View } = of
  const parts = takeApart(children, shortcut)
  const label = (
    <span className={cn('flex min-w-0 flex-1 items-center gap-2.5 text-left', ICONS, className)}>
      {parts.label}
    </span>
  )
  return (
    <View
      of={of}
      data={{ kind, danger, disabled, inset, choice: check !== undefined }}
      parts={{
        icon: parts.icon && <span className={cn('flex', ICONS)}>{parts.icon}</span>,
        label,
        shortcut: parts.shortcut.length > 0 ? parts.shortcut : null,
        check,
      }}
      root={{
        render: item,
        className: cn(
          'relative block cursor-default outline-hidden select-none data-disabled:pointer-events-none',
          group,
        ),
        around: leavesOut(of.template, 'label')
          ? (drawn) => (
              <>
                {drawn}
                <span data-kc-part="">{label}</span>
              </>
            )
          : undefined,
      }}
      fallback={fallback}
    />
  )
}
