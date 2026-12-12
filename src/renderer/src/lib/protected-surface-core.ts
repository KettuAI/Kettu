// Core security boundary logic for theme-isolated trust surfaces.

export type ProtectedSurfaceKind =
  | 'permission'
  | 'command-approval'
  | 'install'
  | 'publish'
  | 'plugin-consent'
  | 'confirm'
  | 'sign-in'
  | 'secret-entry'
  | 'update'
  | 'theme-recovery'

export type ProtectedSurfaceScope = 'plain' | 'thread' | 'settings' | 'device'

export const PROTECTED_ROOT_CLASS = 'kettu-protected-root'
export const PROTECTED_TOP_LAYER_CLASS = 'kettu-protected-top-layer'
export const PROTECTED_SLOT_FRAME_CLASS = 'kettu-protected-slot-frame'

// Only color mode and non-theme accessibility/layout flags cross into protected surfaces.
export const PROTECTED_MIRRORED_ATTRS = [
  'data-theme',
  'data-client',
  'data-platform',
  'data-reduce-motion',
  'data-text-size',
  'data-code-size',
] as const

export interface StylesheetDescriptor {
  tagName: string
  rel?: string | null
  href?: string | null
  dataViteDevId?: string | null
  dataKettuSheet?: string | null
  dataPrecedence?: string | null
  dataHref?: string | null
  dataThemeStyle?: boolean
}

export interface RectBox {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface ClippedSlotGeometry {
  left: number
  top: number
  width: number
  height: number
  clipPath: string
  visible: boolean
}

function normalizedDirPrefix(pathname: string): string {
  const slash = pathname.lastIndexOf('/')
  return slash >= 0 ? pathname.slice(0, slash + 1) : '/'
}

// Strict allowlist for stylesheets mirrored into protected shadow roots.
export function isTrustedBuiltinStylesheet(
  descriptor: StylesheetDescriptor,
  pageHref: string,
): boolean {
  if (descriptor.dataThemeStyle) return false
  const tag = descriptor.tagName.toUpperCase()
  if (tag === 'STYLE') {
    if (descriptor.dataKettuSheet) return true
    if (descriptor.dataViteDevId) return true
    if (descriptor.dataPrecedence && descriptor.dataHref) return true
    return false
  }
  if (tag === 'LINK') {
    if (descriptor.rel?.toLowerCase() !== 'stylesheet') return false
    const rawHref = descriptor.href?.trim()
    if (!rawHref) return false
    let pageUrl: URL
    let targetUrl: URL
    try {
      pageUrl = new URL(pageHref)
      targetUrl = new URL(rawHref, pageUrl)
    } catch {
      return false
    }
    if (targetUrl.protocol === 'http:' || targetUrl.protocol === 'https:') {
      return targetUrl.origin === pageUrl.origin
    }
    if (targetUrl.protocol === 'file:' && pageUrl.protocol === 'file:') {
      if (targetUrl.pathname.includes('/..')) return false
      return targetUrl.pathname.startsWith(normalizedDirPrefix(pageUrl.pathname))
    }
    return false
  }
  return false
}

// Rewrites :root to .kettu-protected-root so built-in tokens resolve on the inner shadow root.
export function rewriteBuiltinCssForShadow(css: string): string {
  let out = ''
  let i = 0
  const len = css.length
  while (i < len) {
    const ch = css[i]
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      const sliceEnd = end === -1 ? len : end + 2
      out += css.slice(i, sliceEnd)
      i = sliceEnd
      continue
    }
    if (ch === '\\' && i + 1 < len) {
      out += ch + css[i + 1]
      i += 2
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      out += ch
      i += 1
      while (i < len) {
        const c = css[i]
        if (c === '\\' && i + 1 < len) {
          out += c + css[i + 1]
          i += 2
          continue
        }
        out += c
        i += 1
        if (c === quote || c === '\n' || c === '\r' || c === '\f') break
      }
      continue
    }
    if (ch === ':' && css.startsWith(':root', i)) {
      const next = css[i + 5]
      if (!next || !/[\w-]/.test(next)) {
        out += `.${PROTECTED_ROOT_CLASS}`
        i += 5
        continue
      }
    }
    out += ch
    i += 1
  }
  return out
}

