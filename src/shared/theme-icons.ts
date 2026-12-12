// Pure file/folder icon pack and UI icon name resolution for format 2 theme packages.

import type { ThemeIcons } from './themes'

function lowercaseMap(record: Readonly<Record<string, string>> | undefined): Map<string, string> {
  const out = new Map<string, string>()
  if (!record) return out
  for (const [key, value] of Object.entries(record)) {
    const normalized = key.trim().toLowerCase()
    if (normalized && value) out.set(normalized, value)
  }
  return out
}

function baseName(path: string): string {
  const clean = path.replace(/[\\/]+$/, '')
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase()
}

// Resolves a file or folder path against a theme package's file/folder icon pack, or null to fall back.
export function resolveThemeFileIcon(
  icons: ThemeIcons | undefined,
  path: string,
  kind: 'file' | 'folder',
  open = false,
): string | null {
  const files = lowercaseMap(icons?.files)
  const folders = lowercaseMap(icons?.folders)
  if (files.size === 0 && folders.size === 0) return null
  const name = baseName(path)

  if (kind === 'folder') {
    if (folders.size > 0) {
      if (name) {
        if (open) {
          const openExact =
            folders.get(`${name}:open`) ??
            folders.get(`${name}-open`) ??
            folders.get(`${name}_open`) ??
            folders.get(`folder-${name}-open`)
          if (openExact) return openExact
        }
        const closedExact =
          folders.get(name) ?? folders.get(`folder-${name}`) ?? folders.get(`folder_${name}`)
        if (closedExact) return closedExact
      }
      if (open) {
        const defaultOpen =
          folders.get('open') ??
          folders.get('default-open') ??
          folders.get('folder-open') ??
          folders.get('folder:open')
        if (defaultOpen) return defaultOpen
      }
      const fallbackFolder =
        folders.get('default') ?? folders.get('folder') ?? folders.get('closed')
      if (fallbackFolder) return fallbackFolder
    }
    if (files.size === 0) return null
    if (name) {
      if (open) {
        const openExact =
          files.get(`folder:${name}:open`) ??
          files.get(`${name}:open`) ??
          files.get(`folder-${name}-open`) ??
          files.get(`folder_${name}_open`)
        if (openExact) return openExact
      }
      const closedExact =
        files.get(`folder:${name}`) ??
        files.get(`folder-${name}`) ??
        files.get(`folder_${name}`) ??
        files.get(name)
      if (closedExact) return closedExact
    }
    if (open) {
      const defaultOpen =
        files.get('folder:open') ?? files.get('folder-open') ?? files.get('folder_open')
      if (defaultOpen) return defaultOpen
    }
    return files.get('folder') ?? files.get('default-folder') ?? null
  }

  if (files.size === 0) return null

  if (name) {
    const exact = files.get(`file:${name}`) ?? files.get(name)
    if (exact) return exact

    // Match compound extensions longest-first (for example `d.ts` before `ts`).
    let dot = name.indexOf('.')
    while (dot >= 0 && dot < name.length - 1) {
      const ext = name.slice(dot + 1)
      const hit = files.get(ext) ?? files.get(`.${ext}`) ?? files.get(`ext:${ext}`)
      if (hit) return hit
      dot = name.indexOf('.', dot + 1)
    }
  }

  return files.get('file') ?? files.get('default') ?? files.get('default-file') ?? null
}

const UI_ICON_ALIASES: Readonly<Record<string, readonly string[]>> = {
  cancel: ['close', 'x'],
  tick: ['check', 'checkmark'],
  'plus-sign': ['plus', 'add'],
  delete: ['trash', 'remove'],
  'pencil-edit': ['edit', 'compose', 'new-chat'],
  'note-edit': ['edit', 'compose'],
  sent: ['send'],
  'arrow-up': ['send', 'up'],
  'arrow-down': ['down'],
  'arrow-left': ['back', 'left'],
  'arrow-right': ['forward', 'right'],
  'command-line': ['terminal', 'console'],
  'sidebar-left': ['sidebar', 'sidebar-toggle'],
  'sidebar-right': ['panel-right'],
  settings: ['gear', 'preferences'],
  search: ['find', 'magnifying-glass'],
  folder: ['directory'],
  'folder-open': ['directory-open'],
  file: ['document'],
  copy: ['clipboard'],
  sun: ['light', 'light-mode'],
  moon: ['dark', 'dark-mode'],
  'bubble-chat': ['chat', 'message'],
  'more-horizontal': ['more', 'ellipsis'],
  'more-vertical': ['more-vertical', 'ellipsis-vertical'],
  'help-circle': ['help'],
  'information-circle': ['info'],
  'paint-board': ['theme', 'palette'],
  plug: ['plugin', 'extensions'],
  globe: ['browser', 'web'],
  pin: ['pin'],
  'pin-off': ['unpin'],
  refresh: ['reload'],
  stop: ['stop'],
  play: ['play', 'run'],
  pause: ['pause'],
  attachment: ['attach', 'paperclip'],
}

function camelToKebab(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Za-z])(\d)/g, '$1-$2')
    .replace(/(\d)([A-Za-z])/g, '$1-$2')
    .toLowerCase()
}

// Produces normalized UI icon lookup keys in priority order for a Hugeicons export name.
export function uiIconNameCandidates(exportName: string): string[] {
  const trimmed = exportName.trim()
  if (!trimmed) return []
  const candidates: string[] = []
  const add = (value: string): void => {
    const key = value.trim().toLowerCase()
    if (key && !candidates.includes(key)) candidates.push(key)
  }

  add(trimmed)
  const withoutSuffix = trimmed.endsWith('Icon') ? trimmed.slice(0, -4) : trimmed
  add(withoutSuffix)
  const kebab = camelToKebab(withoutSuffix)
  add(kebab)
  const strippedDigits = kebab.replace(/(?:-\d+)+$/g, '').replace(/\d+/g, '')
  add(strippedDigits)

  const aliases = UI_ICON_ALIASES[strippedDigits] ?? UI_ICON_ALIASES[kebab]
  if (aliases) {
    for (const alias of aliases) add(alias)
  }
  return candidates
}

// Resolves a Hugeicons export name against a theme package's `icons.ui` map.
export function resolveThemeUiIcon(
  icons: ThemeIcons | undefined,
  exportName: string,
): string | null {
  const ui = lowercaseMap(icons?.ui)
  if (ui.size === 0) return null
  for (const candidate of uiIconNameCandidates(exportName)) {
    const hit = ui.get(candidate)
    if (hit) return hit
  }
  return null
}
