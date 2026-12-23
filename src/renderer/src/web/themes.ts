// The web client's themes: the theme files are on the host, which any of its owner's clients may
// install or remove, and this browser keeps which one it shows, as a window keeps its own.

import { safeName } from '@shared/file-name'
import type { KettuApi } from '@shared/ipc'
import type {
  HostAdminArgs,
  HostAdminMethod,
  HostAdminResult,
  HostThemes,
} from '@shared/remote/host-admin'
import type { SettingsFile, SettingsPatch } from '@shared/settings'
import { collectAllowedThemeIds, readThemeMix, themeChoice } from '@shared/theme-mix'
import { isThemePreviewAsset } from '@shared/theme-protocol'
import {
  allowedKindsForTweakAssetCategory,
  extensionsForTweakAssetCategory,
  type ThemeTweakAssetCategory,
} from '@shared/theme-tweaks'
import {
  BUILTIN_THEME_ID,
  parseStandaloneThemeFile,
  THEME_ASSET_MAX_BYTES,
  THEME_MAX_BYTES,
  THEME_PACKAGE_MAX_BYTES,
  type ThemeLoadFailure,
  type ThemeSafeModeState,
  type ThemesState,
} from '@shared/themes'

/** Where the host's last list is kept, so a reload shows this browser's theme at once. */
const KEY = 'kettu.themes'
// Fatal, as the host reads a file, so one that is not UTF-8 is refused rather than mangled.
const UTF8 = new TextDecoder('utf-8', { fatal: true })

export type AdminCall = <M extends HostAdminMethod>(
  method: M,
  ...params: HostAdminArgs<M>
) => Promise<HostAdminResult<M>>

export interface WebThemesDeps {
  admin: AdminCall
  onHostChanged(listener: (themes: HostThemes) => void): () => void
  /** Each connection, after which the host's list is read again. */
  onConnected(listener: () => void): () => void
  settings: {
    current(): SettingsFile
    update(patch: SettingsPatch): Promise<SettingsFile>
    onChanged(listener: (settings: SettingsFile) => void): () => void
  }
  storage: Pick<Storage, 'getItem' | 'setItem'> | null
  /** Asks for a theme file in the browser; null when the user cancels. */
  pickFile(): Promise<File | null>
  /** Asks for a tweak asset file matching `accept` in the browser; null when cancelled. */
  pickAssetFile?(accept: string): Promise<File | null>
  download(blob: Blob, name: string): void
  copyPath(path: string): Promise<void>
}

/** What this browser shows: the host's themes, with the one it chose and why that one fails. */
export function themesState(
  host: HostThemes,
  chosen: string,
  safeMode: ThemeSafeModeState | null = null,
): ThemesState {
  const { installed, failedPlugins, tweaks } = host
  const pluginFailures = failedPlugins && failedPlugins.length > 0 ? { failedPlugins } : {}
  const tweaksPart = tweaks && Object.keys(tweaks).length > 0 ? { tweaks } : {}
  const safe = safeMode?.active ? { safeMode } : {}
  if (safeMode?.active) {
    return { installed, chosen, failed: null, ...pluginFailures, ...tweaksPart, ...safe }
  }
  if (chosen === BUILTIN_THEME_ID || installed.some(({ id }) => id === chosen)) {
    return { installed, chosen, failed: null, ...pluginFailures, ...tweaksPart }
  }
  const match = host.failed.find(({ id }) => id === chosen)
  const failure: ThemeLoadFailure = match?.failure ?? {
    code: 'missing',
  }
  return {
    installed,
    chosen,
    failed: {
      id: chosen,
      failure,
      ...(match?.marketplace ? { marketplace: match.marketplace } : {}),
    },
    ...pluginFailures,
    ...tweaksPart,
  }
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function hasSafeThemeQueryParam(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const params = new URLSearchParams(window.location.search)
    for (const key of ['safe-theme', 'safe-mode']) {
      const value = params.get(key)
      if (value !== null && value !== '0' && value.toLowerCase() !== 'false') return true
    }
  } catch {
    return false
  }
  return false
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return btoa(chunks.join(''))
}

function kept(storage: WebThemesDeps['storage']): HostThemes {
  try {
    const value = JSON.parse(storage?.getItem(KEY) ?? 'null') as HostThemes | null
    if (value && Array.isArray(value.installed) && Array.isArray(value.failed)) return value
  } catch {
    // An unreadable copy is dropped; the host's list replaces it once read.
  }
  return { installed: [], failed: [] }
}

