import * as React from 'react'
import { Input as InputPrimitive } from '@base-ui/react/input'
import { cn } from 'cn'
import { BARE_FIELD, isFramed, ThemedField } from './themed-field'
import { useUiPart } from './ui-part'

function Input(props: React.ComponentProps<'input'>) {
  const of = useUiPart('ui.input')
  // A file field is a button of the system's.
  const framed = isFramed(props.className) && props.type !== 'file'
  if (!of || !framed) return <KettuInput {...props} />
  const { className, ...rest } = props
  return (
    <ThemedField
      of={of}
      field={{
        disabled: props.disabled,
        readOnly: props.readOnly,
        invalid: props['aria-invalid'],
      }}
      className={cn('h-(--button-height) w-full', className)}
      fallback={<KettuInput {...props} />}
    >
      <InputPrimitive data-slot="input" {...rest} className={BARE_FIELD} />
    </ThemedField>
  )
}

function KettuInput({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      data-kettu-slot="input"
      className={cn(
        'h-(--button-height) w-full min-w-0 rounded-lg border border-input bg-card px-2.75 py-1 text-control shadow-field transition-[border-color,box-shadow] outline-none file:inline-flex file:h-(--control-height-sm) file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-placeholder hover:border-strong focus-visible:border-focused focus-visible:shadow-field-focus disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
        className,
      )}
      {...props}
    />
  )
}

export { Input }
