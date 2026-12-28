// Theme-aware wrapper around @hugeicons/react that swaps UI icons outside Protected Surfaces.

import {
  createContext,
  forwardRef,
  useContext,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type SVGProps,
} from 'react'
import {
  HugeiconsIcon as RawHugeiconsIcon,
  type HugeiconsIconProps,
  type HugeiconsProps,
  type IconSvgElement,
} from '@hugeicons/react'
import { resolveThemeUiIcon } from '@shared/theme-icons'
import { resolveThemeIcons, type Theme, type ThemeIcons } from '@shared/themes'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface-context'
import { useThemesStore } from '@renderer/stores/themes'
import { useThemeAssetUrl } from './theme-assets'
import { themeIconNameOf } from './theme-icon-registry'

export type { HugeiconsIconProps, HugeiconsProps, IconSvgElement }

const HUGEICON_ONLY_PROPS = new Set([
  'icon',
  'altIcon',
  'showAlt',
  'strokeWidth',
  'absoluteStrokeWidth',
  'primaryColor',
  'secondaryColor',
  'disableSecondaryOpacity',
  'size',
])

interface ThemeUiIconsPack {
  readonly themeId: string
  readonly revision: number
  readonly icons: ThemeIcons
  readonly resolved: Map<string, string | null>
}

const isDarkDocument = (): boolean =>
  typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'

function hasUiIcons(icons: ThemeIcons | undefined): icons is ThemeIcons {
  if (!icons?.ui) return false
  for (const key in icons.ui) {
    if (icons.ui[key]) return true
  }
  return false
}

function sameUiIconRecord(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!
    if (a[key] !== b[key]) return false
  }
  return true
}

let cachedSafeMode = false
let cachedShownId: string | null = null
let cachedShown: Theme | null = null
let cachedRevision = -1
let cachedDark = false
let cachedPack: ThemeUiIconsPack | null = null

function getThemeUiIconsSnapshot(): ThemeUiIconsPack | null {
  const { state, shownId, shown, revision } = useThemesStore.getState()
  const safeMode = state.safeMode?.active === true
  const dark = isDarkDocument()
  if (
    safeMode === cachedSafeMode &&
    shownId === cachedShownId &&
    shown === cachedShown &&
    revision === cachedRevision &&
    dark === cachedDark
  ) {
    return cachedPack
  }
  cachedSafeMode = safeMode
  cachedShownId = shownId
  cachedShown = shown
  cachedRevision = revision
  cachedDark = dark
  if (safeMode || !shown || !shownId) {
    cachedPack = null
    return null
  }
  const icons = resolveThemeIcons(shown, dark ? 'dark' : 'light')
  if (!hasUiIcons(icons)) {
    cachedPack = null
    return null
  }
  if (
    cachedPack &&
    cachedPack.themeId === shownId &&
    cachedPack.revision === revision &&
    sameUiIconRecord(cachedPack.icons.ui, icons.ui)
  ) {
    return cachedPack
  }
  cachedPack = { themeId: shownId, revision, icons, resolved: new Map() }
  return cachedPack
}

const packListeners = new Set<() => void>()
let unsubscribeThemes: (() => void) | null = null
let darkObserver: MutationObserver | null = null

function notifyIfPackChanged(): void {
  const prev = cachedPack
  const next = getThemeUiIconsSnapshot()
  if (next === prev) return
  for (const listener of [...packListeners]) listener()
}

function subscribeThemeUiIcons(listener: () => void): () => void {
  packListeners.add(listener)
  if (unsubscribeThemes === null) {
    getThemeUiIconsSnapshot()
    unsubscribeThemes = useThemesStore.subscribe(notifyIfPackChanged)
    if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
      darkObserver = new MutationObserver(notifyIfPackChanged)
      darkObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      })
    }
  }
  return () => {
    packListeners.delete(listener)
    if (packListeners.size === 0) {
      unsubscribeThemes?.()
      unsubscribeThemes = null
      darkObserver?.disconnect()
      darkObserver = null
    }
  }
}

function useThemeUiIconsPack(): ThemeUiIconsPack | null {
  return useSyncExternalStore(
    subscribeThemeUiIcons,
    getThemeUiIconsSnapshot,
    getThemeUiIconsSnapshot,
  )
}

