import * as React from 'react'
import { cn } from 'cn'
import { BARE_FIELD, isFramed, ThemedField } from './themed-field'
import { useUiPart } from './ui-part'

function Textarea(props: React.ComponentProps<'textarea'>) {
  const of = useUiPart('ui.input')
  if (!of || !isFramed(props.className)) return <KettuTextarea {...props} />
  const { className, ...rest } = props
  return (
    <ThemedField
      of={of}
      field={{
        lines: true,
        disabled: props.disabled,
        readOnly: props.readOnly,
        invalid: props['aria-invalid'],
      }}
      className={cn('min-h-16 w-full', className)}
      fallback={<KettuTextarea {...props} />}
    >
      <textarea
        data-slot="textarea"
        {...rest}
        className={cn(BARE_FIELD, 'field-sizing-content resize-none')}
      />
    </ThemedField>
  )
}

function KettuTextarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      data-kettu-slot="textarea"
      className={cn(
        'flex field-sizing-content min-h-16 w-full rounded-lg border border-input bg-card px-2.75 py-2 text-control shadow-field transition-[border-color,box-shadow] outline-none placeholder:text-placeholder hover:border-strong focus-visible:border-focused focus-visible:shadow-field-focus disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }
