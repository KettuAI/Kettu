// Draws New session's glow on a canvas of its own. It runs only while it has something to move:
// off, still or paused it holds no timer.

import { createCssColorResolver, parseCssColor } from '@renderer/lib/css-color'
import { sharedWebglPolicy } from '@renderer/features/terminal/webgl-policy'
import {
  isPageHidden,
  isWindowBlurred,
  subscribePageVisibility,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'
import { GLOW_FRAGMENT, GLOW_VERTEX } from './glow-shader'

const COLORS = ['--start-glow-1', '--start-glow-2', '--start-glow-3', '--start-glow-4'] as const
/** The drift is slow, so half the frames of a 60 Hz display show it as well. */
const FRAME_MS = 32
/** How much is left, and how fast it still moves, with something in the composer. */
const QUIET = 0.55
const QUIET_PACE = 0.3
/** Where the drift starts, so the first frame already has its shape. */
const START_TIME = 40

export interface GlowState {
  /** One frame that never moves. */
  still: boolean
  /** Something is in the composer. */
  quiet: boolean
}

export interface Glow {
  set(state: GlowState): void
  /** Reads the colors again, after the theme changed. */
  recolor(): void
  /** Fades it out, then removes it. */
  leave(): void
  dispose(): void
}

interface Program {
  gl: WebGL2RenderingContext
  at: (name: string) => WebGLUniformLocation | null
}

function createProgram(canvas: HTMLCanvasElement): Program | null {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    powerPreference: 'low-power',
    premultipliedAlpha: true,
  })
  const program = gl?.createProgram()
  if (!gl || !program) return null
  for (const [type, source] of [
    [gl.VERTEX_SHADER, GLOW_VERTEX],
    [gl.FRAGMENT_SHADER, GLOW_FRAGMENT],
  ] as const) {
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null
  gl.useProgram(program)
  return { gl, at: (name) => gl.getUniformLocation(program, name) }
}

function readColors(host: HTMLElement): Float32Array {
  const style = getComputedStyle(host)
  const resolver = createCssColorResolver({ root: host })
  try {
    return new Float32Array(
      COLORS.flatMap((name) => {
        const resolved = resolver.resolve(style.getPropertyValue(name))
        const color = resolved ? parseCssColor(resolved) : null
        return color ? [color.r, color.g, color.b] : [0, 0, 0]
      }),
    )
  } finally {
    resolver.dispose()
  }
}

/** Moves `value` toward `to`, about two thirds of the way in `seconds`. */
function ease(value: number, to: number, elapsed: number, seconds: number): number {
  const next = value + (to - value) * (1 - Math.exp(-elapsed / seconds))
  return Math.abs(next - to) < 0.002 ? to : next
}

/**
 * Starts the glow in `host`, behind the element `findBox` finds. Null where WebGL is missing: the
 * page is plain then.
 */
