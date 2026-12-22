import type { ComponentId } from '@shared/theme-components/catalog'
import type { ThemedProps, ThemedViewProps } from './active'

/** A part drawn with the theme's own template, from the data, actions and parts it is given. */
export function Themed<Id extends ComponentId>({ of, ...props }: ThemedProps<Id>) {
  const { View } = of
  return <View of={of} {...(props as Omit<ThemedViewProps, 'of'>)} />
}
