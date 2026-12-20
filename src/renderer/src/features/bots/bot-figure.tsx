// Draws one of the twelve origami animals and lets it act a state. Every moving part is an HTML
// layer holding that part's SVG, so its loops run on the compositor: CSS animations on SVG
// children restyle the whole drawing every frame here.

import { memo, useEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react'
import type { BotAvatarPreset } from '@shared/bots'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { BOT_FIGURES, type Figure, type FigureNode } from './bot-figures'
import './bot-figure.css'

export type FigureState = 'idle' | 'working' | 'needs' | 'paused' | 'done'

interface Frame {
  /** viewBox of every layer, so all of them line up. */
  box: string
  /** A drawing point as a percentage of the tile. */
  at: (x: number, y: number) => string
  /** A drawing length as a percentage of the tile. */
  len: (n: number) => number
}

function frameOf(figure: Figure, small: boolean): Frame {
  // Without corner marks a small figure fills more of its tile.
  const fit = small ? Math.min(1.06, figure.fit + 0.12) : figure.fit
  const [tx, ty] = small ? [50, 51] : figure.at
  const v = 100 / fit
  const x0 = 50 - (tx * v) / 100
  const y0 = 50 - (ty * v) / 100
  const pct = (n: number) => +n.toFixed(3)
  return {
    box: `${pct(x0)} ${pct(y0)} ${pct(v)} ${pct(v)}`,
    at: (x, y) => `${pct(tx + (x - 50) * fit)}% ${pct(ty + (y - 50) * fit)}%`,
    len: (n) => pct(n * fit),
  }
}

function shape(node: FigureNode, key: number): ReactNode {
  if (node.k === 'poly')
    return <polygon key={key} className={`kbf-t-${node.tone}`} points={node.pts} />
  if (node.k === 'line') return <path key={key} className={`kbf-s-${node.kind}`} d={node.d} />
  if (node.k === 'drop')
    return <circle key={key} className="kbf-drop" cx={node.cx} cy={node.cy} r={node.r} />
  return null
}

function Eye({ x, y, r, frame }: { x: number; y: number; r: number; frame: Frame }) {
  const half = r * 1.7
  const size = frame.len(half * 2)
  const [left, top] = frame.at(x, y).split(' ')
  const box = `${-half} ${-half} ${half * 2} ${half * 2}`
  const stroke = { strokeWidth: +(r * 0.62).toFixed(2) }
  const style: CSSProperties = {
    left: `calc(${left} - ${size / 2}%)`,
    top: `calc(${top} - ${size / 2}%)`,
    width: `${size}%`,
    height: `${size}%`,
  }
  return (
    <span className="kbf__eye" style={style}>
      <span className="kbf__dot">
        <svg viewBox={box}>
          <circle r={r} />
        </svg>
      </span>
      <span className="kbf__closed">
        <svg viewBox={box}>
          <path style={stroke} d={`M${-r} ${-r * 0.1} Q0 ${r * 0.95} ${r} ${-r * 0.1}`} />
        </svg>
      </span>
      <span className="kbf__happy">
        <svg viewBox={box}>
          <path style={stroke} d={`M${-r} ${r * 0.55} Q0 ${-r * 0.95} ${r} ${r * 0.55}`} />
        </svg>
      </span>
    </span>
  )
}

/** Consecutive facets share one SVG layer; parts and eyes become layers of their own. */
function layers(nodes: readonly FigureNode[], frame: Frame): ReactNode[] {
  const out: ReactNode[] = []
  let run: ReactNode[] = []
  const flush = () => {
    if (run.length === 0) return
    out.push(
      <svg key={`s${out.length}`} viewBox={frame.box} aria-hidden>
        {run}
      </svg>,
    )
    run = []
  }
  for (const node of nodes) {
    if (node.k === 'part') {
      flush()
      const origin = { transformOrigin: frame.at(node.o[0], node.o[1]) }
      out.push(
        <span key={`p${out.length}`} className={`kbf__p kbf-${node.name}`} style={origin}>
          <span className="kbf__a" style={origin}>
            {layers(node.kids, frame)}
          </span>
        </span>,
      )
    } else if (node.k === 'eyes') {
      flush()
      out.push(
        <span key={`e${out.length}`} className="kbf__look">
          {node.at.map(([x, y]) => (
            <Eye key={`${x},${y}`} x={x} y={y} r={node.r} frame={frame} />
          ))}
        </span>,
      )
    } else {
      run.push(shape(node, run.length))
    }
  }
  flush()
  return out
}

const Drawing = memo(function Drawing({
  preset,
  small,
}: {
  preset: BotAvatarPreset
  small: boolean
}) {
  const figure = BOT_FIGURES[preset] ?? BOT_FIGURES.fox
  const tree = useMemo(() => {
    const frame = frameOf(figure, small)
    const [lx, ly] = figure.loop ?? [50, 50]
    return (
      <span
        className="kbf__pose"
        style={{ transformOrigin: frame.at(figure.pose[0], figure.pose[1]) }}
      >
        <span className="kbf__loop" style={{ transformOrigin: frame.at(lx, ly) }}>
          {layers(figure.nodes, frame)}
        </span>
      </span>
    )
  }, [figure, small])
  return tree
})

/** The state's mark in the tile's top-left corner, for avatars of 28 px and up. */
export function BotFigureMark({ state }: { state: FigureState }) {
  if (state === 'working') {
    return (
      <span className="kbf-mark kbf-mark--run">
        <TurnDots phase="working" className="size-full" />
      </span>
    )
  }
  if (state === 'needs') {
    return (
      <span className="kbf-mark kbf-mark--needs">
        <span className="kbf-mark__ping">
          <svg viewBox="-10 -10 20 20">
            <circle r="9" />
            <path d="M0 -4.4 V1.1" />
            <circle className="kbf-mark__point" cy="4.4" r="1.35" />
          </svg>
        </span>
      </span>
    )
  }
  if (state === 'done') {
    return (
      <span className="kbf-mark kbf-mark--done">
        <svg viewBox="-10 -10 20 20">
          <circle r="9" />
          <path d="M-4 0.4 L-1.2 3.2 L4.2 -2.6" />
        </svg>
      </span>
    )
  }
  if (state === 'paused') {
    return (
      <span className="kbf-mark kbf-mark--z" aria-hidden>
        <span>z</span>
        <span>z</span>
      </span>
    )
  }
  return null
}

/**
 * How often a figure that rests in a state replays that state's motions, in ms. A state can last
 * hours, and a loop would run a frame of style work the whole time; between beats none runs.
 */
const BEAT: Partial<Record<FigureState, readonly [number, number]>> = {
  idle: [12000, 18000],
  paused: [12000, 18000],
  needs: [4000, 6000],
}

function held(): boolean {
  const root = document.documentElement
  return (
    root.hasAttribute('data-page-hidden') ||
    root.hasAttribute('data-window-blurred') ||
    prefersReducedMotion()
  )
}

/** Restarts the figure's one-shot motions at random times within `range`. */
function useBeat(figure: { current: HTMLSpanElement | null }, range?: readonly [number, number]) {
  useEffect(() => {
    const el = figure.current
    if (!el || !range) return
    let timer = 0
    let frame = 0
    const schedule = () => {
      timer = window.setTimeout(beat, range[0] + Math.random() * (range[1] - range[0]))
    }
    // data-rest drops the motions for one rendered frame, so the next frame starts them again.
    const beat = () => {
      if (!held()) {
        el.setAttribute('data-rest', '')
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(() => el.removeAttribute('data-rest'))
        })
      }
      schedule()
    }
    schedule()
    return () => {
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      el.removeAttribute('data-rest')
    }
  }, [figure, range])
}

export function BotFigure({
  preset,
  state,
  small,
  marks,
  quiet,
}: {
  preset: BotAvatarPreset
  state: FigureState
  /** 24 px and under: the figure fills more of the tile. */
  small: boolean
  /** Draw the corner mark that names the state. */
  marks: boolean
  /** Play each change once instead of looping, as where many avatars sit together. */
  quiet: boolean
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const beat = quiet ? undefined : BEAT[state]
  useBeat(ref, beat)
  return (
    <span
      ref={ref}
      className="kbf"
      data-fig={preset}
      data-state={state}
      data-quiet={quiet || beat ? '' : undefined}
      data-marks={marks ? '' : undefined}
    >
      <span className="kbf__glow" />
      <Drawing preset={preset} small={small} />
      {marks && <BotFigureMark state={state} />}
    </span>
  )
}
