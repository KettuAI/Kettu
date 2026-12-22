import type { ComponentProps, PointerEvent, ReactNode } from 'react'
import { cn } from 'cn'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { useUiPart } from './ui-part'

interface FieldState {
  lines?: boolean
  disabled?: boolean
  readOnly?: boolean
  invalid?: ComponentProps<'input'>['aria-invalid']
}

/** Whether a field has a frame of its own, and not that of a box it stands in. */
export const isFramed = (className: string | undefined): boolean =>
  !/(?:^|\s)border-(?:0|none|transparent)(?:\s|$)/.test(className ?? '')

const FIELD = 'input:not([type="hidden"]), textarea'

/** A press on the frame, beside the text, puts the caret in the field. */
function focusField(event: PointerEvent<HTMLElement>): void {
  if ((event.target as HTMLElement).closest(`button, a, ${FIELD}`)) return
  event.preventDefault()
  event.currentTarget.querySelector<HTMLElement>(FIELD)?.focus()
}

/** The frame of a text field as the theme draws it. The field in it is `children`. */
export function ThemedField({
  of,
  field: { lines = false, disabled = false, readOnly = false, invalid },
  className,
  children,
  fallback,
}: {
  of: ActiveComponent<'ui.input'>
  field: FieldState
  className?: string
  children: ReactNode
  fallback: ReactNode
}) {
  const wrong = invalid !== undefined && invalid !== false && invalid !== 'false'
  return (
    <Themed
      of={of}
      data={{ lines, disabled, readOnly, invalid: wrong }}
      parts={{ field: children }}
      fallback={fallback}
      root={{
        render: (
          <span
            data-slot="field-frame"
            data-kettu-slot="input"
            data-disabled={disabled ? '' : undefined}
            data-invalid={wrong ? '' : undefined}
            className={cn('flex min-w-0 text-control', !lines && 'items-center', className)}
            onPointerDown={focusField}
          />
        ),
      }}
    />
  )
}

/** The box of a field that has icons and buttons inside, which a theme may draw. */
export function FieldFrame({
  field,
  className,
  themedClassName,
  children,
  ...props
}: ComponentProps<'div'> & { field: FieldState; themedClassName: string }) {
  const of = useUiPart('ui.input')
  const box = (
    <div className={className} {...props}>
      {children}
    </div>
  )
  if (!of) return box
  return (
    <ThemedField of={of} field={field} className={themedClassName} fallback={box}>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">{children}</span>
    </ThemedField>
  )
}

/** The settings' own text field, which other sheets use too. Its width is its class's. */
export function SheetInput({ className, ...props }: ComponentProps<'input'>) {
  const of = useUiPart('ui.input')
  const drawn = (
    <input data-kettu-slot="input" className={cn('ui-sg-input', className)} {...props} />
  )
  if (!of) return drawn
  return (
    <ThemedField
      of={of}
      field={stateOf(props)}
      className={cn('h-(--button-height)', className)}
      fallback={drawn}
    >
      <input {...props} className={BARE_FIELD} />
    </ThemedField>
  )
}

/** The same with more than one line. */
export function SheetTextarea({ className, ...props }: ComponentProps<'textarea'>) {
  const of = useUiPart('ui.input')
  const drawn = (
    <textarea data-kettu-slot="textarea" className={cn('ui-sg-input', className)} {...props} />
  )
  if (!of) return drawn
  return (
    <ThemedField
      of={of}
      field={{ lines: true, ...stateOf(props) }}
      className={className}
      fallback={drawn}
    >
      <textarea {...props} className={cn(BARE_FIELD, 'h-full resize-none')} />
    </ThemedField>
  )
}

const stateOf = (props: FieldState & { 'aria-invalid'?: FieldState['invalid'] }): FieldState => ({
  disabled: props.disabled,
  readOnly: props.readOnly,
  invalid: props['aria-invalid'],
})

/** The classes of a field inside a theme's frame: the text alone, in the frame's own type. */
export const BARE_FIELD =
  'w-full min-w-0 flex-1 border-0 bg-transparent p-0 text-inherit shadow-none outline-none [font:inherit] placeholder:text-placeholder'
