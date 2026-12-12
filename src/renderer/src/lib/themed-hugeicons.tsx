// Theme-aware wrapper around @hugeicons/react that swaps UI icons outside Protected Surfaces.

import { forwardRef, useState, type SVGProps } from 'react'
import {
  HugeiconsIcon as RawHugeiconsIcon,
  type HugeiconsIconProps,
  type HugeiconsProps,
  type IconSvgElement,
} from '@hugeicons/react'
import { resolveThemeUiIcon } from '@shared/theme-icons'
import { resolveThemeIcons } from '@shared/themes'
import { useProtectedContainer } from '@renderer/components/ui/protected-surface-context'
import { useDark } from '@renderer/hooks/use-dark'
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

export const HugeiconsIcon = forwardRef<SVGSVGElement, HugeiconsIconProps>(
  function ThemedHugeiconsIcon(props, ref) {
    const protectedContainer = useProtectedContainer()
    const dark = useDark()
    const safeMode = useThemesStore((s) => s.state.safeMode?.active === true)
    const chosenId = useThemesStore((s) => s.shownId)
    const shown = useThemesStore((s) => s.shown)
    const revision = useThemesStore((s) => s.revision)

    const activeIcon = props.showAlt && props.altIcon ? props.altIcon : props.icon
    const exportName =
      protectedContainer !== null || safeMode || !shown || !chosenId
        ? null
        : themeIconNameOf(activeIcon)
    const icons = exportName ? resolveThemeIcons(shown, dark ? 'dark' : 'light') : undefined
    const asset = exportName ? resolveThemeUiIcon(icons, exportName) : null
    const url = useThemeAssetUrl(asset ? chosenId : null, asset, revision)
    const [failedUrl, setFailedUrl] = useState<string | null>(null)

    if (!url || failedUrl === url) {
      return <RawHugeiconsIcon ref={ref} {...props} />
    }

    const size = props.size ?? 24
    const svgProps: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(props)) {
      if (!HUGEICON_ONLY_PROPS.has(key)) svgProps[key] = value
    }

    return (
      <svg
        ref={ref}
        viewBox="0 0 24 24"
        width={size}
        height={size}
        data-kettu-theme-icon={exportName ?? undefined}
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
  },
)

export default HugeiconsIcon
