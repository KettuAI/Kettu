// Static 9-slice SVG perimeter alpha masks for `SurfaceLight`.
//
// Blurring a hollow rectangular border with CSS `filter: blur()` stacks roughly 1.75× brighter at
// 90° corners where two perpendicular edges overlap, and forces per-frame Gaussian blur work as
// the conic gradient rotates. Pre-building an equidistant concentric 9-slice mask keeps edge and
// corner intensity mathematically uniform for both square and rounded corners while letting the
// rotating gradient composite as a single GPU transform pass.

export type CornerRadii = readonly [number, number, number, number]

export interface PerimeterMask {
  url: string
  slice: number
  widthPx: number
}

const SLICE = 48
const DEFAULT_SHEET_RADIUS_PX = 10
const MAX_CORNER_RADIUS_PX = 48
const maskCache = new Map<string, PerimeterMask>()

function quantizeRadius(px: number): number {
  if (!Number.isFinite(px) || px <= 0) return 0
  return Math.min(MAX_CORNER_RADIUS_PX, Math.round(px / 2) * 2)
}

function parseSingleRadius(token: string): number {
  const trimmed = token.trim()
  if (trimmed === '0' || trimmed === '0px') return 0
  if (trimmed.includes('--sheet-inside-radius')) return DEFAULT_SHEET_RADIUS_PX
  const match = /^([0-9]+(?:\.[0-9]+)?)px$/i.exec(trimmed)
  if (!match) return 0
  return quantizeRadius(Number(match[1]))
}

/** Parses a `SurfaceLight` `radius` prop (`number` or CSS `border-radius` shorthand) into `[tl, tr, br, bl]` px. */
export function resolveCornerRadii(radius: number | string): CornerRadii {
  if (typeof radius === 'number') {
    const r = quantizeRadius(radius)
    return [r, r, r, r]
  }
  const parts = radius.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return [0, 0, 0, 0]
  if (parts.length === 1) {
    const r = parseSingleRadius(parts[0]!)
    return [r, r, r, r]
  }
  if (parts.length === 2) {
    const a = parseSingleRadius(parts[0]!)
    const b = parseSingleRadius(parts[1]!)
    return [a, b, a, b]
  }
  if (parts.length === 3) {
    const a = parseSingleRadius(parts[0]!)
    const b = parseSingleRadius(parts[1]!)
    const c = parseSingleRadius(parts[2]!)
    return [a, b, c, b]
  }
  return [
    parseSingleRadius(parts[0]!),
    parseSingleRadius(parts[1]!),
    parseSingleRadius(parts[2]!),
    parseSingleRadius(parts[3]!),
  ]
}

function roundedRectPath(x: number, y: number, w: number, h: number, radii: CornerRadii): string {
  const cap = Math.min(w / 2, h / 2)
  const tl = Math.max(0, Math.min(radii[0], cap))
  const tr = Math.max(0, Math.min(radii[1], cap))
  const br = Math.max(0, Math.min(radii[2], cap))
  const bl = Math.max(0, Math.min(radii[3], cap))
  if (tl < 0.05 && tr < 0.05 && br < 0.05 && bl < 0.05) {
    return `M${x.toFixed(2)},${y.toFixed(2)}H${(x + w).toFixed(2)}V${(y + h).toFixed(2)}H${x.toFixed(2)}Z`
  }
  const n = (v: number): string => v.toFixed(2)
  return (
    `M${n(x + tl)},${n(y)}` +
    `H${n(x + w - tr)}` +
    (tr >= 0.05 ? `A${n(tr)},${n(tr)} 0 0 1 ${n(x + w)},${n(y + tr)}` : '') +
    `V${n(y + h - br)}` +
    (br >= 0.05 ? `A${n(br)},${n(br)} 0 0 1 ${n(x + w - br)},${n(y + h)}` : '') +
    `H${n(x + bl)}` +
    (bl >= 0.05 ? `A${n(bl)},${n(bl)} 0 0 1 ${n(x)},${n(y + h - bl)}` : '') +
    `V${n(y + tl)}` +
    (tl >= 0.05 ? `A${n(tl)},${n(tl)} 0 0 1 ${n(x + tl)},${n(y)}` : '') +
    'Z'
  )
}

/**
 * Returns a cached 100×100 9-slice SVG mask for `inside` placement.
 * Every concentric band has exact distance `d` from both straight edges and rounded/square corners,
 * with progressive subtle inner softening on square corners to prevent 45° Mach creases.
 */
