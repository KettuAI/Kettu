// Checked theme CSS: enforces that theme.css (and inline SVG styles) stay data-only, referencing
// only the package's own assets/ and never importing, hitting the network, or injecting text.

import {
  ident,
  OffsetToLocation,
  parse,
  tokenize,
  tokenTypes,
  walk,
  type CssNode,
  type Declaration,
  type FunctionNode,
  type SyntaxParseError,
  type WalkContext,
} from 'css-tree'
import {
  lineAtOffset,
  normalizePackageAssetPath,
  parsePackageAssetRef,
  safeThemePackagePath,
  SVG_FILTER_FRAGMENT_ID,
  type PackageAssetRef,
  type ThemeAssetKind,
} from './theme-paths'

export {
  lineAtOffset,
  normalizePackageAssetPath,
  parsePackageAssetRef,
  safeThemePackagePath,
  SVG_FILTER_FRAGMENT_ID,
  type PackageAssetRef,
  type ThemeAssetKind,
}

export const THEME_CSS_MAX_BYTES = 512 * 1024

export type ThemeCssError =
  | { code: 'file-too-large'; file: string; line: number }
  | { code: 'css-syntax'; file: string; line: number }
  | { code: 'css-import'; file: string; line: number }
  | { code: 'css-at-rule'; rule: string; file: string; line: number }
  | { code: 'css-url'; file: string; line: number }
  | { code: 'css-content'; file: string; line: number }
  | { code: 'missing-asset'; asset: string; file: string; line: number }
  | { code: 'invalid-font'; file: string; line: number }

export type ThemeCssResult = { ok: true; assets: string[] } | { ok: false; error: ThemeCssError }

export interface ValidateThemeCssOptions {
  file?: string
  /** 0-based line offset added to reported lines when checking CSS embedded in another file. */
  lineOffset?: number
  maxBytes?: number
  /** When false (such as inside SVG <style>), no external or package url() is allowed. */
  allowAssets?: boolean
  /**
   * Optional map of validated `<filter id="...">` ids per package-relative SVG asset path.
   * When provided, every `.svg#<id>` filter fragment reference must match a declared filter id.
   */
  svgFilterIds?: ReadonlyMap<string, ReadonlySet<string>>
}

const HTML_BREAKOUT = /<\s*\/?\s*(?:style|script)\b/i
const COUNTER_SEPARATOR = /^[.\-/: ]{0,2}$/
// Marked pure, so that a page that never checks a theme's CSS leaves this module and css-tree out.
const UTF8_ENCODER = /* @__PURE__ */ new TextEncoder()

// At-rules a theme stylesheet may use; @import, @namespace, @charset, and @counter-style stay out.
const ALLOWED_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'keyframes',
  '-webkit-keyframes',
  'font-face',
  'layer',
  'starting-style',
  'scope',
  'property',
])

const FORBIDDEN_FUNCTIONS = new Set([
  'expression',
  'element',
  '-moz-element',
  'image-rect',
  '-moz-image-rect',
  'attr',
])

const FORBIDDEN_PROPERTIES = new Set(['behavior', '-moz-binding'])

// Built-in counter styles only, preventing arbitrary UI text smuggling through custom counter styles.
const STANDARD_COUNTER_STYLES = new Set([
  'none',
  'disc',
  'circle',
  'square',
  'decimal',
  'decimal-leading-zero',
  'lower-roman',
  'upper-roman',
  'lower-greek',
  'lower-latin',
  'upper-latin',
  'lower-alpha',
  'upper-alpha',
  'armenian',
  'georgian',
])

const IMAGE_ASSET_KINDS: readonly ThemeAssetKind[] = ['image', 'svg']
const SVG_ASSET_KINDS: readonly ThemeAssetKind[] = ['svg']
const FONT_ASSET_KINDS: readonly ThemeAssetKind[] = ['font']

const SVG_FILTER_URL_PROPERTIES = new Set([
  'filter',
  '-webkit-filter',
  'backdrop-filter',
  '-webkit-backdrop-filter',
])

const IMAGE_SET_FUNCTIONS = new Set(['image-set', '-webkit-image-set', 'image'])

