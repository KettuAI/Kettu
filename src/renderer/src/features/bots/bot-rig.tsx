// Zero-re-render, GPU-friendly declarative `<BotRig>` renderer for Bot avatar packs.
// Drives 60fps continuous bone, eye, mouth, visor, wave, and prop motion via a single shared
// requestAnimationFrame clock updating SVG element refs directly (zero React re-renders per tick).

import {
  memo,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import type {
  AvatarRig,
  AvatarRigAccent,
  AvatarRigFace,
  AvatarRigLoop,
  AvatarRigPart,
  AvatarRigPose,
  AvatarRigShape,
  AvatarRigState,
} from '@shared/avatar-rig'
import { AVATAR_RIG_STATES } from '@shared/avatar-rig'
import { useRestTurns } from './rest-turns'
import { isRigMotionPaused, subscribeRigClock } from './rig-clock'

const STATE_INDEX: Record<AvatarRigState, number> = {
  idle: 0,
  working: 1,
  needs: 2,
  paused: 3,
  done: 4,
}

const PAPER_COLOR_VAR: Record<string, string> = {
  'paper:l': 'var(--l)',
  'paper:ml': 'var(--ml)',
  'paper:m': 'var(--m)',
  'paper:md': 'var(--md)',
  'paper:d': 'var(--d)',
  'paper:dd': 'var(--dd)',
  'paper:w': 'var(--bot-figure-paper)',
  'paper:w2': 'var(--bot-figure-paper-2)',
  'paper:ink': 'var(--bot-figure-ink)',
  'paper:beak': 'var(--bot-figure-beak)',
  'paper:spout': 'var(--bot-figure-spout)',
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t
const r2 = (n: number): number => Math.round(n * 100) / 100

function smooth5(x: number): number {
  const t = clamp(x, 0, 1)
  return t * t * t * (t * (t * 6 - 15) + 10)
}

function springPop(age: number, dur = 0.52): number {
  const t = clamp(age / dur, 0, 1)
  if (t <= 0) return 0
  if (t >= 1) return 1
  return (
    1 - Math.exp(-6.2 * t) * (Math.cos(9.8 * t) + 0.25 * Math.sin(9.8 * t)) * (1 - t * t * 0.12)
  )
}

function mix5(
  w: readonly number[],
  vals: readonly [number, number, number, number, number],
): number {
  return w[0]! * vals[0] + w[1]! * vals[1] + w[2]! * vals[2] + w[3]! * vals[3] + w[4]! * vals[4]
}

function mixColor(a: string, b: string, f: number): string {
  const t = clamp(f, 0, 1)
  if (t <= 0.005) return a
  if (t >= 0.995) return b
  const pctB = Math.round(t * 100)
  return `color-mix(in srgb, ${b} ${pctB}%, ${a})`
}

function dominantColor(
  w: readonly number[],
  colors: readonly [string, string, string, string, string],
): string {
  let first = 0
  let second = 0
  for (let i = 1; i < 5; i++) {
    if (w[i]! > w[first]!) {
      second = first
      first = i
    } else if (w[i]! > w[second]!) {
      second = i
    }
  }
  const denom = w[first]! + w[second]!
  if (denom <= 0.001 || w[second]! <= 0.01) return colors[first]!
  return mixColor(colors[first]!, colors[second]!, w[second]! / denom)
}

function resolveColor(color: string | undefined, uid: string): string | undefined {
  if (!color) return undefined
  if (color.startsWith('paper:')) return PAPER_COLOR_VAR[color] ?? 'var(--m)'
  if (color.startsWith('url(#') && color.endsWith(')')) {
    return `url(#${uid}-${color.slice(5, -1)})`
  }
  return color
}

function tfPivot(
  ox: number,
  oy: number,
  tx: number,
  ty: number,
  rot: number,
  sx: number,
  sy: number,
): string {
  return `translate(${r2(tx)} ${r2(ty)}) translate(${ox} ${oy}) rotate(${r2(rot)}) scale(${sx.toFixed(3)} ${sy.toFixed(3)}) translate(${-ox} ${-oy})`
}

function buildGhostWavePath(
  cx: number,
  cy: number,
  scale: number,
  wavePhase: number,
  hemAmp: number,
): string {
  const w = scale * 0.94
  const topY = cy - scale * 0.96
  const shoulderY = cy - scale * 0.1
  const baseY = cy + scale * 0.78
  const wave = scale * 0.2 * hemAmp
  const lx = cx - w
  const rx = cx + w
  const step = (w * 2) / 3
  const w1 = Math.sin(wavePhase) * 2.1 * hemAmp
  const w2 = Math.sin(wavePhase + 2.1) * 2.4 * hemAmp
  const w3 = Math.sin(wavePhase + 4.2) * 2.1 * hemAmp
  return [
    `M${r2(lx)} ${r2(shoulderY)}`,
    `C${r2(lx)} ${r2(topY + scale * 0.14)} ${r2(cx - w * 0.56)} ${r2(topY)} ${r2(cx)} ${r2(topY)}`,
    `C${r2(cx + w * 0.56)} ${r2(topY)} ${r2(rx)} ${r2(topY + scale * 0.14)} ${r2(rx)} ${r2(shoulderY)}`,
    `L${r2(rx)} ${r2(baseY + w3 * 0.4)}`,
    `C${r2(rx)} ${r2(baseY + wave * 1.15 + w3)} ${r2(rx - step * 0.32)} ${r2(baseY + wave * 1.15 + w3)} ${r2(rx - step * 0.52)} ${r2(baseY + wave * 0.35 + w2 * 0.3)}`,
    `C${r2(rx - step * 0.75)} ${r2(baseY - wave * 0.3)} ${r2(cx + step * 0.25)} ${r2(baseY - wave * 0.3)} ${r2(cx + step * 0.15)} ${r2(baseY + wave * 0.22 + w2 * 0.5)}`,
    `C${r2(cx + step * 0.05)} ${r2(baseY + wave * 1.1 + w2)} ${r2(cx - step * 0.05)} ${r2(baseY + wave * 1.1 + w2)} ${r2(cx - step * 0.15)} ${r2(baseY + wave * 0.22 + w2 * 0.5)}`,
    `C${r2(cx - step * 0.25)} ${r2(baseY - wave * 0.3)} ${r2(lx + step * 0.75)} ${r2(baseY - wave * 0.3)} ${r2(lx + step * 0.52)} ${r2(baseY + wave * 0.35 + w1 * 0.3)}`,
    `C${r2(lx + step * 0.32)} ${r2(baseY + wave * 1.15 + w1)} ${r2(lx)} ${r2(baseY + wave * 1.15 + w1)} ${r2(lx)} ${r2(baseY + w1 * 0.4)}`,
    'Z',
  ].join(' ')
}

function buildJellyWavePath(
  cx: number,
  cy: number,
  scale: number,
  wavePhase: number,
  hemAmp: number,
): string {
  const w = scale * 1.0
  const domeTop = cy - scale * 0.84
  const rimY = cy + scale * 0.28
  const tentacleDip = scale * 0.34 * hemAmp
  const lx = cx - w
  const rx = cx + w
  const count = 5
  const seg = (w * 2) / count
  const waves: string[] = []
  for (let i = 0; i < count; i++) {
    const x1 = rx - i * seg
    const x2 = x1 - seg
    const xm = (x1 + x2) / 2
    const dipOff = Math.sin(wavePhase + i * 1.25) * 2.4 * hemAmp
    const lift = i < count - 1 ? rimY - scale * 0.04 : rimY
    waves.push(`Q${r2(xm)} ${r2(rimY + tentacleDip + dipOff)} ${r2(x2)} ${r2(lift)}`)
  }
  return [
    `M${r2(lx)} ${r2(rimY)}`,
    `C${r2(lx)} ${r2(domeTop + scale * 0.06)} ${r2(cx - w * 0.58)} ${r2(domeTop)} ${r2(cx)} ${r2(domeTop)}`,
    `C${r2(cx + w * 0.58)} ${r2(domeTop)} ${r2(rx)} ${r2(domeTop + scale * 0.06)} ${r2(rx)} ${r2(rimY)}`,
    ...waves,
    'Z',
  ].join(' ')
}

function evalPoseAndLoop(
  poseMap: Partial<Record<AvatarRigState, AvatarRigPose>> | undefined,
  loopMap: Partial<Record<AvatarRigState, AvatarRigLoop>> | undefined,
  w: readonly number[],
  t: number,
  animate: boolean,
): { tx: number; ty: number; rot: number; sx: number; sy: number; op: number; desat: number } {
  let tx = 0
  let ty = 0
  let rot = 0
  let sx = 0
  let sy = 0
  let op = 0
  let desat = 0
  for (let i = 0; i < 5; i++) {
    const wt = w[i]!
    if (wt <= 0.0001) continue
    const st = AVATAR_RIG_STATES[i]!
    const p = poseMap?.[st]
    const l = loopMap?.[st]
    let pTx = p?.tx ?? 0
    let pTy = p?.ty ?? 0
    let pRot = p?.rot ?? 0
    let pSx = p?.sx ?? 1
    let pSy = p?.sy ?? 1
    const pOp = p?.op ?? 1
    const pDesat = p?.desat ?? 0

    if (animate && l) {
      const freq = l.freq ?? 2.6
      const phase = l.phase ?? 0
      const s = Math.sin(t * freq + phase)
      if (l.bobX) pTx += s * l.bobX
      if (l.bobY) pTy += s * l.bobY
      if (l.rot) pRot += s * l.rot
      if (l.hop) pTy -= Math.abs(s) * l.hop
      if (l.scaleY) {
        const dsy = l.hop
          ? Math.abs(s) * l.scaleY - (1 - Math.abs(s)) * l.scaleY * 0.45
          : s * l.scaleY
        pSy += dsy
        pSx /= Math.sqrt(Math.max(0.75, 1 + dsy))
      }
    }

    tx += pTx * wt
    ty += pTy * wt
    rot += pRot * wt
    sx += pSx * wt
    sy += pSy * wt
    op += pOp * wt
    desat += pDesat * wt
  }
  return { tx, ty, rot, sx, sy, op, desat }
}

function renderPixelRuns(
  rows: readonly string[],
  palette: Readonly<Record<string, string>>,
  cell = 8,
  ox = 0,
  oy = 0,
  keyPrefix: string,
): ReactNode[] {
  const out: ReactNode[] = []
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y]!
    let x = 0
    while (x < row.length) {
      const ch = row[x]!
      let run = 1
      while (x + run < row.length && row[x + run] === ch) run++
      const fill = palette[ch]
      if (fill) {
        out.push(
          <rect
            key={`${keyPrefix}-${y}-${x}`}
            x={ox + x * cell}
            y={oy + y * cell}
            width={run * cell}
            height={cell}
            fill={fill}
          />,
        )
      }
      x += run
    }
  }
  return out
}

