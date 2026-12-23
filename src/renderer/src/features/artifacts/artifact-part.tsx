import type { ComponentProps, KeyboardEvent, ReactNode } from 'react'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { known } from '@renderer/features/theme-components/data'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { Themed } from '@renderer/features/theme-components/themed'
import { useNow } from '@renderer/lib/use-now'
import type { ArtifactData } from './artifact-data'

/** An artifact as the theme draws it; its time follows the clock, which only this one watches. */
export function ThemedArtifact({
  of,
  data,
  timeAt,
  fallback,
  ...rest
}: {
  of: ActiveComponent<'artifacts.card'>
  data: ArtifactData
  timeAt: (now: number) => string | null
  fallback: ReactNode
} & Pick<ComponentProps<typeof Themed<'artifacts.card'>>, 'parts' | 'root' | 'actionOf'>) {
  const now = useNow()
  return (
    <Themed
      {...rest}
      of={of}
      data={{ ...data, ...known({ time: timeAt(now) }) }}
      fallback={fallback}
    />
  )
}

/** The element a card's template is drawn in: a press opens the card, the menu key its menu. */
export function ArtifactRoot({
  press,
  off,
  onMenuKey,
  ...props
}: Omit<ComponentProps<'div'>, 'onClick' | 'onKeyDown'> & {
  press: Parameters<typeof opensOnPress>[0]
  /** It cannot be opened now. */
  off: boolean
  /** Whether the key opened the menu. */
  onMenuKey: (event: KeyboardEvent) => boolean
}) {
  const { onClick, onKeyDown, ...presses } = opensOnPress(press)
  return (
    <div
      {...presses}
      {...props}
      aria-disabled={off || undefined}
      onClick={off ? undefined : onClick}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && onMenuKey(event)) return
        if (!off) onKeyDown(event)
      }}
    />
  )
}
