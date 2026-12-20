// Declarative zero-script motion rig contract and Tier 1 static validator for Bot avatar packs.
// Pure JSON data only (no scripts, no external URLs, strict numeric and size bounds).
// Powers 60fps continuous bone, eye, mouth, visor, and prop motion across all 5 Bot states.

export const AVATAR_RIG_VERSION = 1
export const AVATAR_RIG_MAX_BYTES = 28 * 1024
export const AVATAR_RIG_MAX_DEPTH = 4
export const AVATAR_RIG_MAX_NODES = 140
export const AVATAR_RIG_MAX_ASSETS = 16

export type AvatarRigState = 'idle' | 'working' | 'needs' | 'paused' | 'done'

export const AVATAR_RIG_STATES: readonly AvatarRigState[] = [
  'idle',
  'working',
  'needs',
  'paused',
  'done',
]

export type AvatarRigPaperTone =
  'l' | 'ml' | 'm' | 'md' | 'd' | 'dd' | 'w' | 'w2' | 'ink' | 'beak' | 'spout'

export type AvatarRigBg = string | { linear: [string, string] } | { radial: [string, string] }

export interface AvatarRigDef {
  id: string
  kind: 'linear' | 'radial'
  stops: Array<{ at: number; color: string; op?: number }>
  x1?: number
  y1?: number
  x2?: number
  y2?: number
  cx?: number
  cy?: number
  r?: number
}

export type AvatarRigShape =
  | {
      k: 'poly'
      pts: string
      fill?: string
      stroke?: string
      sw?: number
      op?: number
    }
  | {
      k: 'path'
      d: string
      fill?: string
      stroke?: string
      sw?: number
      dash?: string
      op?: number
    }
  | {
      k: 'rect'
      x: number
      y: number
      w: number
      h: number
      rx?: number
      fill?: string
      stroke?: string
      sw?: number
      op?: number
    }
  | {
      k: 'circle'
      cx: number
      cy: number
      r: number
      fill?: string
      stroke?: string
      sw?: number
      op?: number
    }
  | {
      k: 'ellipse'
      cx: number
      cy: number
      rx: number
      ry: number
      rot?: number
      fill?: string
      stroke?: string
      sw?: number
      op?: number
    }
  | {
      k: 'sprite'
      /** Relative asset path under `assets/` (in pack) or local Bot file name (after copy). */
      asset: string
      x: number
      y: number
      w: number
      h: number
      op?: number
    }
  | {
      k: 'wave'
      kind: 'ghost' | 'jelly'
      cx: number
      cy: number
      scale: number
      fill: string
      pausedFill?: string
    }
  | {
      k: 'pixels'
      /** Compact grid rows (each character indexes `palette`; `.` or missing = transparent). */
      rows: string[]
      palette: Record<string, string>
      cell?: number
      ox?: number
      oy?: number
    }

export interface AvatarRigPose {
  tx?: number
  ty?: number
  rot?: number
  sx?: number
  sy?: number
  op?: number
  desat?: number
}

export interface AvatarRigLoop {
  bobX?: number
  bobY?: number
  rot?: number
  scaleY?: number
  hop?: number
  freq?: number
  phase?: number
}

export interface AvatarRigPart {
  id: string
  /** Pivot point `[ox, oy]` in viewBox coordinates. */
  o: [number, number]
  /** Optional placement relative to body shapes (`back` draws behind body shapes, default `front`). */
  layer?: 'back' | 'front'
  /** Optional secondary follow-through lag in seconds (0..0.25). */
  lag?: number
  shapes: AvatarRigShape[]
  pose?: Partial<Record<AvatarRigState, AvatarRigPose>>
  loop?: Partial<Record<AvatarRigState, AvatarRigLoop>>
  parts?: AvatarRigPart[]
}

export interface AvatarRigBody {
  /** Root pivot `[ox, oy]` in viewBox coordinates. */
  o: [number, number]
  shapes: AvatarRigShape[]
  pose?: Partial<Record<AvatarRigState, AvatarRigPose>>
  loop?: Partial<Record<AvatarRigState, AvatarRigLoop>>
}

export type AvatarRigFace =
  | {
      kind: 'pill-morph' | 'felt-morph'
      /** Cutout/fill color for `pill-morph` (ignored by 3D cream wool-felt `felt-morph`). */
      fill?: string
      ex: number
      ey: number
      sp: number
      eyeScale?: number
      idleTilt: [number, number]
      parentPart?: string
    }
  | {
      kind: 'dual-arc'
      style: 'origami' | 'linecraft' | 'clay'
      lx: number
      rx: number
      cy: number
      r: number
      onDark?: boolean
      parentPart?: string
      mouth?: { cx: number; cy: number; onDark?: boolean }
      cheeks?: { lx: number; rx: number; cy: number }
      goggles?: { x: number; y: number; w: number; h: number; clipD?: string }
      scanline?: { x1: number; x2: number; y: number }
    }
  | {
      kind: 'pixel-face'
      /** Base pixel grid offset/cell size (default 8). */
      cell?: number
      /** State overlay pixel rows `[y, x, pattern]` using `palette` (applied over base pixels). */
      palette: Record<string, string>
      /** Blink eye strip `[x, y, w, h, fill]` shown during natural idle blinks and state-switch blink. */
      blink?: { rects: Array<[number, number, number, number, string]> }
      /** Sweeping cyan holographic visor bar in `working` state. */
      visor?: { x: number; y: number; w: number; h: number; fill: string; glint?: string }
      /** Per-state pixel overlay patches `[row, col, chars]` (0..15 grid). */
      states: Partial<Record<AvatarRigState, Array<[number, number, string]>>>
      parentPart?: string
    }

