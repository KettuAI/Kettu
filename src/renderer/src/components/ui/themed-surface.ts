import type { ComponentId } from '@shared/theme-components/catalog'
import {
  useThemeComponentsStore,
  type ActiveComponent,
} from '@renderer/features/theme-components/active'
import { useProtectedContainer } from './protected-surface-context'

/**
 * The theme's template for a frame or for what is in it, or null while Kettu draws it. Every menu,
 * popover, tooltip and dialog asks here, so this is where a protected surface keeps Kettu's look.
 */
export function useThemedSurface<Id extends ComponentId>(id: Id): ActiveComponent<Id> | null {
  const themed = useThemeComponentsStore((s) => s.active[id] as ActiveComponent<Id> | undefined)
  const isProtected = useProtectedContainer() !== null
  return isProtected ? null : (themed ?? null)
}