const UNPROVIDED_THEME_UI_ICONS = Symbol('unprovided-theme-ui-icons')
const ThemeUiIconsContext = createContext<
  ThemeUiIconsPack | null | typeof UNPROVIDED_THEME_UI_ICONS
>(UNPROVIDED_THEME_UI_ICONS)

/**
 * Publishes the active theme's resolved UI icon pack once per root so individual `<HugeiconsIcon>`
 * instances avoid creating independent Zustand and MutationObserver subscriptions.
 */
export function ThemeUiIconsProvider({ children }: { children: ReactNode }) {
  const pack = useThemeUiIconsPack()
  return <ThemeUiIconsContext value={pack}>{children}</ThemeUiIconsContext>
}

function resolveAssetInPack(pack: ThemeUiIconsPack, exportName: string): string | null {
  const cached = pack.resolved.get(exportName)
  if (cached !== undefined) return cached
  const asset = resolveThemeUiIcon(pack.icons, exportName)
  pack.resolved.set(exportName, asset)
  return asset
}

const ThemedImageHugeiconsIcon = forwardRef<
  SVGSVGElement,
  {
    iconProps: HugeiconsIconProps
    themeId: string
    asset: string
    revision: number
    exportName: string
  }
>(function ThemedImageHugeiconsIcon({ iconProps, themeId, asset, revision, exportName }, ref) {
  const url = useThemeAssetUrl(themeId, asset, revision)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  if (!url || failedUrl === url) {
    return <RawHugeiconsIcon ref={ref} {...iconProps} />
  }

  const size = iconProps.size ?? 24
  const svgProps: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(iconProps)) {
    if (!HUGEICON_ONLY_PROPS.has(key)) svgProps[key] = value
  }

  return (
    <svg
      ref={ref}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      data-kettu-theme-icon={exportName}
      {...(svgProps as SVGProps<SVGSVGElement>)}
    >
      <image
        href={url}
        width="24"
        height="24"
        preserveAspectRatio="xMidYMid meet"
        onError={() => setFailedUrl(url)}
      />
    </svg>
  )
})

const ResolvedThemedHugeiconsIcon = forwardRef<
  SVGSVGElement,
  { iconProps: HugeiconsIconProps; pack: ThemeUiIconsPack }
>(function ResolvedThemedHugeiconsIcon({ iconProps, pack }, ref) {
  const protectedContainer = useProtectedContainer()
  if (protectedContainer !== null) {
    return <RawHugeiconsIcon ref={ref} {...iconProps} />
  }
  const activeIcon = iconProps.showAlt && iconProps.altIcon ? iconProps.altIcon : iconProps.icon
  const exportName = themeIconNameOf(activeIcon)
  const asset = exportName ? resolveAssetInPack(pack, exportName) : null
  if (!asset || !exportName) {
    return <RawHugeiconsIcon ref={ref} {...iconProps} />
  }
  return (
    <ThemedImageHugeiconsIcon
      ref={ref}
      iconProps={iconProps}
      themeId={pack.themeId}
      asset={asset}
      revision={pack.revision}
      exportName={exportName}
    />
  )
})

const StandaloneThemedHugeiconsIcon = forwardRef<SVGSVGElement, HugeiconsIconProps>(
  function StandaloneThemedHugeiconsIcon(props, ref) {
    const pack = useThemeUiIconsPack()
    if (pack === null) {
      return <RawHugeiconsIcon ref={ref} {...props} />
    }
    return <ResolvedThemedHugeiconsIcon ref={ref} iconProps={props} pack={pack} />
  },
)

export const HugeiconsIcon = forwardRef<SVGSVGElement, HugeiconsIconProps>(
  function ThemedHugeiconsIcon(props, ref) {
    const pack = useContext(ThemeUiIconsContext)
    if (pack === UNPROVIDED_THEME_UI_ICONS) {
      return <StandaloneThemedHugeiconsIcon ref={ref} {...props} />
    }
    if (pack === null) {
      return <RawHugeiconsIcon ref={ref} {...props} />
    }
    return <ResolvedThemedHugeiconsIcon ref={ref} iconProps={props} pack={pack} />
  },
)

export default HugeiconsIcon