export interface AvatarRigAccent {
  o: [number, number]
  anim: 'bob' | 'pulse' | 'drift' | 'spin' | 'flicker' | 'burst'
  delay?: number
  speed?: number
  amp?: number
  shapes: AvatarRigShape[]
}

export interface AvatarRig {
  v: 1
  box: [number, number, number, number]
  crisp?: boolean
  bg?: AvatarRigBg
  shadow?: { cx: number; cy: number; rx: number; ry: number; fill: string; op?: number }
  backdrop?: AvatarRigShape[]
  defs?: AvatarRigDef[]
  body: AvatarRigBody
  parts?: AvatarRigPart[]
  face?: AvatarRigFace
  accents?: Partial<Record<AvatarRigState, AvatarRigAccent[]>>
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const PAPER_COLOR_RE = /^paper:(?:l|ml|m|md|d|dd|w|w2|ink|beak|spout)$/
const LOCAL_URL_RE = /^url\(#([a-z][a-z0-9_-]{0,31})\)$/i
const SAFE_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/i
const PATH_D_RE = /^[0-9eE.,\s+-MmLlHhVvCcSsQqTtAaZz]+$/
const POINTS_RE = /^[0-9eE.,\s+-]+$/
const DASH_RE = /^[0-9.\s,]+$/
const LOCAL_FILE_RE = /^[a-z0-9._-]+\.(?:png|webp|svg)$/i

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function num(v: unknown, lo: number, hi: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) return null
  return v
}

function safeColor(v: unknown, defIds: Set<string>, allowNone = true): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (allowNone && s === 'none') return 'none'
  if (HEX_COLOR_RE.test(s) || PAPER_COLOR_RE.test(s)) return s
  const m = LOCAL_URL_RE.exec(s)
  if (m && defIds.has(m[1]!)) return `url(#${m[1]!})`
  return null
}

function normalizePackAsset(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\.\//, '')
  if (!trimmed || trimmed.includes('\\') || trimmed.startsWith('/')) return null
  const parts = trimmed.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null
  if (parts[0] !== 'assets') return null
  return parts.join('/')
}

export interface ValidateAvatarRigOptions {
  /** Allowed pack asset paths (`assets/...`). When omitted, local copied filenames (`avatar-rig-*.webp`) are validated instead. */
  allowedPackAssets?: ReadonlyMap<string, unknown> | ReadonlySet<string>
  /** When true, accepts self-contained Bot folder asset filenames (`avatar-rig-0.webp`) rather than `assets/...`. */
  localBotFiles?: boolean
}

export type ValidateAvatarRigResult =
  { ok: true; rig: AvatarRig; assets: string[] } | { ok: false; message: string }

