// The menus that hang under their button inside the page, as the selects of Settings do, with the
// theme's templates. Kettu keeps their place, their keys and their motion.

import type { ComponentProps, CSSProperties, ReactElement, ReactNode } from 'react'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { leavesOut } from '@renderer/features/theme-components/placed'
import { ThemedMenuItem } from './themed-menu-item'

/** The frame is the template's, so the card's own look stays off its content. */
const NO_FRAME: CSSProperties = { background: 'none', borderRadius: 0, boxShadow: 'none' }

export function ThemedAnchoredFrame({
  of,
  kind,
  popup,
  className,
  fallback,
  children,
}: {
  of: ActiveComponent<'menu.frame' | 'popover.frame'>
  kind: string
  /** The element with its place, without the look of a card. */
  popup: ReactElement
  /** The card's class, which its content is laid out by. */
  className: string
  /** Kettu's own drawing, should the template fail. */
  fallback: ReactNode
  children: ReactNode
}) {
  const { View } = of
  const part = of.id === 'menu.frame' ? 'items' : 'content'
  const content = (
    <div className={`${className} k-anchored`} style={NO_FRAME}>
      {children}
    </div>
  )
  return (
    <View
      of={of}
      data={{ kind }}
      parts={{ [part]: content }}
      root={{
        render: popup,
        around: leavesOut(of.template, part)
          ? (drawn) => (
              <>
                {drawn}
                <div data-kc-part="">{content}</div>
              </>
            )
          : undefined,
      }}
      fallback={fallback}
    />
  )
}

export type MenuEntryProps = ComponentProps<'button'> & {
  'data-kettu-slot'?: string
  'data-danger'?: boolean
  'data-rich'?: boolean
}

/** An entry's icon or its keys, told apart from its words by the component around them. */
const Mark = ({ children }: { children: ReactNode }) => children
const Keys = ({ children }: { children: ReactNode }) => children

export function ThemedAnchoredItem({
  of,
  button,
  icon,
  label,
  keys,
  check,
  submenu,
  fallback,
}: {
  of: ActiveComponent<'menu.item'>
  button: MenuEntryProps
  icon?: ReactNode
  label: ReactNode
  keys?: ReactNode
  /** The mark of the chosen entry; left out for one that is no choice. */
  check?: ReactNode
  submenu: boolean
  fallback: ReactNode
}) {
  return (
    <ThemedMenuItem
      of={of}
      kind={submenu ? 'submenu' : check === undefined ? 'action' : 'radio'}
      item={
        <button
          {...button}
          data-checked={button['aria-checked'] ? '' : undefined}
          data-disabled={button.disabled ? '' : undefined}
        />
      }
      group="w-full rounded-[var(--k-highlight-radius,var(--radius))] text-left"
      danger={button['data-danger']}
      disabled={button.disabled}
      shortcut={Keys}
      check={check === undefined ? undefined : <span className="flex size-3.5">{check}</span>}
      fallback={fallback}
    >
      {icon && <Mark>{icon}</Mark>}
      {label}
      {keys && <Keys>{keys}</Keys>}
    </ThemedMenuItem>
  )
}
