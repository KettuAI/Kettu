// Associates imported Hugeicons icon data arrays with their export names, both ways.

const iconNames = new WeakMap<object, string>()
const iconsByName = new Map<string, object>()

export function registerThemeIcon(icon: unknown, exportName: string): void {
  if (!icon || typeof icon !== 'object') return
  if (!iconNames.has(icon)) iconNames.set(icon, exportName)
  // The set exports one drawing under several names, and a theme may use any of them.
  if (!iconsByName.has(exportName)) iconsByName.set(exportName, icon)
}

export function themeIconNameOf(icon: unknown): string | null {
  if (!icon || typeof icon !== 'object') return null
  return iconNames.get(icon) ?? null
}

/** The icon with this export name, once something has imported it. */
export function themeIconByName(exportName: string): object | null {
  return iconsByName.get(exportName) ?? null
}
