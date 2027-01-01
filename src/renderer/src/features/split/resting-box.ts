import { PROTECTED_SUPPRESSED_ATTR } from '@renderer/lib/protected-surface-core'

/** Beside the window, where the drag regions of its title row lie over nothing. */
const ASIDE = 'absolute inset-y-0 left-[-200vw] w-full'

/** The props of a box: its class, and attributes that say it is out of reach. */
interface BoxProps {
  className: string
  [data: `data-${string}`]: string
}

/**
 * The box around a view that waits behind what shows. The browser skips all in it, and keeps its
 * styles and layout. It is out of reach without `inert`, `visibility` or `pointer-events`: for
 * those the browser would restyle every element of the view, each way.
 */
export function restingBox(resting: boolean): BoxProps {
  return asideBox(resting, '[content-visibility:hidden]')
}

/**
 * The box around what holds such views, as the split does. It is only moved aside: of two boxes
 * the browser skips, one in the other, it can miss that both show again. What can take the focus
 * in it says so itself.
 */
export function asideBox(resting: boolean, className = ''): BoxProps {
  if (!resting) return { className: 'h-full min-h-0' }
  return {
    className: className ? `${ASIDE} ${className}` : ASIDE,
    'data-at-rest': '',
    [PROTECTED_SUPPRESSED_ATTR]: '',
  }
}