// Strips Tailwind-only directives for file:// environments where <link> CSSOM is unreadable.
export function buildBuiltinRootFallbackCss(tokensCss: string, themeCss: string): string {
  const stripTailwindAtRules = (source: string): string => {
    let out = ''
    let i = 0
    const len = source.length
    while (i < len) {
      if (source[i] === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2)
        const sliceEnd = end === -1 ? len : end + 2
        out += source.slice(i, sliceEnd)
        i = sliceEnd
        continue
      }
      if (
        source[i] === '@' &&
        (source.startsWith('@custom-variant', i) ||
          source.startsWith('@theme', i) ||
          source.startsWith('@utility', i))
      ) {
        const brace = source.indexOf('{', i)
        const semi = source.indexOf(';', i)
        if (semi !== -1 && (brace === -1 || semi < brace)) {
          i = semi + 1
          continue
        }
        if (brace !== -1) {
          let depth = 1
          let j = brace + 1
          while (j < len && depth > 0) {
            if (source[j] === '{') depth++
            else if (source[j] === '}') depth--
            j++
          }
          i = j
          continue
        }
      }
      out += source[i]
      i += 1
    }
    return out
  }
  return rewriteBuiltinCssForShadow(`${tokensCss}\n${stripTailwindAtRules(themeCss)}`)
}

// Shadow `:host` `!important` beats outer document `!important` per CSS Cascade Level 4.
export const HOST_RESET_OVERLAY_CSS = `
:host {
  all: initial !important;
  display: block !important;
  position: fixed !important;
  inset: 0 !important;
  width: 0 !important;
  height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  opacity: 1 !important;
  visibility: visible !important;
  pointer-events: none !important;
  overflow: visible !important;
  transform: none !important;
  filter: none !important;
  backdrop-filter: none !important;
  clip-path: none !important;
  mask: none !important;
  -webkit-mask: none !important;
  mix-blend-mode: normal !important;
  isolation: isolate !important;
  z-index: 2147483647 !important;
  -webkit-text-fill-color: initial !important;
}
:host::before,
:host::after {
  content: none !important;
  display: none !important;
}
`

export const HOST_RESET_INLINE_CSS = `
:host {
  all: initial !important;
  display: block !important;
  position: relative !important;
  width: 100% !important;
  height: auto !important;
  min-width: 0 !important;
  min-height: 0 !important;
  max-height: none !important;
  box-sizing: border-box !important;
  opacity: 1 !important;
  visibility: visible !important;
  pointer-events: auto !important;
  transform: none !important;
  filter: none !important;
  backdrop-filter: none !important;
  clip-path: none !important;
  mask: none !important;
  -webkit-mask: none !important;
  mix-blend-mode: normal !important;
  isolation: isolate !important;
  -webkit-text-fill-color: initial !important;
}
:host::before,
:host::after {
  content: none !important;
  display: none !important;
}
`

export const HOST_RESET_SLOT_CSS = `
:host {
  all: initial !important;
  display: block !important;
  position: relative !important;
  width: 100% !important;
  height: auto !important;
  min-width: 0 !important;
  min-height: 0 !important;
  max-height: none !important;
  box-sizing: border-box !important;
  opacity: 1 !important;
  visibility: visible !important;
  pointer-events: none !important;
  transform: none !important;
  filter: none !important;
  backdrop-filter: none !important;
  clip-path: none !important;
  mask: none !important;
  -webkit-mask: none !important;
}
:host::before,
:host::after {
  content: none !important;
  display: none !important;
}
`

