// Draws New session's glow on a canvas of its own. It runs only while it has something to move:
// off or paused it holds no timer, and still only for as long as the composer moves.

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
/** While something moves, half the frames of a 60 Hz display show it as well. */
const FRAME_MS = 32
/** The drift alone is so slow that two frames this far apart look the same. */
const REST_MS = 100
/** A frame is asked for a little early, to come with the display's frame nearest to its time. */
const EARLY_MS = 8
/** How much is left, and how fast it still moves, with something in the composer. */
const QUIET = 0.55
const QUIET_PACE = 0.3
/** Where the drift starts, so the first frame already has its shape. */
const START_TIME = 40

export interface GlowState {
  /** It does not move by itself. */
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
  /** Without hardware acceleration the processor draws, and a moving light keeps it busy. */
  software: boolean
}

function createProgram(canvas: HTMLCanvasElement): Program | null {
  const wanted: WebGLContextAttributes = {
    alpha: true,
    antialias: false,
    depth: false,
    powerPreference: 'low-power',
    premultipliedAlpha: true,
  }
  const fast = canvas.getContext('webgl2', { ...wanted, failIfMajorPerformanceCaveat: true })
  const gl = fast ?? canvas.getContext('webgl2', wanted)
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
  return { gl, at: (name) => gl.getUniformLocation(program, name), software: !fast }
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

function sameRect(a: DOMRect | null, b: DOMRect | null): boolean {
  if (!a || !b) return a === b
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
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
  const { gl, at, software } = made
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
  const isStill = (): boolean => state.still || software
  let gone = false
  let leaving = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let frame = 0
  let last = 0
  /** Nothing but the drift moves, so the next frame is REST_MS away. */
  let resting = false
  let time = START_TIME
  let open = isStill() ? 1 : 0
  let shown = 1
  let level = state.quiet ? QUIET : 1
  let base = 1
  const pointer = { x: 0, y: 0, here: false, moved: false, presence: 0 }

  // Where the page and the composer were last seen. It holds for REST_MS at most, since something
  // may move them without a resize or a scroll, and not at all while they move.
  let composer: Element | null = null
  let page: DOMRect | null = null
  let box: DOMRect | null = null
  let seen = 0
  /** When they last moved, or something said that they may. */
  let shifted = 0

  const readTokens = (): void => {
    gl.uniform3fv(uniforms.colors, readColors(host))
    base = Number.parseFloat(getComputedStyle(host).getPropertyValue('--start-glow-strength')) || 1
  }

  const look = (now: number): void => {
    const found = findBox()
    if (found !== composer) {
      composer = found
      sizes.disconnect()
      sizes.observe(host)
      // What moves the composer resizes the room above it or something around it.
      if (found?.previousElementSibling) sizes.observe(found.previousElementSibling)
      for (let part = found; part && part !== surface; part = part.parentElement) {
        sizes.observe(part)
      }
    }
    const nextPage = host.getBoundingClientRect()
    const nextBox = found?.getBoundingClientRect() ?? null
    if (!sameRect(page, nextPage) || !sameRect(box, nextBox)) shifted = now
    page = nextPage
    box = nextBox
    seen = now
  }

  const draw = (): void => {
    if (!page || !box || box.width === 0 || page.width === 0 || page.height === 0) return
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
    const passed = last === 0 ? FRAME_MS : now - last
    last = now
    // What starts to move after a rest starts with this frame.
    const elapsed = Math.min(passed, resting ? FRAME_MS : 100) / 1000
    const target = state.quiet ? QUIET : 1
    if (isStill()) {
      open = 1
      level = target
      pointer.presence = 0
      shown = leaving ? 0 : 1
    } else {
      open = ease(open, 1, elapsed, 0.42)
      level = ease(level, target, elapsed, 0.45)
      pointer.presence = ease(pointer.presence, pointer.here ? 1 : 0, elapsed, 0.3)
      shown = ease(shown, leaving ? 0 : 1, elapsed, 0.16)
      time += (Math.min(passed, 2 * REST_MS) / 1000) * (state.quiet ? QUIET_PACE : 1)
    }
    if (leaving && shown === 0) {
      dispose()
      return
    }
    if (now - shifted < REST_MS || now - seen > REST_MS / 2) look(now)
    draw()
    const shifting = now - shifted < REST_MS
    resting =
      !shifting &&
      !pointer.moved &&
      pointer.presence === (pointer.here ? 1 : 0) &&
      open === 1 &&
      level === target &&
      shown === 1
    pointer.moved = false
    if (paused() || (isStill() && !shifting)) return
    timer = setTimeout(request, (resting ? REST_MS : FRAME_MS) - EARLY_MS)
  }

  function request(): void {
    timer = null
    if (gone || frame !== 0) return
    frame = requestAnimationFrame(step)
  }

  /** Draws as soon as the pace allows, and goes on from there unless it is still or paused. */
  const hurry = (): void => {
    if (gone || frame !== 0) return
    if (timer === null) last = 0
    else {
      if (!resting) return
      clearTimeout(timer)
      const wait = last + FRAME_MS - EARLY_MS - performance.now()
      if (wait > 0) {
        timer = setTimeout(request, wait)
        return
      }
    }
    request()
  }
  const wake = (): void => {
    shifted = performance.now()
    hurry()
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

  const follow = (): void => {
    pointer.moved = true
    if (!isStill() && !paused()) hurry()
  }
  const onPointerMove = (event: PointerEvent): void => {
    if (pointer.here && pointer.x === event.clientX && pointer.y === event.clientY) return
    pointer.x = event.clientX
    pointer.y = event.clientY
    pointer.here = true
    follow()
  }
  const onPointerLeave = (): void => {
    pointer.here = false
    follow()
  }
  const surface = host.parentElement ?? host
  surface.addEventListener('pointermove', onPointerMove, { passive: true })
  surface.addEventListener('pointerleave', onPointerLeave)
  surface.addEventListener('scroll', wake, { capture: true, passive: true })
  canvas.addEventListener('webglcontextlost', onContextLost)
  const sizes = new ResizeObserver(wake)
  sizes.observe(host)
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
