// What the menu bar panel may read of the themes: the templates of its own parts, in the themes in use.

import type { ThemeComponentSource } from '@shared/theme-components/files'
import { isTrayThemePart } from '@shared/tray'

export async function readPanelComponents(
  id: string,
  allowed: ReadonlySet<string>,
  themes: { readComponents(id: string): Promise<ThemeComponentSource[]> },
): Promise<ThemeComponentSource[]> {
  if (!allowed.has(id)) return []
  return (await themes.readComponents(id)).filter((part) => isTrayThemePart(part.id))
}
