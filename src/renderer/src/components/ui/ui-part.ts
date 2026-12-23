import type { ReactNode } from 'react'
import type { ComponentId } from '@shared/theme-components/catalog'
import {
  useThemeComponentsStore,
  type ActiveComponent,
} from '@renderer/features/theme-components/active'
import { useProtectedContainer } from './protected-surface-context'

/**
 * The theme's template for a part, or null while Kettu draws it. Everything a theme can draw asks
 * here, whatever name it asks by, so this is the one place where a protected surface, and what opens
 * from it, keeps Kettu's look. One cheap look, since these parts are everywhere.
 */
export function useUiPart<Id extends ComponentId>(id: Id): ActiveComponent<Id> | null {
  const isProtected = useProtectedContainer() !== null
  return useThemeComponentsStore((s) =>
    isProtected ? null : ((s.active[id] as ActiveComponent<Id> | undefined) ?? null),
  )
}

/** What a label says when it is words alone, and undefined when it shows anything else. */
export function wordsOf(label: ReactNode): string | undefined {
  if (typeof label === 'string' || typeof label === 'number') return String(label) || undefined
  if (!Array.isArray(label)) return undefined
  const words = (label as ReactNode[]).filter(
    (piece) => piece != null && typeof piece !== 'boolean',
  )
  return words.length > 0 && words.every((w) => typeof w === 'string' || typeof w === 'number')
    ? words.join('')
    : undefined
}
