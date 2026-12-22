import { cloneElement, type ReactElement, type ReactNode } from 'react'
import { cn } from 'cn'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { wordsOf } from './ui-part'

/** Sizes of Kettu's icons, which belong around them and not around the template's own drawings. */
const ICONS = /^\[&_svg/

/** A button as the theme draws it, for every button of Kettu's whatever draws it otherwise. */
export function ThemedButton({
  of,
  data,
  sizing,
  className,
  render,
  children,
  fallback,
}: {
  of: ActiveComponent<'ui.button'>
  data: ComponentData<'ui.button'>
  /** The classes of its height, its room and its icons. A theme's own rules win over them. */
  sizing: string
  className?: string
  /** The button itself. */
  render: ReactElement<Record<string, unknown>>
  children: ReactNode
  fallback: ReactNode
}) {
  const classes = sizing.split(' ')
  return (
    <Themed
      of={of}
      data={data}
      parts={{
        content: (
          <span
            className={cn(
              "contents [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
              classes.filter((name) => ICONS.test(name)),
            )}
          >
            {children}
          </span>
        ),
      }}
      fallback={fallback}
      root={{
        render: cloneElement(render, {
          'data-slot': 'button',
          'data-kettu-slot': 'button',
          'data-variant': data.variant,
          'data-size': data.size,
          'data-icon-only': data.iconOnly ? '' : undefined,
          'data-danger': data.danger ? '' : undefined,
          ...render.props,
          className: cn(
            'inline-flex shrink-0 items-center justify-center rounded-(--button-radius) text-ui font-(weight:--button-font-weight) whitespace-nowrap outline-none select-none focus-ring disabled:pointer-events-none',
            classes.filter((name) => !ICONS.test(name)),
            className,
          ),
        }),
      }}
    />
  )
}

// A page that gives one of these a size of its own does so with `--h` and `--icon`.
const FORM = {
  sm: {
    size: 'xs',
    sizing:
      "h-[var(--h,var(--control-height-sm))] gap-1 rounded-md px-2 text-hint [&_svg:not([class*='size-'])]:size-[var(--icon,calc(14px*var(--ui-scale)))]",
  },
  md: {
    size: 'sm',
    sizing:
      "h-[var(--h,var(--control-height))] gap-1.5 rounded-lg px-2.5 [&_svg:not([class*='size-'])]:size-[var(--icon,calc(16px*var(--ui-scale)))]",
  },
  lg: {
    size: 'md',
    sizing:
      "h-[var(--h,var(--button-height))] gap-1.5 rounded-lg px-3 [&_svg:not([class*='size-'])]:size-[var(--icon,calc(16px*var(--ui-scale)))]",
  },
} as const

/** The same for a button with a label between two icons, 24, 28 or 32 pixels high. */
export function ThemedLabelButton({
  of,
  variant,
  size = 'md',
  busy = false,
  icon,
  iconRight,
  children,
  className,
  render,
  fallback,
}: {
  of: ActiveComponent<'ui.button'>
  variant: 'primary' | 'outline' | 'ghost' | 'danger' | 'danger-outline'
  size?: keyof typeof FORM
  busy?: boolean
  icon?: ReactNode
  iconRight?: ReactNode
  children?: ReactNode
  className?: string
  render: ReactElement<Record<string, unknown>>
  fallback: ReactNode
}) {
  const form = FORM[size] ?? FORM.md
  const iconOnly =
    children === undefined || children === null || children === false || children === ''
  const said = (name: string): boolean | undefined =>
    render.props[name] === undefined ? undefined : String(render.props[name]) === 'true'
  return (
    <ThemedButton
      of={of}
      data={{
        variant,
        size: form.size,
        label: wordsOf(children),
        iconOnly,
        danger: variant.startsWith('danger'),
        disabled: render.props['disabled'] === true,
        busy,
        on: said('aria-pressed'),
        open: said('aria-expanded'),
      }}
      sizing={form.sizing}
      className={cn(iconOnly && 'aspect-square px-0', className)}
      render={render}
      fallback={fallback}
    >
      {icon}
      {!iconOnly && (
        <span className="min-w-0 truncate" dir="auto">
          {children}
        </span>
      )}
      {iconRight}
    </ThemedButton>
  )
}
