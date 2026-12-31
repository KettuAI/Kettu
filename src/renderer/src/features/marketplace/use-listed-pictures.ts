// The pictures of a listing's page. The page is there with its text; each picture follows, and a
// screenshot's place is held until it does.

import { useMemo } from 'react'
import type { CommunityListing } from '@shared/market-community'
import type { MarketPicture } from '@renderer/stores/market-pictures'
import { useMarketPicture, useMarketPictures } from '@renderer/stores/market-pictures'
import type { ListedPageProps } from './listed-page'

type Listed = Extract<CommunityListing, { state: 'listed' }>

/** An empty picture of a screenshot's usual shape; the number keeps two of them apart. */
const held = (index: number): string =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 10" id="s${index}"/>`,
  )}`

/** The screenshots in their order: the host's own copies, or each as it comes. */
export function useListedScreenshots(page: Listed | null): readonly string[] {
  const given = page?.screenshots
  const named = page?.listing.screenshots
  const pictures = useMemo(
    (): MarketPicture[] => (given ? [] : (named ?? []).map((of) => ({ kind: 'image', of }))),
    [given, named],
  )
  const read = useMarketPictures(pictures)
  return useMemo(() => given ?? read.map((src, index) => src ?? held(index)), [given, read])
}

export function useListedPictures(
  page: Listed,
): Pick<ListedPageProps, 'icon' | 'themeImage' | 'screenshots'> {
  const { listing } = page
  const icon = useMarketPicture(page.icon ? null : listing.icon)
  const themeImage = useMarketPicture(page.themeImage ? null : listing.theme?.image)
  const screenshots = useListedScreenshots(page)
  return { icon: page.icon ?? icon, themeImage: page.themeImage ?? themeImage, screenshots }
}
