// The mug of a tip: a painting that holds as many coins as were given. One point is one coin, so
// what falls, what lies in the mug and the number beside it are always the same count. When the
// count grows the difference falls in; when it shrinks it jumps out again.

import cardDay from '@renderer/assets/tips/card-day.webp'
import cardLit from '@renderer/assets/tips/card-lit.webp'
import cardNight from '@renderer/assets/tips/card-night.webp'
import coinPicture from '@renderer/assets/tips/coin.webp'
import heapPicture from '@renderer/assets/tips/heap.webp'
import steamOne from '@renderer/assets/tips/steam-1.webp'
import steamTwo from '@renderer/assets/tips/steam-2.webp'
import steamThree from '@renderer/assets/tips/steam-3.webp'
import tallDay from '@renderer/assets/tips/tall-day.webp'
import tallLit from '@renderer/assets/tips/tall-lit.webp'
import tallNight from '@renderer/assets/tips/tall-night.webp'
import { nextLoopFrame } from '@renderer/lib/beat'
import {
  isPageHidden,
  isWindowBlurred,
  subscribePageVisibility,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'

const { abs, ceil, cos, exp, floor, log, max, min, PI, round, sin } = Math
const clamp = (value: number, low = 0, high = 1): number => min(high, max(low, value))
const mix = (from: number, to: number, part: number): number => from + (to - from) * part

const PICTURES = {
  'card-day': cardDay,
  'card-night': cardNight,
  'card-lit': cardLit,
  'tall-day': tallDay,
  'tall-night': tallNight,
  'tall-lit': tallLit,
  heap: heapPicture,
  coin: coinPicture,
  'steam-1': steamOne,
  'steam-2': steamTwo,
  'steam-3': steamThree,
} as const
type Picture = keyof typeof PICTURES

/** `card` stands beside a work, `tall` beside the form that gives. */
export type MugView = 'card' | 'tall'

interface Painting {
  width: number
  height: number
  /** The middle of the mug's opening and half its size inside the rim, in the painting's pixels. */
  mouth: readonly [x: number, y: number, halfWidth: number, halfHeight: number]
  /** How long a coin falls, in seconds. */
  fall: number
  /** Which part of a painting wider than its place shows, from 0 on the left to 1. */
  at: number
}

const PAINTINGS: Record<MugView, Painting> = {
  card: { width: 1254, height: 1254, mouth: [875, 632, 76, 21], fall: 0.56, at: 0.5 },
  tall: { width: 1024, height: 1536, mouth: [786, 813, 85, 23], fall: 0.68, at: 0.62 },
}

const read = new Map<Picture, HTMLImageElement>()
const reading = new Map<Picture, Promise<void>>()

function readPicture(name: Picture): Promise<void> {
  let kept = reading.get(name)
  if (!kept) {
    kept = new Promise((resolve) => {
      const image = new Image()
      image.onload = () => {
        read.set(name, image)
        resolve()
      }
      // A picture that cannot be read leaves the place in the color of its sky.
      image.onerror = () => resolve()
      image.src = PICTURES[name]
    })
    reading.set(name, kept)
  }
  return kept
}

const picturesOf = (view: MugView): Picture[] => [
  `${view}-day`,
  `${view}-night`,
  `${view}-lit`,
  'heap',
  'coin',
  'steam-1',
  'steam-2',
  'steam-3',
]

/** Has the paintings ready before the form that shows them opens. */
export function readMug(view: MugView): Promise<unknown> {
  return Promise.all(picturesOf(view).map(readPicture))
}

type Drawable = HTMLImageElement | HTMLCanvasElement
const halves = new Map<string, HTMLCanvasElement>()

/** A picture near the width it is drawn at: halved step by step, so thick paint stays paint. */
function sized(name: Picture, width: number): Drawable | null {
  const image = read.get(name)
  if (!image) return null
  let level = 0
  while (image.width / 2 ** (level + 1) >= width * 0.92) level++
  if (level === 0) return image
  const key = `${name}:${level}`
  const kept = halves.get(key)
  if (kept) return kept
  let from: Drawable = image
  for (let step = 0; step < level; step++) {
    const next = document.createElement('canvas')
    next.width = max(1, from.width >> 1)
    next.height = max(1, from.height >> 1)
    const pen = next.getContext('2d')
    if (!pen) return image
    pen.imageSmoothingQuality = 'high'
    pen.drawImage(from, 0, 0, next.width, next.height)
    from = next
  }
  halves.set(key, from as HTMLCanvasElement)
  return from
}

const token = (name: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim()

let glow: HTMLCanvasElement | null = null
let edge = ''
/** The color of a coin's edge, the same in both themes. */
const coinEdge = (): string => (edge ||= token('--brand-coin-back'))
/** A soft round light, drawn once in the coin's own gold. */
function glowPicture(): HTMLCanvasElement {
  if (glow) return glow
  glow = document.createElement('canvas')
  glow.width = glow.height = 64
  const pen = glow.getContext('2d')
  if (pen) {
    const light = pen.createRadialGradient(32, 32, 0, 32, 32, 32)
    light.addColorStop(0, token('--brand-glow-core'))
    light.addColorStop(0.25, token('--brand-glow'))
    light.addColorStop(0.55, token('--brand-glow-rim'))
    light.addColorStop(1, token('--brand-glow-out'))
    pen.fillStyle = light
    pen.fillRect(0, 0, 64, 64)
  }
  return glow
}

/** The same number for the same seed, so a coin keeps its way while it falls. */
const chance = (seed: number): number => {
  const value = sin(seed * 127.1 + 11.7) * 43758.5453
  return value - floor(value)
}

/** Up to here every coin is drawn; beyond, one stands for a few and the number still counts all. */
const MOST = 1000
/** Up to here coins lie apart in the mug; from here on they are a heap that rises. */
const FEW = 9
const LYING: readonly (readonly [number, number])[] = [
  [0, 0.1],
  [-0.42, -0.12],
  [0.44, -0.02],
  [0.06, 0.46],
  [-0.36, 0.38],
  [0.4, 0.42],
  [0.02, -0.42],
  [-0.62, 0.14],
  [0.66, 0.16],
]
/** The ones further back are drawn first. */
const BACK_TO_FRONT = [6, 1, 2, 0, 7, 8, 4, 5, 3]

/** How long it takes `count` coins to set off, in seconds. */
const spell = (count: number): number =>
  count < 2 ? 0 : count <= 6 ? 0.17 * (count - 1) : 0.85 + 0.55 * log(count / 6)
const radiusFor = (count: number): number =>
  count <= 3 ? 9 : count <= 12 ? 8 : count <= 40 ? 7 : count <= 160 ? 6 : 5
/** How full the mug is, from 0 to a little over its brim. */
const fullness = (count: number): number =>
  count <= FEW ? 0 : clamp(0.2 + 0.8 * (log(count / FEW) / log(120 / FEW)), 0, 1.16)

interface Falling {
  start: number
  from: number
  to: number
  turn: number
  /** How many points it stands for. */
  points: number
  /** The coin that shows what a tip would do, which counts for nothing. */
  preview: boolean
}

interface Leaving {
  start: number
  x?: number
  y?: number
  dx: number
  sideways: number
  up: number
  turn: number
}

interface Spark {
  x: number
  y: number
  dx: number
  dy: number
  radius: number
  age: number
  life: number
}

export interface MugOptions {
  view: MugView
  value: number
  /** Whether what is in it at first falls in too. */
  pour: boolean
  /** Whether motion is reduced, asked each time. */
  calm: () => boolean
  /** The points in the mug right now, as coins land in it. */
  onCount: (value: number) => void
  /** How far the painting has turned to night, from 0 to 1. */
  onNight: (part: number) => void
}

export class TipMugPainter {
  private readonly pen: CanvasRenderingContext2D | null
  private readonly painting: Painting
  private width = 0
  private height = 0
  private density = 1
  private scale = 1
  private time = 1
  private stop: (() => void) | null = null
  private changing: ReturnType<typeof setTimeout> | undefined
  private gone = false
  private readonly stopBlur: () => void
  private readonly stopVis: () => void

  /** The points that landed, and how many there are to be. */
  private have: number
  private goal: number
  private extra = 0
  private air: Falling[] = []
  private leaving: Leaving[] = []
  private sparks: Spark[] = []
  private seed = 1
  private landed = 0
  private lastLanding = -9
  private hoveredAt = 0
  private hovered = false
  private busyUntil = 0
  private night: number
  private lit = 0
  private flash = 0
  private level: number
  private steam = 0
  private coinRadius = 9
  private wait: number
  private counted = -1

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly options: MugOptions,
  ) {
    const { view, value, pour, calm } = options
    this.pen = canvas.getContext('2d')
    this.painting = PAINTINGS[view]
    this.have = this.goal = pour && !calm() ? 0 : value
    this.night = view === 'tall' ? 1 : 0
    this.level = fullness(this.have)
    this.wait = view === 'tall' ? 0.35 : 0.15
    this.stopBlur = subscribeWindowBlurred((blurred) => {
      if (!blurred && !isPageHidden()) this.run()
    })
    this.stopVis = subscribePageVisibility((hidden) => {
      if (hidden) {
        this.stop?.()
        this.stop = null
      } else if (!isWindowBlurred()) {
        this.run()
      }
    })
    this.measure()
    this.tell()
    if (value !== this.goal) this.aim(value)
    void readMug(view).then(() => this.start())
  }

  destroy(): void {
    this.gone = true
    clearTimeout(this.changing)
    this.stop?.()
    this.stop = null
    this.stopBlur()
    this.stopVis()
  }

  /** Takes a new count: the difference falls in, or jumps out. */
  set(value: number): void {
    clearTimeout(this.changing)
    if (value === this.goal) return
    // The place the number is written in may be new, as after the first tip a work ever got.
    this.options.onCount(this.have)
    // What is typed changes a few times before it is meant.
    if (this.options.view === 'tall' && this.goal > 0 && !this.options.calm()) {
      this.changing = setTimeout(() => {
        this.aim(value)
        this.run()
      }, 220)
      return
    }
    this.aim(value)
    this.start()
  }

  /** The pointer or the focus on it: night falls and one coin shows what a tip would do. */
  hover(on: boolean): void {
    if (this.options.view !== 'card' || this.hovered === on) return
    this.hovered = on
    if (on) this.hoveredAt = this.time
    if (this.options.calm()) {
      this.night = this.lit = this.extra = on ? 1 : 0
      this.paint(0)
      return
    }
    if (on) {
      if (this.time >= this.busyUntil) {
        this.extra = 0
        this.air = this.air.filter((coin) => !coin.preview)
        this.send(1, true)
      }
    } else {
      this.air = this.air.filter((coin) => !coin.preview || coin.start < this.time)
    }
    this.run()
  }

  /** Fits the canvas to its place and draws it again. */
  resize(): void {
    this.measure()
    if (!this.stop) this.paint(0)
  }

  private measure(): void {
    const { canvas } = this
    this.width = canvas.clientWidth
    this.height = canvas.clientHeight
    this.density = min(3, max(2, window.devicePixelRatio || 1))
    const width = round(this.width * this.density)
    const height = round(this.height * this.density)
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
  }

  private start(): void {
    if (this.gone) return
    this.measure()
    this.paint(0)
    if (this.options.calm()) {
      this.lit = this.night
      this.lastLanding = 0
      this.paint(0)
    } else if (
      this.air.length > 0 ||
      this.leaving.length > 0 ||
      this.options.view === 'tall' ||
      this.night > 0
    ) {
      this.run()
    }
  }

  private run(): void {
    if (this.stop || this.gone || isPageHidden()) return
    let last = performance.now()
    const step = (now: number): void => {
      const passed = clamp((now - last) / 1000, 0, 0.05)
      last = max(last, now)
      this.time += passed
      const awake = this.hovered || this.options.view === 'tall' || this.time < this.busyUntil
      this.night += ((awake ? 1 : 0) - this.night) * (1 - exp(-passed * (awake ? 6 : 4.5)))
      const quiet = !this.air.length && !this.sparks.length && !this.leaving.length
      const rests = !awake && this.night < 0.005 && quiet
      if (rests) {
        this.night = this.extra = this.lit = this.steam = 0
        this.level = fullness(this.have)
      }
      this.paint(passed)
      // Steam alone is no reason to draw while another app has the focus; hide pauses all frames.
      const waits = isPageHidden() || (quiet && isWindowBlurred())
      this.stop = rests || waits || this.gone ? null : nextLoopFrame(step)
    }
    this.stop = nextLoopFrame(step)
  }

  private get inside(): number {
    return this.have + this.extra
  }

  private get due(): number {
    return this.air.reduce((sum, coin) => sum + (coin.preview ? 0 : coin.points), 0)
  }

  /** How high the coins stand, in the painting's pixels. */
  private surface(count: number): number {
    const [, y, halfWidth, halfHeight] = this.painting.mouth
    return y + halfHeight * 0.35 - fullness(count) * halfWidth * 0.86
  }

  private send(points: number, preview = false): void {
    const each = max(1, ceil(points / MOST))
    const coins = ceil(points / each)
    const during = spell(coins)
    const start = this.time + this.wait
    for (let i = 0; i < coins; i++) {
      const a = chance(this.seed + i * 3)
      const b = chance(this.seed + i * 7 + 1)
      this.air.push({
        start: start + (coins > 1 ? during * (i / (coins - 1)) ** 0.88 : 0),
        from: (a - 0.5) * 2,
        to: (b - 0.5) * 2,
        turn: 4 + a * 7,
        points: i === coins - 1 ? points - each * (coins - 1) : each,
        preview,
      })
    }
    this.seed += coins
    this.wait = 0.1
    this.coinRadius = radiusFor(preview ? 1 : max(points, 1))
  }

  private aim(value: number): void {
    if (value === this.goal) return
    this.goal = value
    if (this.options.calm()) {
      this.have = value
      this.air = []
      this.level = fullness(value)
      this.tell()
      return
    }
    let now = this.have + this.due
    // Fewer: first those that have not set off, then those in the air turn back, then the ones in
    // the mug jump out.
    while (now > value) {
      const waiting = this.air.findLastIndex((coin) => !coin.preview && coin.start > this.time)
      const index = waiting >= 0 ? waiting : this.air.findLastIndex((coin) => !coin.preview)
      const coin = this.air[index]
      if (!coin) break
      const cut = min(coin.points, now - value)
      coin.points -= cut
      now -= cut
      if (coin.points > 0) continue
      this.air.splice(index, 1)
      if (waiting >= 0 || this.leaving.length >= 60) continue
      const [x, y, halfWidth] = this.painting.mouth
      const part = clamp((this.time - coin.start) / this.painting.fall)
      this.leaving.push({
        start: this.time,
        x: x + mix(coin.from * halfWidth, coin.to * halfWidth * 0.6, part),
        y: mix(0, y - 30, part * part),
        dx: 0,
        sideways: coin.from * 1.6,
        up: 0.9,
        turn: coin.turn,
      })
    }
    if (now > value) {
      const less = min(now - value, this.have)
      for (let i = 0; i < min(24, less); i++) {
        const a = chance(this.seed++)
        this.leaving.push({
          start: this.time + i * 0.02,
          dx: (a - 0.5) * 1.2,
          sideways: (a - 0.5) * 2.4,
          up: 1 + chance(this.seed) * 0.7,
          turn: a * 9,
        })
      }
      this.have -= less
    } else if (now < value) {
      this.send(value - now)
    }
    this.busyUntil = Number.POSITIVE_INFINITY
  }

  private tell(): void {
    if (this.have === this.counted) return
    this.counted = this.have
    this.options.onCount(this.have)
  }

  private spark(x: number, y: number, count: number): void {
    for (let i = 0; i < count && this.sparks.length < 70; i++) {
      const angle = -PI / 2 + (Math.random() - 0.5) * 3
      const speed = (24 + Math.random() * 44) / this.scale
      this.sparks.push({
        x,
        y,
        dx: cos(angle) * speed,
        dy: sin(angle) * speed,
        radius: (1.4 + Math.random() * 2.4) / this.scale,
        age: 0,
        life: 0.45 + Math.random() * 0.5,
      })
    }
  }

  private shine(x: number, y: number, radius: number, strength: number): void {
    const { pen } = this
    if (!pen || strength <= 0.003) return
    pen.save()
    pen.globalCompositeOperation = 'lighter'
    pen.globalAlpha = min(1, strength)
    pen.drawImage(glowPicture(), x - radius, y - radius, radius * 2, radius * 2)
    pen.restore()
  }

  private coin(x: number, y: number, radius: number, turn: number, alpha = 1, flat = 1): void {
    const { pen } = this
    const picture = sized('coin', radius * 2 * this.scale * this.density)
    if (!pen || !picture || alpha <= 0.003) return
    const facing = cos(turn)
    const wide = max(0.12, abs(facing))
    pen.save()
    pen.globalAlpha = alpha
    pen.translate(x, y)
    pen.scale(1, flat)
    pen.rotate(sin(turn * 0.5) * 0.14)
    if (wide < 0.97) {
      // Its edge, on the side that turns away.
      const side = (facing * sin(turn) > 0 ? -1 : 1) * radius * 0.14 * (1 - wide)
      pen.fillStyle = coinEdge()
      pen.beginPath()
      pen.ellipse(side, 0, radius * wide, radius * 0.985, 0, 0, 7)
      pen.fill()
    }
    pen.drawImage(picture, -radius * wide, -radius, radius * 2 * wide, radius * 2)
    pen.restore()
  }

  /** Coins that landed since the last frame, which decide how full and how bright the mug is. */
  private land(): void {
    const { fall, mouth } = this.painting
    const [x, , halfWidth] = mouth
    const many = this.air.length
    const landing = this.air.filter((coin) => this.time >= coin.start + fall)
    if (landing.length > 0) {
      this.air = this.air.filter((coin) => this.time < coin.start + fall)
      for (const coin of landing) {
        if (coin.preview) this.extra = 1
        else this.have += coin.points
        this.flash = 1
        this.lastLanding = this.time
        if (this.landed++ % max(1, round(many / 14)) === 0) {
          const y = this.surface(this.inside) - 6
          this.spark(x + coin.to * halfWidth * 0.4, y, many > 12 ? 3 : 8)
        }
      }
    }
    if (this.busyUntil === Number.POSITIVE_INFINITY && this.air.length === 0) {
      this.busyUntil = this.time + (this.options.view === 'card' ? 2 : 0)
    }
  }

  private paint(passed: number): void {
    const { pen, width, height, density, painting, time } = this
    const { view } = this.options
    if (!pen || !width || !height || !picturesOf(view).every((name) => read.has(name))) return
    this.land()
    const dark = document.documentElement.dataset.theme === 'dark' ? 1 : 0
    const night = max(dark, this.night)
    const [x, y, halfWidth, halfHeight] = painting.mouth
    const some =
      view === 'tall' ? this.have > 0 : this.extra > 0 || this.lastLanding > this.hoveredAt
    this.lit += ((some ? 1 : 0) - this.lit) * (1 - exp(-passed * 6))
    this.flash *= exp(-passed * 5)
    const lit = this.lit * this.night
    const near = 1 - 0.025 * this.night
    const ratio = width / height
    const tall = painting.width / ratio > painting.height
    const seenWidth = (tall ? painting.height * ratio : painting.width) * near
    const seenHeight = (tall ? painting.height : painting.width / ratio) * near
    const scale = (this.scale = width / seenWidth)
    const px = (value: number): number => value / scale
    pen.setTransform(density, 0, 0, density, 0, 0)
    pen.globalAlpha = 1
    pen.clearRect(0, 0, width, height)
    pen.imageSmoothingQuality = 'high'
    pen.scale(scale, scale)
    pen.translate(
      -(painting.width - seenWidth) * painting.at,
      -(painting.height - seenHeight) * 0.62,
    )

    const plate = (name: Picture, alpha: number): void => {
      const picture = sized(name, painting.width * scale * density)
      if (!picture || alpha <= 0.003) return
      pen.globalAlpha = min(1, alpha)
      pen.drawImage(picture, 0, 0, painting.width, painting.height)
      pen.globalAlpha = 1
    }
    if (night < 0.997) plate(`${view}-day`, 1)
    plate(`${view}-night`, night)
    plate(`${view}-lit`, lit * (0.94 + 0.06 * sin(time * 2.7)))
    this.shine(x, y, halfWidth * 2.1, lit * 0.24)
    this.paintInside(passed, px)
    this.shine(
      x,
      y - this.level * halfWidth * 0.4,
      halfWidth * (2 + this.flash),
      lit * 0.3 * this.flash,
    )
    this.paintSteam(passed, lit)

    // On their way down, in front of the rim until they are inside it.
    const radius = px(this.coinRadius)
    const top = this.surface(this.inside)
    for (const coin of this.air) {
      const part = (time - coin.start) / painting.fall
      if (part < 0) continue
      const cx = x + mix(coin.from * halfWidth * 1.05, coin.to * (halfWidth - radius) * 0.82, part)
      const cy = mix(-radius * 1.4, top, part * part * 0.86 + part * 0.14)
      pen.save()
      if (cy > y - radius) {
        pen.beginPath()
        pen.rect(0, 0, painting.width, y + halfHeight)
        pen.clip()
      }
      if (night > 0.3 && this.air.length < 60) this.shine(cx, cy, radius * 2.3, 0.34 * night)
      this.coin(cx, cy, radius, coin.turn * (1 - part))
      pen.restore()
    }
    this.paintLeaving(px)
    this.paintSparks(passed, night)
    this.options.onNight(night)
    this.tell()
  }

  /** What lies in the mug: only what is above its front lip shows. */
  private paintInside(passed: number, px: (value: number) => number): void {
    const { pen, painting, scale, density } = this
    if (!pen) return
    const [x, y, halfWidth, halfHeight] = painting.mouth
    const count = this.inside
    this.level += (fullness(count) - this.level) * (1 - exp(-passed * 9))
    const { level } = this
    pen.save()
    pen.beginPath()
    pen.moveTo(x - halfWidth, y)
    pen.ellipse(x, y, halfWidth, halfHeight, 0, PI, 0, true)
    pen.lineTo(x + halfWidth * 1.6, y)
    pen.lineTo(x + halfWidth * 1.6, 0)
    pen.lineTo(x - halfWidth * 1.6, 0)
    pen.lineTo(x - halfWidth * 1.6, y)
    pen.closePath()
    pen.clip()
    if (count <= FEW) {
      const radius = min(px(8.4), halfWidth * 0.44)
      for (const index of BACK_TO_FRONT) {
        const place = LYING[index]
        if (!place || index >= count) continue
        const alpha = index >= this.have ? this.night : 1
        const cx = x + place[0] * halfWidth * 0.94
        this.coin(cx, y + place[1] * halfHeight * 0.62 + 1, radius, index * 0.13, alpha, 0.42)
      }
    }
    if (level > 0.01) {
      const wide = halfWidth * 2 * (1 + 0.1 * clamp((level - 1) / 0.16))
      const high = wide / 2
      const base = y + halfHeight * 0.98 + (1 - min(1, level)) * high * 0.92
      const heap = sized('heap', wide * scale * density)
      if (heap) pen.drawImage(heap, x - wide / 2, base - high, wide, high)
    }
    pen.restore()
  }

  /** Rises once the coins are in. */
  private paintSteam(passed: number, lit: number): void {
    const { pen, painting, time } = this
    if (!pen) return
    const [x, y, halfWidth] = painting.mouth
    const settled = clamp((time - this.lastLanding - 0.25) * 1.4)
    const wanted = settled * lit * (this.air.length > 0 ? 0 : 1)
    this.steam += (wanted - this.steam) * (1 - exp(-passed * 5))
    if (this.steam <= 0.01) return
    const card = this.options.view === 'card'
    for (let i = 0; i < 3; i++) {
      const picture = read.get(`steam-${i + 1}` as Picture)
      if (!picture) continue
      const part = (time * 0.3 + i / 3) % 1
      const wide = 66 + 60 * part
      const high = (wide * picture.height) / picture.width
      pen.save()
      pen.globalAlpha = this.steam * sin(PI * part) * 0.85
      pen.translate(
        x + halfWidth * 0.15 + 120 * part * (card ? 1 : 0.7) + sin(part * 5 + i * 2) * 20,
        y - this.level * halfWidth * 0.8 - 14 - (card ? 360 : 470) * part,
      )
      pen.rotate(sin(time * 1.6 + i * 2.1) * 0.12 + 0.08)
      if (i % 2) pen.scale(-1, 1)
      pen.drawImage(picture, -wide / 2, -high * 0.9, wide, high)
      pen.restore()
    }
  }

  private paintLeaving(px: (value: number) => number): void {
    const [x, y, halfWidth] = this.painting.mouth
    this.leaving = this.leaving.filter((coin) => {
      const part = (this.time - coin.start) / 0.7
      if (part < 0) return true
      if (part >= 1) return false
      this.coin(
        (coin.x ?? x) + (coin.dx + coin.sideways * part) * halfWidth,
        (coin.y ?? y - 30) - (coin.up * part - part * part * 0.9) * halfWidth * 4.2,
        px(7),
        coin.turn + part * 9,
        1 - part ** 3,
      )
      return true
    })
  }

  private paintSparks(passed: number, night: number): void {
    const { pen } = this
    if (!pen) return
    this.sparks = this.sparks.filter((spark) => {
      spark.age += passed
      const part = spark.age / spark.life
      if (part >= 1) return false
      spark.dy += (54 / this.scale) * passed
      spark.x += spark.dx * passed
      spark.y += spark.dy * passed
      const radius = spark.radius * (1.6 - part * 0.7)
      pen.save()
      if (night > 0.4) pen.globalCompositeOperation = 'lighter'
      pen.globalAlpha = (1 - part) * 0.95
      pen.drawImage(glowPicture(), spark.x - radius, spark.y - radius, radius * 2, radius * 2)
      pen.restore()
      return true
    })
  }
}
