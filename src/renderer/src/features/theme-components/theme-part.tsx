import type { ReactNode } from 'react'
import type { ComponentId } from '@shared/theme-components/catalog'
import type { ThemedProps } from './active'
import { useThemeComponent } from './hooks'
import { Themed } from './themed'

/**
 * A part as Kettu draws it, its `children` and nothing around them, or with the theme's own
 * template from what `draw` gives, which is only asked for then.
 */
export function ThemePart<Id extends ComponentId>({
  id,
  draw,
  children,
}: {
  id: Id
  draw: () => Omit<ThemedProps<Id>, 'of' | 'fallback'>
  children: ReactNode
}) {
  const themed = useThemeComponent(id)
  if (!themed) return children
  const props = { ...draw(), of: themed, fallback: children } as ThemedProps<Id>
  return <Themed {...props} />
}
