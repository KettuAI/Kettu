// Renders per-region theme backgrounds (image, animated image, muted looping video, blur, overlay).

import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { readThemeMix, resolveMixOwner } from '@shared/theme-mix'
import { isThemeAnimatedImageAsset, isThemeVideoAsset } from '@shared/theme-protocol'
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import {
  resolveThemeBackgrounds,
  type ThemeBackground,
  type ThemeBackgroundRegion,
} from '@shared/themes'
import { ThemeVideo } from '@renderer/components/theme-video'
import { useDark } from '@renderer/hooks/use-dark'
import { useLowPowerOrBattery } from '@renderer/lib/power-state'
import { useThemeAssetUrl } from '@renderer/lib/theme-assets'
import { usePrefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'

function subscribeReducedTransparency(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const query = window.matchMedia('(prefers-reduced-transparency: reduce)')
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}

function getReducedTransparency(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-transparency: reduce)').matches
}

function useReducedTransparency(): boolean {
  return useSyncExternalStore(subscribeReducedTransparency, getReducedTransparency, () => false)
}

function objectFitOf(fit: ThemeBackground['fit']): CSSProperties['objectFit'] {
  if (fit === 'contain') return 'contain'
  if (fit === 'fill') return 'fill'
  return 'cover'
}

function FrozenAnimatedImage({
  url,
  fit,
  position,
  style,
  blurred,
}: {
  url: string
  fit: ThemeBackground['fit']
  position: string
  style: CSSProperties
  blurred: boolean
}) {
  const [stillUrl, setStillUrl] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      if (cancelled || img.naturalWidth === 0 || img.naturalHeight === 0) return
      try {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        ctx.drawImage(img, 0, 0)
        setStillUrl(canvas.toDataURL('image/png'))
      } catch {
        setStillUrl(null)
      }
    }
    img.src = url
    return () => {
      cancelled = true
    }
  }, [url])

  const displayUrl = stillUrl ?? url
  if (fit === 'tile') {
    return (
      <div
        className="kettu-theme-bg__media"
        data-blur={blurred ? 'true' : undefined}
        style={{
          ...style,
          backgroundImage: `url("${displayUrl}")`,
          backgroundRepeat: 'repeat',
          backgroundPosition: position,
        }}
      />
    )
  }

  return (
    <img
      src={displayUrl}
      alt=""
      aria-hidden
      draggable={false}
      className="kettu-theme-bg__media"
      data-blur={blurred ? 'true' : undefined}
      style={{
        ...style,
        objectFit: objectFitOf(fit),
        objectPosition: position,
      }}
    />
  )
}

export function ThemeRegionBackground({ region }: { region: ThemeBackgroundRegion }) {
  const dark = useDark()
  const mode = dark ? 'dark' : 'light'
  const state = useThemesStore((s) => s.state)
  const revision = useThemesStore((s) => s.revision)
  const appearance = useSettingsStore((s) => s.settings.appearance)
  const reducedMotion = usePrefersReducedMotion()
  const reducedTransparency = useReducedTransparency()
  const lowPower = useLowPowerOrBattery()

  const safeMode = state.safeMode?.active === true
  const installedIds = state.installed.map((entry) => entry.id)
  const mix = readThemeMix(appearance)
  const owner = safeMode ? null : resolveMixOwner(state.chosen, mix.backgrounds, installedIds)
  const targetTheme = owner
    ? resolveEffectiveTheme(state, owner.id, { includeTweaks: owner.useTweaks })
    : null

  const spec = targetTheme ? resolveThemeBackgrounds(targetTheme, mode)?.[region] : undefined
  const url = useThemeAssetUrl(spec && owner ? owner.id : null, spec?.src, revision)

  if (!spec || !url || !owner) return null

  const fit = spec.fit ?? 'cover'
  const position = spec.position ?? 'center'
  const opacity = spec.opacity ?? 1
  const blurPx = reducedTransparency ? 0 : (spec.blur ?? 0)
  const blurred = blurPx > 0
  const mediaStyle: CSSProperties = {
    opacity,
    ...(blurred ? { filter: `blur(${blurPx}px)` } : {}),
  }

  const isVideo = isThemeVideoAsset(spec.src)
  const isAnimated = !isVideo && isThemeAnimatedImageAsset(spec.src)
  const overlayOpacity = spec.overlay ? (spec.overlayOpacity ?? 0.5) : 0

  return (
    <div className="kettu-theme-bg" data-theme-bg-region={region} aria-hidden="true">
      {isVideo ? (
        <ThemeVideo
          asset={`${owner.id}:${spec.src}`}
          url={url}
          still={lowPower || reducedMotion}
          className="kettu-theme-bg__media"
          blurred={blurred}
          style={{ ...mediaStyle, objectFit: objectFitOf(fit), objectPosition: position }}
        />
      ) : isAnimated && reducedMotion ? (
        <FrozenAnimatedImage
          url={url}
          fit={fit}
          position={position}
          style={mediaStyle}
          blurred={blurred}
        />
      ) : fit === 'tile' ? (
        <div
          className="kettu-theme-bg__media"
          data-blur={blurred ? 'true' : undefined}
          style={{
            ...mediaStyle,
            backgroundImage: `url("${url}")`,
            backgroundRepeat: 'repeat',
            backgroundPosition: position,
          }}
        />
      ) : (
        <img
          src={url}
          alt=""
          aria-hidden
          draggable={false}
          className="kettu-theme-bg__media"
          data-blur={blurred ? 'true' : undefined}
          style={{
            ...mediaStyle,
            objectFit: objectFitOf(fit),
            objectPosition: position,
          }}
        />
      )}
      {spec.overlay && overlayOpacity > 0 && (
        <div
          className="kettu-theme-bg__overlay"
          style={{
            backgroundColor: spec.overlay,
            opacity: overlayOpacity,
          }}
        />
      )}
    </div>
  )
}
