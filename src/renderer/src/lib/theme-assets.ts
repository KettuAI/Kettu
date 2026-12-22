// Unified theme package asset URL resolution across desktop (kettu-theme:) and web (host RPC).

import { useEffect, useState } from 'react'
import { isThemePreviewAsset, themeAssetUrl } from '@shared/theme-protocol'
import type { InstalledTheme } from '@shared/themes'
import { isWeb } from './platform'

interface CachedWebAsset {
  themeId: string
  asset: string
  revision: number
  blobUrl: string
  mime: string
  bytes: Uint8Array
}

const previewRevisions = new WeakMap<InstalledTheme, number>()

/**
 * The cache-buster of an installed theme's preview images. It follows that theme's own package, not
 * the theme in use, so an update changes the cover and switching themes reloads none.
 */
export function themePreviewRevision(item: InstalledTheme): number {
  let revision = previewRevisions.get(item)
  if (revision === undefined) {
    const { theme, marketplace, github, assets } = item
    const text = JSON.stringify([theme, marketplace?.version, github?.commit, assets])
    let hash = 0
    for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
    revision = hash >>> 0 || 1
    previewRevisions.set(item, revision)
  }
  return revision
}

const webAssets = new Map<string, CachedWebAsset>()
const inflight = new Map<string, Promise<CachedWebAsset | null>>()

function cacheKey(themeId: string, asset: string, revision: number): string {
  return `${themeId}:${revision}:${asset}`
}

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

async function fetchWebAsset(
  themeId: string,
  asset: string,
  revision: number,
): Promise<CachedWebAsset | null> {
  const key = cacheKey(themeId, asset, revision)
  const cached = webAssets.get(key)
  if (cached) return cached
  const pending = inflight.get(key)
  if (pending) return pending

  const promise = (async (): Promise<CachedWebAsset | null> => {
    try {
      const payload = await window.kettu.themes.readAsset?.(themeId, asset)
      if (!payload) return null
      const bytes = decodeBase64(payload.dataBase64)
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: payload.mimeType })
      const blobUrl = URL.createObjectURL(blob)
      const entry: CachedWebAsset = {
        themeId,
        asset,
        revision,
        blobUrl,
        mime: payload.mimeType,
        bytes,
      }
      webAssets.set(key, entry)
      return entry
    } catch {
      return null
    } finally {
      inflight.delete(key)
    }
  })()

  inflight.set(key, promise)
  return promise
}

// Synchronous lookup: instant URL on desktop, cached blob URL (or null while loading) on web.
export function getThemeAssetUrlSync(
  themeId: string | null,
  asset: string | null | undefined,
  revision: number,
): string | null {
  if (!themeId || !asset) return null
  if (!isWeb) return themeAssetUrl(themeId, asset, revision)
  return webAssets.get(cacheKey(themeId, asset, revision))?.blobUrl ?? null
}

// Resolves a theme asset URL on desktop or web (fetching from host once and caching a Blob URL).
export async function resolveThemeAssetUrl(
  themeId: string | null,
  asset: string | null | undefined,
  revision: number,
): Promise<string | null> {
  if (!themeId || !asset) return null
  if (!isWeb) return themeAssetUrl(themeId, asset, revision)
  const loaded = await fetchWebAsset(themeId, asset, revision)
  return loaded?.blobUrl ?? null
}

// Reads raw asset bytes on web (used for FontFace binary loading and Web Audio playback).
export async function readThemeAssetBytes(
  themeId: string | null,
  asset: string | null | undefined,
  revision: number,
): Promise<{ bytes: Uint8Array; mime: string } | null> {
  if (!themeId || !asset) return null
  const loaded = await fetchWebAsset(themeId, asset, revision)
  return loaded ? { bytes: loaded.bytes, mime: loaded.mime } : null
}

// Revokes cached Blob URLs for themes that are no longer active or from older revisions, keeping
// the covers of `previewThemes`, the installed themes whose previews may still show.
export function pruneThemeAssetCache(
  allowedThemeIds: ReadonlySet<string>,
  currentRevision: number,
  previewThemes: readonly InstalledTheme[],
): void {
  const byId = new Map(previewThemes.map((item) => [item.id, item]))
  for (const [key, entry] of webAssets) {
    const item = byId.get(entry.themeId)
    if (
      item &&
      entry.revision === themePreviewRevision(item) &&
      isThemePreviewAsset(item.theme, entry.asset)
    ) {
      continue
    }
    if (!allowedThemeIds.has(entry.themeId) || entry.revision !== currentRevision) {
      URL.revokeObjectURL(entry.blobUrl)
      webAssets.delete(key)
    }
  }
}

// React hook that yields the asset URL immediately on desktop and once fetched on web.
export function useThemeAssetUrl(
  themeId: string | null,
  asset: string | null | undefined,
  revision: number,
): string | null {
  const key = themeId && asset ? cacheKey(themeId, asset, revision) : null
  const syncUrl = getThemeAssetUrlSync(themeId, asset, revision)
  const [loaded, setLoaded] = useState<{ key: string; url: string | null }>({ key: '', url: null })

  useEffect(() => {
    if (!isWeb || !themeId || !asset || !key || syncUrl) return
    let cancelled = false
    void resolveThemeAssetUrl(themeId, asset, revision).then((url) => {
      if (!cancelled) setLoaded({ key, url })
    })
    return () => {
      cancelled = true
    }
  }, [themeId, asset, revision, key, syncUrl])

  if (!key) return null
  if (!isWeb || syncUrl) return syncUrl
  return loaded.key === key ? loaded.url : null
}
