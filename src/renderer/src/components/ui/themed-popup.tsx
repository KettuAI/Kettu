// Menus, popovers and tooltips whose frame the theme draws. Kettu keeps the element itself, with its
// place, focus and motion, and what is in it; the template draws what is around that.

import type { CSSProperties, ReactElement, ReactNode } from 'react'
import { cn } from 'cn'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { leavesOut } from '@renderer/features/theme-components/placed'

/** The frame is the template's, so what a caller sets for it stays off its content. */
const NO_FRAME: CSSProperties = { background: 'none', borderRadius: 0, boxShadow: 'none' }

const MOTION =
  'relative z-50 w-fit max-w-(--available-width) origin-(--transform-origin) duration-(--duration-fast) ease-standard outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95'

/** The highlight that glides between a menu's entries, in the color the theme gives it. */
export const THEMED_GLIDE =
  'rounded-[var(--k-highlight-radius,var(--radius))] bg-[var(--k-highlight,var(--bg-selected))]'

type FrameId = 'menu.frame' | 'popover.frame' | 'tooltip.frame'

export function ThemedPopup({
  of,
  kind,
  popup,
  motion,
  slot,
  className,
  arrow,
  fallback,
  children,
}: {
  of: ActiveComponent<FrameId>
  kind?: string
  /** Base UI's popup, without a class. */
  popup: ReactElement
  /** More about how the popup moves and scrolls. */
  motion?: string
  /** Kettu's name for the content, where its own styles look for that and not for the frame. */
  slot?: string
  /** The layout of what is in it: its width, its margin and its gaps. */
  className: string
  arrow?: ReactNode
  /** Kettu's own drawing, should the template fail. */
  fallback: ReactNode
  children: ReactNode
}) {
  const { View } = of
  const part = of.id === 'menu.frame' ? 'items' : 'content'
  const content = (
    <div data-slot={slot} className={className} style={NO_FRAME}>
      {children}
    </div>
  )
  return (
    <View
      of={of}
      data={{ kind }}
      parts={{ [part]: content, arrow }}
      root={{
        render: popup,
        className: cn(MOTION, motion),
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
