import { SystemLogo, type SystemLogoName } from '@renderer/components/system-logo'
import { systemLogoOf } from '@renderer/features/settings/remote-text'
import { cn } from '@renderer/lib/utils'

// Single-path stacked computers glyph so translucent sidebar ink never darkens at crossings.
const PAIR_PATH =
  'M12.9 7H7.1C4.7 7 3.5 7 2.75 7.75C2 8.5 2 9.7 2 12.1V12.4C2 14.8 2 16 2.75 16.75C3.5 17.5 4.7 17.5 7.1 17.5H12.9C15.3 17.5 16.5 17.5 17.25 16.75C18 16 18 14.8 18 12.4V12.1C18 9.7 18 8.5 17.25 7.75C16.5 7 15.3 7 12.9 7ZM10 17.5V21M6.8 21H13.2M6.07 7C6.16 5.3 6.4 4.4 7.05 3.75C7.8 3 9 3 11.4 3H16.6C19 3 20.2 3 21.1 3.75C22 4.5 22 5.7 22 8.1V8.9C22 11.1 22 12.2 21.25 12.9C20.6 13.5 19.7 13.6 18 13.65'

function buttonSizeFor(logo: SystemLogoName, placement: 'activity-bar' | 'footer'): number {
  const base = logo === 'windows' ? 18 : 21
  return placement === 'footer' ? base * 0.8 : base
}

/** Two stacked computers drawn as one continuous stroke, used for all computers and single-host mode. */
export function ComputersIcon({
  size = 20,
  strokeWidth = 1.65,
  className,
}: {
  size?: number
  strokeWidth?: number
  className?: string
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={cn('shrink-0', className)}
    >
      <path
        d={PAIR_PATH}
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** Solid OS brand logo with masked Linux thickening, sized optically when placed on a sidebar button. */
export function ComputerOsLogo({
  platform,
  size = 18,
  buttonPlacement,
  fallbackStroke = 1.65,
  className,
}: {
  platform: string
  size?: number
  buttonPlacement?: 'activity-bar' | 'footer'
  fallbackStroke?: number
  className?: string
}) {
  const logo = systemLogoOf(platform)
  if (!logo) {
    return <ComputersIcon size={size} strokeWidth={fallbackStroke} className={className} />
  }
  const resolvedSize = buttonPlacement ? buttonSizeFor(logo, buttonPlacement) : size
  return <SystemLogo name={logo} size={resolvedSize} thickLinux className={className} />
}