// Reasserts built-in font stacks, typography, and top-layer popover geometry inside the shadow tree.
export const PROTECTED_SURFACE_BASE_CSS = `
.${PROTECTED_ROOT_CLASS} {
  --user-ui-face: initial;
  --user-prose-face: initial;
  --user-code-face: initial;
  --theme-ui-face: var(--face-inter);
  --theme-ui-latin: 'Inter Variable';
  --theme-prose-face: var(--face-inter);
  --theme-prose-latin: 'Inter Variable';
  --theme-code-face: 'JetBrains Mono Variable', var(--face-system-mono);
  --theme-code-latin: 'JetBrains Mono Variable', var(--face-system-mono-latin);
  --ui-face: var(--theme-ui-face);
  --prose-face: var(--theme-prose-face);
  --code-face: var(--theme-code-face);
  --theme-heading-face: var(--ui-face);
  --display-face: var(--ui-face);
  --font-sans: var(--ui-face);
  --font-mono: var(--code-face);
  --ui-features: 'cv11';
  --prose-features: 'cv11';
  --prose-scale: 1;
  color: var(--text-primary);
  font-family: var(--font-sans);
  font-size: var(--ui-size);
  line-height: 1.4;
  font-weight: var(--weight-normal);
  font-feature-settings: var(--ui-features);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
  scrollbar-color: var(--scrollbar-thumb) transparent;
  scrollbar-width: thin;
  user-select: none;
  -webkit-user-select: none;
  box-sizing: border-box;
  min-width: 0;
}

.${PROTECTED_ROOT_CLASS}[data-theme='light'] {
  color-scheme: light;
}

.${PROTECTED_ROOT_CLASS}[data-theme='dark'] {
  color-scheme: dark;
}

.${PROTECTED_TOP_LAYER_CLASS},
.${PROTECTED_TOP_LAYER_CLASS}:popover-open {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  overflow: visible;
  pointer-events: none;
  box-sizing: border-box;
}

.${PROTECTED_TOP_LAYER_CLASS} > .${PROTECTED_ROOT_CLASS} {
  pointer-events: none;
}

.${PROTECTED_TOP_LAYER_CLASS} > .${PROTECTED_ROOT_CLASS} > * {
  pointer-events: auto;
}

.${PROTECTED_SLOT_FRAME_CLASS} {
  position: fixed;
  top: 0;
  left: 0;
  margin: 0;
  padding: 0;
  box-sizing: border-box;
  pointer-events: auto;
  will-change: transform;
}

.${PROTECTED_SLOT_FRAME_CLASS} .k-notice {
  background-color: var(--bg-surface);
  background-image: linear-gradient(var(--frame), var(--frame));
}

.${PROTECTED_SLOT_FRAME_CLASS} .k-notice[data-tone='success'] {
  background-image: linear-gradient(var(--success-tint), var(--success-tint));
}

.${PROTECTED_SLOT_FRAME_CLASS} .k-notice[data-tone='warning'] {
  background-image: linear-gradient(var(--warning-tint), var(--warning-tint));
}

.${PROTECTED_SLOT_FRAME_CLASS} .k-notice[data-tone='error'] {
  background-image: linear-gradient(var(--danger-tint), var(--danger-tint));
}

.${PROTECTED_SLOT_FRAME_CLASS} .ui-sg-row {
  background: var(--bg-surface);
  border-radius: 10px;
}
`

// Computes viewport coordinates and clip-path insets so an elevated slot stays inside scrollable ancestors.
export function computeClippedViewportRect(
  target: RectBox,
  clips: readonly RectBox[],
  viewport: { width: number; height: number },
): ClippedSlotGeometry {
  if (target.width <= 0 || target.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return {
      left: target.left,
      top: target.top,
      width: target.width,
      height: target.height,
      clipPath: 'inset(100%)',
      visible: false,
    }
  }
  let visLeft = 0
  let visTop = 0
  let visRight = viewport.width
  let visBottom = viewport.height
  for (const clip of clips) {
    visLeft = Math.max(visLeft, clip.left)
    visTop = Math.max(visTop, clip.top)
    visRight = Math.min(visRight, clip.right)
    visBottom = Math.min(visBottom, clip.bottom)
  }
  const interLeft = Math.max(target.left, visLeft)
  const interTop = Math.max(target.top, visTop)
  const interRight = Math.min(target.right, visRight)
  const interBottom = Math.min(target.bottom, visBottom)
  if (interRight <= interLeft || interBottom <= interTop) {
    return {
      left: target.left,
      top: target.top,
      width: target.width,
      height: target.height,
      clipPath: 'inset(100%)',
      visible: false,
    }
  }
  // Allow subtle card shadows (up to 16 px) to paint past the box when the ancestor does not clip.
  const pad = 16
  const insetTop = interTop > target.top ? interTop - target.top : -pad
  const insetRight = interRight < target.right ? target.right - interRight : -pad
  const insetBottom = interBottom < target.bottom ? target.bottom - interBottom : -pad
  const insetLeft = interLeft > target.left ? interLeft - target.left : -pad
  const needsClip = insetTop > 0 || insetRight > 0 || insetBottom > 0 || insetLeft > 0
  return {
    left: target.left,
    top: target.top,
    width: target.width,
    height: target.height,
    clipPath: needsClip
      ? `inset(${insetTop}px ${insetRight}px ${insetBottom}px ${insetLeft}px)`
      : 'none',
    visible: true,
  }
}
