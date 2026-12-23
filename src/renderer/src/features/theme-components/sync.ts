// Which theme draws which part, and bringing those parts in when that changes.

import type { ComponentId } from '@shared/theme-components/catalog'
import { workingComponents } from '@shared/theme-mix'
import { BUILTIN_THEME_ID, type ThemesState } from '@shared/themes'
import { applyComponentStyle } from '@renderer/lib/theme-style'
import { useThemeComponentsStore } from './active'
import { useInspectingStore } from './inspecting'

/** The theme each part comes from: the user's pick, then the chosen theme, then Kettu. */
export function componentSources(
  state: ThemesState,
  shownId: string | null,
  picks: Readonly<Record<string, string>>,
): ReadonlyMap<ComponentId, string> {
  const sources = new Map<ComponentId, string>()
  if (state.safeMode?.active) return sources
  const holds = (themeId: string): readonly ComponentId[] => {
    const item = state.installed.find(({ id }) => id === themeId)
    return item ? workingComponents(item) : []
  }
  if (shownId) for (const id of holds(shownId)) sources.set(id, shownId)
  for (const [name, themeId] of Object.entries(picks)) {
    const id = name as ComponentId
    if (themeId === BUILTIN_THEME_ID) sources.delete(id)
    else if (holds(themeId).includes(id)) sources.set(id, themeId)
  }
  return sources
}

let latest: Parameters<typeof syncThemeComponents> | null = null

/**
 * Starts or stops looking over the parts. Meanwhile Kettu's own are drawn from their templates to
 * start from, so each one can be told apart and looks as it would in a theme.
 */
export function setInspecting(on: boolean): void {
  if (useInspectingStore.getState().on === on) return
  useInspectingStore.setState({ on })
  if (latest) void syncThemeComponents(...latest)
}

/** Reads and compiles what the theme draws itself; `current` says whether it is still wanted. */
export async function syncThemeComponents(
  sources: ReadonlyMap<ComponentId, string>,
  installed: ThemesState['installed'],
  revision: number,
  current: () => boolean,
): Promise<void> {
  latest = [sources, installed, revision, current]
  const { on: inspecting } = useInspectingStore.getState()
  if (sources.size === 0 && !inspecting) {
    if (Object.keys(useThemeComponentsStore.getState().active).length === 0) return
    useThemeComponentsStore.setState({ active: {} })
    applyComponentStyle('')
    return
  }
  try {
    const { compileComponents } = await import('./runtime')
    const { active, css } = await compileComponents(sources, installed, revision, inspecting)
    if (!current() || useInspectingStore.getState().on !== inspecting) return
    // The style first, so no part shows without it.
    applyComponentStyle(css)
    useThemeComponentsStore.setState({ active })
  } catch (error) {
    console.error('Could not read what the theme draws itself', error)
  }
}
