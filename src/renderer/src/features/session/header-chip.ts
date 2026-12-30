// The chips of the session's top bar as a theme draws them.

import {
  createContext,
  createElement,
  Fragment,
  useContext,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react'
import type { ComponentData } from '@shared/theme-components/catalog'
import type { ThemedPart } from '@renderer/features/theme-components/active'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import type { HeaderTier } from './session-header-layout'

/** How much room the bar around the chips has. */
const HeaderTierContext = createContext<HeaderTier>('wide')

/** Current density tier of the session top bar around the chips. */
export function useHeaderTier(): HeaderTier {
  return useContext(HeaderTierContext)
}

/** Around the chips, which start again when a theme begins or stops drawing them (see `drawnKey`). */
export function HeaderChips({ tier, children }: { tier: HeaderTier; children: ReactNode }) {
  const drawn = useThemeComponent('window.chip') !== null
  return createElement(
    HeaderTierContext,
    { value: tier },
    createElement(Fragment, { key: drawn ? 'drawn' : 'own' }, children),
  )
}

export type HeaderChip = Omit<ComponentData<'window.chip'>, 'room' | 'pressed'> & {
  pressed?: boolean
}

/** Gives a chip as the theme draws it, or as it is while the theme has no template for it. */
export function useHeaderChip() {
  const of = useThemeComponent('window.chip')
  const room = useContext(HeaderTierContext)
  return (
    // A link or a mark stays what it is.
    control: ReactElement<ComponentProps<'button'>> | ReactElement<ComponentProps<'a'>>,
    { pressed = false, ...chip }: HeaderChip,
    icon?: ThemedPart,
  ): ReactElement =>
    of
      ? createElement(ThemedControl<'window.chip'>, {
          of,
          control: control as ReactElement<ComponentProps<'button'>>,
          keep: 'app-region-no-drag',
          data: { ...chip, pressed, room },
          parts: { icon },
        })
      : control
}