export function createGlow(
  host: HTMLElement,
  findBox: () => Element | null,
  initial: GlowState,
): Glow | null {
  if (!sharedWebglPolicy.isAllowed()) return null
  // A canvas of its own: once its context is given back, the same canvas never gets another.
  const canvas = document.createElement('canvas')
  const made = createProgram(canvas)
  if (!made) return null
  const contextGeneration = sharedWebglPolicy.currentGeneration()
  const { gl, at } = made
  const uniforms = {
    size: at('uSize'),
    scale: at('uScale'),
    box: at('uBox'),
    pointer: at('uPointer'),
    colors: at('uColors'),
    time: at('uTime'),
    open: at('uOpen'),
    strength: at('uStrength'),
  }
  host.append(canvas)

  let state = initial
  let gone = false
  let leaving = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let frame = 0
  let last = 0
  let time = START_TIME
  let open = state.still ? 1 : 0
  let shown = 1
  let level = state.quiet ? QUIET : 1
  let base = 1
  const pointer = { x: 0, y: 0, here: false, presence: 0 }

  const readTokens = (): void => {
    gl.uniform3fv(uniforms.colors, readColors(host))
    base = Number.parseFloat(getComputedStyle(host).getPropertyValue('--start-glow-strength')) || 1
  }

  const draw = (): void => {
    const page = host.getBoundingClientRect()
    const box = findBox()?.getBoundingClientRect()
    if (!box || box.width === 0 || page.width === 0 || page.height === 0) return
    // The light has no fine detail, so one pixel for each CSS pixel is enough on any display.
    const width = Math.round(page.width)
    const height = Math.round(page.height)
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    gl.viewport(0, 0, width, height)
    gl.uniform2f(uniforms.size, page.width, page.height)
    gl.uniform1f(uniforms.scale, width / page.width)
    gl.uniform4f(
      uniforms.box,
      box.left - page.left + box.width / 2,
      box.top - page.top + box.height / 2,
      box.width / 2,
      box.height / 2,
    )
    gl.uniform3f(uniforms.pointer, pointer.x - page.left, pointer.y - page.top, pointer.presence)
    gl.uniform1f(uniforms.time, time)
    gl.uniform1f(uniforms.open, open)
    gl.uniform1f(uniforms.strength, base * open * shown * level)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  const paused = (): boolean => isPageHidden() || isWindowBlurred()

  const step = (now: number): void => {
    frame = 0
    const elapsed = last === 0 ? FRAME_MS / 1000 : Math.min((now - last) / 1000, 0.1)
    last = now
    const target = state.quiet ? QUIET : 1
    if (state.still) {
      open = 1
      level = target
      pointer.presence = 0
      shown = leaving ? 0 : 1
    } else {
      open = ease(open, 1, elapsed, 0.42)
      level = ease(level, target, elapsed, 0.45)
      pointer.presence = ease(pointer.presence, pointer.here ? 1 : 0, elapsed, 0.3)
      shown = ease(shown, leaving ? 0 : 1, elapsed, 0.16)
      time += elapsed * (state.quiet ? QUIET_PACE : 1)
    }
    if (leaving && shown === 0) {
      dispose()
      return
    }
    draw()
    if (!state.still && !paused()) timer = setTimeout(request, FRAME_MS - 8)
  }

  function request(): void {
    timer = null
    if (gone || frame !== 0) return
    frame = requestAnimationFrame(step)
  }

  /** Draws once, and goes on from there unless it is still or paused. */
  const wake = (): void => {
    if (timer !== null) return
    last = 0
    request()
  }

  function dispose(): void {
    if (gone) return
    gone = true
    if (timer !== null) clearTimeout(timer)
    cancelAnimationFrame(frame)
    sizes.disconnect()
    unsubscribeVisibility()
    unsubscribeBlur()
    unsubscribeWebgl()
    surface.removeEventListener('pointermove', onPointerMove)
    surface.removeEventListener('pointerleave', onPointerLeave)
    surface.removeEventListener('scroll', wake, true)
    canvas.removeEventListener('webglcontextlost', onContextLost)
    if (!gl.isContextLost()) {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
    canvas.remove()
  }

  const onContextLost = (): void => {
    sharedWebglPolicy.recordContextLoss(contextGeneration)
    dispose()
  }

  const onPointerMove = (event: PointerEvent): void => {
    pointer.x = event.clientX
    pointer.y = event.clientY
    pointer.here = true
  }
  const onPointerLeave = (): void => {
    pointer.here = false
  }
  const surface = host.parentElement ?? host
  surface.addEventListener('pointermove', onPointerMove, { passive: true })
  surface.addEventListener('pointerleave', onPointerLeave)
  surface.addEventListener('scroll', wake, { capture: true, passive: true })
  canvas.addEventListener('webglcontextlost', onContextLost)
  const sizes = new ResizeObserver(wake)
  sizes.observe(host)
  const box = findBox()
  if (box) sizes.observe(box)
  const unsubscribeVisibility = subscribePageVisibility(wake)
  const unsubscribeBlur = subscribeWindowBlurred(wake)
  const unsubscribeWebgl = sharedWebglPolicy.onDisabled(dispose)

  readTokens()
  wake()

  return {
    set(next) {
      if (next.still === state.still && next.quiet === state.quiet) return
      state = next
      wake()
    },
    recolor() {
      if (gone) return
      readTokens()
      wake()
    },
    leave() {
      if (gone) return
      // Nothing is left to fade once the page is gone, and nothing draws while it is paused.
      if (!host.isConnected || paused()) {
        dispose()
        return
      }
      leaving = true
      wake()
    },
    dispose,
  }
}
