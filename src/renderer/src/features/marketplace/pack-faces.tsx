// The faces of a Bot avatar pack, from the pack that is here or from its listing's samples.

import { useEffect, useMemo, type CSSProperties } from 'react'
import type {
  AvatarPackAvatar,
  AvatarPackState,
  InstalledAvatarPack,
  MarketAvatarPackSample,
} from '@shared/avatar-packs'
import { collectAvatarRigAssets } from '@shared/avatar-rig'
import type { BotAvatarPalette } from '@shared/bots'
import type { CommunityItem } from '@shared/market-community'
import { BotFigureMark } from '@renderer/features/bots/bot-figure'
import { BotRig } from '@renderer/features/bots/bot-rig'
import {
  avatarPackHostKey,
  retainAvatarPackAssets,
  retainAvatarPackPreviewAssets,
  useAvatarPacksStore,
} from '@renderer/stores/avatar-packs'
import { useHostScope } from '@renderer/stores/host-scope'
import { FacesPicture } from './market-pictures'
import './avatar-packs.css'

const TINTED_STYLE: Record<BotAvatarPalette, CSSProperties> = {
  fox: {
    backgroundColor: 'var(--bot-avatar-fox-bg)',
    color: 'var(--bot-avatar-fox-fg)',
    '--c': 'var(--bot-avatar-fox-paper)',
  } as CSSProperties,
  slate: {
    backgroundColor: 'var(--bot-avatar-slate-bg)',
    color: 'var(--bot-avatar-slate-fg)',
    '--c': 'var(--bot-avatar-slate-paper)',
  } as CSSProperties,
  sage: {
    backgroundColor: 'var(--bot-avatar-sage-bg)',
    color: 'var(--bot-avatar-sage-fg)',
    '--c': 'var(--bot-avatar-sage-paper)',
  } as CSSProperties,
  indigo: {
    backgroundColor: 'var(--bot-avatar-indigo-bg)',
    color: 'var(--bot-avatar-indigo-fg)',
    '--c': 'var(--bot-avatar-indigo-paper)',
  } as CSSProperties,
  amber: {
    backgroundColor: 'var(--bot-avatar-amber-bg)',
    color: 'var(--bot-avatar-amber-fg)',
    '--c': 'var(--bot-avatar-amber-paper)',
  } as CSSProperties,
  rose: {
    backgroundColor: 'var(--bot-avatar-rose-bg)',
    color: 'var(--bot-avatar-rose-fg)',
    '--c': 'var(--bot-avatar-rose-paper)',
  } as CSSProperties,
  cyan: {
    backgroundColor: 'var(--bot-avatar-cyan-bg)',
    color: 'var(--bot-avatar-cyan-fg)',
    '--c': 'var(--bot-avatar-cyan-paper)',
  } as CSSProperties,
  plum: {
    backgroundColor: 'var(--bot-avatar-plum-bg)',
    color: 'var(--bot-avatar-plum-fg)',
    '--c': 'var(--bot-avatar-plum-paper)',
  } as CSSProperties,
}

export function PackAvatarThumb({
  pack,
  avatar,
  state,
  size = 46,
  hostId = null,
  showMark = true,
  bare = false,
}: {
  pack: InstalledAvatarPack
  avatar: AvatarPackAvatar
  state: AvatarPackState
  size?: number
  hostId?: string | null
  showMark?: boolean
  /** The face alone, for a picture that already has a ground of its own. */
  bare?: boolean
}) {
  const hKey = avatarPackHostKey(hostId)
  const targetRel = avatar.states[state] ?? avatar.states.idle
  const cacheKey = `${hKey}:${pack.id}:${targetRel}`
  const rigAssetPaths = useMemo(
    () => (avatar.rig ? collectAvatarRigAssets(avatar.rig) : []),
    [avatar.rig],
  )
  const allAssets = useAvatarPacksStore((s) => s.assets)
  const cached = allAssets[cacheKey]
  const ensureAsset = useAvatarPacksStore((s) => s.ensureAsset)

  useEffect(() => {
    const keys = rigAssetPaths.map((rel) => `${hKey}:${pack.id}:${rel}`)
    if (state !== 'idle' || !pack.previews?.[avatar.id]) keys.push(cacheKey)
    if (keys.length === 0) return
    return retainAvatarPackAssets(keys)
  }, [cacheKey, state, pack.id, pack.previews, avatar.id, rigAssetPaths, hKey])

  useEffect(() => {
    if (state !== 'idle' || !pack.previews?.[avatar.id]) {
      if (!cached) void ensureAsset(pack.id, targetRel, hostId)
    }
    for (const rel of rigAssetPaths) {
      if (!allAssets[`${hKey}:${pack.id}:${rel}`]) {
        void ensureAsset(pack.id, rel, hostId)
      }
    }
  }, [
    state,
    pack.id,
    pack.previews,
    avatar.id,
    targetRel,
    cached,
    rigAssetPaths,
    allAssets,
    hKey,
    ensureAsset,
    hostId,
  ])

  const rigAssets = useMemo(() => {
    if (rigAssetPaths.length === 0) return undefined
    const map: Record<string, string> = {}
    for (const rel of rigAssetPaths) {
      const url = allAssets[`${hKey}:${pack.id}:${rel}`]
      if (url) map[rel] = url
    }
    return map
  }, [rigAssetPaths, allAssets, hKey, pack.id])
  const rigReady = Boolean(avatar.rig) && rigAssetPaths.every((rel) => Boolean(rigAssets?.[rel]))

  const src = (state === 'idle' ? pack.previews?.[avatar.id] : cached) ?? pack.previews?.[avatar.id]
  const style: CSSProperties = {
    ...(avatar.mode === 'tinted'
      ? TINTED_STYLE[avatar.defaultPalette ?? 'indigo']
      : TINTED_STYLE.slate),
    ...(bare && { backgroundColor: 'transparent' }),
    ['--ap-sz' as string]: `${size}px`,
  }
  const animate = size >= 32

  return (
    <span
      className="mx-ap-tile"
      data-mode={avatar.mode}
      style={style}
      data-paused={state === 'paused' ? 'true' : undefined}
    >
      {rigReady && avatar.rig ? (
        <BotRig rig={avatar.rig} state={state} animate={animate} assets={rigAssets} />
      ) : src ? (
        <span className="kba-pack-live" data-state={state} data-live={animate ? '' : undefined}>
          <img src={src} alt={avatar.name} draggable={false} className="kba-pack-live__img" />
        </span>
      ) : null}
      {showMark && size >= 28 && state !== 'idle' && (
        <span className="kbf" data-state={state} data-marks="">
          <BotFigureMark state={state} />
        </span>
      )}
    </span>
  )
}

