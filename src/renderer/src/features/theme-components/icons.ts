// Icons by name for templates. Those the app itself uses are here already; the whole set is read
// once a theme asks for one that is not.

import { useSyncExternalStore } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import { themeIconByName, registerThemeIcon } from '@renderer/lib/theme-icon-registry'

const listeners = new Set<() => void>()
let reading: Promise<void> | null = null
let read = false

function readAll(): void {
  reading ??= import('virtual:kettu-icon-set')
    .then(({ default: set }) => {
      for (const [name, icon] of Object.entries(set)) registerThemeIcon(icon, name)
      read = true
      for (const listener of listeners) listener()
    })
    .catch((error: unknown) => {
      reading = null
      console.warn('Could not read the icon set', error)
    })
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The icon called `name`, such as `Timer02`; null while it is read, or when there is none. */
export function useNamedIcon(name: string): IconSvgElement | null {
  const find = (): IconSvgElement | null =>
    (themeIconByName(name) ?? themeIconByName(`${name}Icon`)) as IconSvgElement | null
  const icon = useSyncExternalStore(subscribe, find)
  if (!icon && name && !read) readAll()
  return icon
}
