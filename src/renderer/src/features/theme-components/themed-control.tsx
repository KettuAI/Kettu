// A control of Kettu's, such as a row or a tab, with a theme's template in it: what a press, a key
// or a drag does stays with Kettu's element, and the template draws what is inside.

import {
  cloneElement,
  useCallback,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type Ref,
} from 'react'
import { mergeProps } from '@base-ui/react/merge-props'
import type { ComponentId } from '@shared/theme-components/catalog'
import { cn } from '@renderer/lib/utils'
import type { ThemedProps, ThemedTrigger } from './active'
import { Themed } from './themed'

const INNER = 'button, a, input, [role="button"], [data-kc-action], [data-kc]'

/** Whether something inside the control, such as a button on a row, takes the event itself. */
function isInner(event: MouseEvent | KeyboardEvent): boolean {
  if (!(event.target instanceof Element)) return false
  // A menu opened from the row stands elsewhere in the page, yet its events pass the row too.
  if (!event.currentTarget.contains(event.target)) return true
  return event.target.closest(INNER) !== event.currentTarget
}

/** A row's button as an element that may hold buttons of its own. */
function PressBox({
  disabled,
  onClick,
  onDoubleClick,
  onKeyDown,
  ...props
}: ComponentProps<'button'>) {
  return (
    <div
      {...(props as ComponentProps<'div'>)}
      role={props.role ?? 'button'}
      aria-disabled={disabled ?? props['aria-disabled']}
      onClick={(event) => {
        if (!disabled && !isInner(event)) onClick?.(event as never)
      }}
      onDoubleClick={(event) => {
        if (!disabled && !isInner(event)) onDoubleClick?.(event as never)
      }}
      onKeyDown={(event) => {
        if (isInner(event)) return
        onKeyDown?.(event as never)
        if (event.defaultPrevented || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        event.currentTarget.click()
      }}
    />
  )
}

/** What holds of the part, as attributes on its element for the style sheet: `data-current`. */
function flagsOf(data: Readonly<Record<string, unknown>>): Record<string, string> {
  const flags: Record<string, string> = {}
  for (const [name, value] of Object.entries(data)) {
    if (value === true) flags[`data-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`] = ''
  }
  return flags
}

function setRef<T>(ref: Ref<T> | undefined, element: T | null): void {
  if (typeof ref === 'function') ref(element)
  else if (ref) ref.current = element
}

function useJoinedRef(
  a: Ref<HTMLElement> | undefined,
  b: Ref<HTMLElement> | undefined,
): (element: HTMLElement | null) => void {
  return useCallback(
    (element: HTMLElement | null) => {
      setRef(a, element)
      setRef(b, element)
    },
    [a, b],
  )
}

export type ThemedControlProps<Id extends ComponentId> = Omit<
  ThemedProps<Id>,
  'root' | 'fallback'
> & {
  /** Kettu's own control, whose element, handlers and state the drawn one keeps. */
  control: ReactElement<ComponentProps<'button'>>
  /** Whether the template may hold buttons, which a `<button>` cannot. */
  holds?: boolean
  /** The one of Kettu's classes it cannot do without, such as what keeps it clickable in a title bar. */
  keep?: string
}

/**
 * Draws `control` with the theme's template. It takes what a tooltip or a menu adds to the element
 * it opens from, so it stands wherever the control does.
 */
export function ThemedControl<Id extends ComponentId>({
  of,
  data,
  actions,
  actionOf,
  parts,
  partOf,
  roving,
  control,
  holds = false,
  keep,
  ...trigger
}: ThemedControlProps<Id>) {
  const {
    ref: outerRef,
    children: given,
    className: outerClass,
    ...added
  } = trigger as unknown as ComponentProps<'button'>
  const { ref: ownRef, className, children, style, ...own } = control.props
  const ref = useJoinedRef(
    ownRef as Ref<HTMLElement> | undefined,
    outerRef as Ref<HTMLElement> | undefined,
  )
  const merged = mergeProps<'button'>(added, own)
  // How far a nested row starts from the side is the template's to use.
  const { paddingLeft, ...rest } = style ?? {}
  const drawn =
    paddingLeft === undefined
      ? style
      : ({ ...rest, '--indent': toLength(paddingLeft) } as CSSProperties)
  // A link stays a link, and a mark that only tells something stays one.
  const Box = holds ? PressBox : (control.type as 'button')
  return (
    <Themed
      {...({ of, data, actions, actionOf, parts, partOf, roving } as ThemedProps<Id>)}
      fallback={cloneElement(
        control,
        { ...merged, className: cn(outerClass, className), style, ref },
        children ?? given,
      )}
      root={{
        ref,
        className: keep,
        style: drawn,
        render: (
          <Box {...merged} {...flagsOf(data)} type={Box === 'button' ? 'button' : undefined} />
        ),
      }}
    />
  )
}

const toLength = (value: string | number): string =>
  typeof value === 'number' ? `${value}px` : value

/** A template's element that opens a menu Kettu keeps the state of. */
export function MenuPress({
  trigger: { element, native },
  open,
  onPress,
  ref,
}: {
  trigger: ThemedTrigger
  open: boolean
  onPress: (open: boolean) => void
  ref?: Ref<HTMLElement>
}) {
  const Tag = element.type as 'button'
  const own = element.props as ComponentProps<'button'>
  return (
    <Tag
      {...own}
      ref={ref as Ref<HTMLButtonElement>}
      role={own.role ?? (native ? undefined : 'button')}
      tabIndex={-1}
      aria-haspopup="menu"
      aria-expanded={open}
      data-popup-open={open ? '' : undefined}
      // The menu closes on the way down, so a press while it is open is told from the first one.
      onPointerDown={(event) => event.currentTarget.toggleAttribute('data-was-open', open)}
      onClick={(event) => onPress(!event.currentTarget.hasAttribute('data-was-open'))}
      onKeyDown={(event) => {
        if (native || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        onPress(!open)
      }}
    />
  )
}