function allowsSvgFilterFragment(declaration: Declaration | null, inFontFace: boolean): boolean {
  if (inFontFace || !declaration) return false
  const prop = decodeIdent(declaration.property)
  return SVG_FILTER_URL_PROPERTIES.has(prop) || prop.startsWith('--')
}

function unclosedStringToken(raw: string): boolean {
  if (raw.length < 2) return true
  const quote = raw[0]
  if (raw[raw.length - 1] !== quote) return true
  let backslashes = 0
  for (let i = raw.length - 2; i >= 1 && raw[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 1
}

function decodeIdent(raw: string): string {
  return ident.decode(raw).toLowerCase()
}

function nonWhitespaceChildren(node: { children: { toArray(): CssNode[] } }): CssNode[] {
  return node.children.toArray().filter((child) => child.type !== 'WhiteSpace')
}

interface IndexedError {
  offset: number
  error: ThemeCssError
}

/**
 * Validates `theme.css` (or an embedded stylesheet) against the package's checked assets map.
 * Reports the first failure in the file with exact file name and 1-based line number.
 */
export function validateThemeCss(
  css: string,
  assets: ReadonlyMap<string, ThemeAssetKind>,
  options: ValidateThemeCssOptions = {},
): ThemeCssResult {
  const file = options.file ?? 'theme.css'
  const lineOffset = options.lineOffset ?? 0
  const maxBytes = options.maxBytes ?? THEME_CSS_MAX_BYTES
  const allowAssets = options.allowAssets ?? true

  if (UTF8_ENCODER.encode(css).byteLength > maxBytes) {
    return { ok: false, error: { code: 'file-too-large', file, line: lineOffset + 1 } }
  }

  const nulIndex = css.indexOf('\0')
  if (nulIndex >= 0) {
    return {
      ok: false,
      error: { code: 'css-syntax', file, line: lineOffset + lineAtOffset(css, nulIndex) },
    }
  }

  const htmlBreak = HTML_BREAKOUT.exec(css)
  if (htmlBreak) {
    return {
      ok: false,
      error: { code: 'css-syntax', file, line: lineOffset + lineAtOffset(css, htmlBreak.index) },
    }
  }

  const locator = new OffsetToLocation(css)
  const lineForOffset = (offset: number): number =>
    lineOffset + locator.getLocation(Math.max(0, Math.min(offset, css.length))).line
  const lineForNode = (node: CssNode): number => lineOffset + (node.loc?.start.line ?? 1)
  const offsetForNode = (node: CssNode): number => node.loc?.start.offset ?? 0

  let earliest: IndexedError | null = null
  const record = (offset: number, error: ThemeCssError): void => {
    // `content: attr()` fails twice at one offset; the content error says more.
    const moreSpecific = offset === earliest?.offset && error.code === 'css-content'
    if (!earliest || offset < earliest.offset || moreSpecific) earliest = { offset, error }
  }

  // Pass 1: CSS Syntax Level 3 token scan catches bad tokens, CDO/CDC, unclosed strings/comments,
  // and escaped @import or forbidden functions even inside malformed constructs.
  tokenize(css, (type, start, end) => {
    if (earliest && start >= earliest.offset) return
    const raw = css.slice(start, end)
    if (type === tokenTypes.BadUrl) {
      record(start, { code: 'css-url', file, line: lineForOffset(start) })
      return
    }
    if (type === tokenTypes.BadString || type === tokenTypes.CDO || type === tokenTypes.CDC) {
      record(start, { code: 'css-syntax', file, line: lineForOffset(start) })
      return
    }
    if (type === tokenTypes.Comment && (raw.length < 4 || !raw.endsWith('*/'))) {
      record(start, { code: 'css-syntax', file, line: lineForOffset(start) })
      return
    }
    if (type === tokenTypes.String && unclosedStringToken(raw)) {
      record(start, { code: 'css-syntax', file, line: lineForOffset(start) })
      return
    }
    if (type === tokenTypes.Url && !raw.endsWith(')')) {
      record(start, { code: 'css-url', file, line: lineForOffset(start) })
      return
    }
    if (type === tokenTypes.AtKeyword) {
      const name = decodeIdent(raw.slice(1))
      if (name === 'import') {
        record(start, { code: 'css-import', file, line: lineForOffset(start) })
      } else if (!ALLOWED_AT_RULES.has(name)) {
        record(start, { code: 'css-at-rule', rule: name, file, line: lineForOffset(start) })
      }
      return
    }
    if (type === tokenTypes.Function) {
      const name = decodeIdent(raw.slice(0, -1))
      if (FORBIDDEN_FUNCTIONS.has(name)) {
        record(start, { code: 'css-syntax', file, line: lineForOffset(start) })
      }
    }
  })

  // Pass 2: Full AST parse including custom property values.
  const ast = parse(css, {
    positions: true,
    parseAtrulePrelude: true,
    parseRulePrelude: true,
    parseValue: true,
    parseCustomProperty: true,
    onParseError(error: SyntaxParseError) {
      record(error.offset, { code: 'css-syntax', file, line: lineOffset + error.line })
    },
  })

  const referenced = new Set<string>()

  const checkAssetUrl = (
    rawUrl: string,
    allowedKinds: readonly ThemeAssetKind[],
    offset: number,
    line: number,
    wrongKindCode: 'css-url' | 'css-content' | 'invalid-font',
    allowSvgFragment = false,
  ): boolean => {
    if (!allowAssets) {
      record(offset, { code: 'css-url', file, line })
      return false
    }
    const parsed = parsePackageAssetRef(rawUrl, { allowSvgFragment })
    if (!parsed) {
      record(offset, { code: 'css-url', file, line })
      return false
    }
    const { asset: normalized, fragment } = parsed
    const kind = assets.get(normalized)
    if (!kind) {
      record(offset, { code: 'missing-asset', asset: normalized, file, line })
      return false
    }
    const requiredKinds = fragment !== null ? SVG_ASSET_KINDS : allowedKinds
    if (!requiredKinds.includes(kind)) {
      record(offset, { code: wrongKindCode, file, line })
      return false
    }
    if (fragment !== null && options.svgFilterIds !== undefined) {
      const declaredFilters = options.svgFilterIds.get(normalized)
      if (!declaredFilters || !declaredFilters.has(fragment)) {
        record(offset, { code: 'css-url', file, line })
        return false
      }
    }
    referenced.add(normalized)
    return true
  }

  const checkUrlFunction = (
    fn: FunctionNode,
    allowedKinds: readonly ThemeAssetKind[],
    wrongKindCode: 'css-url' | 'css-content' | 'invalid-font',
    allowSvgFragment = false,
  ): void => {
    const args = nonWhitespaceChildren(fn)
    const offset = offsetForNode(fn)
    const line = lineForNode(fn)
    if (args.length !== 1 || args[0]!.type !== 'String') {
      record(offset, { code: 'css-url', file, line })
      return
    }
    checkAssetUrl(args[0]!.value, allowedKinds, offset, line, wrongKindCode, allowSvgFragment)
  }

  const checkImageSetFunction = (
    fn: FunctionNode,
    wrongKindCode: 'css-url' | 'css-content',
    inContentContext: boolean,
  ): void => {
    let sawImage = false
    for (const child of nonWhitespaceChildren(fn)) {
      if (child.type === 'String') {
        sawImage = true
        checkAssetUrl(
          child.value,
          IMAGE_ASSET_KINDS,
          offsetForNode(child),
          lineForNode(child),
          wrongKindCode,
        )
        continue
      }
      if (child.type === 'Url') {
        sawImage = true
        if (inContentContext) {
          checkAssetUrl(
            child.value,
            IMAGE_ASSET_KINDS,
            offsetForNode(child),
            lineForNode(child),
            wrongKindCode,
          )
        }
        continue
      }
      if (child.type === 'Function') {
        const inner = decodeIdent(child.name)
        if (inner === 'url' || inner === 'src') {
          sawImage = true
          if (inContentContext) checkUrlFunction(child, IMAGE_ASSET_KINDS, wrongKindCode)
          continue
        }
        if (inner === 'type') continue
        if (inContentContext) {
          record(offsetForNode(child), { code: 'css-content', file, line: lineForNode(child) })
        }
      }
    }
    if (inContentContext && !sawImage) {
      record(offsetForNode(fn), { code: 'css-content', file, line: lineForNode(fn) })
    }
  }

  const checkCounterFunction = (fn: FunctionNode, plural: boolean): void => {
    const args = nonWhitespaceChildren(fn)
    const offset = offsetForNode(fn)
    const line = lineForNode(fn)
    const failContent = () => record(offset, { code: 'css-content', file, line })

    // Split top-level arguments on comma operators.
    const groups: CssNode[][] = [[]]
    for (const arg of args) {
      if (arg.type === 'Operator' && arg.value === ',') {
        groups.push([])
      } else {
        groups[groups.length - 1]!.push(arg)
      }
    }

    if (!plural) {
      if (groups.length < 1 || groups.length > 2) return failContent()
      const [nameGroup, styleGroup] = groups
      if (nameGroup!.length !== 1 || nameGroup![0]!.type !== 'Identifier') return failContent()
      if (styleGroup) {
        if (styleGroup.length !== 1 || styleGroup[0]!.type !== 'Identifier') return failContent()
        if (!STANDARD_COUNTER_STYLES.has(decodeIdent(styleGroup[0]!.name))) return failContent()
      }
      return
    }

    if (groups.length < 2 || groups.length > 3) return failContent()
    const [nameGroup, sepGroup, styleGroup] = groups
    if (nameGroup!.length !== 1 || nameGroup![0]!.type !== 'Identifier') return failContent()
    if (sepGroup!.length !== 1 || sepGroup![0]!.type !== 'String') return failContent()
    if (!COUNTER_SEPARATOR.test(sepGroup![0]!.value)) return failContent()
    if (styleGroup) {
      if (styleGroup.length !== 1 || styleGroup[0]!.type !== 'Identifier') return failContent()
      if (!STANDARD_COUNTER_STYLES.has(decodeIdent(styleGroup[0]!.name))) return failContent()
    }
  }

  const checkContentDeclaration = (decl: Declaration): void => {
    const offset = offsetForNode(decl)
    const line = lineForNode(decl)
    if (decl.value.type !== 'Value') {
      record(offset, { code: 'css-content', file, line })
      return
    }
    const items = nonWhitespaceChildren(decl.value)
    if (items.length === 0) {
      record(offset, { code: 'css-content', file, line })
      return
    }
    if (items.length === 1 && items[0]!.type === 'Identifier') {
      const keyword = decodeIdent(items[0]!.name)
      if (keyword === 'none' || keyword === 'normal') return
      record(offsetForNode(items[0]!), { code: 'css-content', file, line: lineForNode(items[0]!) })
      return
    }
    for (const item of items) {
      const itemOffset = offsetForNode(item)
      const itemLine = lineForNode(item)
      if (item.type === 'String') {
        if (item.value.length > 0) {
          record(itemOffset, { code: 'css-content', file, line: itemLine })
        }
        continue
      }
      if (item.type === 'Url') {
        checkAssetUrl(item.value, IMAGE_ASSET_KINDS, itemOffset, itemLine, 'css-content')
        continue
      }
      if (item.type === 'Function') {
        const fn = decodeIdent(item.name)
        if (fn === 'url' || fn === 'src') {
          checkUrlFunction(item, IMAGE_ASSET_KINDS, 'css-content')
          continue
        }
        if (fn === 'image-set' || fn === '-webkit-image-set') {
          checkImageSetFunction(item, 'css-content', true)
          continue
        }
        if (fn === 'counter') {
          checkCounterFunction(item, false)
          continue
        }
        if (fn === 'counters') {
          checkCounterFunction(item, true)
          continue
        }
      }
      record(itemOffset, { code: 'css-content', file, line: itemLine })
    }
  }

  // Pass 3: Walk the AST for semantic rules on at-rules, properties, URLs, and raw fragments.
  let imageSetDepth = 0
  walk(ast, {
    enter(this: WalkContext, node: CssNode) {
      const inFontFace = this.atrule !== null && decodeIdent(this.atrule.name) === 'font-face'
      const inContent =
        this.declaration !== null && decodeIdent(this.declaration.property) === 'content'

      if (node.type === 'Atrule') {
        const name = decodeIdent(node.name)
        if (name === 'import') {
          record(offsetForNode(node), { code: 'css-import', file, line: lineForNode(node) })
        } else if (!ALLOWED_AT_RULES.has(name)) {
          record(offsetForNode(node), {
            code: 'css-at-rule',
            rule: name,
            file,
            line: lineForNode(node),
          })
        }
        return
      }

      if (node.type === 'Declaration') {
        const prop = decodeIdent(node.property)
        if (FORBIDDEN_PROPERTIES.has(prop)) {
          record(offsetForNode(node), { code: 'css-syntax', file, line: lineForNode(node) })
          return
        }
        if (prop === 'content') {
          checkContentDeclaration(node)
        }
        return
      }

      if (node.type === 'Url') {
        if (inContent) return
        const allowSvgFragment =
          imageSetDepth === 0 && allowsSvgFilterFragment(this.declaration, inFontFace)
        checkAssetUrl(
          node.value,
          inFontFace ? FONT_ASSET_KINDS : IMAGE_ASSET_KINDS,
          offsetForNode(node),
          lineForNode(node),
          inFontFace ? 'invalid-font' : 'css-url',
          allowSvgFragment,
        )
        return
      }

      if (node.type === 'Function') {
        const fn = decodeIdent(node.name)
        if (IMAGE_SET_FUNCTIONS.has(fn)) {
          imageSetDepth++
        }
        if (FORBIDDEN_FUNCTIONS.has(fn)) {
          record(offsetForNode(node), { code: 'css-syntax', file, line: lineForNode(node) })
          return
        }
        if (inContent) return
        if (fn === 'url' || fn === 'src') {
          const allowSvgFragment =
            fn === 'url' &&
            imageSetDepth === 0 &&
            allowsSvgFilterFragment(this.declaration, inFontFace)
          checkUrlFunction(
            node,
            inFontFace ? FONT_ASSET_KINDS : IMAGE_ASSET_KINDS,
            inFontFace ? 'invalid-font' : 'css-url',
            allowSvgFragment,
          )
          return
        }
        if (IMAGE_SET_FUNCTIONS.has(fn)) {
          checkImageSetFunction(node, 'css-url', false)
        }
        return
      }

      if (node.type === 'Raw') {
        const baseOffset = offsetForNode(node)
        tokenize(node.value, (type, start, end) => {
          const absOffset = baseOffset + start
          const line = lineForOffset(absOffset)
          const raw = node.value.slice(start, end)
          if (type === tokenTypes.Url || type === tokenTypes.BadUrl) {
            record(absOffset, { code: 'css-url', file, line })
            return
          }
          if (type === tokenTypes.AtKeyword) {
            const name = decodeIdent(raw.slice(1))
            record(
              absOffset,
              name === 'import'
                ? { code: 'css-import', file, line }
                : { code: 'css-at-rule', rule: name, file, line },
            )
            return
          }
          if (type === tokenTypes.Function) {
            const fn = decodeIdent(raw.slice(0, -1))
            if (
              fn === 'url' ||
              fn === 'src' ||
              fn === 'image-set' ||
              fn === '-webkit-image-set' ||
              fn === 'image'
            ) {
              record(absOffset, { code: 'css-url', file, line })
            } else if (FORBIDDEN_FUNCTIONS.has(fn)) {
              record(absOffset, { code: 'css-syntax', file, line })
            }
          }
        })
      }
    },
    leave(node: CssNode) {
      if (node.type === 'Function' && IMAGE_SET_FUNCTIONS.has(decodeIdent(node.name))) {
        imageSetDepth = Math.max(0, imageSetDepth - 1)
      }
    },
  })

  if (earliest !== null) {
    return { ok: false, error: (earliest as IndexedError).error }
  }
  return { ok: true, assets: [...referenced].sort() }
}

const RESERVED_BUILTIN_FONT_FAMILIES = new Set([
  'inter variable',
  'manrope variable',
  'jetbrains mono variable',
  'source serif 4 variable',
  'platform chinese',
])

export interface ThemeCssAssetRef {
  asset: string
  kind: 'image' | 'font'
}

interface TextSpanReplacement {
  start: number
  end: number
  text: string
}

function escapeCssUrlString(url: string): string {
  return url
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r|\n|\f/g, '')
}

function fontFamilyNameFromDecl(decl: Declaration): string | null {
  if (decl.value.type !== 'Value') return null
  const parts: string[] = []
  for (const child of nonWhitespaceChildren(decl.value)) {
    if (child.type === 'String') {
      parts.push(child.value)
    } else if (child.type === 'Identifier') {
      parts.push(ident.decode(child.name))
    } else if (child.type === 'Operator' && child.value === ',') {
      break
    }
  }
  const joined = parts.join(' ').trim().toLowerCase().replace(/\s+/g, ' ')
  return joined.length > 0 ? joined : null
}

export interface ThemeCssSvgFilterRef {
  asset: string
  fragment: string
}

/** Collects every package asset referenced by a validated `theme.css`, tagged as image or font. */
export function collectThemeCssAssetRefs(css: string): ThemeCssAssetRef[] {
  const ast = parse(css, {
    positions: true,
    parseAtrulePrelude: true,
    parseRulePrelude: true,
    parseValue: true,
    parseCustomProperty: true,
  })
  const found = new Map<string, 'image' | 'font'>()
  const record = (raw: string, kind: 'image' | 'font', allowSvgFragment = false): void => {
    const parsed = parsePackageAssetRef(raw, { allowSvgFragment })
    if (!parsed) return
    if (kind === 'font' || !found.has(parsed.asset)) found.set(parsed.asset, kind)
  }
  let imageSetDepth = 0
  walk(ast, {
    enter(this: WalkContext, node: CssNode) {
      const inFontFace = this.atrule !== null && decodeIdent(this.atrule.name) === 'font-face'
      const kind: 'image' | 'font' = inFontFace ? 'font' : 'image'
      if (node.type === 'Url') {
        const allowSvgFragment =
          imageSetDepth === 0 && allowsSvgFilterFragment(this.declaration, inFontFace)
        record(node.value, kind, allowSvgFragment)
        return
      }
      if (node.type === 'Function') {
        const fn = decodeIdent(node.name)
        if (IMAGE_SET_FUNCTIONS.has(fn)) {
          imageSetDepth++
        }
        if (fn === 'url' || fn === 'src') {
          const args = nonWhitespaceChildren(node)
          if (args.length === 1 && args[0]!.type === 'String') {
            const allowSvgFragment =
              fn === 'url' &&
              imageSetDepth === 0 &&
              allowsSvgFilterFragment(this.declaration, inFontFace)
            record(args[0]!.value, kind, allowSvgFragment)
          }
          return
        }
        if (IMAGE_SET_FUNCTIONS.has(fn)) {
          for (const child of nonWhitespaceChildren(node)) {
            if (child.type === 'String') record(child.value, 'image', false)
          }
        }
      }
    },
    leave(node: CssNode) {
      if (node.type === 'Function' && IMAGE_SET_FUNCTIONS.has(decodeIdent(node.name))) {
        imageSetDepth = Math.max(0, imageSetDepth - 1)
      }
    },
  })
  return [...found.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([asset, kind]) => ({ asset, kind }))
}

/** Collects every package-local `.svg#<id>` filter fragment reference in `css`. */
export function collectThemeCssSvgFilterRefs(css: string): ThemeCssSvgFilterRef[] {
  const ast = parse(css, {
    positions: true,
    parseAtrulePrelude: true,
    parseRulePrelude: true,
    parseValue: true,
    parseCustomProperty: true,
  })
  const seen = new Map<string, ThemeCssSvgFilterRef>()
  const record = (raw: string): void => {
    const parsed = parsePackageAssetRef(raw, { allowSvgFragment: true })
    if (!parsed || parsed.fragment === null) return
    const key = `${parsed.asset}#${parsed.fragment}`
    if (!seen.has(key)) seen.set(key, { asset: parsed.asset, fragment: parsed.fragment })
  }
  let imageSetDepth = 0
  walk(ast, {
    enter(this: WalkContext, node: CssNode) {
      const inFontFace = this.atrule !== null && decodeIdent(this.atrule.name) === 'font-face'
      if (node.type === 'Url') {
        if (imageSetDepth === 0 && allowsSvgFilterFragment(this.declaration, inFontFace)) {
          record(node.value)
        }
        return
      }
      if (node.type === 'Function') {
        const fn = decodeIdent(node.name)
        if (IMAGE_SET_FUNCTIONS.has(fn)) {
          imageSetDepth++
          return
        }
        if (
          fn === 'url' &&
          imageSetDepth === 0 &&
          allowsSvgFilterFragment(this.declaration, inFontFace)
        ) {
          const args = nonWhitespaceChildren(node)
          if (args.length === 1 && args[0]!.type === 'String') {
            record(args[0]!.value)
          }
        }
      }
    },
    leave(node: CssNode) {
      if (node.type === 'Function' && IMAGE_SET_FUNCTIONS.has(decodeIdent(node.name))) {
        imageSetDepth = Math.max(0, imageSetDepth - 1)
      }
    },
  })
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, ref]) => ref)
}

