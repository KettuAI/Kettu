/** Sizes the drawing to the whole box, whatever rules match it. */
export const FILL = {
  display: 'block',
  width: '100%',
  height: '100%',
} satisfies React.CSSProperties

/**
 * Turns a drawing inside a 24-unit svg box. The turn runs on an HTML element in a foreignObject,
 * which the compositor rotates on its own; a CSS animation on an SVG element restyles and repaints
 * the window every frame. The box keeps its own props, so it lays out and matches selectors as a
 * turning svg did.
 */
export function Turning({
  spin = 'animate-spin',
  children,
}: {
  spin?: string
  children: React.ReactNode
}) {
  return (
    <foreignObject width={24} height={24} overflow="visible" style={{ overflow: 'visible' }}>
      <span aria-hidden className={spin} style={FILL}>
        {children}
      </span>
    </foreignObject>
  )
}
