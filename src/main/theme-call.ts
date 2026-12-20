// An agent's extension tools reach the host's ThemeStore through whoever keeps the themes folder,
// the desktop app's main process or the daemon.

import type { HostThemeSummary, ThemeCallAnswer } from '@shared/host-control'
import { LISTING_ID } from '@shared/market-publish'
import {
  BUILTIN_THEME_ID,
  THEME_ID,
  THEME_PACKAGE_MAX_BYTES,
  THEME_PACKAGE_MAX_FILES,
  type ThemeGithubSource,
} from '@shared/themes'
import { isFullPath, type ThemeStore } from './themes'

export interface ThemeOwner {
  themes: Pick<
    ThemeStore,
    | 'refresh'
    | 'state'
    | 'installMarketplace'
    | 'installGithub'
    | 'installLocalPath'
    | 'fileOf'
    | 'remove'
    | 'chosenId'
  >
  /** Currently active color theme id from settings (reflects daemon settings as well as desktop). */
  chosenId?(): string
  /** Optional callback invoked when a Marketplace or GitHub theme is installed with `use: true` on headless hosts. */
  selectTheme?(id: string): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function swatchOf(theme: {
  light?: { colors: Record<string, string | undefined> }
  dark?: { colors: Record<string, string | undefined> }
}): { bg?: string; fg?: string } | undefined {
  const variant = theme.dark ?? theme.light
  if (!variant) return undefined
  const bg = variant.colors['bg-app'] ?? variant.colors['bg-surface']
  const fg = variant.colors['text-primary'] ?? variant.colors['primary-from']
  return bg || fg ? { ...(bg ? { bg } : {}), ...(fg ? { fg } : {}) } : undefined
}

export async function answerThemeCall(call: unknown, owner: ThemeOwner): Promise<ThemeCallAnswer> {
  if (!isRecord(call)) return { error: 'Not a theme call.' }
  const currentChosen = (): string => owner.chosenId?.() ?? owner.themes.chosenId()

  if (call.kind === 'list') {
    try {
      const state = await owner.themes.refresh(call.force === true ? { force: true } : undefined)
      const chosen = currentChosen()
      const list: HostThemeSummary[] = [
        {
          id: BUILTIN_THEME_ID,
          name: 'Kettu',
          active: chosen === BUILTIN_THEME_ID,
          source: 'builtin',
        },
        ...state.installed.map((item): HostThemeSummary => {
          let diskPath: string | undefined
          if (!item.plugin) {
            try {
              diskPath = owner.themes.fileOf(item.id)
            } catch {
              diskPath = undefined
            }
          }
          const swatch = swatchOf(item.theme)
          return {
            id: item.id,
            name: item.theme.name,
            active: chosen === item.id,
            source: item.plugin
              ? 'plugin'
              : item.marketplace
                ? 'marketplace'
                : item.github
                  ? 'github'
                  : 'file',
            ...(item.marketplace?.listingId ? { listingId: item.marketplace.listingId } : {}),
            ...(item.plugin?.id ? { pluginId: item.plugin.id } : {}),
            ...(item.marketplace?.handle ? { handle: item.marketplace.handle } : {}),
            ...(item.marketplace?.official ? { official: true } : {}),
            ...(item.github ? { github: item.github } : {}),
            ...(diskPath ? { path: diskPath } : {}),
            version: item.theme.version ?? null,
            format: item.theme.format === 1 ? 1 : 2,
            optionsCount: item.theme.options?.length ?? 0,
            ...(item.hasCss ? { hasCss: true } : {}),
            ...(swatch ? { swatch } : {}),
          }
        }),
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

  if (call.kind === 'installGithub') {
    const rawFiles = call.files
    const rawGithub = call.github
    const use = call.use !== false
    if (
      !Array.isArray(rawFiles) ||
      rawFiles.length === 0 ||
      rawFiles.length > THEME_PACKAGE_MAX_FILES
    ) {
      return { error: 'Invalid GitHub theme files.' }
    }
    if (!isRecord(rawGithub)) return { error: 'Invalid GitHub theme metadata.' }
    let totalBytes = 0
    const files: { path: string; data: Buffer }[] = []
    for (const item of rawFiles) {
      if (
        !isRecord(item) ||
        typeof item.path !== 'string' ||
        typeof item.dataBase64 !== 'string' ||
        item.path.length === 0 ||
        item.path.length > 512
      ) {
        return { error: 'Invalid GitHub theme file entry.' }
      }
      const estimated = Math.floor((item.dataBase64.length * 3) / 4)
      if (totalBytes + estimated > THEME_PACKAGE_MAX_BYTES + 4) {
        return { error: 'Theme package exceeds the 25 MB limit.' }
      }
      const data = Buffer.from(item.dataBase64, 'base64')
      totalBytes += data.byteLength
      if (totalBytes > THEME_PACKAGE_MAX_BYTES) {
        return { error: 'Theme package exceeds the 25 MB limit.' }
      }
      files.push({ path: item.path, data })
    }
    try {
      const result = await owner.themes.installGithub(
        files,
        rawGithub as unknown as ThemeGithubSource,
        { use },
      )
      if (result.status === 'installed' && use && owner.selectTheme) {
        owner.selectTheme(result.id)
      }
      return { result: { kind: 'installGithub', result, chosen: currentChosen() } }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }

  if (call.kind === 'installLocal') {
    const filePath = call.path
    const use = call.use !== false
    if (
      typeof filePath !== 'string' ||
      filePath.length === 0 ||
      filePath.length > 4096 ||
      filePath.includes('\0') ||
      !isFullPath(filePath)
    ) {
      return { error: 'Not an absolute theme path.' }
    }
    try {
      const result = await owner.themes.installLocalPath(filePath, { use })
      if (result.status === 'installed' && use && owner.selectTheme) {
        owner.selectTheme(result.id)
      }
      return { result: { kind: 'installLocal', result, chosen: currentChosen() } }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }

  if (call.kind === 'path') {
    const id = call.id
    if (typeof id !== 'string' || !THEME_ID.test(id) || id === BUILTIN_THEME_ID) {
      return { result: { kind: 'path', path: null } }
    }
    try {
      await owner.themes.refresh(call.force === true ? { force: true } : undefined)
      return { result: { kind: 'path', path: owner.themes.fileOf(id) } }
    } catch {
      return { result: { kind: 'path', path: null } }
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