/**
 * Rewrites validated package asset URLs inside `theme.css` using `resolveAsset` and prevents
 * `@font-face` rules from shadowing Kettu's built-in font families shared with protected roots.
 */
export function rewriteThemeCssUrls(
  css: string,
  resolveAsset: (assetPath: string, kind: 'image' | 'font') => string | null,
): string {
  const ast = parse(css, {
    positions: true,
    parseAtrulePrelude: true,
    parseRulePrelude: true,
    parseValue: true,
    parseCustomProperty: true,
  })
  const replacements: TextSpanReplacement[] = []
  const replaceSpan = (node: CssNode, text: string): void => {
    const start = node.loc?.start.offset
    const end = node.loc?.end.offset
    if (start === undefined || end === undefined || end < start) return
    replacements.push({ start, end, text })
  }
  const resolveUrlRef = (
    raw: string,
    kind: 'image' | 'font',
    allowSvgFragment: boolean,
  ): string => {
    const parsed = parsePackageAssetRef(raw, { allowSvgFragment })
    const resolved = parsed ? resolveAsset(parsed.asset, kind) : null
    if (!resolved) return 'data:,'
    return parsed?.fragment ? `${resolved}#${parsed.fragment}` : resolved
  }

  let imageSetDepth = 0
  walk(ast, {
    enter(this: WalkContext, node: CssNode) {
      const inFontFace = this.atrule !== null && decodeIdent(this.atrule.name) === 'font-face'
      const kind: 'image' | 'font' = inFontFace ? 'font' : 'image'

      if (
        inFontFace &&
        node.type === 'Declaration' &&
        decodeIdent(node.property) === 'font-family'
      ) {
        const family = fontFamilyNameFromDecl(node)
        if (family && RESERVED_BUILTIN_FONT_FAMILIES.has(family)) {
          replaceSpan(node.value, '"kettu-theme-blocked-font"')
        }
        return
      }

      if (node.type === 'Url') {
        const allowSvgFragment =
          imageSetDepth === 0 && allowsSvgFilterFragment(this.declaration, inFontFace)
        const rewritten = resolveUrlRef(node.value, kind, allowSvgFragment)
        replaceSpan(node, `url("${escapeCssUrlString(rewritten)}")`)
        return
      }

      if (node.type === 'Function') {
        const fn = decodeIdent(node.name)
        if (IMAGE_SET_FUNCTIONS.has(fn)) {
          imageSetDepth++
        }
        if (fn === 'url' || fn === 'src') {
          const args = nonWhitespaceChildren(node)
          if (args.length === 1 && args[0]!.type === 'String') {
            const allowSvgFragment =
              fn === 'url' &&
              imageSetDepth === 0 &&
              allowsSvgFilterFragment(this.declaration, inFontFace)
            const rewritten = resolveUrlRef(args[0]!.value, kind, allowSvgFragment)
            replaceSpan(args[0]!, `"${escapeCssUrlString(rewritten)}"`)
          }
          return
        }
        if (IMAGE_SET_FUNCTIONS.has(fn)) {
          for (const child of nonWhitespaceChildren(node)) {
            if (child.type === 'String') {
              const rewritten = resolveUrlRef(child.value, 'image', false)
              replaceSpan(child, `"${escapeCssUrlString(rewritten)}"`)
            }
          }
        }
      }
    },
    leave(node: CssNode) {
      if (node.type === 'Function' && IMAGE_SET_FUNCTIONS.has(decodeIdent(node.name))) {
        imageSetDepth = Math.max(0, imageSetDepth - 1)
      }
    },
  })

  if (replacements.length === 0) return css
  replacements.sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = 0
  for (const rep of replacements) {
    if (rep.start < cursor) continue
    out += css.slice(cursor, rep.start) + rep.text
    cursor = rep.end
  }
  out += css.slice(cursor)
  return out
}
