import type { ComponentProps } from 'react'
import { cn } from '@renderer/lib/utils'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { Themed } from '@renderer/features/theme-components/themed'

type SendState = 'send' | 'sending' | 'queue' | 'stop' | 'stopping' | 'continue' | 'continuing'

/** The composer's Send in each of its states: Kettu's round button, or one the theme draws. */
export function SendFace({
  state,
  className,
  children,
  ...props
}: Omit<ComponentProps<'button'>, 'type'> & { state: SendState; 'aria-label': string }) {
  const themed = useThemeComponent('composer.send')
  const button = (
    <button
      type="button"
      data-kettu-slot="composer-send"
      {...props}
      className={cn('ui-ccc__send kettu-send', className)}
    >
      {children}
    </button>
  )
  if (!themed) return button
  return (
    <Themed
      of={themed}
      data={{ state, enabled: !props.disabled, label: props['aria-label'] }}
      root={{ render: <button type="button" data-kettu-slot="composer-send" {...props} /> }}
      fallback={button}
    />
  )
}
