import {
  cloneElement,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import { cn } from 'cn'
import type { ComponentData } from '@shared/theme-components/catalog'
import {
  opens,
  type ActiveComponent,
  type ThemedAction,
} from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { Tooltip, TooltipContent, TooltipTrigger } from './tooltip'
import { wordsOf } from './ui-part'

export interface ThemedSegment {
  id: string
  label: ReactNode
  icon?: ReactNode
  count?: ReactNode
  disabled?: boolean
  /** Its accessible name, for one that shows an icon alone. */
  name?: string
  /** Said on hover and focus, such as why it cannot be chosen. */
  hint?: ReactNode
  /** The panel it shows, when it is a tab. */
  controls?: string
}

const STEP: Readonly<Record<string, number>> = {
  ArrowLeft: -1,
  ArrowUp: -1,
  ArrowRight: 1,
  ArrowDown: 1,
}
const choicesIn = (group: HTMLElement): HTMLElement[] => [
  ...group.querySelectorAll<HTMLElement>('[data-kc-action]'),
]

/**
 * A segmented control as the theme draws it. The template places the choices; what each one is to a
 * screen reader, the arrow keys and which of them Tab reaches are set here, whatever it draws.
 */
export function ThemedSegments({
  of,
  segments,
  chosen,
  onChoose,
  look = 'tray',
  size = 'md',
  full = false,
  pages = false,
  disabled = false,
  className,
  fallback,
  ...aria
}: {
  of: ActiveComponent<'ui.segmented'>
  segments: readonly ThemedSegment[]
  chosen: string | undefined
  onChoose: (id: string) => void
  look?: 'tray' | 'buttons' | 'underline'
  size?: 'sm' | 'md' | 'lg'
  full?: boolean
  pages?: boolean
  disabled?: boolean
  className?: string
  fallback: ReactNode
  'aria-label'?: string
  'aria-labelledby'?: string
}) {
  const group = useRef<HTMLDivElement>(null)
  const open = segments.filter((segment) => !segment.disabled && !disabled)
  const choose = (id: string): void => {
    if (id !== chosen && open.some((segment) => segment.id === id)) onChoose(id)
  }
  useLayoutEffect(() => {
    if (!group.current) return
    const reached = open.some((segment) => segment.id === chosen) ? chosen : open[0]?.id
    for (const element of choicesIn(group.current)) {
      const id = element.dataset['kcAction']
      const segment = segments.find((one) => one.id === id)
      if (!segment) continue
      element.setAttribute('role', pages ? 'tab' : 'radio')
      element.setAttribute(pages ? 'aria-selected' : 'aria-checked', String(id === chosen))
      element.setAttribute('aria-disabled', String(disabled || !!segment.disabled))
      if (segment.name) element.setAttribute('aria-label', segment.name)
      if (segment.controls) element.setAttribute('aria-controls', segment.controls)
      element.tabIndex = id === reached ? 0 : -1
    }
  })
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const at = open.findIndex((segment) => segment.id === chosen)
    const step = STEP[event.key]
    const next =
      event.key === 'Home'
        ? open[0]
        : event.key === 'End'
          ? open.at(-1)
          : step === undefined
            ? undefined
            : open[(at + step + open.length) % open.length]
    if (!next) return
    event.preventDefault()
    choose(next.id)
    choicesIn(event.currentTarget)
      .find((element) => element.dataset['kcAction'] === next.id)
      ?.focus()
  }
  const pressing = (id: string): ThemedAction | null => {
    const segment = segments.find((one) => one.id === id)
    if (!segment) return null
    const press = (): void => choose(id)
    if (!segment.hint) return press
    return opens(({ element, native }) => (
      <Tooltip>
        <TooltipTrigger
          render={cloneElement(element as ReactElement<Record<string, unknown>>, {
            onClick: press,
            ...(native
              ? {}
              : {
                  onKeyDown: (event: KeyboardEvent) => {
                    if (event.key === 'Enter' || event.key === ' ') press()
                  },
                }),
          })}
        />
        <TooltipContent>{segment.hint}</TooltipContent>
      </Tooltip>
    ))
  }
  const data: ComponentData<'ui.segmented'> = {
    look,
    size,
    full,
    pages,
    disabled,
    options: segments.map((segment) => ({
      id: segment.id,
      label: wordsOf(segment.label),
      content: `content:${segment.id}`,
      icon: segment.icon ? `icon:${segment.id}` : undefined,
      count: wordsOf(segment.count),
      chosen: segment.id === chosen,
      disabled: disabled || !!segment.disabled,
    })),
  }
  return (
    <Themed
      of={of}
      data={data}
      actionOf={pressing}
      partOf={(name) => {
        const [kind, ...rest] = name.split(':')
        const segment = segments.find((one) => one.id === rest.join(':'))
        const part = kind === 'icon' ? segment?.icon : segment?.label
        return (
          <span className="contents [&_svg:not([class*='size-'])]:size-[calc(14px*var(--ui-scale))]">
            {part}
          </span>
        )
      }}
      fallback={fallback}
      root={{
        render: (
          <div
            ref={group}
            role={pages ? 'tablist' : 'radiogroup'}
            aria-disabled={disabled || undefined}
            data-look={look}
            data-size={size}
            {...aria}
            className={cn(full ? 'flex w-full' : 'inline-flex max-w-full', className)}
            onKeyDown={onKeyDown}
          />
        ),
      }}
    />
  )
}