function setPillRect(
  el: SVGRectElement | null,
  cx: number,
  cy: number,
  w: number,
  h: number,
  rot: number,
): void {
  if (!el) return
  const rx = Math.min(w, h) * 0.5
  el.setAttribute('x', (cx - w * 0.5).toFixed(2))
  el.setAttribute('y', (cy - h * 0.5).toFixed(2))
  el.setAttribute('width', w.toFixed(2))
  el.setAttribute('height', h.toFixed(2))
  el.setAttribute('rx', rx.toFixed(2))
  el.setAttribute('transform', `rotate(${rot.toFixed(2)} ${cx.toFixed(2)} ${cy.toFixed(2)})`)
}

/** How long a rig at rest moves on its turn, and in how long it starts and comes to a stop. */
const TURN_SEC = 4.6
const START_SEC = 0.5
const STOP_SEC = 0.9
const BLINK_SEC = 0.16

interface RigAnimState {
  targetIdx: number
  /** The rig's own time, which stands still while it rests. */
  clock: number
  weights: [number, number, number, number, number]
  secWeights: [number, number, number, number, number]
  enteredAt: [number, number, number, number, number]
  impulse: number
  impulseAge: number
  phaseOffset: number
  blinkClock: number
}

export interface BotRigProps {
  rig: AvatarRig
  state: AvatarRigState
  /** Enables continuous 60fps resident motion (`>= 32px`). False renders settled static state. */
  animate: boolean
  /** Moves for a moment when it starts and on its turn (rest-turns.ts), and stands still between. */
  rests?: boolean
  /** Resolved data URLs for any `sprite` asset references inside `rig`. */
  assets?: Readonly<Record<string, string>>
  className?: string
}

