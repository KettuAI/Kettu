// The pictures the Marketplace's listings name: plugin icons, theme previews, screenshots and pack
// faces. Each is read from the host once something that shows it is in view, a few at a time, and
// again after a while when it did not come, so a list never waits for its pictures.

import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { MarketAvatarPackAsset } from '@shared/avatar-packs'
import type { MarketIcon } from '@shared/market-publish'
import { DisplayAwareCache } from '@renderer/lib/display-aware-cache'
import { hostAt } from '@renderer/lib/host'
import { useHostScope } from './host-scope'

export const MAX_MARKET_PICTURES = 200
/** How many are read at once; the rest wait, and leave the line when they are out of view. */
export const PICTURES_AT_ONCE = 6
/** How long after a picture did not come it is asked for again, and how many times in all. */
export const PICTURE_RETRY_MS = 20_000
const PICTURE_TRIES = 4

export type MarketPicture =
  { kind: 'image'; of: MarketIcon } | { kind: 'avatar'; of: MarketAvatarPackAsset }

interface Wish {
  read: () => Promise<string | null>
  /** Where the full picture is, for a small one. */
  smallOf: string | null
  /** How many places show it now. */
  wanted: number
  state: 'waiting' | 'reading' | 'resting'
  tries: number
  timer?: ReturnType<typeof setTimeout>
}

export const useMarketPicturesStore = create<{ pictures: Record<string, string> }>(() => ({
  pictures: {},
}))

const cache = new DisplayAwareCache(MAX_MARKET_PICTURES)
/** A list names a listing's icon and preview in small, at the address of the full one with this after it. */
const SMALL = '/small'
/** The keys of the small pictures read so far, by where the full one is. */
const smallKeys = new Map<string, string>()
/** In the order they were asked for. */
const wishes = new Map<string, Wish>()
let reading = 0

async function readPicture(hostId: string | null, picture: MarketPicture): Promise<string | null> {
  if (picture.kind === 'avatar') {
    const read = await hostAt(hostId, 'avatarPacks.previewAsset', { asset: picture.of })
    return read?.dataUrl ?? null
  }
  return hostAt(hostId, 'market.screenshot', { shot: picture.of })
}

function next(): void {
  for (const [key, wish] of wishes) {
    if (reading >= PICTURES_AT_ONCE) return
    if (wish.state === 'waiting') void grant(key, wish)
  }
}

async function grant(key: string, wish: Wish): Promise<void> {
  wish.state = 'reading'
  reading++
  const src = await wish.read().catch(() => null)
  reading--
  wish.tries++
  if (src !== null) {
    wishes.delete(key)
    if (wish.smallOf) smallKeys.set(wish.smallOf, key)
    useMarketPicturesStore.setState((s) => ({ pictures: cache.put(s.pictures, key, src) }))
  } else if (wish.wanted === 0 || wish.tries >= PICTURE_TRIES) {
    wishes.delete(key)
  } else {
    wish.state = 'resting'
    wish.timer = setTimeout(() => {
      wish.state = 'waiting'
      next()
    }, PICTURE_RETRY_MS)
  }
  next()
}

/** Asks for a picture until the answer is called; one nobody wants any more is not read. */
export function wantPicture(hostId: string | null, picture: MarketPicture): () => void {
  const key = pictureKey(hostId, picture)
  if (useMarketPicturesStore.getState().pictures[key] !== undefined) return () => {}
  let wish = wishes.get(key)
  if (!wish) {
    wish = {
      read: () => readPicture(hostId, picture),
      smallOf: picture.of.url.endsWith(SMALL)
        ? place(hostId, picture.of.url.slice(0, -SMALL.length))
        : null,
      wanted: 0,
      state: 'waiting',
      tries: 0,
    }
    wishes.set(key, wish)
  }
  const own = wish
  own.wanted++
  next()
  let released = false
  return () => {
    if (released) return
    released = true
    own.wanted--
    if (own.wanted > 0 || own.state === 'reading') return
    clearTimeout(own.timer)
    if (wishes.get(key) === own) wishes.delete(key)
  }
}

const place = (hostId: string | null, url: string): string => `${hostId ?? 'local'}:${url}`

/** The bytes of one SHA-256 never change, so a picture is kept by it. */
export const pictureKey = (hostId: string | null, { kind, of }: MarketPicture): string =>
  `${hostId ?? 'local'}:${kind}:${of.sha256.toLowerCase()}`

/** Keeps pictures that are on screen when many others push the oldest out. */
export function retainPictures(keys: readonly string[]): () => void {
  return cache.retain(keys, (dropped) => {
    useMarketPicturesStore.setState((s) => {
      const pictures = { ...s.pictures }
      for (const key of dropped) delete pictures[key]
      return { pictures }
    })
  })
}

const NO_PICTURES: readonly MarketPicture[] = []

/**
 * The pictures as data URLs, each null until it is there; asked for while `wanted`, such as while
 * what shows them is in view. The small one a list showed stands in for a full one on its way. Give
 * the same array while the pictures are the same.
 */
export function useMarketPictures(
  pictures: readonly MarketPicture[],
  wanted = true,
): readonly (string | null)[] {
  const { hostId } = useHostScope()
  const keys = useMemo(
    () => pictures.map((picture) => pictureKey(hostId, picture)),
    [pictures, hostId],
  )
  const missing = useMarketPicturesStore((s) => keys.some((key) => s.pictures[key] === undefined))
  const found = useMarketPicturesStore(
    useShallow((s) =>
      keys.map((key, index): string | null => {
        const small = smallKeys.get(place(hostId, pictures[index]!.of.url))
        return s.pictures[key] ?? (small ? s.pictures[small] : undefined) ?? null
      }),
    ),
  )
  useEffect(() => (keys.length > 0 ? retainPictures(keys) : undefined), [keys])
  useEffect(() => {
    if (!wanted || !missing) return
    const releases = pictures.map((picture) => wantPicture(hostId, picture))
    return () => releases.forEach((release) => release())
  }, [pictures, hostId, wanted, missing])
  return found
}

/** One of them; null without one too. `image` is a version's icon, preview or screenshot. */
export function useMarketPicture(
  image: MarketIcon | null | undefined,
  wanted = true,
): string | null {
  const pictures = useMemo(
    () => (image ? [{ kind: 'image' as const, of: image }] : NO_PICTURES),
    [image],
  )
  return useMarketPictures(pictures, wanted)[0] ?? null
}

/** A face of a pack or a Bot, which may be an SVG the host cleaned. */
export function useMarketFace(
  asset: MarketAvatarPackAsset | null | undefined,
  wanted = true,
): string | null {
  const pictures = useMemo(
    () => (asset ? [{ kind: 'avatar' as const, of: asset }] : NO_PICTURES),
    [asset],
  )
  return useMarketPictures(pictures, wanted)[0] ?? null
}