/** Strictly validates a declarative zero-script `AvatarRig` JSON object. */
export function validateAvatarRig(
  raw: unknown,
  options: ValidateAvatarRigOptions = {},
): ValidateAvatarRigResult {
  if (!isObj(raw)) return { ok: false, message: 'rig must be a JSON object.' }
  let serializedLen: number
  try {
    serializedLen = JSON.stringify(raw).length
  } catch {
    return { ok: false, message: 'rig must be serializable JSON.' }
  }
  if (serializedLen > AVATAR_RIG_MAX_BYTES) {
    return {
      ok: false,
      message: `rig exceeds the ${AVATAR_RIG_MAX_BYTES / 1024} KB per-avatar limit.`,
    }
  }
  if (raw.v !== AVATAR_RIG_VERSION) {
    return { ok: false, message: `rig.v must be ${AVATAR_RIG_VERSION}.` }
  }
  if (!Array.isArray(raw.box) || raw.box.length !== 4) {
    return { ok: false, message: 'rig.box must be a 4-number [x, y, w, h] tuple.' }
  }
  const bx = num(raw.box[0], -500, 500)
  const by = num(raw.box[1], -500, 500)
  const bw = num(raw.box[2], 16, 1024)
  const bh = num(raw.box[3], 16, 1024)
  if (bx === null || by === null || bw === null || bh === null) {
    return { ok: false, message: 'rig.box contains invalid viewBox dimensions.' }
  }

  const defIds = new Set<string>()
  const defs: AvatarRigDef[] = []
  if (raw.defs !== undefined) {
    if (!Array.isArray(raw.defs) || raw.defs.length > 16) {
      return { ok: false, message: 'rig.defs must be an array of at most 16 gradients.' }
    }
    for (const d of raw.defs) {
      if (!isObj(d) || typeof d.id !== 'string' || !SAFE_ID_RE.test(d.id)) {
        return { ok: false, message: 'rig.defs entries must have a valid id.' }
      }
      if (d.kind !== 'linear' && d.kind !== 'radial') {
        return { ok: false, message: `rig.defs.${d.id}.kind must be "linear" or "radial".` }
      }
      if (!Array.isArray(d.stops) || d.stops.length < 2 || d.stops.length > 8) {
        return { ok: false, message: `rig.defs.${d.id}.stops must have 2–8 stops.` }
      }
      const stops: AvatarRigDef['stops'] = []
      for (const st of d.stops) {
        if (!isObj(st)) return { ok: false, message: `Invalid gradient stop in ${d.id}.` }
        const at = num(st.at, 0, 100)
        const col = safeColor(st.color, new Set(), false)
        const op = st.op === undefined ? undefined : num(st.op, 0, 1)
        if (at === null || !col || (st.op !== undefined && op === null)) {
          return { ok: false, message: `Invalid stop values in gradient ${d.id}.` }
        }
        stops.push({ at, color: col, ...(op !== undefined && op !== null ? { op } : {}) })
      }
      defIds.add(d.id)
      const def: AvatarRigDef = { id: d.id, kind: d.kind, stops }
      for (const k of ['x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r'] as const) {
        if (d[k] !== undefined) {
          const val = num(d[k], -200, 200)
          if (val === null) return { ok: false, message: `Invalid ${k} in gradient ${d.id}.` }
          def[k] = val
        }
      }
      defs.push(def)
    }
  }

  let bg: AvatarRigBg | undefined
  if (raw.bg !== undefined) {
    if (typeof raw.bg === 'string') {
      const col = safeColor(raw.bg, defIds, false)
      if (!col) return { ok: false, message: 'rig.bg color is invalid.' }
      bg = col
    } else if (isObj(raw.bg)) {
      const lin = raw.bg.linear
      const rad = raw.bg.radial
      if (Array.isArray(lin) && lin.length === 2) {
        const c0 = safeColor(lin[0], defIds, false)
        const c1 = safeColor(lin[1], defIds, false)
        if (!c0 || !c1) return { ok: false, message: 'rig.bg.linear colors are invalid.' }
        bg = { linear: [c0, c1] }
      } else if (Array.isArray(rad) && rad.length === 2) {
        const c0 = safeColor(rad[0], defIds, false)
        const c1 = safeColor(rad[1], defIds, false)
        if (!c0 || !c1) return { ok: false, message: 'rig.bg.radial colors are invalid.' }
        bg = { radial: [c0, c1] }
      } else {
        return { ok: false, message: 'rig.bg must be a color string or { linear | radial }.' }
      }
    } else {
      return { ok: false, message: 'rig.bg is invalid.' }
    }
  }

  let shadow: AvatarRig['shadow']
  if (raw.shadow !== undefined) {
    if (!isObj(raw.shadow)) return { ok: false, message: 'rig.shadow must be an object.' }
    const cx = num(raw.shadow.cx, -500, 1000)
    const cy = num(raw.shadow.cy, -500, 1000)
    const rx = num(raw.shadow.rx, 1, 500)
    const ry = num(raw.shadow.ry, 0.5, 500)
    const fill = safeColor(raw.shadow.fill, defIds, false)
    const op = raw.shadow.op === undefined ? undefined : num(raw.shadow.op, 0, 1)
    if (
      cx === null ||
      cy === null ||
      rx === null ||
      ry === null ||
      !fill ||
      (raw.shadow.op !== undefined && op === null)
    ) {
      return { ok: false, message: 'rig.shadow has invalid geometry or fill.' }
    }
    shadow = { cx, cy, rx, ry, fill, ...(op !== undefined && op !== null ? { op } : {}) }
  }

  let nodeCount = 0
  const assetSet = new Set<string>()
  const validateAssetRef = (ref: unknown): string | null => {
    if (typeof ref !== 'string') return null
    if (options.localBotFiles) {
      if (!LOCAL_FILE_RE.test(ref)) return null
      assetSet.add(ref)
      return ref
    }
    const norm = normalizePackAsset(ref)
    if (!norm) return null
    if (options.allowedPackAssets) {
      const ok =
        options.allowedPackAssets instanceof Map
          ? options.allowedPackAssets.has(norm)
          : options.allowedPackAssets.has(norm)
      if (!ok) return null
    }
    assetSet.add(norm)
    return norm
  }

  const validateShape = (s: unknown): AvatarRigShape | string => {
    nodeCount++
    if (nodeCount > AVATAR_RIG_MAX_NODES) {
      return `rig exceeds the maximum of ${AVATAR_RIG_MAX_NODES} graphic nodes.`
    }
    if (!isObj(s) || typeof s.k !== 'string') return 'Invalid rig shape object.'
    const fill = s.fill === undefined ? undefined : safeColor(s.fill, defIds)
    const stroke = s.stroke === undefined ? undefined : safeColor(s.stroke, defIds)
    const sw = s.sw === undefined ? undefined : num(s.sw, 0, 40)
    const op = s.op === undefined ? undefined : num(s.op, 0, 1)
    if (
      (s.fill !== undefined && fill === null) ||
      (s.stroke !== undefined && stroke === null) ||
      (s.sw !== undefined && sw === null) ||
      (s.op !== undefined && op === null)
    ) {
      return `Invalid paint/stroke attribute on shape ${s.k}.`
    }
    const paint = {
      ...(fill ? { fill } : {}),
      ...(stroke ? { stroke } : {}),
      ...(sw !== undefined && sw !== null ? { sw } : {}),
      ...(op !== undefined && op !== null ? { op } : {}),
    }

    if (s.k === 'poly') {
      if (
        typeof s.pts !== 'string' ||
        s.pts.length === 0 ||
        s.pts.length > 512 ||
        !POINTS_RE.test(s.pts)
      ) {
        return 'Invalid polygon points in rig.'
      }
      return { k: 'poly', pts: s.pts.trim(), ...paint }
    }
    if (s.k === 'path') {
      if (
        typeof s.d !== 'string' ||
        s.d.length === 0 ||
        s.d.length > 4096 ||
        !PATH_D_RE.test(s.d)
      ) {
        return 'Invalid SVG path data in rig.'
      }
      const dash =
        s.dash === undefined
          ? undefined
          : typeof s.dash === 'string' && s.dash.length <= 32 && DASH_RE.test(s.dash)
            ? s.dash.trim()
            : null
      if (dash === null) return 'Invalid stroke dasharray in rig.'
      return { k: 'path', d: s.d.trim(), ...(dash ? { dash } : {}), ...paint }
    }
    if (s.k === 'rect') {
      const x = num(s.x, -500, 1000)
      const y = num(s.y, -500, 1000)
      const w = num(s.w, 0, 1024)
      const h = num(s.h, 0, 1024)
      const rx = s.rx === undefined ? undefined : num(s.rx, 0, 512)
      if (
        x === null ||
        y === null ||
        w === null ||
        h === null ||
        (s.rx !== undefined && rx === null)
      ) {
        return 'Invalid rect geometry in rig.'
      }
      return { k: 'rect', x, y, w, h, ...(rx !== undefined && rx !== null ? { rx } : {}), ...paint }
    }
    if (s.k === 'circle') {
      const cx = num(s.cx, -500, 1000)
      const cy = num(s.cy, -500, 1000)
      const r = num(s.r, 0, 512)
      if (cx === null || cy === null || r === null) return 'Invalid circle geometry in rig.'
      return { k: 'circle', cx, cy, r, ...paint }
    }
    if (s.k === 'ellipse') {
      const cx = num(s.cx, -500, 1000)
      const cy = num(s.cy, -500, 1000)
      const rx = num(s.rx, 0, 512)
      const ry = num(s.ry, 0, 512)
      const rot = s.rot === undefined ? undefined : num(s.rot, -360, 360)
      if (
        cx === null ||
        cy === null ||
        rx === null ||
        ry === null ||
        (s.rot !== undefined && rot === null)
      ) {
        return 'Invalid ellipse geometry in rig.'
      }
      return {
        k: 'ellipse',
        cx,
        cy,
        rx,
        ry,
        ...(rot !== undefined && rot !== null ? { rot } : {}),
        ...paint,
      }
    }
    if (s.k === 'sprite') {
      const asset = validateAssetRef(s.asset)
      const x = num(s.x, -500, 1000)
      const y = num(s.y, -500, 1000)
      const w = num(s.w, 1, 1024)
      const h = num(s.h, 1, 1024)
      if (!asset || x === null || y === null || w === null || h === null) {
        return `Invalid or missing sprite asset reference (${String(s.asset)}).`
      }
      return { k: 'sprite', asset, x, y, w, h, ...(op !== undefined && op !== null ? { op } : {}) }
    }
    if (s.k === 'wave') {
      if (s.kind !== 'ghost' && s.kind !== 'jelly') return 'Invalid wave shape kind.'
      const cx = num(s.cx, -500, 1000)
      const cy = num(s.cy, -500, 1000)
      const scale = num(s.scale, 8, 256)
      const wf = safeColor(s.fill, defIds, false)
      const pf = s.pausedFill === undefined ? undefined : safeColor(s.pausedFill, defIds, false)
      if (
        cx === null ||
        cy === null ||
        scale === null ||
        !wf ||
        (s.pausedFill !== undefined && !pf)
      ) {
        return 'Invalid wave shape parameters.'
      }
      return { k: 'wave', kind: s.kind, cx, cy, scale, fill: wf, ...(pf ? { pausedFill: pf } : {}) }
    }
    if (s.k === 'pixels') {
      if (!Array.isArray(s.rows) || s.rows.length === 0 || s.rows.length > 24) {
        return 'Invalid pixels rows array.'
      }
      const rows: string[] = []
      for (const row of s.rows) {
        if (typeof row !== 'string' || row.length === 0 || row.length > 24) {
          return 'Invalid pixels row length.'
        }
        rows.push(row)
      }
      if (!isObj(s.palette)) return 'Invalid pixels palette.'
      const palette: Record<string, string> = {}
      for (const [k, v] of Object.entries(s.palette)) {
        if (k.length !== 1) return 'Pixel palette keys must be single characters.'
        const col = safeColor(v, new Set(), false)
        if (!col) return `Invalid pixel palette color for ${k}.`
        palette[k] = col
      }
      const cell = s.cell === undefined ? undefined : num(s.cell, 1, 32)
      const ox = s.ox === undefined ? undefined : num(s.ox, -128, 128)
      const oy = s.oy === undefined ? undefined : num(s.oy, -128, 128)
      if (
        (s.cell !== undefined && cell === null) ||
        (s.ox !== undefined && ox === null) ||
        (s.oy !== undefined && oy === null)
      ) {
        return 'Invalid pixels cell/offset values.'
      }
      return {
        k: 'pixels',
        rows,
        palette,
        ...(cell !== undefined && cell !== null ? { cell } : {}),
        ...(ox !== undefined && ox !== null ? { ox } : {}),
        ...(oy !== undefined && oy !== null ? { oy } : {}),
      }
    }
    return `Unsupported rig shape kind: ${s.k}.`
  }

  const validateShapes = (arr: unknown): AvatarRigShape[] | string => {
    if (!Array.isArray(arr) || arr.length > 64)
      return 'shapes must be an array of at most 64 items.'
    const out: AvatarRigShape[] = []
    for (const item of arr) {
      const checked = validateShape(item)
      if (typeof checked === 'string') return checked
      out.push(checked)
    }
    return out
  }

  const validatePoseMap = (
    rawMap: unknown,
  ): Partial<Record<AvatarRigState, AvatarRigPose>> | undefined | string => {
    if (rawMap === undefined) return undefined
    if (!isObj(rawMap)) return 'pose must be an object keyed by state.'
    const out: Partial<Record<AvatarRigState, AvatarRigPose>> = {}
    for (const [st, val] of Object.entries(rawMap)) {
      if (!(AVATAR_RIG_STATES as readonly string[]).includes(st)) {
        return `Unknown state in pose: ${st}.`
      }
      if (!isObj(val)) return `pose.${st} must be an object.`
      const pose: AvatarRigPose = {}
      const fields: Array<[keyof AvatarRigPose, number, number]> = [
        ['tx', -120, 120],
        ['ty', -120, 120],
        ['rot', -180, 180],
        ['sx', 0.1, 3],
        ['sy', 0.1, 3],
        ['op', 0, 1],
        ['desat', 0, 1],
      ]
      for (const [k, lo, hi] of fields) {
        if (val[k] !== undefined) {
          const v = num(val[k], lo, hi)
          if (v === null) return `Invalid pose.${st}.${k}.`
          pose[k] = v
        }
      }
      out[st as AvatarRigState] = pose
    }
    return out
  }

  const validateLoopMap = (
    rawMap: unknown,
  ): Partial<Record<AvatarRigState, AvatarRigLoop>> | undefined | string => {
    if (rawMap === undefined) return undefined
    if (!isObj(rawMap)) return 'loop must be an object keyed by state.'
    const out: Partial<Record<AvatarRigState, AvatarRigLoop>> = {}
    for (const [st, val] of Object.entries(rawMap)) {
      if (!(AVATAR_RIG_STATES as readonly string[]).includes(st)) {
        return `Unknown state in loop: ${st}.`
      }
      if (!isObj(val)) return `loop.${st} must be an object.`
      const loop: AvatarRigLoop = {}
      const fields: Array<[keyof AvatarRigLoop, number, number]> = [
        ['bobX', -40, 40],
        ['bobY', -40, 40],
        ['rot', -90, 90],
        ['scaleY', -0.35, 0.35],
        ['hop', 0, 30],
        ['freq', 0.1, 25],
        ['phase', -10, 10],
      ]
      for (const [k, lo, hi] of fields) {
        if (val[k] !== undefined) {
          const v = num(val[k], lo, hi)
          if (v === null) return `Invalid loop.${st}.${k}.`
          loop[k] = v
        }
      }
      out[st as AvatarRigState] = loop
    }
    return out
  }

  const validatePivot = (v: unknown): [number, number] | null => {
    if (!Array.isArray(v) || v.length !== 2) return null
    const ox = num(v[0], -500, 1000)
    const oy = num(v[1], -500, 1000)
    return ox !== null && oy !== null ? [ox, oy] : null
  }

  const partIds = new Set<string>()
  const validateParts = (arr: unknown, depth: number): AvatarRigPart[] | string => {
    if (depth > AVATAR_RIG_MAX_DEPTH)
      return `rig part nesting exceeds depth ${AVATAR_RIG_MAX_DEPTH}.`
    if (!Array.isArray(arr) || arr.length > 20) return 'parts must be an array of at most 20 parts.'
    const out: AvatarRigPart[] = []
    for (const p of arr) {
      if (!isObj(p) || typeof p.id !== 'string' || !SAFE_ID_RE.test(p.id)) {
        return 'Each rig part must have a valid id.'
      }
      if (partIds.has(p.id)) return `Duplicate rig part id: ${p.id}.`
      partIds.add(p.id)
      const o = validatePivot(p.o)
      if (!o) return `Part ${p.id} requires a valid pivot o: [x, y].`
      const shapes = validateShapes(p.shapes)
      if (typeof shapes === 'string') return shapes
      const pose = validatePoseMap(p.pose)
      if (typeof pose === 'string') return pose
      const loop = validateLoopMap(p.loop)
      if (typeof loop === 'string') return loop
      const lag = p.lag === undefined ? undefined : num(p.lag, 0, 0.3)
      if (p.lag !== undefined && lag === null) return `Invalid lag on part ${p.id}.`
      const layer =
        p.layer === undefined
          ? undefined
          : p.layer === 'back' || p.layer === 'front'
            ? p.layer
            : null
      if (layer === null) return `Invalid layer on part ${p.id}.`
      let subParts: AvatarRigPart[] | undefined
      if (p.parts !== undefined) {
        const sub = validateParts(p.parts, depth + 1)
        if (typeof sub === 'string') return sub
        subParts = sub
      }
      out.push({
        id: p.id,
        o,
        ...(layer ? { layer } : {}),
        ...(lag !== undefined && lag !== null ? { lag } : {}),
        shapes,
        ...(pose ? { pose } : {}),
        ...(loop ? { loop } : {}),
        ...(subParts ? { parts: subParts } : {}),
      })
    }
    return out
  }

  let backdrop: AvatarRigShape[] | undefined
  if (raw.backdrop !== undefined) {
    const checked = validateShapes(raw.backdrop)
    if (typeof checked === 'string') return { ok: false, message: checked }
    backdrop = checked
  }

  if (!isObj(raw.body)) return { ok: false, message: 'rig.body is required.' }
  const bodyO = validatePivot(raw.body.o)
  if (!bodyO) return { ok: false, message: 'rig.body.o must be a valid [x, y] pivot.' }
  const bodyShapes = validateShapes(raw.body.shapes)
  if (typeof bodyShapes === 'string') return { ok: false, message: bodyShapes }
  const bodyPose = validatePoseMap(raw.body.pose)
  if (typeof bodyPose === 'string') return { ok: false, message: bodyPose }
  const bodyLoop = validateLoopMap(raw.body.loop)
  if (typeof bodyLoop === 'string') return { ok: false, message: bodyLoop }
  const body: AvatarRigBody = {
    o: bodyO,
    shapes: bodyShapes,
    ...(bodyPose ? { pose: bodyPose } : {}),
    ...(bodyLoop ? { loop: bodyLoop } : {}),
  }

  let parts: AvatarRigPart[] | undefined
  if (raw.parts !== undefined) {
    const checked = validateParts(raw.parts, 1)
    if (typeof checked === 'string') return { ok: false, message: checked }
    parts = checked
  }

  let face: AvatarRigFace | undefined
  if (raw.face !== undefined) {
    if (!isObj(raw.face) || typeof raw.face.kind !== 'string') {
      return { ok: false, message: 'rig.face must be a typed face object.' }
    }
    const parentPart =
      raw.face.parentPart === undefined
        ? undefined
        : typeof raw.face.parentPart === 'string' && partIds.has(raw.face.parentPart)
          ? raw.face.parentPart
          : null
    if (parentPart === null)
      return { ok: false, message: 'rig.face.parentPart references unknown part.' }

    if (raw.face.kind === 'pill-morph' || raw.face.kind === 'felt-morph') {
      const ex = num(raw.face.ex, -200, 400)
      const ey = num(raw.face.ey, -200, 400)
      const sp = num(raw.face.sp, 4, 120)
      const eyeScale = raw.face.eyeScale === undefined ? undefined : num(raw.face.eyeScale, 0.4, 2)
      const fill = raw.face.fill === undefined ? undefined : safeColor(raw.face.fill, defIds, false)
      if (
        ex === null ||
        ey === null ||
        sp === null ||
        (raw.face.eyeScale !== undefined && eyeScale === null) ||
        (raw.face.fill !== undefined && !fill) ||
        !Array.isArray(raw.face.idleTilt) ||
        raw.face.idleTilt.length !== 2
      ) {
        return { ok: false, message: `Invalid rig.face (${raw.face.kind}) geometry.` }
      }
      const t0 = num(raw.face.idleTilt[0], -45, 45)
      const t1 = num(raw.face.idleTilt[1], -45, 45)
      if (t0 === null || t1 === null) return { ok: false, message: 'Invalid rig.face.idleTilt.' }
      face = {
        kind: raw.face.kind,
        ...(fill ? { fill } : {}),
        ex,
        ey,
        sp,
        ...(eyeScale !== undefined && eyeScale !== null ? { eyeScale } : {}),
        idleTilt: [t0, t1],
        ...(parentPart ? { parentPart } : {}),
      }
    } else if (raw.face.kind === 'dual-arc') {
      const style = raw.face.style
      if (style !== 'origami' && style !== 'linecraft' && style !== 'clay') {
        return { ok: false, message: 'rig.face.style must be origami, linecraft, or clay.' }
      }
      const lx = num(raw.face.lx, -100, 300)
      const rx = num(raw.face.rx, -100, 300)
      const cy = num(raw.face.cy, -100, 300)
      const r = num(raw.face.r, 0.5, 40)
      if (lx === null || rx === null || cy === null || r === null) {
        return { ok: false, message: 'Invalid rig.face (dual-arc) coordinates.' }
      }
      let mouth: { cx: number; cy: number; onDark?: boolean } | undefined
      if (raw.face.mouth !== undefined) {
        if (!isObj(raw.face.mouth)) return { ok: false, message: 'Invalid rig.face.mouth.' }
        const mcx = num(raw.face.mouth.cx, -100, 300)
        const mcy = num(raw.face.mouth.cy, -100, 300)
        if (mcx === null || mcy === null)
          return { ok: false, message: 'Invalid rig.face.mouth coords.' }
        mouth = { cx: mcx, cy: mcy, ...(raw.face.mouth.onDark === true ? { onDark: true } : {}) }
      }
      let cheeks: { lx: number; rx: number; cy: number } | undefined
      if (raw.face.cheeks !== undefined) {
        if (!isObj(raw.face.cheeks)) return { ok: false, message: 'Invalid rig.face.cheeks.' }
        const clx = num(raw.face.cheeks.lx, -100, 300)
        const crx = num(raw.face.cheeks.rx, -100, 300)
        const ccy = num(raw.face.cheeks.cy, -100, 300)
        if (clx === null || crx === null || ccy === null) {
          return { ok: false, message: 'Invalid rig.face.cheeks coords.' }
        }
        cheeks = { lx: clx, rx: crx, cy: ccy }
      }
      let goggles: { x: number; y: number; w: number; h: number; clipD?: string } | undefined
      if (raw.face.goggles !== undefined) {
        if (!isObj(raw.face.goggles)) return { ok: false, message: 'Invalid rig.face.goggles.' }
        const gx = num(raw.face.goggles.x, -100, 300)
        const gy = num(raw.face.goggles.y, -100, 300)
        const gw = num(raw.face.goggles.w, 8, 200)
        const gh = num(raw.face.goggles.h, 4, 80)
        const clipD =
          raw.face.goggles.clipD === undefined
            ? undefined
            : typeof raw.face.goggles.clipD === 'string' &&
                raw.face.goggles.clipD.length <= 2048 &&
                PATH_D_RE.test(raw.face.goggles.clipD)
              ? raw.face.goggles.clipD.trim()
              : null
        if (gx === null || gy === null || gw === null || gh === null || clipD === null) {
          return { ok: false, message: 'Invalid rig.face.goggles geometry.' }
        }
        goggles = { x: gx, y: gy, w: gw, h: gh, ...(clipD ? { clipD } : {}) }
      }
      let scanline: { x1: number; x2: number; y: number } | undefined
      if (raw.face.scanline !== undefined) {
        if (!isObj(raw.face.scanline)) return { ok: false, message: 'Invalid rig.face.scanline.' }
        const x1 = num(raw.face.scanline.x1, -100, 300)
        const x2 = num(raw.face.scanline.x2, -100, 300)
        const y = num(raw.face.scanline.y, -100, 300)
        if (x1 === null || x2 === null || y === null) {
          return { ok: false, message: 'Invalid rig.face.scanline geometry.' }
        }
        scanline = { x1, x2, y }
      }
      face = {
        kind: 'dual-arc',
        style,
        lx,
        rx,
        cy,
        r,
        ...(raw.face.onDark === true ? { onDark: true } : {}),
        ...(parentPart ? { parentPart } : {}),
        ...(mouth ? { mouth } : {}),
        ...(cheeks ? { cheeks } : {}),
        ...(goggles ? { goggles } : {}),
        ...(scanline ? { scanline } : {}),
      }
    } else if (raw.face.kind === 'pixel-face') {
      const cell = raw.face.cell === undefined ? 8 : num(raw.face.cell, 1, 32)
      if (cell === null || !isObj(raw.face.palette) || !isObj(raw.face.states)) {
        return { ok: false, message: 'Invalid rig.face (pixel-face) configuration.' }
      }
      const palette: Record<string, string> = {}
      for (const [k, v] of Object.entries(raw.face.palette)) {
        if (k.length !== 1) return { ok: false, message: 'Pixel face palette keys must be 1 char.' }
        const col = safeColor(v, new Set(), false)
        if (!col) return { ok: false, message: `Invalid pixel face color ${k}.` }
        palette[k] = col
      }
      const states: Partial<Record<AvatarRigState, Array<[number, number, string]>>> = {}
      for (const [st, patches] of Object.entries(raw.face.states)) {
        if (
          !(AVATAR_RIG_STATES as readonly string[]).includes(st) ||
          !Array.isArray(patches) ||
          patches.length > 24
        ) {
          return { ok: false, message: `Invalid pixel-face state patches for ${st}.` }
        }
        const cleanPatches: Array<[number, number, string]> = []
        for (const p of patches) {
          if (!Array.isArray(p) || p.length !== 3) {
            return { ok: false, message: `Invalid pixel patch tuple in ${st}.` }
          }
          const r = num(p[0], 0, 23)
          const c = num(p[1], 0, 23)
          if (
            r === null ||
            c === null ||
            typeof p[2] !== 'string' ||
            p[2].length === 0 ||
            p[2].length > 24
          ) {
            return { ok: false, message: `Invalid pixel patch bounds in ${st}.` }
          }
          cleanPatches.push([Math.round(r), Math.round(c), p[2]])
        }
        states[st as AvatarRigState] = cleanPatches
      }
      let blink: { rects: Array<[number, number, number, number, string]> } | undefined
      if (raw.face.blink !== undefined) {
        if (
          !isObj(raw.face.blink) ||
          !Array.isArray(raw.face.blink.rects) ||
          raw.face.blink.rects.length > 8
        ) {
          return { ok: false, message: 'Invalid pixel-face blink rects.' }
        }
        const rects: Array<[number, number, number, number, string]> = []
        for (const r of raw.face.blink.rects) {
          if (!Array.isArray(r) || r.length !== 5)
            return { ok: false, message: 'Invalid blink rect.' }
          const rx = num(r[0], 0, 256)
          const ry = num(r[1], 0, 256)
          const rw = num(r[2], 1, 256)
          const rh = num(r[3], 1, 256)
          const col = safeColor(r[4], new Set(), false)
          if (rx === null || ry === null || rw === null || rh === null || !col) {
            return { ok: false, message: 'Invalid blink rect geometry or color.' }
          }
          rects.push([rx, ry, rw, rh, col])
        }
        blink = { rects }
      }
      let visor:
        { x: number; y: number; w: number; h: number; fill: string; glint?: string } | undefined
      if (raw.face.visor !== undefined) {
        if (!isObj(raw.face.visor)) return { ok: false, message: 'Invalid pixel-face visor.' }
        const vx = num(raw.face.visor.x, 0, 256)
        const vy = num(raw.face.visor.y, 0, 256)
        const vw = num(raw.face.visor.w, 1, 256)
        const vh = num(raw.face.visor.h, 1, 256)
        const vf = safeColor(raw.face.visor.fill, new Set(), false)
        const vg =
          raw.face.visor.glint === undefined
            ? undefined
            : safeColor(raw.face.visor.glint, new Set(), false)
        if (
          vx === null ||
          vy === null ||
          vw === null ||
          vh === null ||
          !vf ||
          (raw.face.visor.glint !== undefined && !vg)
        ) {
          return { ok: false, message: 'Invalid pixel-face visor geometry.' }
        }
        visor = { x: vx, y: vy, w: vw, h: vh, fill: vf, ...(vg ? { glint: vg } : {}) }
      }
      face = {
        kind: 'pixel-face',
        cell,
        palette,
        states,
        ...(blink ? { blink } : {}),
        ...(visor ? { visor } : {}),
        ...(parentPart ? { parentPart } : {}),
      }
    } else {
      return { ok: false, message: `Unsupported rig.face.kind: ${raw.face.kind}.` }
    }
  }

  let accents: Partial<Record<AvatarRigState, AvatarRigAccent[]>> | undefined
  if (raw.accents !== undefined) {
    if (!isObj(raw.accents)) return { ok: false, message: 'rig.accents must be an object.' }
    accents = {}
    for (const [st, list] of Object.entries(raw.accents)) {
      if (
        !(AVATAR_RIG_STATES as readonly string[]).includes(st) ||
        !Array.isArray(list) ||
        list.length > 8
      ) {
        return { ok: false, message: `Invalid rig.accents.${st}.` }
      }
      const cleanList: AvatarRigAccent[] = []
      for (const a of list) {
        if (!isObj(a)) return { ok: false, message: `Invalid accent in ${st}.` }
        const o = validatePivot(a.o)
        if (!o) return { ok: false, message: `Invalid accent pivot in ${st}.` }
        const anim = a.anim
        if (
          anim !== 'bob' &&
          anim !== 'pulse' &&
          anim !== 'drift' &&
          anim !== 'spin' &&
          anim !== 'flicker' &&
          anim !== 'burst'
        ) {
          return { ok: false, message: `Invalid accent anim in ${st}.` }
        }
        const shapes = validateShapes(a.shapes)
        if (typeof shapes === 'string') return { ok: false, message: shapes }
        const delay = a.delay === undefined ? undefined : num(a.delay, 0, 1)
        const speed = a.speed === undefined ? undefined : num(a.speed, 0.1, 30)
        const amp = a.amp === undefined ? undefined : num(a.amp, 0, 40)
        if (
          (a.delay !== undefined && delay === null) ||
          (a.speed !== undefined && speed === null) ||
          (a.amp !== undefined && amp === null)
        ) {
          return { ok: false, message: `Invalid accent timing in ${st}.` }
        }
        cleanList.push({
          o,
          anim,
          ...(delay !== undefined && delay !== null ? { delay } : {}),
          ...(speed !== undefined && speed !== null ? { speed } : {}),
          ...(amp !== undefined && amp !== null ? { amp } : {}),
          shapes,
        })
      }
      accents[st as AvatarRigState] = cleanList
    }
  }

  if (assetSet.size > AVATAR_RIG_MAX_ASSETS) {
    return {
      ok: false,
      message: `rig references more than ${AVATAR_RIG_MAX_ASSETS} sprite assets.`,
    }
  }

  return {
    ok: true,
    rig: {
      v: 1,
      box: [bx, by, bw, bh],
      ...(raw.crisp === true ? { crisp: true } : {}),
      ...(bg ? { bg } : {}),
      ...(shadow ? { shadow } : {}),
      ...(backdrop ? { backdrop } : {}),
      ...(defs.length > 0 ? { defs } : {}),
      body,
      ...(parts ? { parts } : {}),
      ...(face ? { face } : {}),
      ...(accents ? { accents } : {}),
    },
    assets: [...assetSet],
  }
}