export function webThemes(deps: WebThemesDeps): KettuApi['themes'] {
  let host = kept(deps.storage)
  // Whether the host's list was read since the page loaded, or only kept from last time.
  let fresh = false
  let safeMode: ThemeSafeModeState | null = hasSafeThemeQueryParam()
    ? { active: true, reason: 'flag' }
    : null
  const listeners = new Set<(state: ThemesState) => void>()
  const chosen = (): string => deps.settings.current().appearance.colorTheme
  let shown = chosen()
  const state = (): ThemesState => themesState(host, chosen(), safeMode)
  const allowedIds = (): ReadonlySet<string> =>
    collectAllowedThemeIds(
      chosen(),
      readThemeMix(deps.settings.current().appearance),
      host.installed.map(({ id }) => id),
      safeMode?.active === true,
      Object.keys(host.tweaks ?? {}),
    )
  const publish = (): void => {
    const next = state()
    for (const listener of listeners) listener(next)
  }
  const take = (next: HostThemes): void => {
    host = next
    fresh = true
    try {
      deps.storage?.setItem(KEY, JSON.stringify(next))
    } catch {
      // Without storage a reload shows the built-in theme until the host answers.
    }
    publish()
  }
  const read = async (force = false): Promise<ThemesState> => {
    take(await deps.admin('themes.get', force ? { force: true } : undefined))
    return state()
  }
  deps.onHostChanged(take)
  deps.onConnected(() => {
    read().catch((error: unknown) => console.error("Could not read the host's themes", error))
  })
  deps.settings.onChanged((file) => {
    if (file.appearance.colorTheme === shown) return
    shown = file.appearance.colorTheme
    publish()
  })
  const choose = async (id: string) => {
    const { installed } = await read()
    const { themeComponents } = deps.settings.current().appearance
    return deps.settings.update({ appearance: themeChoice(id, installed, themeComponents) })
  }
  /** Shows the theme an install showed, as a window's install chooses it. */
  const installed = async <R extends { status: string; id?: string; show?: boolean }>(
    result: R,
  ): Promise<R> => {
    if (result.status === 'installed' && result.show && result.id) await choose(result.id)
    return result
  }

  return {
    // The list kept from last time answers at once; the host's comes through `onChanged`.
    get: async (options?: { force?: boolean }) => {
      if (options?.force) return read(true)
      if (!fresh) read().catch(() => {})
      return state()
    },
    install: async () => {
      const file = await deps.pickFile()
      if (!file) return { status: 'cancelled' }
      if (file.name.toLowerCase().endsWith('.zip')) {
        if (file.size > THEME_PACKAGE_MAX_BYTES) {
          return { status: 'failed', file: file.name, error: { code: 'too-large' } }
        }
        let zipBase64: string
        try {
          zipBase64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()))
        } catch {
          return { status: 'failed', file: file.name, error: { code: 'unreadable' } }
        }
        return installed(await deps.admin('themes.add', { file: file.name, zipBase64 }))
      }
      if (file.size > THEME_MAX_BYTES) {
        return { status: 'failed', file: file.name, error: { code: 'too-large' } }
      }
      let text: string
      try {
        text = UTF8.decode(await file.arrayBuffer())
      } catch (error) {
        const code = error instanceof TypeError ? 'not-json' : 'unreadable'
        return { status: 'failed', file: file.name, error: { code } }
      }
      return installed(await deps.admin('themes.add', { file: file.name, text }))
    },
    // Browsers pick files (.json or .zip); desktop adds folder install via system dialogs.
    installFolder: async () => ({ status: 'cancelled' }),
    replace: async (token) => installed(await deps.admin('themes.replace', { token })),
    remove: async (id) => {
      await deps.admin('themes.remove', { id })
      if (id === chosen()) await choose(BUILTIN_THEME_ID)
    },
    // The browser saves it where it saves downloads and says so itself.
    export: async (text) => {
      if (typeof text !== 'string') throw new Error('A theme file must be text')
      const parsed = parseStandaloneThemeFile(text)
      if (!parsed.ok) throw new Error(`Not a theme file: ${parsed.error.code}`)
      deps.download(
        new Blob([text], { type: 'application/json' }),
        `${safeName(parsed.theme.name, 'theme')}.json`,
      )
      return null
    },
    reveal: async (id) => deps.copyPath(await deps.admin('themes.path', { id })),
    installMarketplace: async (listingId, options) =>
      installed(await deps.admin('themes.installMarketplace', { listingId, ...options })),
    readCss: async (id) => {
      if (!allowedIds().has(id)) return null
      return deps.admin('themes.css', { id })
    },
    // A host of an older version has none.
    readComponents: async (id) => deps.admin('themes.components', { id }).catch(() => []),
    readTweakCss: async (id) => deps.admin('themes.readTweakCss', { id }),
    readCodeTheme: async (id, asset) => {
      if (!allowedIds().has(id)) return null
      if (!asset.startsWith('assets/') || !asset.toLowerCase().endsWith('.json')) return null
      const loaded = await deps.admin('themes.asset', { id, asset })
      if (!loaded) return null
      try {
        return UTF8.decode(base64ToBytes(loaded.dataBase64))
      } catch {
        return null
      }
    },
    setTweak: async (id, input) => {
      const result = await deps.admin('themes.setTweak', {
        id,
        tweak: input.tweak,
        ...(input.cssText !== undefined ? { cssText: input.cssText } : {}),
      })
      if (!result.ok) return result
      take(result.themes)
      return { ok: true, state: state() }
    },
    clearTweak: async (id) => {
      const next = await deps.admin('themes.clearTweak', { id })
      take(next)
      return state()
    },
    pickTweakAsset: async (id, category: ThemeTweakAssetCategory) => {
      const accept = extensionsForTweakAssetCategory(category)
        .map((ext) => `.${ext}`)
        .join(',')
      const picker = deps.pickAssetFile ?? pickThemeAssetFile
      const file = await picker(accept)
      if (!file) return { status: 'cancelled' }
      const maxBytes = Math.max(
        ...allowedKindsForTweakAssetCategory(category).map((kind) => THEME_ASSET_MAX_BYTES[kind]),
      )
      if (file.size > maxBytes) {
        return {
          status: 'failed',
          file: file.name,
          error: { code: 'file-too-large', file: file.name, line: 1 },
        }
      }
      let dataBase64: string
      try {
        dataBase64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()))
      } catch {
        return { status: 'failed', file: file.name, error: { code: 'unreadable' } }
      }
      const res = await deps.admin('themes.addTweakAsset', {
        id,
        category,
        fileName: file.name,
        dataBase64,
      })
      if (res.status === 'failed') return res
      take(res.themes)
      return { status: 'added', asset: res.asset, state: state() }
    },
    removeTweakAsset: async (id, asset) => {
      const next = await deps.admin('themes.removeTweakAsset', { id, asset })
      take(next)
      return state()
    },
    exportPackage: async (options) => {
      const res = await deps.admin('themes.exportPackage', {
        id: options.id,
        metadata: options.metadata,
      })
      if (res.status === 'failed') return res
      const bytes = base64ToBytes(res.zipBase64)
      deps.download(
        new Blob([bytes.buffer as ArrayBuffer], { type: 'application/zip' }),
        res.fileName,
      )
      return {
        status: 'exported',
        path: null,
        fileName: res.fileName,
        fileCount: res.fileCount,
        bytes: bytes.byteLength,
        zipBase64: res.zipBase64,
      }
    },
    readAsset: async (id, asset) => {
      const preview =
        safeMode?.active !== true &&
        isThemePreviewAsset(host.installed.find((item) => item.id === id)?.theme, asset)
      if (!preview && !allowedIds().has(id)) return null
      return deps.admin('themes.asset', { id, asset })
    },
    enterSafeMode: async () => {
      safeMode = { active: true, reason: 'shortcut' }
      publish()
      return state()
    },
    exitSafeMode: async (keepBuiltin) => {
      safeMode = null
      if (keepBuiltin) await choose(BUILTIN_THEME_ID)
      publish()
      return state()
    },
    onChanged: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** Asks for a theme file through a file input; null when the user closes the chooser. */
export function pickThemeFile(): Promise<File | null> {
  return pickThemeAssetFile('.json,.zip,application/json,application/zip')
}

/** Asks for an asset file matching `accept` through a file input; null when cancelled. */
export function pickThemeAssetFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true })
    input.addEventListener('cancel', () => resolve(null), { once: true })
    input.click()
  })
}
