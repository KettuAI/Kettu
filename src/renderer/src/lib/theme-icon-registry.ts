// WeakMap registry associating imported Hugeicons icon data arrays with their export names.

const iconNames = new WeakMap<object, string>()

export function registerThemeIcon(icon: unknown, exportName: string): void {
  if (icon && typeof icon === 'object' && !iconNames.has(icon)) {
    iconNames.set(icon, exportName)
  }
}

export function themeIconNameOf(icon: unknown): string | null {
  if (!icon || typeof icon !== 'object') return null
  return iconNames.get(icon) ?? null
}