export const BotRig = memo(function BotRig({
  rig,
  state,
  animate,
  rests = false,
  assets,
  className,
}: BotRigProps) {
  const rawUid = useId()
  const uid = useMemo(() => rawUid.replace(/[^a-zA-Z0-9_-]/g, ''), [rawUid])
  const wrapRef = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(true)

  // Direct DOM refs updated inside the shared rAF clock (zero React re-renders per frame!)
  const bodyRef = useRef<SVGGElement>(null)
  const shadowRef = useRef<SVGEllipseElement>(null)
  const partRefs = useRef<Map<string, SVGGElement>>(new Map())
  const waveRefs = useRef<
    Map<string, { el: SVGPathElement; shape: Extract<AvatarRigShape, { k: 'wave' }> }>
  >(new Map())
  const accentRefs = useRef<Map<string, SVGGElement>>(new Map())

  // Face refs (populated selectively depending on rig.face.kind)
  const pillLRef = useRef<SVGRectElement>(null)
  const pillRRef = useRef<SVGRectElement>(null)
  const pillLShadeRef = useRef<SVGRectElement>(null)
  const pillRShadeRef = useRef<SVGRectElement>(null)
  const eyeOuterLRef = useRef<SVGRectElement>(null)
  const eyeOuterRRef = useRef<SVGRectElement>(null)
  const eyePupilLRef = useRef<SVGCircleElement>(null)
  const eyePupilRRef = useRef<SVGCircleElement>(null)
  const browLRef = useRef<SVGPathElement>(null)
  const browRRef = useRef<SVGPathElement>(null)
  const arcLRef = useRef<SVGPathElement>(null)
  const arcRRef = useRef<SVGPathElement>(null)
  const mouthLineRef = useRef<SVGPathElement>(null)
  const mouthFillRef = useRef<SVGPathElement>(null)
  const mouthORef = useRef<SVGEllipseElement>(null)
  const cheekLRef = useRef<SVGEllipseElement>(null)
  const cheekRRef = useRef<SVGEllipseElement>(null)
  const gogglesRef = useRef<SVGGElement>(null)
  const gogBarLRef = useRef<SVGRectElement>(null)
  const gogBarRRef = useRef<SVGRectElement>(null)
  const scanlineRef = useRef<SVGPathElement>(null)
  const pxStateRefs = useRef<Map<AvatarRigState, SVGGElement>>(new Map())
  const pxBlinkRef = useRef<SVGGElement>(null)
  const pxVisorBarRef = useRef<SVGRectElement>(null)
  const pxVisorGlintRef = useRef<SVGRectElement>(null)

  // Stable animation state across renders
  const animRef = useRef<RigAnimState | null>(null)
  if (!animRef.current) {
    const idx = STATE_INDEX[state]
    const w: [number, number, number, number, number] = [0, 0, 0, 0, 0]
    w[idx] = 1
    animRef.current = {
      targetIdx: idx,
      clock: 0,
      weights: [...w] as [number, number, number, number, number],
      secWeights: [...w] as [number, number, number, number, number],
      enteredAt: [-10, -10, -10, -10, -10],
      impulse: 0,
      impulseAge: 10,
      // Stagger breathing phase subtly per mounted Bot so sidebar rows feel organic, not synchronized
      phaseOffset: Math.random() * 6.28,
      blinkClock: Math.random() * 3.2,
    }
    animRef.current.enteredAt[idx] = -2
  }

  // Track viewport visibility so scrolled-offscreen Bots spend 0 CPU
  useEffect(() => {
    const node = wrapRef.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry) setVisible(entry.isIntersecting)
      },
      { rootMargin: '80px' },
    )
    io.observe(node)
    return () => io.disconnect()
  }, [])

  // Flat list of all parts for fast direct tick iteration
  const flatParts = useMemo(() => {
    const list: AvatarRigPart[] = []
    const walk = (parts: readonly AvatarRigPart[] | undefined) => {
      if (!parts) return
      for (const p of parts) {
        list.push(p)
        walk(p.parts)
      }
    }
    walk(rig.parts)
    return list
  }, [rig.parts])

  // Apply one frame of animation directly to SVG refs
  const applyFrameRef = useRef<(nowSec: number, dtSec: number, live: boolean) => void>(() => {})
  applyFrameRef.current = (nowSec: number, dtSec: number, live: boolean) => {
    const st = animRef.current!
    const t = nowSec + st.phaseOffset

    if (!live) {
      // Snap cleanly to settled state pose when stationary or reduced-motion
      for (let i = 0; i < 5; i++) {
        st.weights[i] = i === st.targetIdx ? 1 : 0
        st.secWeights[i] = st.weights[i]!
      }
      st.impulse = 0
    } else {
      // Exponential smooth blend (~0.38s settle) + lagged secondary blend (~0.08s behind)
      const rate = 1 - Math.exp(-dtSec * 8.2)
      const secRate = 1 - Math.exp(-dtSec * 5.2)
      let sumW = 0
      let sumS = 0
      for (let i = 0; i < 5; i++) {
        const target = i === st.targetIdx ? 1 : 0
        st.weights[i] = st.weights[i]! + (target - st.weights[i]!) * rate
        if (Math.abs(target - st.weights[i]!) < 0.001) st.weights[i] = target
        sumW += st.weights[i]!

        st.secWeights[i] = st.secWeights[i]! + (st.weights[i]! - st.secWeights[i]!) * secRate
        if (Math.abs(st.weights[i]! - st.secWeights[i]!) < 0.001) st.secWeights[i] = st.weights[i]!
        sumS += st.secWeights[i]!
      }
      if (sumW > 0) {
        for (let i = 0; i < 5; i++) st.weights[i] = st.weights[i]! / sumW
      }
      if (sumS > 0) {
        for (let i = 0; i < 5; i++) st.secWeights[i] = st.secWeights[i]! / sumS
      }
      st.impulseAge += dtSec
      st.impulse =
        st.impulseAge < 0.95 ? Math.exp(-7.2 * st.impulseAge) * Math.sin(st.impulseAge * 13.5) : 0
      st.blinkClock = (st.blinkClock + dtSec) % 3.8
    }

    const w = st.weights
    const wSec = st.secWeights
    const imp = st.impulse

    // 1. Root body kinematics
    const bodyEval = evalPoseAndLoop(rig.body.pose, rig.body.loop, w, t, live)
    const bodyTy = bodyEval.ty - imp * 2.2
    const bodySy = bodyEval.sy + imp * 0.055
    const bodySx = bodyEval.sx / Math.sqrt(Math.max(0.84, 1 + imp * 0.055))
    if (bodyRef.current) {
      bodyRef.current.setAttribute(
        'transform',
        tfPivot(rig.body.o[0], rig.body.o[1], bodyEval.tx, bodyTy, bodyEval.rot, bodySx, bodySy),
      )
      bodyRef.current.style.filter =
        bodyEval.desat > 0.01 ? `saturate(${(1 - bodyEval.desat).toFixed(3)})` : ''
    }

    // 2. Dynamic ground shadow tracking height & squash
    if (shadowRef.current && rig.shadow) {
      const lift = clamp(-bodyTy / 12, -0.35, 1.0)
      const baseOp = rig.shadow.op ?? 0.14
      shadowRef.current.setAttribute('cx', (rig.shadow.cx + bodyEval.tx).toFixed(2))
      shadowRef.current.setAttribute('rx', (rig.shadow.rx * bodySx * (1 - lift * 0.22)).toFixed(2))
      shadowRef.current.setAttribute('ry', (rig.shadow.ry * (1 - lift * 0.18)).toFixed(2))
      shadowRef.current.setAttribute('opacity', (baseOp * (1 - lift * 0.42)).toFixed(3))
    }

    // 3. Articulated sub-parts with optional follow-through lag
    for (const part of flatParts) {
      const g = partRefs.current.get(part.id)
      if (!g) continue
      const useW = part.lag ? wSec : w
      const pEval = evalPoseAndLoop(part.pose, part.loop, useW, t - (part.lag ?? 0), live)
      const pRot = pEval.rot + (part.lag ? imp * 6 * (part.o[0] < rig.body.o[0] ? 1 : -1) : 0)
      g.setAttribute(
        'transform',
        tfPivot(part.o[0], part.o[1], pEval.tx, pEval.ty, pRot, pEval.sx, pEval.sy),
      )
      g.setAttribute('opacity', clamp(pEval.op, 0, 1).toFixed(3))
    }

    // 4. Live undulating wave shapes (ghost / jellyfish hem)
    for (const { el, shape } of waveRefs.current.values()) {
      const hemAmp = 1 - w[3]! * 0.42
      const phase = live ? t * 4.2 : 0
      el.setAttribute(
        'd',
        shape.kind === 'jelly'
          ? buildJellyWavePath(shape.cx, shape.cy, shape.scale, phase, hemAmp)
          : buildGhostWavePath(shape.cx, shape.cy, shape.scale, phase, hemAmp),
      )
      if (shape.pausedFill) {
        el.setAttribute('fill', mixColor(shape.fill, shape.pausedFill, w[3]!))
      }
    }

    // 5. Natural periodic blinking (150ms blink every ~3.8s in idle/needs)
    let blink = 0
    if (live && st.blinkClock < BLINK_SEC) {
      const u = 1 - Math.abs(st.blinkClock - 0.08) / 0.08
      blink = u * u * (3 - 2 * u)
    }

    // 6. Live continuous morphing face
    const face = rig.face
    if (face) {
      if (face.kind === 'pill-morph' || face.kind === 'felt-morph') {
        const es = face.eyeScale ?? 1
        const sp = face.sp
        const glanceX = live
          ? wSec[0]! * Math.sin(t * 1.9) * 2.1 +
            wSec[1]! * Math.sin(t * 5.0) * 1.9 +
            wSec[2]! * Math.sin(t * 3.8) * 1.0
          : 0
        const glanceY = live
          ? wSec[0]! * Math.sin(t * 2.5 + 0.6) * 0.8 + wSec[1]! * (-1.0 + Math.sin(t * 6.4) * 0.7)
          : 0

        const lx =
          face.ex +
          mix5(w, [-sp * 0.54, -sp * 0.5 + 3.0, -sp * 0.52 - 0.8, -sp * 0.52, -sp * 0.52]) +
          glanceX
        const ly = face.ey + mix5(w, [0, -2.8, 1.4, 5.0, -1.0]) + glanceY
        const lw = mix5(w, [11.2, 10.5, 16.2, 17.2, 11.4]) * es
        const lhBase = mix5(w, [23.2, 17.6, 18.6, 6.0, 23.8]) * es
        const lh = lerp(lhBase, 2.8 * es, blink * (1 - w[3]!))
        const lRot = mix5(w, [face.idleTilt[0], -14, -8, 5, 7])

        const rx =
          face.ex +
          mix5(w, [sp * 0.54, sp * 0.5 + 3.6, sp * 0.54 - 0.5, sp * 0.52, sp * 0.54]) +
          glanceX
        const ry = face.ey + mix5(w, [-1.1, -3.8, -0.5, 5.0, 1.5]) + glanceY
        const rw = mix5(w, [9.6, 9.1, 18.6, 16.5, 18.4]) * es
        const rhBase = mix5(w, [21.5, 16.2, 19.0, 6.0, 5.6]) * es
        const rh = lerp(rhBase, 2.8 * es, blink * (1 - w[3]!) * (1 - w[4]!))
        const rRot = mix5(w, [face.idleTilt[1], -14, 0, -5, 8])

        setPillRect(pillLRef.current, lx, ly, lw, lh, lRot)
        setPillRect(pillRRef.current, rx, ry, rw, rh, rRot)
        if (face.kind === 'felt-morph') {
          setPillRect(pillLShadeRef.current, lx + 1.4, ly + 2.2, lw * 0.98, lh * 0.98, lRot)
          setPillRect(pillRShadeRef.current, rx + 1.4, ry + 2.2, rw * 0.98, rh * 0.98, rRot)
        }
      } else if (face.kind === 'dual-arc') {
        const arcW = clamp(w[3]! + w[4]!, 0, 1)
        const openW = 1 - arcW
        const gazeX = live
          ? w[0]! * Math.sin(t * 2.0) * (face.style === 'origami' ? 0.75 : 1.6) +
            w[1]! * Math.sin(t * 7.8) * (face.style === 'origami' ? 0.65 : 2.1) +
            w[2]! * Math.sin(t * 4.2) * (face.style === 'origami' ? 0.35 : 0.9)
          : 0

        const r = face.r
        if (face.style === 'origami') {
          const ew = mix5(w, [r * 2, r * 2.18, r * 2.7, r * 2.1, r * 2.1])
          const ehBase = mix5(w, [r * 2, r * 1.32, r * 2.7, r * 0.35, r * 0.35])
          const eh = Math.max(0.5, ehBase * (1 - blink * 0.88) * Math.max(0, 1 - arcW * 1.15))
          const eyeOp = clamp((openW - 0.14) / 0.34, 0, 1)
          for (const [el, cx] of [
            [eyeOuterLRef.current, face.lx],
            [eyeOuterRRef.current, face.rx],
          ] as const) {
            setPillRect(el, cx + gazeX, face.cy, ew, eh, 0)
            el?.setAttribute('opacity', eyeOp.toFixed(3))
          }
          const arcOp = clamp((arcW - 0.16) / 0.34, 0, 1)
          const doneMix = arcW > 0.001 ? w[4]! / arcW : 0
          const endY = face.cy + lerp(-r * 0.08, r * 0.55, doneMix)
          const ctrlY = face.cy + lerp(r * 1.1, -r * 1.05, doneMix)
          arcLRef.current?.setAttribute(
            'd',
            `M${r2(face.lx - r * 1.12)} ${r2(endY)} Q${face.lx} ${r2(ctrlY)} ${r2(face.lx + r * 1.12)} ${r2(endY)}`,
          )
          arcRRef.current?.setAttribute(
            'd',
            `M${r2(face.rx - r * 1.12)} ${r2(endY)} Q${face.rx} ${r2(ctrlY)} ${r2(face.rx + r * 1.12)} ${r2(endY)}`,
          )
          arcLRef.current?.setAttribute('opacity', arcOp.toFixed(3))
          arcRRef.current?.setAttribute('opacity', arcOp.toFixed(3))
        } else if (face.style === 'linecraft') {
          const onDark = Boolean(face.onDark)
          const ew = mix5(w, [r * 2, (r + 1) * 2, (r + 1.1) * 2, r * 2.2, r * 2.2])
          const ehBase = mix5(w, [r * 2, 5.2, (r + 1.1) * 2, 1.4, 1.4])
          const eh = Math.max(1.2, ehBase * (1 - blink * 0.85) * Math.max(0, 1 - arcW * 1.15))
          const eyeOp = clamp((openW - 0.14) / 0.34, 0, 1)
          const idleFill = onDark ? 'var(--bot-rig-screen-ink)' : 'var(--bot-rig-ink)'
          const workFill = onDark ? 'var(--bot-rig-cyan)' : 'var(--bot-rig-cyan-deep)'
          const eyeFill = dominantColor(w, [
            idleFill,
            workFill,
            'var(--bot-rig-white)',
            idleFill,
            'var(--bot-rig-green)',
          ])
          const strokeW = (w[2]! * (onDark ? 2.0 : 2.4)).toFixed(2)
          for (const [el, cx] of [
            [eyeOuterLRef.current, face.lx],
            [eyeOuterRRef.current, face.rx],
          ] as const) {
            setPillRect(el, cx + gazeX, face.cy, ew, eh, 0)
            el?.setAttribute('fill', eyeFill)
            el?.setAttribute('stroke-width', strokeW)
            el?.setAttribute('opacity', eyeOp.toFixed(3))
          }
          const pDenom = Math.max(0.001, w[0]! + w[2]!)
          const nFrac = w[2]! / pDenom
          const pOp = clamp((w[0]! + w[2]!) * (1 - blink) * eyeOp, 0, 1)
          const pR = lerp(r * 0.34, r * 0.5, nFrac)
          const pOx = lerp(-1.3, 0, nFrac)
          const pOy = lerp(-1.4, -0.4, nFrac)
          const pCol = mixColor(
            onDark ? 'var(--bot-rig-cyan)' : 'var(--bot-rig-white)',
            'var(--bot-rig-ink)',
            nFrac,
          )
          for (const [el, cx] of [
            [eyePupilLRef.current, face.lx],
            [eyePupilRRef.current, face.rx],
          ] as const) {
            el?.setAttribute('cx', (cx + gazeX + pOx).toFixed(2))
            el?.setAttribute('cy', (face.cy + pOy).toFixed(2))
            el?.setAttribute('r', pR.toFixed(2))
            el?.setAttribute('fill', pCol)
            el?.setAttribute('opacity', pOp.toFixed(3))
          }
          const bOp = clamp(w[1]! * 1.2, 0, 1)
          const bDrop = (1 - w[1]!) * -3.8
          browLRef.current?.setAttribute('opacity', bOp.toFixed(3))
          browRRef.current?.setAttribute('opacity', bOp.toFixed(3))
          browLRef.current?.setAttribute(
            'transform',
            `translate(${(gazeX * 0.6).toFixed(2)} ${bDrop.toFixed(2)})`,
          )
          browRRef.current?.setAttribute(
            'transform',
            `translate(${(gazeX * 0.6).toFixed(2)} ${bDrop.toFixed(2)})`,
          )

          const arcOp = clamp((arcW - 0.16) / 0.34, 0, 1)
          const doneMix = arcW > 0.001 ? w[4]! / arcW : 0
          const endY = face.cy + lerp(0, 1.8, doneMix)
          const ctrlY = face.cy + lerp(5.2, -5.2, doneMix)
          const arcCol = mixColor(
            idleFill,
            onDark ? 'var(--bot-rig-green)' : 'var(--bot-rig-ink)',
            doneMix,
          )
          arcLRef.current?.setAttribute(
            'd',
            `M${r2(face.lx - r - 0.9)} ${r2(endY)} Q${face.lx} ${r2(ctrlY)} ${r2(face.lx + r + 0.9)} ${r2(endY)}`,
          )
          arcRRef.current?.setAttribute(
            'd',
            `M${r2(face.rx - r - 0.9)} ${r2(endY)} Q${face.rx} ${r2(ctrlY)} ${r2(face.rx + r + 0.9)} ${r2(endY)}`,
          )
          arcLRef.current?.setAttribute('stroke', arcCol)
          arcRRef.current?.setAttribute('stroke', arcCol)
          arcLRef.current?.setAttribute('opacity', arcOp.toFixed(3))
          arcRRef.current?.setAttribute('opacity', arcOp.toFixed(3))
        } else {
          // clay style: glossy dark ovals -> needs white-ringed -> paused/done flip-arcs + sliding goggles!
          const needsMix = w[2]! / Math.max(0.001, w[0]! + w[1]! + w[2]!)
          const ew = lerp(r * 2, (r + 1.2) * 2, needsMix)
          const ehBase = lerp(r * 2.48, (r + 1.2) * 2, needsMix)
          const eh = Math.max(1.2, ehBase * (1 - blink * 0.88) * Math.max(0, 1 - arcW * 1.15))
          const eyeOp = clamp((openW - 0.14) / 0.34, 0, 1)
          const eyeBg = mixColor('var(--bot-rig-clay-ink)', 'var(--bot-rig-white)', needsMix)
          const eyeSw = (needsMix * 2.6).toFixed(2)
          for (const [el, cx] of [
            [eyeOuterLRef.current, face.lx],
            [eyeOuterRRef.current, face.rx],
          ] as const) {
            setPillRect(el, cx + gazeX, face.cy - needsMix, ew, eh, 0)
            el?.setAttribute('fill', eyeBg)
            el?.setAttribute('stroke-width', eyeSw)
            el?.setAttribute('opacity', eyeOp.toFixed(3))
          }
          const cOp = clamp(eyeOp * (1 - blink), 0, 1)
          const cR = lerp(1.9, 3.1, needsMix)
          const cCol = mixColor('var(--bot-rig-white)', 'var(--bot-rig-clay-ink)', needsMix)
          const cOx = lerp(-1.7, 0, needsMix)
          const cOy = lerp(-2.2, 0, needsMix)
          for (const [el, cx] of [
            [eyePupilLRef.current, face.lx],
            [eyePupilRRef.current, face.rx],
          ] as const) {
            el?.setAttribute('cx', (cx + gazeX + cOx).toFixed(2))
            el?.setAttribute('cy', (face.cy - needsMix + cOy).toFixed(2))
            el?.setAttribute('r', cR.toFixed(2))
            el?.setAttribute('fill', cCol)
            el?.setAttribute('opacity', cOp.toFixed(3))
          }
          const arcOp = clamp((arcW - 0.16) / 0.34, 0, 1)
          const doneMix = arcW > 0.001 ? w[4]! / arcW : 0
          const endY = face.cy + lerp(0, 2.0, doneMix)
          const ctrlY = face.cy + lerp(6.2, -6.2, doneMix)
          arcLRef.current?.setAttribute(
            'd',
            `M${face.lx - 7} ${r2(endY)} Q${face.lx} ${r2(ctrlY)} ${face.lx + 7} ${r2(endY)}`,
          )
          arcRRef.current?.setAttribute(
            'd',
            `M${face.rx - 7} ${r2(endY)} Q${face.rx} ${r2(ctrlY)} ${face.rx + 7} ${r2(endY)}`,
          )
          arcLRef.current?.setAttribute('opacity', arcOp.toFixed(3))
          arcRRef.current?.setAttribute('opacity', arcOp.toFixed(3))
        }

        if (face.goggles && gogglesRef.current) {
          const gOp = clamp(w[1]! * 1.35, 0, 1)
          const slideY = (1 - smooth5(w[1]!)) * -22
          gogglesRef.current.setAttribute('opacity', gOp.toFixed(3))
          gogglesRef.current.setAttribute('transform', `translate(0 ${slideY.toFixed(2)})`)
          if (w[1]! > 0.01) {
            const scanX = live ? Math.sin(t * 7.4) * 2.2 : 0
            gogBarLRef.current?.setAttribute('x', (face.goggles.x + 6 + scanX).toFixed(2))
            gogBarRRef.current?.setAttribute(
              'x',
              (face.goggles.x + face.goggles.w - 22 + scanX).toFixed(2),
            )
          }
        }

        if (face.scanline && scanlineRef.current) {
          scanlineRef.current.setAttribute('stroke-dashoffset', (-(live ? t * 14 : 0)).toFixed(2))
        }

        if (face.cheeks) {
          const bOp = (0.38 + w[4]! * 0.22 + w[2]! * 0.08).toFixed(3)
          cheekLRef.current?.setAttribute('opacity', bOp)
          cheekRRef.current?.setAttribute('opacity', bOp)
        }

        if (face.mouth) {
          const mcx = face.mouth.cx
          const mcy = face.mouth.cy
          const halfW = mix5(w, [6.5, 6.5, 4.2, 4.0, 8.2])
          const endY = mcy + mix5(w, [0, 1.5, 2.0, 1.5, -1.0])
          const ctrlY = mcy + mix5(w, [5.5, 1.5, 2.0, 0.2, 8.8])
          mouthLineRef.current?.setAttribute(
            'd',
            `M${r2(mcx - halfW)} ${r2(endY)} Q${mcx} ${r2(ctrlY)} ${r2(mcx + halfW)} ${r2(endY)}`,
          )
          mouthLineRef.current?.setAttribute(
            'opacity',
            clamp(1 - w[2]! * 0.92 - (face.style === 'clay' ? w[4]! * 0.85 : 0), 0, 1).toFixed(3),
          )
          mouthFillRef.current?.setAttribute('opacity', clamp(w[4]! * 1.2 - 0.15, 0, 1).toFixed(3))
          const oOp = clamp(w[2]! * 1.2 - 0.15, 0, 1)
          mouthORef.current?.setAttribute('opacity', oOp.toFixed(3))
          if (oOp > 0.01) {
            const oS = 0.65 + w[2]! * 0.35 + Math.abs(imp) * 0.08
            mouthORef.current?.setAttribute('transform', tfPivot(mcx, mcy + 2.5, 0, 0, 0, oS, oS))
          }
        }
      } else if (face.kind === 'pixel-face') {
        // Crisp 16-bit pixel eye switches with brief blink frame (zero murky semi-transparent alpha!)
        let activeIdx = 0
        let best = -1
        for (let i = 0; i < 5; i++) {
          if (w[i]! > best) {
            best = w[i]!
            activeIdx = i
          }
        }
        const activeSt = AVATAR_RIG_STATES[activeIdx]!
        const transBlink = live && best < 0.72 && (w[3]! > 0.12 || w[4]! > 0.12 || w[2]! > 0.12)
        const showBlink =
          Boolean(face.blink) && (transBlink || (activeSt === 'idle' && blink > 0.45))

        for (const sKey of AVATAR_RIG_STATES) {
          const g = pxStateRefs.current.get(sKey)
          if (!g) continue
          const on =
            !showBlink && sKey === activeSt && !(sKey === 'working' && face.visor && w[1]! < 0.55)
          g.setAttribute('opacity', on ? '1' : '0')
        }
        if (pxBlinkRef.current) {
          pxBlinkRef.current.setAttribute('opacity', showBlink ? '1' : '0')
        }
        if (face.visor && pxVisorBarRef.current) {
          const vw = Math.round(w[1]! * face.visor.w)
          pxVisorBarRef.current.setAttribute('width', String(vw))
          if (pxVisorGlintRef.current) {
            const showGlint = w[1]! > 0.55
            pxVisorGlintRef.current.setAttribute('opacity', showGlint ? '1' : '0')
            if (showGlint) {
              const cell = face.cell ?? 8
              const steps = Math.max(1, Math.floor(face.visor.w / cell) - 1)
              const idx = live ? Math.round((Math.sin(t * 7.5) + 1) * 0.5 * steps) : 1
              pxVisorGlintRef.current.setAttribute('x', String(face.visor.x + idx * cell))
            }
          }
        }
      }
    }

    // 7. World-space spring-popping state accents
    if (rig.accents) {
      for (let si = 0; si < 5; si++) {
        const stKey = AVATAR_RIG_STATES[si]!
        const list = rig.accents[stKey]
        if (!list) continue
        const wt = w[si]!
        const age = nowSec - st.enteredAt[si]!
        for (let ai = 0; ai < list.length; ai++) {
          const acc = list[ai]!
          const g = accentRefs.current.get(`${stKey}-${ai}`)
          if (!g) continue
          if (wt <= 0.01) {
            g.setAttribute('opacity', '0')
            continue
          }
          const delay = acc.delay ?? 0
          const pop = live
            ? st.targetIdx === si
              ? springPop(Math.max(0, age - delay), 0.5)
              : wt
            : 1
          const spd = acc.speed ?? 6.5
          const amp = acc.amp ?? 2.4
          let tx = 0
          let ty = 0
          let rot = 0
          let sc = pop
          let op = clamp(wt * 1.45, 0, 1)

          if (live) {
            if (acc.anim === 'bob') {
              ty = Math.sin(t * spd - delay * 16) * amp
            } else if (acc.anim === 'pulse') {
              sc = pop * (1 + Math.sin(t * spd) * 0.08)
              ty = -Math.abs(Math.sin(t * (spd * 0.72))) * amp
              rot = Math.sin(t * (spd * 0.72)) * 5
            } else if (acc.anim === 'drift') {
              const cyc = (((t * (spd * 0.1) + delay * 2.5) % 1) + 1) % 1
              tx = cyc * amp * 1.8
              ty = -cyc * amp * 3.6
              op *= Math.sin(cyc * Math.PI)
              sc = 0.85 + cyc * 0.25
            } else if (acc.anim === 'spin') {
              rot = t * spd * 11
              ty = -Math.abs(Math.sin(t * 6.0)) * (amp * 0.6)
            } else if (acc.anim === 'flicker') {
              op *= 0.62 + 0.38 * Math.sin(t * spd * 2.4)
              sc = 0.94 + Math.sin(t * spd * 2.4) * 0.08
            } else if (acc.anim === 'burst') {
              sc = pop * (1 + Math.sin(t * spd) * 0.12)
              ty = -Math.abs(Math.sin(t * 6.2)) * amp
            }
          }

          g.setAttribute('opacity', op.toFixed(3))
          g.setAttribute('transform', tfPivot(acc.o[0], acc.o[1], tx, ty, rot, sc, sc))
        }
      }
    }
  }

  // Trigger smooth transition & spring impulse whenever `state` prop changes
  useEffect(() => {
    const st = animRef.current!
    const nextIdx = STATE_INDEX[state]
    const now = st.clock
    if (st.targetIdx !== nextIdx) {
      st.targetIdx = nextIdx
      st.enteredAt[nextIdx] = now
      st.impulseAge = 0
    }
    applyFrameRef.current(now, 0, animate && !isRigMotionPaused())
  }, [state, animate])

  // Subscribe to the single shared rAF clock ONLY when animated and visible in viewport, and at
  // rest for no longer than a turn
  const live = animate && visible
  const moving = useRef<(() => void) | null>(null)
  const move = useEffectEvent((from: 'rest' | 'state') => {
    moving.current?.()
    const st = animRef.current!
    let played = 0
    const leave = subscribeRigClock((_, dtSec) => {
      played += dtSec
      // It slows down to a stop, never in the middle of a blink.
      const pace = rests
        ? Math.min(
            from === 'rest' ? smooth5(played / START_SEC) : 1,
            smooth5((TURN_SEC - played) / STOP_SEC),
          )
        : 1
      st.clock += dtSec * pace
      if (st.enteredAt[st.targetIdx]! < 0) st.enteredAt[st.targetIdx] = st.clock - 1
      applyFrameRef.current(st.clock, dtSec, true)
      if (rests && played >= TURN_SEC && st.blinkClock >= BLINK_SEC) stop()
    })
    const stop = (): void => {
      leave()
      if (moving.current === stop) moving.current = null
    }
    moving.current = stop
  })
  useEffect(() => {
    if (!live) {
      applyFrameRef.current(0, 0, false)
      return
    }
    move('state')
    return () => moving.current?.()
  }, [live, rig, rests, state])
  useRestTurns(wrapRef, live && rests, () => move('rest'))

  // Clear wave refs before building shape tree
  waveRefs.current.clear()

  const renderShape = (shape: AvatarRigShape, key: string): ReactNode => {
    const fill = resolveColor('fill' in shape ? shape.fill : undefined, uid)
    const stroke = resolveColor('stroke' in shape ? shape.stroke : undefined, uid)
    const sw = 'sw' in shape ? shape.sw : undefined
    const op = 'op' in shape ? shape.op : undefined

    if (shape.k === 'poly') {
      return (
        <polygon
          key={key}
          points={shape.pts}
          fill={fill ?? 'none'}
          stroke={stroke ?? fill}
          strokeWidth={sw ?? 0.55}
          strokeLinejoin="round"
          opacity={op}
        />
      )
    }
    if (shape.k === 'path') {
      return (
        <path
          key={key}
          d={shape.d}
          fill={fill ?? 'none'}
          stroke={stroke}
          strokeWidth={sw}
          strokeDasharray={shape.dash}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={op}
        />
      )
    }
    if (shape.k === 'rect') {
      return (
        <rect
          key={key}
          x={shape.x}
          y={shape.y}
          width={shape.w}
          height={shape.h}
          rx={shape.rx}
          fill={fill ?? 'none'}
          stroke={stroke}
          strokeWidth={sw}
          opacity={op}
        />
      )
    }
    if (shape.k === 'circle') {
      return (
        <circle
          key={key}
          cx={shape.cx}
          cy={shape.cy}
          r={shape.r}
          fill={fill ?? 'none'}
          stroke={stroke}
          strokeWidth={sw}
          opacity={op}
        />
      )
    }
    if (shape.k === 'ellipse') {
      return (
        <ellipse
          key={key}
          cx={shape.cx}
          cy={shape.cy}
          rx={shape.rx}
          ry={shape.ry}
          transform={shape.rot ? `rotate(${shape.rot} ${shape.cx} ${shape.cy})` : undefined}
          fill={fill ?? 'none'}
          stroke={stroke}
          strokeWidth={sw}
          opacity={op}
        />
      )
    }
    if (shape.k === 'sprite') {
      const href = assets?.[shape.asset]
      if (!href) return null
      return (
        <image
          key={key}
          href={href}
          x={shape.x}
          y={shape.y}
          width={shape.w}
          height={shape.h}
          opacity={op}
          preserveAspectRatio="xMidYMid meet"
        />
      )
    }
    if (shape.k === 'wave') {
      const initD =
        shape.kind === 'jelly'
          ? buildJellyWavePath(shape.cx, shape.cy, shape.scale, 0, 1)
          : buildGhostWavePath(shape.cx, shape.cy, shape.scale, 0, 1)
      return (
        <path
          key={key}
          d={initD}
          fill={resolveColor(shape.fill, uid)}
          ref={(el) => {
            if (el) waveRefs.current.set(key, { el, shape })
            else waveRefs.current.delete(key)
          }}
        />
      )
    }
    if (shape.k === 'pixels') {
      return (
        <g key={key}>
          {renderPixelRuns(
            shape.rows,
            shape.palette,
            shape.cell ?? 8,
            shape.ox ?? 0,
            shape.oy ?? 0,
            key,
          )}
        </g>
      )
    }
    return null
  }

  const renderFaceNode = (face: AvatarRigFace): ReactNode => {
    if (face.kind === 'pill-morph') {
      const fill = resolveColor(face.fill, uid) ?? 'var(--bot-rig-white)'
      return (
        <g key="face">
          <rect ref={pillLRef} fill={fill} />
          <rect ref={pillRRef} fill={fill} />
        </g>
      )
    }
    if (face.kind === 'felt-morph') {
      return (
        <g key="face">
          <rect
            ref={pillLShadeRef}
            fill="var(--bot-rig-felt-shadow)"
            filter={`url(#${uid}-feltBlur)`}
          />
          <rect
            ref={pillRShadeRef}
            fill="var(--bot-rig-felt-shadow)"
            filter={`url(#${uid}-feltBlur)`}
          />
          <rect
            ref={pillLRef}
            fill={`url(#${uid}-feltGrad)`}
            stroke="var(--bot-rig-felt-rim)"
            strokeWidth="0.9"
          />
          <rect
            ref={pillRRef}
            fill={`url(#${uid}-feltGrad)`}
            stroke="var(--bot-rig-felt-rim)"
            strokeWidth="0.9"
          />
        </g>
      )
    }
    if (face.kind === 'dual-arc') {
      const isOrigami = face.style === 'origami'
      const isClay = face.style === 'clay'
      const onDark = Boolean(face.onDark)
      const strokeCol = isOrigami
        ? 'var(--bot-figure-ink)'
        : isClay
          ? 'var(--bot-rig-clay-ink)'
          : onDark
            ? 'var(--bot-rig-screen-ink)'
            : 'var(--bot-rig-ink)'
      const mouthStroke = face.mouth?.onDark ? 'var(--bot-rig-screen-mouth)' : 'var(--bot-rig-ink)'
      const eyeStroke = isClay
        ? 'var(--bot-rig-clay-ink)'
        : onDark
          ? 'var(--bot-rig-screen-ink)'
          : 'var(--bot-rig-ink)'
      return (
        <g key="face">
          {face.scanline && (
            <path
              ref={scanlineRef}
              d={`M${face.scanline.x1} ${face.scanline.y} L${face.scanline.x2} ${face.scanline.y}`}
              stroke="var(--bot-rig-scanline)"
              strokeWidth="1.5"
              strokeDasharray="4 4"
            />
          )}
          {face.cheeks && (
            <>
              <ellipse
                ref={cheekLRef}
                cx={face.cheeks.lx}
                cy={face.cheeks.cy}
                rx="6.5"
                ry="3.8"
                fill="var(--bot-rig-blush)"
                opacity="0.38"
              />
              <ellipse
                ref={cheekRRef}
                cx={face.cheeks.rx}
                cy={face.cheeks.cy}
                rx="6.5"
                ry="3.8"
                fill="var(--bot-rig-blush)"
                opacity="0.38"
              />
            </>
          )}
          <rect
            ref={eyeOuterLRef}
            fill={strokeCol}
            stroke={isOrigami ? 'none' : eyeStroke}
            strokeWidth="0"
          />
          <rect
            ref={eyeOuterRRef}
            fill={strokeCol}
            stroke={isOrigami ? 'none' : eyeStroke}
            strokeWidth="0"
          />
          {!isOrigami && (
            <>
              <circle
                ref={eyePupilLRef}
                fill={onDark ? 'var(--bot-rig-cyan)' : 'var(--bot-rig-white)'}
              />
              <circle
                ref={eyePupilRRef}
                fill={onDark ? 'var(--bot-rig-cyan)' : 'var(--bot-rig-white)'}
              />
            </>
          )}
          {face.style === 'linecraft' && (
            <>
              <path
                ref={browLRef}
                d={`M${face.lx - face.r - 1.5} ${face.cy - 6.5} L${face.lx + face.r + 1} ${face.cy - 4.2}`}
                stroke={strokeCol}
                strokeWidth="2.6"
                strokeLinecap="round"
                opacity="0"
              />
              <path
                ref={browRRef}
                d={`M${face.rx + face.r + 1.5} ${face.cy - 6.5} L${face.rx - face.r - 1} ${face.cy - 4.2}`}
                stroke={strokeCol}
                strokeWidth="2.6"
                strokeLinecap="round"
                opacity="0"
              />
            </>
          )}
          <path
            ref={arcLRef}
            fill="none"
            stroke={strokeCol}
            strokeWidth={isOrigami ? +(face.r * 0.72).toFixed(2) : isClay ? 3.3 : 2.9}
            strokeLinecap="round"
            opacity="0"
          />
          <path
            ref={arcRRef}
            fill="none"
            stroke={strokeCol}
            strokeWidth={isOrigami ? +(face.r * 0.72).toFixed(2) : isClay ? 3.3 : 2.9}
            strokeLinecap="round"
            opacity="0"
          />
          {face.goggles && (
            <g clipPath={face.goggles.clipD ? `url(#${uid}-gogClip)` : undefined}>
              <g ref={gogglesRef} opacity="0">
                <rect
                  x={face.goggles.x}
                  y={face.goggles.y}
                  width={face.goggles.w}
                  height={face.goggles.h}
                  rx={face.goggles.h * 0.5}
                  fill="var(--bot-rig-visor-bg)"
                  opacity="0.94"
                />
                <rect
                  ref={gogBarLRef}
                  x={face.goggles.x + 6}
                  y={face.goggles.y + 5}
                  width="16"
                  height="6"
                  rx="3"
                  fill="var(--bot-rig-cyan)"
                />
                <rect
                  ref={gogBarRRef}
                  x={face.goggles.x + face.goggles.w - 22}
                  y={face.goggles.y + 5}
                  width="16"
                  height="6"
                  rx="3"
                  fill="var(--bot-rig-cyan)"
                />
              </g>
            </g>
          )}
          {face.mouth && (
            <>
              <path
                ref={mouthFillRef}
                d={`M${face.mouth.cx - 8.5} ${face.mouth.cy - 1} Q${face.mouth.cx} ${face.mouth.cy + 9} ${face.mouth.cx + 8.5} ${face.mouth.cy - 1} Z`}
                fill="var(--bot-rig-green-deep)"
                stroke={isClay ? 'none' : mouthStroke}
                strokeWidth={isClay ? 0 : 2.4}
                strokeLinejoin="round"
                opacity="0"
              />
              <path
                ref={mouthLineRef}
                fill="none"
                stroke={mouthStroke}
                strokeWidth={isClay ? 3.2 : 2.8}
                strokeLinecap="round"
              />
              <ellipse
                ref={mouthORef}
                cx={face.mouth.cx}
                cy={face.mouth.cy + 2.5}
                rx={isClay ? 4.8 : 4.2}
                ry={4.8}
                fill="var(--bot-rig-orange)"
                stroke={isClay ? 'none' : mouthStroke}
                strokeWidth={isClay ? 0 : 2.2}
                opacity="0"
              />
            </>
          )}
        </g>
      )
    }
    if (face.kind === 'pixel-face') {
      const cell = face.cell ?? 8
      return (
        <g key="face">
          {AVATAR_RIG_STATES.map((stKey) => {
            const patches = face.states[stKey]
            return (
              <g
                key={stKey}
                opacity={stKey === state ? '1' : '0'}
                ref={(el) => {
                  if (el) pxStateRefs.current.set(stKey, el)
                  else pxStateRefs.current.delete(stKey)
                }}
              >
                {patches?.map(([row, col, chars], pi) =>
                  [...chars].map((ch, ci) => {
                    const fill = face.palette[ch]
                    if (!fill) return null
                    return (
                      <rect
                        key={`${pi}-${ci}`}
                        x={(col + ci) * cell}
                        y={row * cell}
                        width={cell}
                        height={cell}
                        fill={fill}
                      />
                    )
                  }),
                )}
              </g>
            )
          })}
          {face.blink && (
            <g ref={pxBlinkRef} opacity="0">
              {face.blink.rects.map(([x, y, w, h, fill], bi) => (
                <rect key={bi} x={x} y={y} width={w} height={h} fill={fill} />
              ))}
            </g>
          )}
          {face.visor && (
            <g>
              <rect
                ref={pxVisorBarRef}
                x={face.visor.x}
                y={face.visor.y}
                width="0"
                height={face.visor.h}
                fill={face.visor.fill}
              />
              {face.visor.glint && (
                <rect
                  ref={pxVisorGlintRef}
                  x={face.visor.x}
                  y={face.visor.y + Math.floor(face.visor.h / 2)}
                  width={cell}
                  height={Math.max(cell, Math.floor(face.visor.h / 2))}
                  fill={face.visor.glint}
                  opacity="0"
                />
              )}
            </g>
          )}
        </g>
      )
    }
    return null
  }

  const renderPart = (part: AvatarRigPart): ReactNode => (
    <g
      key={part.id}
      ref={(el) => {
        if (el) partRefs.current.set(part.id, el)
        else partRefs.current.delete(part.id)
      }}
    >
      {part.parts?.filter((p) => p.layer === 'back').map(renderPart)}
      {part.shapes.map((s, idx) => renderShape(s, `p-${part.id}-${idx}`))}
      {part.parts?.filter((p) => p.layer !== 'back').map(renderPart)}
      {rig.face && rig.face.parentPart === part.id ? renderFaceNode(rig.face) : null}
    </g>
  )

  const backParts = rig.parts?.filter((p) => p.layer === 'back')
  const frontParts = rig.parts?.filter((p) => p.layer !== 'back')
  const [vx, vy, vw, vh] = rig.box

  return (
    <span
      ref={wrapRef}
      className={className}
      style={
        {
          position: 'relative',
          display: 'block',
          width: '100%',
          height: '100%',
          lineHeight: 0,
          '--l': 'color-mix(in srgb, var(--c) 66%, var(--bot-figure-light))',
          '--m': 'var(--c)',
          '--ml': 'color-mix(in srgb, var(--c) 84%, var(--bot-figure-warm))',
          '--md': 'color-mix(in srgb, var(--c) 86%, var(--bot-figure-ink))',
          '--d': 'color-mix(in srgb, var(--c) 72%, var(--bot-figure-ink))',
          '--dd': 'color-mix(in srgb, var(--c) 58%, var(--bot-figure-ink))',
        } as CSSProperties
      }
    >
      <svg
        viewBox={`${vx} ${vy} ${vw} ${vh}`}
        shapeRendering={rig.crisp ? 'crispEdges' : undefined}
        style={{ display: 'block', width: '100%', height: '100%' }}
        aria-hidden
      >
        <defs>
          {rig.bg && typeof rig.bg !== 'string' && 'linear' in rig.bg && (
            <linearGradient id={`${uid}-bg`} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor={rig.bg.linear[0]} />
              <stop offset="100%" stopColor={rig.bg.linear[1]} />
            </linearGradient>
          )}
          {rig.bg && typeof rig.bg !== 'string' && 'radial' in rig.bg && (
            <radialGradient id={`${uid}-bg`} cx="46%" cy="40%" r="76%">
              <stop offset="0%" stopColor={rig.bg.radial[0]} />
              <stop offset="100%" stopColor={rig.bg.radial[1]} />
            </radialGradient>
          )}
          {rig.defs?.map((d) =>
            d.kind === 'linear' ? (
              <linearGradient
                key={d.id}
                id={`${uid}-${d.id}`}
                x1={d.x1 ?? 0}
                y1={d.y1 ?? 0}
                x2={d.x2 ?? 1}
                y2={d.y2 ?? 1}
              >
                {d.stops.map((st, i) => (
                  <stop key={i} offset={`${st.at}%`} stopColor={st.color} stopOpacity={st.op} />
                ))}
              </linearGradient>
            ) : (
              <radialGradient
                key={d.id}
                id={`${uid}-${d.id}`}
                cx={`${d.cx ?? 38}%`}
                cy={`${d.cy ?? 30}%`}
                r={`${d.r ?? 72}%`}
              >
                {d.stops.map((st, i) => (
                  <stop key={i} offset={`${st.at}%`} stopColor={st.color} stopOpacity={st.op} />
                ))}
              </radialGradient>
            ),
          )}
          {rig.face?.kind === 'felt-morph' && (
            <>
              <linearGradient id={`${uid}-feltGrad`} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="var(--bot-rig-felt-0)" />
                <stop offset="48%" stopColor="var(--bot-rig-felt-1)" />
                <stop offset="85%" stopColor="var(--bot-rig-felt-2)" />
                <stop offset="100%" stopColor="var(--bot-rig-felt-3)" />
              </linearGradient>
              <filter id={`${uid}-feltBlur`} x="-40%" y="-40%" width="180%" height="180%">
                <feGaussianBlur stdDeviation="2.4" />
              </filter>
            </>
          )}
          {rig.face?.kind === 'dual-arc' && rig.face.goggles?.clipD && (
            <clipPath id={`${uid}-gogClip`}>
              <path d={rig.face.goggles.clipD} />
            </clipPath>
          )}
        </defs>

        {rig.bg && (
          <rect
            x={vx}
            y={vy}
            width={vw}
            height={vh}
            fill={typeof rig.bg === 'string' ? resolveColor(rig.bg, uid) : `url(#${uid}-bg)`}
          />
        )}
        {rig.backdrop?.map((s, idx) => renderShape(s, `bd-${idx}`))}
        {rig.shadow && (
          <ellipse
            ref={shadowRef}
            cx={rig.shadow.cx}
            cy={rig.shadow.cy}
            rx={rig.shadow.rx}
            ry={rig.shadow.ry}
            fill={resolveColor(rig.shadow.fill, uid)}
            opacity={rig.shadow.op ?? 0.14}
          />
        )}

        <g ref={bodyRef}>
          {backParts?.map(renderPart)}
          {rig.body.shapes.map((s, idx) => renderShape(s, `b-${idx}`))}
          {frontParts?.map(renderPart)}
          {rig.face && !rig.face.parentPart ? renderFaceNode(rig.face) : null}
        </g>

        {rig.accents &&
          AVATAR_RIG_STATES.map((stKey) =>
            rig.accents?.[stKey]?.map((acc: AvatarRigAccent, ai: number) => (
              <g
                key={`acc-${stKey}-${ai}`}
                opacity="0"
                ref={(el) => {
                  const k = `${stKey}-${ai}`
                  if (el) accentRefs.current.set(k, el)
                  else accentRefs.current.delete(k)
                }}
              >
                {acc.shapes.map((s, si) => renderShape(s, `acc-${stKey}-${ai}-${si}`))}
              </g>
            )),
          )}
      </svg>
    </span>
  )
})
