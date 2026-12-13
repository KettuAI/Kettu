// An agent's extension tools reach the host's ThemeStore through whoever keeps the themes folder,
// the desktop app's main process or the daemon.

import type { HostThemeSummary, ThemeCallAnswer } from '@shared/host-control'
import { LISTING_ID } from '@shared/market-publish'
import { BUILTIN_THEME_ID, THEME_ID } from '@shared/themes'
import type { ThemeStore } from './themes'

export interface ThemeOwner {
  themes: Pick<ThemeStore, 'refresh' | 'state' | 'installMarketplace' | 'remove' | 'chosenId'>
  /** Currently active color theme id from settings (reflects daemon settings as well as desktop). */
  chosenId?(): string
  /** Optional callback invoked when a Marketplace theme is installed with `use: true` on headless hosts. */
  selectTheme?(id: string): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function answerThemeCall(call: unknown, owner: ThemeOwner): Promise<ThemeCallAnswer> {
  if (!isRecord(call)) return { error: 'Not a theme call.' }
  const currentChosen = (): string => owner.chosenId?.() ?? owner.themes.chosenId()

  if (call.kind === 'list') {
    try {
      const state = await owner.themes.refresh()
      const chosen = currentChosen()
      const list: HostThemeSummary[] = [
        {
          id: BUILTIN_THEME_ID,
          name: 'Kettu',
          active: chosen === BUILTIN_THEME_ID,
          source: 'builtin',
        },
        ...state.installed.map((item): HostThemeSummary => ({
          id: item.id,
          name: item.theme.name,
          active: chosen === item.id,
          source: item.plugin ? 'plugin' : item.marketplace ? 'marketplace' : 'file',
          ...(item.marketplace?.listingId ? { listingId: item.marketplace.listingId } : {}),
          ...(item.plugin?.id ? { pluginId: item.plugin.id } : {}),
          ...(item.marketplace?.handle ? { handle: item.marketplace.handle } : {}),
          ...(item.marketplace?.official ? { official: true } : {}),
        })),
      ]
      return { result: { kind: 'list', chosen, themes: list } }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }

  if (call.kind === 'installMarketplace') {
    const listingId = call.listingId
    const use = call.use !== false
    if (typeof listingId !== 'string' || !LISTING_ID.test(listingId)) {
      return { error: 'Not a theme listing id.' }
    }
    try {
      const result = await owner.themes.installMarketplace(listingId, { use })
      if (result.status === 'installed' && use && owner.selectTheme) {
        owner.selectTheme(result.id)
      }
      return { result: { kind: 'installMarketplace', result, chosen: currentChosen() } }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }

  if (call.kind === 'remove') {
    const id = call.id
    if (typeof id !== 'string' || !THEME_ID.test(id) || id === BUILTIN_THEME_ID) {
      return { error: 'Not a removable theme id.' }
    }
    try {
      await owner.themes.remove(id)
      return { result: { kind: 'remove', removed: true } }
    } catch (error) {
      const message = (error as Error).message
      if (message === 'Not an installed theme') {
        return { result: { kind: 'remove', removed: false } }
      }
      return { error: message }
    }
  }

  return { error: 'Not a theme call.' }
}
