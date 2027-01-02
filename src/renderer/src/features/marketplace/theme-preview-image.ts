// Where a theme's preview picture comes from: the package's image for the color mode the app is
// in now, else its listing's cover, else none so the caller draws the interface instead.

import { useMemo, useState } from 'react'
import type { MarketIcon } from '@shared/market-publish'
import { themePreviewAsset, type Theme, type ThemeMode } from '@shared/themes'
import { useDark } from '@renderer/hooks/use-dark'
import { themePreviewRevision, useThemeAssetUrl } from '@renderer/lib/theme-assets'
import { useHostScope } from '@renderer/stores/host-scope'
import { useMarketPicture } from '@renderer/stores/market-pictures'
import { useThemesStore } from '@renderer/stores/themes'

/** The color mode the app shows now. */
export function useColorMode(): ThemeMode {
  return useDark() ? 'dark' : 'light'
}

/**
 * A theme's preview pictures for `mode` (the app's current mode when left out), in the order to
 * try them: the installed package's own (its `previews` entry for that mode, a single-mode theme's
 * own image, then the older single `preview`), then `cover`, the listing's. Empty when it has none.
 */
export function useThemePreviewImages(
  themeId: string | null,
  theme: Theme | null | undefined,
  cover: string | null | undefined,
  mode?: ThemeMode,
): readonly string[] {
  const current = useColorMode()
  const revision = useThemesStore((s) => {
    const item = themeId ? s.state.installed.find(({ id }) => id === themeId) : undefined
    return item ? themePreviewRevision(item) : null
  })
  const own = useThemeAssetUrl(
    revision === null ? null : themeId,
    themePreviewAsset(theme ?? null, mode ?? current),
    revision ?? 0,
  )
  return useMemo(() => [own, cover].filter((url): url is string => Boolean(url)), [own, cover])
}

/** The first picture that has not failed to load, and what to call when it does. */
export function useFirstLoadable(images: readonly string[]): {
  image: string | null
  onError: () => void
} {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set())
  const image = images.find((url) => !failed.has(url)) ?? null
  return {
    image,
    onError: () => {
      if (image) setFailed((prev) => new Set(prev).add(image))
    },
  }
}

/** The cover a theme's listing names, when this window has read the listing; else null. */
export function useListingCover(
  listingId: string | null | undefined,
  wanted: boolean,
): string | null {
  const { useMarketplaceStore } = useHostScope()
  const cover = useMarketplaceStore((s): string | MarketIcon | null => {
    if (!listingId) return null
    for (const { items, yours } of Object.values(s.communityPages)) {
      const item = [items, yours].flatMap((list) => list.filter(({ id }) => id === listingId))[0]
      const found = item?.themeImage ?? item?.theme?.image
      if (found) return found
    }
    const page = s.communityListings[listingId]?.listing
    return page?.state === 'listed' ? (page.themeImage ?? page.listing.theme?.image ?? null) : null
  })
  const read = useMarketPicture(typeof cover === 'string' ? null : cover, wanted)
  return typeof cover === 'string' ? cover : read
}
