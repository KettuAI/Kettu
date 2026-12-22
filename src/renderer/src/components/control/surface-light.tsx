import {
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type Ref,
} from 'react'
import { motion } from 'motion/react'
import type { ControlPoint } from '@shared/control'
import { isWindowBlurred, subscribeWindowBlurred } from '@renderer/lib/page-visibility'
import { prefersReducedMotionDom } from './motion'
import {
  insidePerimeterMask,
  maskBoxStyle,
  outsidePerimeterMask,
  resolveCornerRadii,
  type PerimeterMask,
} from './surface-light-mask'

/** Masked soft perimeter layer whose rotating gradient stays uniform across edges and corners. */
function Veil({
  part,
  mask,
  ref,
}: {
  part: 'glow' | 'core'
  mask: PerimeterMask
  ref?: Ref<HTMLSpanElement>
}) {
  return (
    <span ref={ref} className={`ctl-light__part ctl-light__${part}`}>
      <span className="ctl-light__veil" style={maskBoxStyle(mask) as CSSProperties}>
        <span className="ctl-light__spin" />
      </span>
    </span>
  )
}

/** Crisp continuous hairline sheen following the surface's exact border radius. */
function Rim() {
  return (
    <span className="ctl-light__part ctl-light__rim">
      <span className="ctl-light__ring">
        <span className="ctl-light__spin" />
      </span>
    </span>
  )
}

/**
 * The light on what an agent is using, in this turn: soft uniform light along the edges and
 * corners in fox, amber and rose, turning slowly, that swells and flares where the agent acts. It
 * means that alone: asking the user, a takeover and the turn's end put it out, so the caller shows
 * it in an `AnimatePresence` only while the agent has the surface.
 *
 * `inside` draws it along the inner edge of the positioned box it fills, such as a page; `outside`
 * around it and behind it, for a thing Kettu shows whose content it must not cover, such as a
 * phone or an app's window. `act` changes with each action, `at` is where it landed in the box's
 * pixels, and `radius` is the box's corner radius in pixels or, `inside`, a CSS `border-radius`
 * for a box whose corners differ.
 *
 * `paused` overrides automatic window-blur pausing for standalone overlays whose own document never
 * receives keyboard focus (pass `!hostFocused` from the browser overlay, or `false` for desktop
 * computer-use overlays). When omitted, pauses automatically with `WindowFocusTracker` blur state.
 *
 * `resizing` leaves only the thin rim, standing still, while a drag resizes the surface.
 */
export function SurfaceLight({
  placement = 'inside',
  act = 0,
  at = null,
  radius = 12,
  paused,
  wide = false,
  resizing = false,
}: {
  placement?: 'inside' | 'outside'
  act?: number
  at?: ControlPoint | null
  radius?: number | string
  paused?: boolean
  /** Wider exterior halo for real desktop windows over arbitrary wallpapers. */
  wide?: boolean
  resizing?: boolean
}) {
  const glow = useRef<HTMLSpanElement>(null)
  const core = useRef<HTMLSpanElement>(null)
  // Follow OS-level window blur (covering child WebContentsViews) when caller does not override.
  const windowBlurred = useSyncExternalStore(subscribeWindowBlurred, isWindowBlurred, () => false)

  const isPaused = paused ?? windowBlurred

  // Each action swells the light for a moment, from where it rests and back.
  useEffect(() => {
    if (!act || isPaused || prefersReducedMotionDom()) return
    for (const part of [glow.current, core.current]) {
      part?.animate([{ opacity: 1, offset: 0.16 }], {
        duration: 1100,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      })
    }
  }, [act, isPaused])

  const masks = useMemo(() => {
    const radii = resolveCornerRadii(radius)
    if (placement === 'outside') {
      const glowReach = wide ? 32 : 24
      const coreReach = wide ? 10 : 8
      const flareReach = wide ? 38 : 30
      return {
        glow: outsidePerimeterMask(glowReach, radii, 2.05),
        core: outsidePerimeterMask(coreReach, radii, 1.9),
        flare: outsidePerimeterMask(flareReach, radii, 1.85),
        glowReach,
        coreReach,
        flareReach,
      }
    }
    return {
      glow: insidePerimeterMask(24, radii, 2.15),
      core: insidePerimeterMask(7, radii, 2.0),
      flare: insidePerimeterMask(28, radii, 1.9),
      glowReach: 0,
      coreReach: 0,
      flareReach: 0,
    }
  }, [placement, radius, wide])

  const style = {
    '--ctl-light-r': typeof radius === 'number' ? `${radius}px` : radius,
    '--ctl-light-x': at ? `${at.x}px` : '50%',
    '--ctl-light-y': at ? `${at.y}px` : '50%',
    ...(placement === 'outside'
      ? {
          '--ctl-light-out-glow': `${masks.glowReach}px`,
          '--ctl-light-out-core': `${masks.coreReach}px`,
          '--ctl-light-out-flare': `${masks.flareReach}px`,
        }
      : {}),
  } as CSSProperties

  return (
    <motion.span
      aria-hidden
      className="ctl-light"
      data-place={placement}
      data-paused={isPaused || undefined}
      data-resizing={resizing || undefined}
      style={style}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1, transition: { duration: 0.56, ease: [0.22, 1, 0.36, 1] } }}
      exit={{ opacity: 0, transition: { duration: 0.42, ease: 'easeIn' } }}
    >
      <Veil part="glow" mask={masks.glow} ref={glow} />
      <Veil part="core" mask={masks.core} ref={core} />
      <Rim />
      {act > 0 && (
        <span key={act} className="ctl-light__part ctl-light__flare">
          <span className="ctl-light__veil" style={maskBoxStyle(masks.flare) as CSSProperties}>
            <span className="ctl-light__flare-fill" />
          </span>
        </span>
      )}
    </motion.span>
  )
}
