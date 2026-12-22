import {
  cloneElement,
  Fragment,
  isValidElement,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import { Glyph } from '@renderer/features/shell/glyph'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { press } from '@renderer/features/theme-components/press'
import { Themed } from '@renderer/features/theme-components/themed'

export interface NoticeButton {
  id: string
  label: string
  onPress: () => void
  /** The one to do first. */
  main?: boolean
  disabled?: boolean
  tip?: ReactNode
}

export interface NoticeProps {
  /** What it is about, for a theme. */
  kind: string
  tone?: 'neutral' | 'warning' | 'danger'
  icon: IconSvgElement | ReactElement
  title: string
  note?: string
  error?: string | null
  busy?: boolean
  buttons?: readonly NoticeButton[]
  close?: { label: string; onPress: () => void; disabled?: boolean }
  /** A switch or another control it comes with. */
  control?: ReactNode
  details?: { open: boolean; label: string; onToggle: () => void; content: ReactNode }
}

/**
 * A line at the composer that says what is going on: `children`, Kettu's own drawing of it, unless
 * the theme draws these lines, in the element `children` is.
 */
export function Notice({
  kind,
  place,
  tone = 'neutral',
  icon,
  title,
  note,
  error,
  busy = false,
  buttons = [],
  close,
  control,
  details,
  role,
  children,
}: NoticeProps & {
  /** Over the composer, in the rows on top of it, or over the message inside its box. */
  place: 'above' | 'tray' | 'box'
  /** For the element a theme draws in, where that is not one of Kettu's. */
  role?: 'status' | 'alert'
  children: ReactElement<HTMLAttributes<HTMLElement>>
}) {
  const themed = useThemeComponent('composer.notice')
  if (!themed) return children
  return (
    <Themed
      of={themed}
      data={{
        kind,
        place,
        tone,
        title,
        ...(note ? { note } : {}),
        ...(error ? { error } : {}),
        busy,
        buttons: buttons.map(({ id, label, main = false, disabled = false }) => ({
          id,
          label,
          main,
          disabled,
        })),
        closable: !!close,
        ...(details ? { more: { label: details.label, open: details.open } } : {}),
      }}
      actions={{
        close: close && press(close),
        more:
          details &&
          press({
            label: details.label,
            onPress: details.onToggle,
            more: {
              'aria-expanded': details.open,
              'data-tray-collapse': details.open ? '' : undefined,
            },
          }),
      }}
      actionOf={(id) => {
        const button = buttons.find((one) => one.id === id)
        return button ? press(button) : null
      }}
      parts={{
        icon: isValidElement(icon)
          ? icon
          : (size = 16) => <Glyph icon={icon as IconSvgElement} size={size} />,
        control,
        details: details?.open && details.content,
      }}
      root={
        // A paragraph can not hold what a template may.
        children.type === Fragment || children.type === 'p'
          ? { role }
          : {
              render: cloneElement(children, {
                className: place === 'above' ? 'kettu-notice-above' : undefined,
              }),
            }
      }
      fallback={children}
    />
  )
}