export function insidePerimeterMask(
  depthPx: number,
  radii: CornerRadii,
  curvePow = 2.15,
): PerimeterMask {
  const maxR = Math.max(...radii)
  const key = `in:${depthPx}:${radii.join(',')}:${curvePow}`
  const cached = maskCache.get(key)
  if (cached) return cached

  const widthPx = depthPx + maxR
  const unitPerPx = SLICE / widthPx
  const depthU = depthPx * unitPerPx
  const outerRadiiU: CornerRadii = [
    radii[0] * unitPerPx,
    radii[1] * unitPerPx,
    radii[2] * unitPerPx,
    radii[3] * unitPerPx,
  ]

  const steps = depthPx <= 8 ? 14 : 22
  const layers: { d: number; target: number }[] = []
  for (let i = 0; i < steps; i++) {
    const t = (i + 1) / steps
    const d = Math.max(0.4, depthU * Math.pow(t, 1.38))
    const u = Math.min(1, d / depthU)
    const target = Math.max(0, Math.pow(1 - u, curvePow))
    layers.push({ d, target })
  }
  layers.sort((a, b) => b.d - a.d)

  let prev = 0
  const paths: string[] = []
  for (const { d, target } of layers) {
    if (target <= prev + 0.0005) continue
    const p = Math.min(1, (target - prev) / (1 - prev))
    prev = target
    const innerR = (outerU: number): number =>
      outerU > 0.05
        ? d < outerU
          ? outerU - d
          : Math.min(8, (d - outerU) * 0.24)
        : Math.min(8, Math.max(0, d - 1.5) * 0.24)
    const inner = roundedRectPath(d, d, 100 - 2 * d, 100 - 2 * d, [
      innerR(outerRadiiU[0]),
      innerR(outerRadiiU[1]),
      innerR(outerRadiiU[2]),
      innerR(outerRadiiU[3]),
    ])
    // Extend outer fill beyond 0..100 so static micro-blur never darkens the outer 0px edge.
    paths.push(
      `<path d="M-12,-12H112V112H-12Z ${inner}" fill="#fff" fill-rule="evenodd" fill-opacity="${p.toFixed(4)}"/>`,
    )
  }

  const blur = depthPx <= 8 ? 0.65 : 1.0
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">` +
    `<defs><filter id="b" x="-15%" y="-15%" width="130%" height="130%"><feGaussianBlur stdDeviation="${blur}"/></filter>` +
    `<clipPath id="c"><rect width="100" height="100"/></clipPath></defs>` +
    `<g clip-path="url(#c)"><g filter="url(#b)">${paths.join('')}</g></g></svg>`

  const mask: PerimeterMask = {
    url: `url("data:image/svg+xml,${encodeURIComponent(svg)}")`,
    slice: SLICE,
    widthPx,
  }
  maskCache.set(key, mask)
  return mask
}

/**
 * Returns a cached 100×100 9-slice SVG mask for `outside` placement around a rounded surface.
 * Uses exact parallel-offset rounded rectangles (`rx = baseR + d`) so exterior corners decay at
 * the exact same rate as straight edges.
 */
export function outsidePerimeterMask(
  reachPx: number,
  radii: CornerRadii,
  curvePow = 2.1,
): PerimeterMask {
  const maxR = Math.max(...radii)
  const key = `out:${reachPx}:${radii.join(',')}:${curvePow}`
  const cached = maskCache.get(key)
  if (cached) return cached

  const widthPx = reachPx + maxR
  const unitPerPx = SLICE / widthPx
  const reachU = reachPx * unitPerPx
  const baseRadiiU: CornerRadii = [
    radii[0] * unitPerPx,
    radii[1] * unitPerPx,
    radii[2] * unitPerPx,
    radii[3] * unitPerPx,
  ]

  const steps = reachPx <= 10 ? 14 : 20
  const layers: { d: number; target: number }[] = []
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const d = reachU * Math.pow(t, 1.35)
    const u = reachU > 0 ? Math.min(1, d / reachU) : 1
    const target = Math.max(0, Math.pow(1 - u, curvePow))
    layers.push({ d, target })
  }
  layers.sort((a, b) => b.d - a.d)

  let prev = 0
  const paths: string[] = []
  for (const { d, target } of layers) {
    if (target <= prev + 0.0005) continue
    const p = Math.min(1, (target - prev) / (1 - prev))
    prev = target
    const pad = Math.max(0, reachU - d)
    const size = 100 - 2 * pad
    const path = roundedRectPath(pad, pad, size, size, [
      baseRadiiU[0] + d,
      baseRadiiU[1] + d,
      baseRadiiU[2] + d,
      baseRadiiU[3] + d,
    ])
    paths.push(`<path d="${path}" fill="#fff" fill-opacity="${p.toFixed(4)}"/>`)
  }

  const blur = reachPx <= 10 ? 0.75 : 1.1
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">` +
    `<defs><filter id="b"><feGaussianBlur stdDeviation="${blur}"/></filter></defs>` +
    `<g filter="url(#b)">${paths.join('')}</g></svg>`

  const mask: PerimeterMask = {
    url: `url("data:image/svg+xml,${encodeURIComponent(svg)}")`,
    slice: SLICE,
    widthPx,
  }
  maskCache.set(key, mask)
  return mask
}

/** Inline style applying a 9-slice perimeter mask to a `.ctl-light__veil` element. */
export function maskBoxStyle(mask: PerimeterMask): Record<string, string> {
  const value = `${mask.url} ${mask.slice} fill / ${mask.widthPx}px / 0 stretch`
  return {
    WebkitMaskBoxImage: value,
    maskBorder: value,
  }
}