/** Collects all unique sprite asset paths referenced anywhere inside a validated rig. */
export function collectAvatarRigAssets(rig: AvatarRig): string[] {
  const out = new Set<string>()
  const visitShapes = (shapes: readonly AvatarRigShape[] | undefined) => {
    if (!shapes) return
    for (const s of shapes) {
      if (s.k === 'sprite') out.add(s.asset)
    }
  }
  const visitParts = (parts: readonly AvatarRigPart[] | undefined) => {
    if (!parts) return
    for (const p of parts) {
      visitShapes(p.shapes)
      visitParts(p.parts)
    }
  }
  visitShapes(rig.backdrop)
  visitShapes(rig.body.shapes)
  visitParts(rig.parts)
  if (rig.accents) {
    for (const list of Object.values(rig.accents)) {
      if (!list) continue
      for (const a of list) visitShapes(a.shapes)
    }
  }
  return [...out]
}

/** Returns a deep copy of `rig` with sprite asset paths rewritten using `assetMap`. */
export function rewriteAvatarRigAssets(
  rig: AvatarRig,
  assetMap: Readonly<Record<string, string>>,
): AvatarRig {
  const mapShapes = (shapes: readonly AvatarRigShape[]): AvatarRigShape[] =>
    shapes.map((s) => (s.k === 'sprite' ? { ...s, asset: assetMap[s.asset] ?? s.asset } : s))
  const mapParts = (parts: readonly AvatarRigPart[]): AvatarRigPart[] =>
    parts.map((p) => ({
      ...p,
      shapes: mapShapes(p.shapes),
      ...(p.parts ? { parts: mapParts(p.parts) } : {}),
    }))
  const accents: AvatarRig['accents'] = rig.accents
    ? Object.fromEntries(
        Object.entries(rig.accents).map(([st, list]) => [
          st,
          list?.map((a) => ({ ...a, shapes: mapShapes(a.shapes) })) ?? [],
        ]),
      )
    : undefined
  return {
    ...rig,
    ...(rig.backdrop ? { backdrop: mapShapes(rig.backdrop) } : {}),
    body: { ...rig.body, shapes: mapShapes(rig.body.shapes) },
    ...(rig.parts ? { parts: mapParts(rig.parts) } : {}),
    ...(accents ? { accents } : {}),
  }
}

/** Safely parses and validates a stored Bot folder `avatar-rig.json` data URL or JSON string. */
export function parseStoredAvatarRig(raw: string): AvatarRig | null {
  let jsonText = raw
  if (raw.startsWith('data:application/json;base64,')) {
    try {
      const b64 = raw.slice('data:application/json;base64,'.length)
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      jsonText = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return null
    }
  }
  try {
    const parsed: unknown = JSON.parse(jsonText)
    const checked = validateAvatarRig(parsed, { localBotFiles: true })
    return checked.ok ? checked.rig : null
  } catch {
    return null
  }
}
