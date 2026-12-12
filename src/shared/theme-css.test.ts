import { describe, expect, it } from 'vitest'
import {
  normalizePackageAssetPath,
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
})
