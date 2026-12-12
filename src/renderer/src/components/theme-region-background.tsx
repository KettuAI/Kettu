// Renders per-region theme backgrounds (image, animated image, muted looping video, blur, overlay).

import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { readThemeMix, resolveMixThemeId } from '@shared/theme-mix'
import { isThemeAnimatedImageAsset, isThemeVideoAsset } from '@shared/theme-protocol'
import {
  BUILTIN_THEME_ID,
  resolveThemeBackgrounds,
  type ThemeBackground,
  type ThemeBackgroundRegion,
} from '@shared/themes'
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

function subscribeDocumentHidden(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => {}
  document.addEventListener('visibilitychange', listener)
  return () => document.removeEventListener('visibilitychange', listener)
}

function getDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden
}

function useDocumentHidden(): boolean {
  return useSyncExternalStore(subscribeDocumentHidden, getDocumentHidden, () => false)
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

function VideoBackground({
  url,
  fit,
  position,
  style,
  blurred,
  shouldPause,
}: {
  url: string
  fit: ThemeBackground['fit']
  position: string
  style: CSSProperties
  blurred: boolean
  shouldPause: boolean
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    if (shouldPause) {
      video.pause()
      if (video.readyState >= 2) {
        try {
          video.currentTime = 0
        } catch {
          // Ignore seek failures before metadata arrives.
        }
      }
      return
    }
    void video.play().catch(() => {})
  }, [shouldPause, url])

  return (
    <video
      ref={videoRef}
      src={url}
      muted
      loop
      playsInline
      autoPlay={!shouldPause}
      preload="auto"
      disablePictureInPicture
      disableRemotePlayback
      aria-hidden
      onLoadedData={(event) => {
        if (!shouldPause) return
        const video = event.currentTarget
        video.pause()
        try {
          video.currentTime = 0
        } catch {
          // Ignore seek errors on streams without duration metadata.
        }
      }}
      className="kettu-theme-bg__media"
      data-blur={blurred ? 'true' : undefined}
      data-paused={shouldPause ? 'true' : undefined}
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
  const hidden = useDocumentHidden()

  const safeMode = state.safeMode?.active === true
  const installedIds = state.installed.map((entry) => entry.id)
  const mix = readThemeMix(appearance)
  const targetThemeId = safeMode
    ? BUILTIN_THEME_ID
    : resolveMixThemeId(state.chosen, mix.backgrounds, installedIds)
  const targetTheme =
    targetThemeId === BUILTIN_THEME_ID
      ? null
      : (state.installed.find((entry) => entry.id === targetThemeId)?.theme ?? null)

  const spec = targetTheme ? resolveThemeBackgrounds(targetTheme, mode)?.[region] : undefined
  const url = useThemeAssetUrl(spec ? targetThemeId : null, spec?.src, revision)

  if (!spec || !url) return null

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
  const shouldPauseVideo = lowPower || reducedMotion || hidden
  const overlayOpacity = spec.overlay ? (spec.overlayOpacity ?? 0.5) : 0

  return (
    <div className="kettu-theme-bg" data-theme-bg-region={region} aria-hidden="true">
      {isVideo ? (
        <VideoBackground
          url={url}
          fit={fit}
          position={position}
          style={mediaStyle}
          blurred={blurred}
          shouldPause={shouldPauseVideo}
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
