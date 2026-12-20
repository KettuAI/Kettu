import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'

/**
 * A Hugeicons glyph at App Shell's stroke, for Kettu's own controls and menus; `className` sizes and
 * colors it where a menu or button sets them on its icons.
 */
export function Glyph({
  icon,
  size = 16,
  strokeWidth = 1.9,
  className,
  'data-icon': slot,
}: {
  icon: IconSvgElement
  size?: number
  strokeWidth?: number
  className?: string
  /** Where a button places it, as its `data-icon` styles say. */
  'data-icon'?: 'inline-start' | 'inline-end'
}) {
  return (
    <HugeiconsIcon
      icon={icon}
      size={size}
      strokeWidth={strokeWidth}
      color="currentColor"
      aria-hidden
      className={className}
      data-icon={slot}
    />
  )
}

/** A menu item's glyph at the menus' icon size, in their icon color. */
export function MenuGlyph({ icon }: { icon: IconSvgElement }) {
  return <Glyph icon={icon} size={15} className="text-icon" />
}
