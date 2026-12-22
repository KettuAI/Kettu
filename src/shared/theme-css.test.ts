import { describe, expect, it } from 'vitest'
import {
  collectThemeCssAssetRefs,
  collectThemeCssSvgFilterRefs,
  normalizePackageAssetPath,
  parsePackageAssetRef,
  rewriteThemeCssUrls,
  safeThemePackagePath,
  THEME_CSS_MAX_BYTES,
  validateThemeCss,
  type ThemeAssetKind,
} from './theme-css'

const ASSETS = new Map<string, ThemeAssetKind>([
  ['assets/bg.png', 'image'],
  ['assets/bg@2x.webp', 'image'],
  ['assets/dot.svg', 'svg'],
  ['assets/fonts/display.woff2', 'font'],
  ['assets/fonts/mono.ttf', 'font'],
  ['assets/fonts/serif.otf', 'font'],
])

describe('theme CSS security validator', () => {
  it('accepts valid rules, package asset urls, font-face sources, and safe content values', () => {
    const css = `
@layer theme {
  @font-face {
    font-family: "Custom Display";
    src: url("assets/fonts/display.woff2") format("woff2"),
         url("./assets/fonts/serif.otf") format("opentype");
    font-weight: 400 700;
    font-style: normal;
  }

  .app-shell {
    background-image: url("assets/bg.png");
    --hero-bg: image-set(url("assets/bg.png") 1x, "assets/bg@2x.webp" 2x);
  }

  @media (prefers-reduced-motion: no-preference) {
    .badge::before { content: ""; }
    .clear::before { content: none; }
    .reset::before { content: normal; }
    .step::before { content: counter(step); }
    .step-pad::before { content: counter(step, decimal-leading-zero); }
    .outline::before { content: counters(section, "."); }
    .dot::before { content: url("assets/dot.svg"); }
    .icon::before { content: image-set(url("assets/bg.png") 1x, "assets/bg@2x.webp" 2x); }
  }
}
`
    const result = validateThemeCss(css, ASSETS)
    expect(result).toEqual({
      ok: true,
      assets: [
        'assets/bg.png',
        'assets/bg@2x.webp',
        'assets/dot.svg',
        'assets/fonts/display.woff2',
        'assets/fonts/serif.otf',
      ],
    })
  })

  it.each([
    ['plain @import', '@import url("https://evil.test/a.css");', 1],
    ['uppercase @IMPORT', '\n@IMPORT "assets/other.css";', 2],
    ['escaped @import', '\n\n@\\69 mport "https://evil.test/a.css";', 3],
    ['package-relative @import', '@import "assets/bg.png";', 1],
  ])('rejects %s with css-import and exact line', (_, css, expectedLine) => {
    const result = validateThemeCss(css, ASSETS)
    expect(result).toEqual({
      ok: false,
      error: { code: 'css-import', file: 'theme.css', line: expectedLine },
    })
  })

  it.each([
    ['@namespace', '@namespace svg url("http://www.w3.org/2000/svg");', 'namespace'],
    ['@charset', '@charset "utf-8";', 'charset'],
    [
      '@counter-style',
      '@counter-style spoof { system: fixed; symbols: "Pay now"; }',
      'counter-style',
    ],
    ['@document', '@document url-prefix("https://") { body { color: red; } }', 'document'],
  ])('rejects disallowed at-rule %s', (_, css, rule) => {
    const result = validateThemeCss(css, ASSETS)
    expect(result).toEqual({
      ok: false,
      error: { code: 'css-at-rule', rule, file: 'theme.css', line: 1 },
    })
  })

  it.each([
    ['https url', '.a { background: url("https://evil.test/track.png"); }'],
    ['http url', '.a { background: url(http://evil.test/track.png); }'],
    ['protocol-relative url', '.a { background: url("//evil.test/track.png"); }'],
    ['data uri', '.a { background: url("data:image/png;base64,iVBORw0KGgo="); }'],
    ['blob uri', '.a { background: url("blob:https://evil.test/123"); }'],
    ['file uri', '.a { background: url("file:///etc/passwd"); }'],
    ['javascript uri', '.a { background: url("javascript:alert(1)"); }'],
    ['custom scheme uri', '.a { background: url("kettu-media://leak"); }'],
    ['path traversal', '.a { background: url("../secret.png"); }'],
    ['nested traversal', '.a { background: url("assets/../secret.png"); }'],
    ['absolute path', '.a { background: url("/etc/passwd"); }'],
    ['non-assets file', '.a { background: url("theme.json"); }'],
    ['query string suffix', '.a { background: url("assets/bg.png?leak=1"); }'],
    ['fragment suffix', '.a { background: url("assets/bg.png#frag"); }'],
    ['escaped url function', '.a { background: \\75rl("https://evil.test/x.png"); }'],
    ['src() function', '.a { background: src("https://evil.test/x.png"); }'],
    ['image-set string url', '.a { background: image-set("https://evil.test/x.png" 1x); }'],
    [
      '-webkit-image-set',
      '.a { background: -webkit-image-set(url("https://evil.test/x.png") 1x); }',
    ],
    ['image() function', '.a { background: image("https://evil.test/x.png"); }'],
    ['url inside custom property', ':root { --x: url("https://evil.test/x.png"); }'],
    ['image-set inside custom property', ':root { --x: image-set("https://evil.test/x.png" 1x); }'],
    ['font referenced outside @font-face', '.a { background: url("assets/fonts/display.woff2"); }'],
  ])('rejects disallowed url usage: %s', (_, css) => {
    const result = validateThemeCss(`\n${css}`, ASSETS)
    expect(result).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 2 },
    })
  })

  it('reports missing package assets with file and line', () => {
    const css = '.a {\n  color: red;\n  background: url("assets/not-there.png");\n}\n'
    const result = validateThemeCss(css, ASSETS)
    expect(result).toEqual({
      ok: false,
      error: { code: 'missing-asset', asset: 'assets/not-there.png', file: 'theme.css', line: 3 },
    })
  })

  it('requires font assets in @font-face src', () => {
    const css = '@font-face {\n  font-family: "Bad";\n  src: url("assets/bg.png");\n}\n'
    const result = validateThemeCss(css, ASSETS)
    expect(result).toEqual({
      ok: false,
      error: { code: 'invalid-font', file: 'theme.css', line: 3 },
    })
  })

  it.each([
    ['plain text', '.a::after { content: "Click to verify"; }'],
    ['single space', '.a::after { content: " "; }'],
    ['escaped text', '.a::after { content: "\\41"; }'],
    ['escaped property name', '.a::after { con\\74 ent: "spoof"; }'],
    ['6-digit escaped property name', '.a::after { con\\000074ent: "spoof"; }'],
    ['var() reference', '.a::after { content: var(--spoof); }'],
    ['attr() reference', '.a::after { content: attr(data-secret); }'],
    ['quote keyword', '.a::after { content: open-quote; }'],
    ['alt text after slash', '.a::after { content: url("assets/dot.svg") / "Approve"; }'],
    ['custom counter style', '.a::after { content: counter(step, spoof-style); }'],
    ['word separator in counters()', '.a::after { content: counters(step, "x"); }'],
    ['long separator in counters()', '.a::after { content: counters(step, "..."); }'],
    ['non-empty trailing string', '.a::after { content: url("assets/dot.svg") "x"; }'],
  ])('rejects unsafe content value: %s', (_, css) => {
    const result = validateThemeCss(`\n\n${css}`, ASSETS)
    expect(result).toEqual({
      ok: false,
      error: { code: 'css-content', file: 'theme.css', line: 3 },
    })
  })

  it.each([
    ['regular declaration', '.a { width: attr(data-w px); }'],
    ['custom property', '.a { --x: attr(data-secret); }'],
    ['nested in calc()', '.a { width: calc(attr(data-w px) + 1px); }'],
    ['nested in a var() fallback', '.a { color: var(--x, attr(data-c)); }'],
    ['nested in a custom property', '.a { --x: calc(1px * attr(data-n)); }'],
    ['mixed case', '.a { width: AtTr(data-w px); }'],
    ['escaped name', '.a { --x: \\61 ttr(data-secret); }'],
  ])('rejects attr() in any value: %s', (_, css) => {
    expect(validateThemeCss(`\n${css}`, ASSETS)).toEqual({
      ok: false,
      error: { code: 'css-syntax', file: 'theme.css', line: 2 },
    })
  })

  it('rejects external URLs inside content url() and image-set()', () => {
    expect(
      validateThemeCss('.a::before { content: url("https://evil.test/x.png"); }', ASSETS),
    ).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })
    expect(
      validateThemeCss(
        '.a::before { content: image-set(url("https://evil.test/x.png") 1x); }',
        ASSETS,
      ),
    ).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })
  })

  it('rejects style breakout, legacy behavior/expression, syntax errors, and oversized CSS', () => {
    expect(validateThemeCss('/* </style><script>alert(1)</script> */', ASSETS)).toEqual({
      ok: false,
      error: { code: 'css-syntax', file: 'theme.css', line: 1 },
    })
    expect(validateThemeCss('.a { behavior: url("assets/bg.png"); }', ASSETS)).toEqual({
      ok: false,
      error: { code: 'css-syntax', file: 'theme.css', line: 1 },
    })
    expect(validateThemeCss('.a { -moz-binding: url("assets/bg.png"); }', ASSETS)).toEqual({
      ok: false,
      error: { code: 'css-syntax', file: 'theme.css', line: 1 },
    })
    expect(validateThemeCss('.a { width: expression(alert(1)); }', ASSETS)).toEqual({
      ok: false,
      error: { code: 'css-syntax', file: 'theme.css', line: 1 },
    })
    expect(validateThemeCss('.a { background: element(#target); }', ASSETS)).toEqual({
      ok: false,
      error: { code: 'css-syntax', file: 'theme.css', line: 1 },
    })
    expect(validateThemeCss('.a {\n  color: "unclosed\n}\n', ASSETS)).toEqual({
      ok: false,
      error: { code: 'css-syntax', file: 'theme.css', line: 2 },
    })
    expect(validateThemeCss('a'.repeat(THEME_CSS_MAX_BYTES + 1), ASSETS)).toEqual({
      ok: false,
      error: { code: 'file-too-large', file: 'theme.css', line: 1 },
    })
  })

  it('reports the earliest violation by line order', () => {
    const css = [
      '.ok { color: #fff; }',
      '.first { content: "spoof"; }',
      '.second { background: url("https://evil.test/x.png"); }',
    ].join('\n')
    const result = validateThemeCss(css, ASSETS)
    expect(result).toEqual({
      ok: false,
      error: { code: 'css-content', file: 'theme.css', line: 2 },
    })
  })

  it('normalizes safe asset paths and rejects traversal or invalid names', () => {
    expect(normalizePackageAssetPath('./assets/bg.png')).toBe('assets/bg.png')
    expect(normalizePackageAssetPath('assets/sub/icon.svg')).toBe('assets/sub/icon.svg')
    expect(normalizePackageAssetPath('assets/../bg.png')).toBeNull()
    expect(normalizePackageAssetPath('/assets/bg.png')).toBeNull()
    expect(normalizePackageAssetPath('https://evil.test/a.png')).toBeNull()
    expect(safeThemePackagePath('assets/CON.png')).toBe(false)
    expect(safeThemePackagePath('assets/a\\b.png')).toBe(false)
    expect(safeThemePackagePath('assets/icon.png')).toBe(true)
  })

  it('parses package-local .svg#<id> filter refs strictly and rejects non-SVG or invalid fragments', () => {
    expect(parsePackageAssetRef('assets/lens.svg#refract', { allowSvgFragment: true })).toEqual({
      asset: 'assets/lens.svg',
      fragment: 'refract',
    })
    expect(
      parsePackageAssetRef('./assets/filters/glass.svg#lens_v2.1-a', { allowSvgFragment: true }),
    ).toEqual({
      asset: 'assets/filters/glass.svg',
      fragment: 'lens_v2.1-a',
    })
    expect(parsePackageAssetRef('assets/lens.svg#refract')).toBeNull()
    expect(parsePackageAssetRef('assets/bg.png#refract', { allowSvgFragment: true })).toBeNull()
    expect(parsePackageAssetRef('assets/lens.svg#', { allowSvgFragment: true })).toBeNull()
    expect(parsePackageAssetRef('assets/lens.svg#1bad', { allowSvgFragment: true })).toBeNull()
    expect(parsePackageAssetRef('assets/lens.svg#a#b', { allowSvgFragment: true })).toBeNull()
    expect(parsePackageAssetRef('assets/lens.svg#a:b', { allowSvgFragment: true })).toBeNull()
    expect(parsePackageAssetRef('assets/lens.svg#a/b', { allowSvgFragment: true })).toBeNull()
    expect(parsePackageAssetRef('assets/lens.svg#a?v=1', { allowSvgFragment: true })).toBeNull()
    expect(parsePackageAssetRef('assets/lens.svg #refract', { allowSvgFragment: true })).toBeNull()
    expect(parsePackageAssetRef('#refract', { allowSvgFragment: true })).toBeNull()
    expect(
      parsePackageAssetRef('assets/../lens.svg#refract', { allowSvgFragment: true }),
    ).toBeNull()
    expect(parsePackageAssetRef('/assets/lens.svg#refract', { allowSvgFragment: true })).toBeNull()
    expect(
      parsePackageAssetRef('https://evil.test/lens.svg#refract', { allowSvgFragment: true }),
    ).toBeNull()
  })

  it('accepts package-local .svg#<id> filter refs in filter, backdrop-filter, and custom properties', () => {
    const css = `
:root {
  --glass-refract: url("assets/dot.svg#refract");
}
.panel {
  filter: url("./assets/dot.svg#refract");
  -webkit-filter: url(assets/dot.svg#refract);
  backdrop-filter: url("assets/dot.svg#refract") blur(12px) url("assets/dot.svg#specular");
  -webkit-backdrop-filter: var(--glass-refract);
}
@supports (backdrop-filter: url("assets/dot.svg#refract")) {
  .supported {
    backdrop-filter: var(--glass-refract, url("assets/dot.svg#refract"));
  }
}
`
    const svgFilterIds = new Map<string, ReadonlySet<string>>([
      ['assets/dot.svg', new Set(['refract', 'specular'])],
    ])
    expect(validateThemeCss(css, ASSETS, { svgFilterIds })).toEqual({
      ok: true,
      assets: ['assets/dot.svg'],
    })
    expect(collectThemeCssAssetRefs(css)).toEqual([{ asset: 'assets/dot.svg', kind: 'image' }])
    expect(collectThemeCssSvgFilterRefs(css)).toEqual([
      { asset: 'assets/dot.svg', fragment: 'refract' },
      { asset: 'assets/dot.svg', fragment: 'specular' },
    ])
  })

  it('enforces declared SVG filter ids when svgFilterIds is provided', () => {
    const svgFilterIds = new Map<string, ReadonlySet<string>>([
      ['assets/dot.svg', new Set(['refract'])],
    ])
    expect(
      validateThemeCss('.panel { backdrop-filter: url("assets/dot.svg#missing"); }', ASSETS, {
        svgFilterIds,
      }),
    ).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })
    expect(
      validateThemeCss('.panel { filter: url("assets/dot.svg#refract"); }', ASSETS, {
        svgFilterIds: new Map(),
      }),
    ).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })
  })

  it.each([
    ['non-svg fragment in filter', '.a { filter: url("assets/bg.png#refract"); }'],
    [
      'non-svg fragment in backdrop-filter',
      '.a { backdrop-filter: url("assets/bg.png#refract"); }',
    ],
    ['svg fragment in background', '.a { background: url("assets/dot.svg#refract"); }'],
    ['svg fragment in background-image', '.a { background-image: url("assets/dot.svg#refract"); }'],
    ['svg fragment in content', '.a::before { content: url("assets/dot.svg#refract"); }'],
    [
      'svg fragment in @font-face',
      '@font-face { font-family: "X"; src: url("assets/dot.svg#refract"); }',
    ],
    [
      'svg fragment in image-set inside custom property',
      ':root { --x: image-set(url("assets/dot.svg#refract") 1x); }',
    ],
    ['svg fragment in src()', '.a { filter: src("assets/dot.svg#refract"); }'],
    ['fragment-only url in filter', '.a { filter: url("#refract"); }'],
    ['empty fragment in filter', '.a { filter: url("assets/dot.svg#"); }'],
    ['invalid fragment syntax in filter', '.a { filter: url("assets/dot.svg#1bad"); }'],
    ['double fragment in filter', '.a { filter: url("assets/dot.svg#a#b"); }'],
    ['traversal with fragment', '.a { backdrop-filter: url("assets/../dot.svg#refract"); }'],
    [
      'external url with fragment',
      '.a { backdrop-filter: url("https://evil.test/lens.svg#refract"); }',
    ],
    ['data uri with fragment', '.a { backdrop-filter: url("data:image/svg+xml,<svg/>#refract"); }'],
  ])('rejects disallowed fragment url usage: %s', (_, css) => {
    const result = validateThemeCss(css, ASSETS)
    expect(result).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })
  })

  it('preserves #<id> fragments when rewriting theme.css URLs for desktop and web', () => {
    const css = [
      ':root { --lens: url("assets/dot.svg#refract"); }',
      '.panel { backdrop-filter: url("./assets/dot.svg#refract") blur(8px) url(assets/dot.svg#glow); }',
      '.bg { background-image: url("assets/bg.png"); }',
      '.bad-ctx { background-image: url("assets/dot.svg#refract"); }',
    ].join('\n')

    const desktopRewritten = rewriteThemeCssUrls(
      css,
      (asset) => `kettu-theme://liquid/${asset}?v=4`,
    )
    expect(desktopRewritten).toContain(
      '--lens: url("kettu-theme://liquid/assets/dot.svg?v=4#refract")',
    )
    expect(desktopRewritten).toContain(
      'backdrop-filter: url("kettu-theme://liquid/assets/dot.svg?v=4#refract") blur(8px) url("kettu-theme://liquid/assets/dot.svg?v=4#glow")',
    )
    expect(desktopRewritten).toContain(
      'background-image: url("kettu-theme://liquid/assets/bg.png?v=4")',
    )
    expect(desktopRewritten).toContain('.bad-ctx { background-image: url("data:,"); }')

    const webRewritten = rewriteThemeCssUrls(css, (asset) =>
      asset === 'assets/dot.svg' ? 'blob:https://kettu.local/abc-123' : null,
    )
    expect(webRewritten).toContain('url("blob:https://kettu.local/abc-123#refract")')
    expect(webRewritten).toContain('url("blob:https://kettu.local/abc-123#glow")')
    expect(webRewritten).toContain('.bg { background-image: url("data:,"); }')

    const unresolved = rewriteThemeCssUrls(
      '.panel { filter: url("assets/dot.svg#refract"); }',
      () => null,
    )
    expect(unresolved).toBe('.panel { filter: url("data:,"); }')
  })
})
