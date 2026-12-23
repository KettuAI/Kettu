import {
  cloneElement,
  createElement,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { opens, type ThemedAction } from './active'

type More = Omit<ButtonHTMLAttributes<HTMLElement>, 'onClick' | 'disabled'> & {
  /** For what hangs from the element, such as a menu. Any element of a template can be it. */
  ref?: Ref<never>
  [data: `data-${string}`]: string | number | undefined
}

export interface Press {
  /** Its name for screen readers, unless the template names it. */
  label: string
  onPress: (event: MouseEvent<HTMLElement>) => void
  disabled?: boolean
  tip?: ReactNode
  /** More for the element, such as whether its menu is open. */
  more?: More
}

const isOwn = (event: MouseEvent | KeyboardEvent): boolean =>
  event.target instanceof Element &&
  event.target.closest('[data-kc-action]') === event.currentTarget

/**
 * An action whose element gets what Kettu's own button has besides the press: its name, its
 * tooltip, and whether it can be pressed now.
 */
export function press({ label, onPress, disabled = false, tip, more = {} }: Press): ThemedAction {
  return opens(({ element, native }) => {
    const own = element.props as { role?: string; 'aria-label'?: string }
    const { onKeyDown, ...given } = more
    // What is missing leaves the template's own, such as its title.
    const rest = Object.fromEntries(
      Object.entries(given).filter(([, value]) => value !== undefined),
    ) as typeof given
    const button = cloneElement(element as ReactElement<Record<string, unknown>>, {
      ...rest,
      'aria-label': own['aria-label'] ?? label,
      onClick: (event: MouseEvent<HTMLElement>) => {
        if (!disabled && isOwn(event)) onPress(event)
      },
      ...(native
        ? { disabled, onKeyDown }
        : {
            role: own.role ?? rest.role ?? 'button',
            tabIndex: disabled ? -1 : (rest.tabIndex ?? 0),
            'aria-disabled': disabled || undefined,
            onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
              onKeyDown?.(event)
              if (event.defaultPrevented || !isOwn(event)) return
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              event.currentTarget.click()
            },
          }),
    })
    if (tip === undefined) return button
    return createElement(
      Tooltip,
      null,
      createElement(TooltipTrigger, { render: button }),
      createElement(TooltipContent, null, tip),
    )
  })
}