export function CommunitySampleThumb({
  sample,
  previews,
  state,
  size = 46,
  hostId = null,
  showMark = true,
  bare = false,
}: {
  sample: MarketAvatarPackSample
  previews: Partial<Record<AvatarPackState, string>> | undefined
  state: AvatarPackState
  size?: number
  hostId?: string | null
  showMark?: boolean
  /** The face alone, for a picture that already has a ground of its own. */
  bare?: boolean
}) {
  const hKey = avatarPackHostKey(hostId)
  const targetAsset = sample.states[state] ?? sample.states.idle
  const cacheKey = targetAsset ? `${hKey}:${targetAsset.sha256.toLowerCase()}` : null
  const cached = useAvatarPacksStore((s) => (cacheKey ? s.previewAssets[cacheKey] : undefined))
  const ensurePreviewAsset = useAvatarPacksStore((s) => s.ensurePreviewAsset)

  const preloaded =
    previews?.[state] ?? (targetAsset === sample.states.idle ? previews?.idle : undefined)

  useEffect(() => {
    if (!cacheKey || preloaded) return
    return retainAvatarPackPreviewAssets([cacheKey])
  }, [cacheKey, preloaded])

  useEffect(() => {
    if (!targetAsset || preloaded || cached) return
    void ensurePreviewAsset(targetAsset, hostId)
  }, [targetAsset, preloaded, cached, ensurePreviewAsset, hostId])

  const src = preloaded ?? cached ?? previews?.idle
  const style: CSSProperties = {
    ...(sample.mode === 'tinted' ? TINTED_STYLE[sample.palette ?? 'indigo'] : TINTED_STYLE.slate),
    ...(bare && { backgroundColor: 'transparent' }),
    ['--ap-sz' as string]: `${size}px`,
  }

  return (
    <span
      className="mx-ap-tile"
      data-mode={sample.mode}
      style={style}
      data-paused={state === 'paused' ? 'true' : undefined}
    >
      {src ? (
        <span className="kba-pack-live" data-state={state} data-live={size >= 32 ? '' : undefined}>
          <img src={src} alt={sample.name} draggable={false} className="kba-pack-live__img" />
        </span>
      ) : (
        <span className="text-caption font-semibold uppercase">{sample.name.slice(0, 2)}</span>
      )}
      {showMark && size >= 28 && state !== 'idle' && (
        <span className="kbf" data-state={state} data-marks="">
          <BotFigureMark state={state} />
        </span>
      )}
    </span>
  )
}

/** A listed pack's picture: its first faces, side by side. */
export function PackPicture({
  item,
  pack,
  count = 5,
  size = 40,
}: {
  item: Pick<CommunityItem, 'id' | 'avatarPack' | 'avatarPackPreviews'>
  pack?: InstalledAvatarPack
  count?: number
  size?: number
}) {
  const { hostId } = useHostScope()
  return (
    <FacesPicture packKey={item.id}>
      {pack
        ? pack.avatars
            .slice(0, count)
            .map((avatar) => (
              <PackAvatarThumb
                key={avatar.id}
                pack={pack}
                avatar={avatar}
                state="idle"
                bare
                size={size}
                hostId={hostId}
              />
            ))
        : (item.avatarPack?.sample ?? [])
            .slice(0, count)
            .map((sample) => (
              <CommunitySampleThumb
                key={sample.id}
                sample={sample}
                previews={item.avatarPackPreviews?.[sample.id]}
                state="idle"
                bare
                size={size}
                hostId={hostId}
              />
            ))}
    </FacesPicture>
  )
}
