import { describe, expect, it } from 'vitest'
import {
  inspectSvgAsset,
  validateSvgAsset,
  validateThemePackage,
  type ThemePackageFile,
} from './theme-package'
import type { ThemeTokenSpec } from './theme-tokens'
import {
  parseStandaloneThemeFile,
  parseThemeFile,
  THEME_ASSET_MAX_BYTES,
  THEME_FORMAT,
  THEME_PACKAGE_MAX_BYTES,
  THEME_PACKAGE_MAX_FILES,
  themeHasAssetRefs,
  themeNeedsPackageExport,
  themePinnedMode,
  themePreviewAsset,
  themeVariant,
} from './themes'

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const WEBP_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])
const WOFF2_BYTES = (() => {
  const buf = new Uint8Array(48)
  buf.set([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00])
  return buf
})()
const TTF_BYTES = Uint8Array.from([
  0x00, 0x01, 0x00, 0x00, 0x00, 0x0f, 0x00, 0x80, 0x00, 0x03, 0x00, 0x70,
])
const OTF_BYTES = Uint8Array.from([
  0x4f, 0x54, 0x54, 0x4f, 0x00, 0x0c, 0x00, 0x80, 0x00, 0x03, 0x00, 0x40,
])
const WAV_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
])
const MP4_BYTES = Uint8Array.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
])
const SAFE_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><style>.s { fill: #fff; }</style><path class="s" d="M0 0h16v16H0z"/></svg>',
)

function file(path: string, content: string | object | Uint8Array): ThemePackageFile {
  if (content instanceof Uint8Array) return { path, data: content }
  const text = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`
  return { path, data: Buffer.from(text, 'utf8') }
}

const SAMPLE_TOKEN_SPECS: Readonly<Record<string, ThemeTokenSpec>> = {
  'radius-card': { kind: 'length', min: 0, max: 24, default: 12 },
  'glass-blur': { kind: 'number', min: 0, max: 40, default: 0 },
  density: { kind: 'enum', values: ['compact', 'comfortable', 'spacious'], default: 'comfortable' },
  'shadow-card': { kind: 'shadow', default: '0px 2px 8px rgba(0, 0, 0, 0.12)' },
}

describe('theme manifest schema (format 1 and format 2)', () => {
  it('keeps format 1 backwards compatibility and enforces both variants', () => {
    const v1 = JSON.stringify({
      kettuTheme: 1,
      name: 'Classic Dusk',
      author: 'Alice',
      version: '1.0.0',
      light: { colors: { 'bg-app': '#ffffff' } },
      dark: { colors: { 'bg-app': '#111111' } },
      unknownTop: true,
    })
    const ok = parseThemeFile(v1)
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.theme.format).toBe(1)
    expect(ok.ignored).toEqual(['unknownTop'])

    const missingDark = parseThemeFile(
      JSON.stringify({ kettuTheme: 1, name: 'Half', light: { colors: {} } }),
    )
    expect(missingDark).toEqual({
      ok: false,
      error: { code: 'missing-variant', variant: 'dark', file: 'theme.json', line: 1 },
    })

    // Gradients are format 2 only.
    const v1Gradient = parseThemeFile(
      JSON.stringify({
        kettuTheme: 1,
        name: 'V1 Grad',
        light: { colors: { 'bg-app': 'linear-gradient(90deg, #111, #222)' } },
        dark: { colors: {} },
      }),
    )
    expect(v1Gradient.ok).toBe(false)
    if (!v1Gradient.ok) expect(v1Gradient.error.code).toBe('invalid-color')
  })

  it('supports format 2 single-mode themes, gradients on backgrounds, value token clamping, and shadows', () => {
    const manifest = {
      kettuTheme: THEME_FORMAT,
      name: 'Midnight Studio',
      author: 'Kettu',
      version: '2.0.0',
      license: 'MIT',
      description: 'Dark studio theme',
      tokens: {
        'radius-card': '999px',
        'glass-blur': -5,
        density: 'compact',
        'shadow-card': { x: 0, y: 4, blur: 16, spread: 0, color: 'rgba(0, 0, 0, 0.25)' },
        'future-token': 123,
      },
      dark: {
        colors: {
          'bg-app': 'linear-gradient(135deg, #0d1117 0%, #161b22 100%)',
          'text-primary': '#f0f6fc',
        },
        tokens: {
          'shadow-card': '0px 2px 6px rgba(0, 0, 0, 0.4)',
        },
      },
    }
    const parsed = parseThemeFile(JSON.stringify(manifest, null, 2), {
      valueTokens: SAMPLE_TOKEN_SPECS,
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.theme.format).toBe(2)
    expect(themePinnedMode(parsed.theme)).toBe('dark')
    expect(themeVariant(parsed.theme, 'light')).toBe(parsed.theme.dark)
    expect(parsed.theme.tokens).toEqual({
      'radius-card': 24,
      'glass-blur': 0,
      density: 'compact',
      'shadow-card': '0px 4px 16px 0px rgba(0, 0, 0, 0.25)',
    })
    expect(parsed.theme.dark?.tokens).toEqual({
      'shadow-card': '0px 2px 6px rgba(0, 0, 0, 0.4)',
    })
    expect(parsed.ignored).toEqual(['tokens.future-token'])

    // Format 2 themes may omit both light and dark to inherit built-in palettes.
    const minimal = parseThemeFile(JSON.stringify({ kettuTheme: THEME_FORMAT, name: 'Minimal V2' }))
    expect(minimal.ok).toBe(true)
    if (minimal.ok) {
      expect(themePinnedMode(minimal.theme)).toBeNull()
      expect(themeVariant(minimal.theme, 'dark')).toBeUndefined()
    }
  })

  it('rejects gradients on non-background tokens and reports exact file and line numbers', () => {
    const source = [
      '{',
      '  "kettuTheme": 2,',
      '  "name": "Bad Text Grad",',
      '  "dark": {',
      '    "colors": {',
      '      "text-primary": "linear-gradient(90deg, #fff, #000)"',
      '    }',
      '  }',
      '}',
    ].join('\n')
    const parsed = parseThemeFile(source)
    expect(parsed).toEqual({
      ok: false,
      error: {
        code: 'invalid-color',
        path: 'dark.colors.text-primary',
        file: 'theme.json',
        line: 6,
      },
    })

    const badJson = '{\n  "kettuTheme": 2,\n  "name": "Broken",\n  bad\n}'
    const syntax = parseThemeFile(badJson)
    expect(syntax).toEqual({
      ok: false,
      error: { code: 'not-json', file: 'theme.json', line: 4 },
    })
  })

  it('rejects invalid enum and unsafe shadow tokens against THEME_VALUE_TOKENS', () => {
    const badEnum = parseThemeFile(
      JSON.stringify({
        kettuTheme: 2,
        name: 'Bad Enum',
        tokens: { density: 'giant' },
        dark: { colors: {} },
      }),
      { valueTokens: SAMPLE_TOKEN_SPECS },
    )
    expect(badEnum.ok).toBe(false)
    if (!badEnum.ok) expect(badEnum.error.code).toBe('invalid-field')

    const badShadow = parseThemeFile(
      JSON.stringify({
        kettuTheme: 2,
        name: 'Bad Shadow',
        tokens: { 'shadow-card': '0px 2px 4px red; background: url(https://evil.test/x)' },
        dark: { colors: {} },
      }),
      { valueTokens: SAMPLE_TOKEN_SPECS },
    )
    expect(badShadow.ok).toBe(false)
    if (!badShadow.ok) expect(badShadow.error.code).toBe('invalid-field')
  })
})

describe('whole-package validation security boundaries', () => {
  it('validates a complete format 2 theme package with fonts, backgrounds, icons, sounds, code theme, and CSS', () => {
    const manifest = {
      kettuTheme: 2,
      name: 'Complete Pack',
      author: 'Designer',
      version: '1.2.0',
      license: 'MIT',
      description: 'All package features',
      preview: 'assets/preview.png',
      fonts: {
        ui: 'Display Sans',
        heading: 'Display Sans',
        mono: 'jetbrains-mono',
        faces: [
          { family: 'Display Sans', src: 'assets/fonts/display.woff2', weight: '400 700' },
          { family: 'Classic Mono', src: 'assets/fonts/mono.ttf', weight: 400 },
          { family: 'Book Serif', src: 'assets/fonts/serif.otf', style: 'italic' },
        ],
      },
      backgrounds: {
        window: { src: 'assets/bg.webp', fit: 'cover', overlay: 'rgba(0, 0, 0, 0.3)', blur: 8 },
        sidebar: { src: 'assets/ambient.mp4', opacity: 0.4 },
      },
      window: { material: 'vibrancy', opacity: 0.9 },
      icons: {
        app: 'assets/app.png',
        tray: 'assets/tray.svg',
        ui: { send: 'assets/send.svg' },
      },
      sounds: {
        turnEnded: 'assets/done.wav',
      },
      dark: {
        code: 'assets/code-dark.json',
        colors: { 'bg-app': '#101218', 'text-primary': '#eef2f6' },
      },
    }
    const css = [
      '@font-face { font-family: "Display Sans"; src: url("assets/fonts/display.woff2"); }',
      '.card { background-image: url("assets/photo.jpg"); }',
    ].join('\n')
    const codeTheme = { name: 'custom-dark', type: 'dark', colors: {}, tokenColors: [] }

    const result = validateThemePackage([
      file('theme.json', manifest),
      file('theme.css', css),
      file('assets/preview.png', PNG_BYTES),
      file('assets/app.png', PNG_BYTES),
      file('assets/photo.jpg', JPEG_BYTES),
      file('assets/bg.webp', WEBP_BYTES),
      file('assets/ambient.mp4', MP4_BYTES),
      file('assets/tray.svg', SAFE_SVG),
      file('assets/send.svg', SAFE_SVG),
      file('assets/done.wav', WAV_BYTES),
      file('assets/fonts/display.woff2', WOFF2_BYTES),
      file('assets/fonts/mono.ttf', TTF_BYTES),
      file('assets/fonts/serif.otf', OTF_BYTES),
      file('assets/code-dark.json', codeTheme),
    ])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.pkg.theme.name).toBe('Complete Pack')
    expect(result.pkg.cssText).toBe(css)
    expect(result.pkg.assets.get('assets/fonts/display.woff2')).toBe('font')
    expect(result.pkg.assets.get('assets/done.wav')).toBe('audio')
    expect(result.pkg.assets.get('assets/code-dark.json')).toBe('code')
  })

  it.each([
    ['JavaScript file', 'assets/run.js', 'alert(1)'],
    ['HTML file', 'assets/page.html', '<script>alert(1)</script>'],
    ['shell script', 'assets/install.sh', '#!/bin/sh\necho hi'],
    ['extra CSS outside root', 'assets/extra.css', 'body { color: red; }'],
  ])('rejects disallowed package file: %s', (_, badPath, content) => {
    const manifest = { kettuTheme: 2, name: 'Test', dark: { colors: {} } }
    const result = validateThemePackage([file('theme.json', manifest), file(badPath, content)])
    expect(result).toEqual({
      ok: false,
      error: { code: 'disallowed-file', file: badPath, line: 1 },
    })
  })

  it('leaves out files this version does not know, and still refuses them in format 1', () => {
    const v2 = { kettuTheme: 2, name: 'Test', dark: { colors: {} } }
    const result = validateThemePackage([
      file('theme.json', v2),
      file('index.html', '<html></html>'),
      file('components/from.the-future.html', '<b>hi</b>'),
    ])
    expect(result.ok && result.pkg.ignored).toEqual([
      'components/from.the-future.html',
      'index.html',
    ])
    expect(result.ok && result.pkg.files.map((entry) => entry.path)).toEqual(['theme.json'])

    const v1 = { kettuTheme: 1, name: 'Test', light: { colors: {} }, dark: { colors: {} } }
    expect(validateThemePackage([file('theme.json', v1), file('index.html', 'x')])).toEqual({
      ok: false,
      error: { code: 'disallowed-file', file: 'index.html', line: 1 },
    })
  })

  it('refuses a theme that asks for a newer Kettu, saying which', () => {
    const manifest = {
      kettuTheme: 2,
      name: 'Test',
      minKettuVersion: '0.2.0',
      dark: { colors: {} },
    }
    const files = [file('theme.json', manifest)]
    expect(validateThemePackage(files, { appVersion: '0.1.99' })).toEqual({
      ok: false,
      error: { code: 'newer-kettu', version: '0.2.0', file: 'theme.json', line: 1 },
    })
    expect(validateThemePackage(files, { appVersion: '0.2.0' }).ok).toBe(true)
    expect(validateThemePackage(files).ok).toBe(true)
  })

  it('names what is wrong in a component without refusing the theme', () => {
    const manifest = { kettuTheme: 2, name: 'Test', dark: { colors: {} } }
    const result = validateThemePackage([
      file('theme.json', manifest),
      file('components/composer.foot.html', '<p>\n{cache.nope}</p><img src="assets/none.png">'),
      file('components/composer.foot.css', '@import "https://example.com/x.css";'),
    ])
    expect(result.ok && result.pkg.components.map((component) => component.id)).toEqual([
      'composer.foot',
    ])
    expect(result.ok && result.pkg.componentProblems).toEqual([
      {
        file: 'components/composer.foot.html',
        line: 2,
        code: 'unknown-field',
        detail: 'cache.nope',
      },
      { file: 'components/composer.foot.html', line: 1, code: 'image', detail: 'assets/none.png' },
      { file: 'components/composer.foot.css', line: 1, code: 'css-import', detail: '' },
    ])
  })

  it('notes what a later check finds in a component, and keeps the component', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><filter id="glass"/></svg>'
    const css = 'b { filter: url("assets/a.svg#glass") }\ni { filter: url("assets/a.svg#gone") }'
    const files = [
      file('theme.json', { kettuTheme: 2, name: 'Test', dark: { colors: {} } }),
      file('assets/a.svg', svg),
      file(
        'components/composer.foot.html',
        '<k-each of="limits" as="l" k-if="limits">{l.label}</k-each>\n' +
          '<k-each of="limits" class="{nope}" title="a" k-action="usage" k-fold="1">a</k-each>',
      ),
      file('components/composer.foot.css', css),
    ]
    const result = validateThemePackage(files)
    if (!result.ok) throw new Error(result.error.code)
    expect(result.pkg.componentProblems).toEqual([])
    const each = { file: 'components/composer.foot.html', line: 2, code: 'each-attribute' }
    expect(result.pkg.componentNotes).toEqual([
      ...['class', 'title', 'k-action', 'k-fold'].map((detail) => ({ ...each, detail })),
      { file: 'components/composer.foot.css', line: 2, code: 'css-url', detail: '' },
    ])
    // `theme.css` is held to the same rule, and refused by it.
    expect(validateThemePackage([...files, file('theme.css', css)])).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 2 },
    })
  })

  it('rejects unsafe paths and case-insensitive path collisions', () => {
    const manifest = { kettuTheme: 2, name: 'Test', dark: { colors: {} } }
    expect(
      validateThemePackage([file('theme.json', manifest), file('../escape.png', PNG_BYTES)]),
    ).toEqual({
      ok: false,
      error: { code: 'unsafe-path', file: '../escape.png', line: 1 },
    })
    expect(
      validateThemePackage([
        file('theme.json', manifest),
        file('assets/Icon.png', PNG_BYTES),
        file('assets/icon.png', PNG_BYTES),
      ]),
    ).toEqual({
      ok: false,
      error: { code: 'unsafe-path', file: 'assets/icon.png', line: 1 },
    })
  })

  it('enforces woff2/ttf/otf font allowlist and magic headers', () => {
    const manifest = { kettuTheme: 2, name: 'Fonts', dark: { colors: {} } }
    for (const badExt of ['assets/old.woff', 'assets/ie.eot', 'assets/pack.ttc']) {
      const res = validateThemePackage([file('theme.json', manifest), file(badExt, WOFF2_BYTES)])
      expect(res).toEqual({
        ok: false,
        error: { code: 'invalid-font', file: badExt, line: 1 },
      })
    }
    const spoofedWoff2 = validateThemePackage([
      file('theme.json', manifest),
      file('assets/fake.woff2', Buffer.from('<script>alert(1)</script>')),
    ])
    expect(spoofedWoff2).toEqual({
      ok: false,
      error: { code: 'invalid-font', file: 'assets/fake.woff2', line: 1 },
    })
  })

  it('rejects spoofed binary assets whose bytes do not match their extension', () => {
    const manifest = { kettuTheme: 2, name: 'Spoof', dark: { colors: {} } }
    const res = validateThemePackage([
      file('theme.json', manifest),
      file('assets/fake.png', Buffer.from('<html>not a png</html>')),
    ])
    expect(res).toEqual({
      ok: false,
      error: { code: 'invalid-asset', file: 'assets/fake.png', line: 1 },
    })
  })

  it.each([
    ['script element', '<svg><script>alert(1)</script></svg>'],
    ['foreignObject', '<svg><foreignObject><div>x</div></foreignObject></svg>'],
    ['iframe element', '<svg><iframe src="https://evil.test"/></svg>'],
    ['inline event handler', '<svg onload="alert(1)"><rect/></svg>'],
    ['DOCTYPE declaration', '<!DOCTYPE svg><svg/>'],
    ['ENTITY declaration', '<!ENTITY x "y"><svg/>'],
    ['external href', '<svg><image href="https://evil.test/x.png"/></svg>'],
    ['xlink external href', '<svg><use xlink:href="https://evil.test/sprite.svg#a"/></svg>'],
    [
      'custom-prefixed external href',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink"><use x:href="https://evil.test/sprite.svg#a"/></svg>',
    ],
    ['entity-encoded javascript uri', '<svg><a href="&#x6a;avascript:alert(1)"><rect/></a></svg>'],
    ['style tag with @import', '<svg><style>@import "https://evil.test/a.css";</style></svg>'],
    [
      'style tag with entity-encoded @import',
      '<svg><style>&#x40;import "https://evil.test/a.css";</style></svg>',
    ],
    [
      'style attribute with url()',
      '<svg><rect style="background:url(https://evil.test/a.png)"/></svg>',
    ],
  ])('rejects unsafe SVG markup: %s', (_, markup) => {
    const err = validateSvgAsset('assets/icon.svg', Buffer.from(markup, 'utf8'))
    expect(err).not.toBeNull()
    expect(err?.file).toBe('assets/icon.svg')
  })

  it('allows static SVG text, tspan, and local-fragment textPath elements in theme packages', () => {
    const textSvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 240 80">
  <defs>
    <path id="arc" d="M 10 60 Q 120 10 230 60"/>
    <linearGradient id="ink" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#e5e7eb"/>
      <stop offset="100%" stop-color="#9ca3af"/>
    </linearGradient>
  </defs>
  <rect width="240" height="80" rx="8" fill="#18181b"/>
  <text id="heading" x="16" y="28" font-family="Inter, sans-serif" font-size="14" font-weight="600" fill="url(#ink)" text-anchor="start">
    Usage &amp; Limits <tspan fill="#a1a1aa" font-weight="400">(&gt; 80%)</tspan>
  </text>
  <text font-size="11" fill="#d4d4d8">
    <textPath href="#arc" startOffset="10%">Curved label</textPath>
  </text>
  <text font-size="11" fill="#d4d4d8">
    <textPath xlink:href="#arc">Legacy xlink label</textPath>
  </text>
</svg>`

    const inspected = inspectSvgAsset('assets/usage-panel-dark.svg', Buffer.from(textSvg, 'utf8'))
    expect(inspected.ok).toBe(true)
    if (!inspected.ok) return
    expect([...inspected.info.filterIds]).toEqual([])
    expect([...inspected.info.referencedAssets]).toEqual([])
    expect(validateSvgAsset('assets/usage-panel-dark.svg', Buffer.from(textSvg, 'utf8'))).toBeNull()

    const manifest = {
      kettuTheme: 2,
      name: 'Text SVG Pack',
      dark: {
        backgrounds: { thread: { src: 'assets/usage-panel-dark.svg', fit: 'contain' } },
        colors: { 'bg-app': '#18181b', 'text-primary': '#f4f4f5' },
      },
    }
    const pkgRes = validateThemePackage([
      file('theme.json', manifest),
      file('assets/usage-panel-dark.svg', textSvg),
    ])
    expect(pkgRes.ok).toBe(true)
  })

  it.each([
    [
      'textPath with https href',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><textPath href="https://evil.test/path.svg#arc">hi</textPath></text></svg>',
    ],
    [
      'textPath with external xlink:href',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><text><textPath xlink:href="https://evil.test/path.svg#arc">hi</textPath></text></svg>',
    ],
    [
      'textPath with javascript href',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><textPath href="javascript:alert(1)">hi</textPath></text></svg>',
    ],
    [
      'textPath with javascript xlink:href',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><text><textPath xlink:href="javascript:alert(1)">hi</textPath></text></svg>',
    ],
    [
      'textPath with entity-encoded javascript href',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><textPath href="&#x6a;avascript:alert(1)">hi</textPath></text></svg>',
    ],
    [
      'textPath with data uri href',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><textPath href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">hi</textPath></text></svg>',
    ],
    [
      'textPath pointing to another package file',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><textPath href="other.svg#arc">hi</textPath></text></svg>',
    ],
    [
      'textPath with valid href and external xlink:href',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><text><textPath href="#arc" xlink:href="https://evil.test/p.svg#arc">hi</textPath></text></svg>',
    ],
    [
      'text with href attribute',
      '<svg xmlns="http://www.w3.org/2000/svg"><text href="#arc">hi</text></svg>',
    ],
    [
      'tspan with href attribute',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><tspan href="#arc">hi</tspan></text></svg>',
    ],
    [
      'text with onload event handler',
      '<svg xmlns="http://www.w3.org/2000/svg"><text onload="alert(1)">hi</text></svg>',
    ],
    [
      'tspan with onclick event handler',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><tspan onclick="alert(1)">hi</tspan></text></svg>',
    ],
    [
      'textPath with onclick event handler',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><textPath href="#arc" onclick="alert(1)">hi</textPath></text></svg>',
    ],
    [
      'text containing script element',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><script>alert(1)</script></text></svg>',
    ],
    [
      'text containing foreignObject element',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><foreignObject><div>x</div></foreignObject></text></svg>',
    ],
    [
      'text containing anchor element',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><a href="https://evil.test">click</a></text></svg>',
    ],
    [
      'text with unsafe style url()',
      '<svg xmlns="http://www.w3.org/2000/svg"><text style="fill: url(https://evil.test/x)">hi</text></svg>',
    ],
    [
      'text with unknown XML entity',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>',
    ],
  ])('rejects unsafe SVG text construct: %s', (_, markup) => {
    const err = validateSvgAsset('assets/usage-panel-dark.svg', Buffer.from(markup, 'utf8'))
    expect(err).not.toBeNull()
    expect(err?.code).toBe('unsafe-svg')
  })

  it('enforces package total cap, file count cap, and per-type file size caps', () => {
    const manifest = { kettuTheme: 2, name: 'Caps', dark: { colors: {} } }

    const bigSvg = Buffer.concat([
      Buffer.from('<svg>'),
      Buffer.alloc(THEME_ASSET_MAX_BYTES.svg + 10, 0x20),
      Buffer.from('</svg>'),
    ])
    expect(
      validateThemePackage([file('theme.json', manifest), file('assets/big.svg', bigSvg)]),
    ).toEqual({
      ok: false,
      error: { code: 'file-too-large', file: 'assets/big.svg', line: 1 },
    })

    const manyFiles: ThemePackageFile[] = [file('theme.json', manifest)]
    for (let i = 0; i < THEME_PACKAGE_MAX_FILES; i++) {
      manyFiles.push(file(`assets/i-${i}.png`, PNG_BYTES))
    }
    expect(validateThemePackage(manyFiles)).toEqual({
      ok: false,
      error: { code: 'too-large', file: 'theme.json', line: 1 },
    })

    // Exceed 25 MiB total with valid 9 MiB chunks under the 10 MiB video cap.
    const chunk = new Uint8Array(9 * 1024 * 1024)
    chunk.set(MP4_BYTES, 0)
    const totalExceeded = validateThemePackage([
      file('theme.json', manifest),
      file('assets/v1.mp4', chunk),
      file('assets/v2.mp4', chunk),
      file('assets/v3.mp4', chunk),
    ])
    expect(totalExceeded.ok).toBe(false)
    if (!totalExceeded.ok) {
      expect(totalExceeded.error.code).toBe('too-large')
      expect(THEME_PACKAGE_MAX_BYTES).toBe(25 * 1024 * 1024)
    }
  })

  it('reports missing or wrong-kind manifest asset references with manifest line number', () => {
    const manifestText = [
      '{',
      '  "kettuTheme": 2,',
      '  "name": "Missing Ref",',
      '  "backgrounds": {',
      '    "window": { "src": "assets/nope.png" }',
      '  },',
      '  "dark": { "colors": {} }',
      '}',
    ].join('\n')
    expect(validateThemePackage([file('theme.json', manifestText)])).toEqual({
      ok: false,
      error: {
        code: 'missing-asset',
        asset: 'assets/nope.png',
        file: 'theme.json',
        line: 5,
      },
    })

    // Audio referenced where a font is expected fails with invalid-font.
    const wrongKind = {
      kettuTheme: 2,
      name: 'Wrong Kind',
      fonts: {
        ui: 'Weird',
        faces: [{ family: 'Weird', src: 'assets/beep.wav' }],
      },
      dark: { colors: {} },
    }
    const wrongRes = validateThemePackage([
      file('theme.json', wrongKind),
      file('assets/beep.wav', WAV_BYTES),
    ])
    expect(wrongRes.ok).toBe(false)
    if (!wrongRes.ok) {
      expect(wrongRes.error.code).toBe('invalid-font')
      expect(wrongRes.error.file).toBe('theme.json')
    }
  })

  it('checks light and dark preview images and names the file that fails', () => {
    const manifest = {
      kettuTheme: 2,
      name: 'Two Previews',
      previews: { light: 'assets/light.png', dark: 'assets/dark.webp' },
      light: { colors: {} },
      dark: { colors: {} },
    }
    const ok = validateThemePackage([
      file('theme.json', manifest),
      file('assets/light.png', PNG_BYTES),
      file('assets/dark.webp', WEBP_BYTES),
    ])
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.pkg.theme.previews).toEqual({ light: 'assets/light.png', dark: 'assets/dark.webp' })
      expect(themePreviewAsset(ok.pkg.theme, 'dark')).toBe('assets/dark.webp')
      expect(themePreviewAsset(ok.pkg.theme, 'light')).toBe('assets/light.png')
    }

    const missing = validateThemePackage([
      file('theme.json', manifest),
      file('assets/light.png', PNG_BYTES),
    ])
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.error).toMatchObject({ code: 'missing-asset', asset: 'assets/dark.webp' })
    }

    const big = new Uint8Array(THEME_ASSET_MAX_BYTES.image + 1)
    big.set(PNG_BYTES, 0)
    const tooBig = validateThemePackage([
      file('theme.json', manifest),
      file('assets/light.png', big),
      file('assets/dark.webp', WEBP_BYTES),
    ])
    expect(tooBig.ok).toBe(false)
    if (!tooBig.ok) expect(tooBig.error.file).toBe('assets/light.png')

    const outside = parseThemeFile(
      JSON.stringify({ ...manifest, previews: { light: '../light.png' } }),
    )
    expect(outside.ok).toBe(false)
  })

  it('reads the single preview as the image of a theme without per-mode previews', () => {
    const darkOnly = parseThemeFile(
      JSON.stringify({
        kettuTheme: 2,
        name: 'Dark Only',
        previews: { dark: 'assets/dark.png' },
        dark: { colors: {} },
      }),
    )
    expect(darkOnly.ok).toBe(true)
    if (darkOnly.ok) expect(themePreviewAsset(darkOnly.theme, 'light')).toBe('assets/dark.png')

    const single = parseThemeFile(
      JSON.stringify({
        kettuTheme: 2,
        name: 'Single',
        preview: 'assets/preview.png',
        light: { colors: {} },
        dark: { colors: {} },
      }),
    )
    expect(single.ok).toBe(true)
    if (single.ok) expect(themePreviewAsset(single.theme, 'dark')).toBe('assets/preview.png')
    expect(themePreviewAsset(null, 'light')).toBeNull()
  })

  it('checks theme.css against package assets and reports CSS file and line on failure', () => {
    const manifest = { kettuTheme: 2, name: 'Bad Css Pack', dark: { colors: {} } }
    const css = '.ok { color: #fff; }\n.bad { background: url("https://evil.test/x.png"); }\n'
    const res = validateThemePackage([file('theme.json', manifest), file('theme.css', css)])
    expect(res).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 2 },
    })
  })

  it('validates optical refraction SVG filters with allowlisted primitives, inline geometry, raster data URIs, and package-local <feImage>', () => {
    const pngDataUri = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}`
    const filterSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="0" height="0">
  <defs>
    <linearGradient id="lens-grad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#000"/>
      <stop offset="100%" stop-color="#f00"/>
    </linearGradient>
    <rect id="lens-shape" width="100" height="100" fill="url(#lens-grad)"/>
    <use id="lens-copy" href="#lens-shape"/>
    <filter id="refract" color-interpolation-filters="sRGB">
      <feImage href="#lens-shape" result="inlineMap"/>
      <feImage xlink:href="${pngDataUri}" result="dataMap"/>
      <feImage href="disp.png" result="fileMap"/>
      <feTurbulence type="fractalNoise" baseFrequency="0.02" numOctaves="2" result="noise"/>
      <feGaussianBlur in="noise" stdDeviation="1.5" result="blur"/>
      <feDisplacementMap in="SourceGraphic" in2="fileMap" scale="18" xChannelSelector="R" yChannelSelector="G" result="disp"/>
      <feColorMatrix in="disp" type="saturate" values="1.2" result="sat"/>
      <feComponentTransfer in="sat" result="ct">
        <feFuncR type="linear" slope="1.05"/>
        <feFuncG type="linear" slope="1.0"/>
        <feFuncB type="linear" slope="0.98"/>
        <feFuncA type="identity"/>
      </feComponentTransfer>
      <feSpecularLighting in="blur" surfaceScale="2" specularConstant="0.8" specularExponent="20" result="spec">
        <feDistantLight azimuth="45" elevation="55"/>
      </feSpecularLighting>
      <feDiffuseLighting in="blur" surfaceScale="1" diffuseConstant="0.5" result="diff">
        <fePointLight x="50" y="50" z="20"/>
      </feDiffuseLighting>
      <feDiffuseLighting in="blur" surfaceScale="1" diffuseConstant="0.3" result="spot">
        <feSpotLight x="10" y="10" z="30" pointsAtX="50" pointsAtY="50" pointsAtZ="0"/>
      </feDiffuseLighting>
      <feFlood flood-color="#ffffff" flood-opacity="0.1" result="tint"/>
      <feOffset in="tint" dx="1" dy="1" result="shifted"/>
      <feMorphology in="shifted" operator="dilate" radius="1" result="morph"/>
      <feTile in="morph" result="tiled"/>
      <feConvolveMatrix in="tiled" order="3" kernelMatrix="0 0 0 0 1 0 0 0 0" result="conv"/>
      <feBlend in="ct" in2="spec" mode="screen" result="blended"/>
      <feComposite in="blended" in2="diff" operator="in" result="comp"/>
      <feDropShadow dx="0" dy="2" stdDeviation="4" flood-opacity="0.2" result="shadow"/>
      <feMerge>
        <feMergeNode in="shadow"/>
        <feMergeNode in="comp"/>
      </feMerge>
    </filter>
  </defs>
</svg>`

    const inspected = inspectSvgAsset('assets/lens.svg', Buffer.from(filterSvg, 'utf8'), {
      availableAssets: new Map([['assets/disp.png', 'image']]),
    })
    expect(inspected.ok).toBe(true)
    if (!inspected.ok) return
    expect([...inspected.info.filterIds]).toEqual(['refract'])
    expect([...inspected.info.referencedAssets]).toEqual(['assets/disp.png'])

    const manifest = { kettuTheme: 2, name: 'Liquid Glass', dark: { colors: {} } }
    const css = [
      ':root { --glass-lens: url("assets/lens.svg#refract"); }',
      '[data-kettu-slot="composer"] { backdrop-filter: url("assets/lens.svg#refract") blur(8px); }',
    ].join('\n')
    const pkgRes = validateThemePackage([
      file('theme.json', manifest),
      file('theme.css', css),
      file('assets/lens.svg', filterSvg),
      file('assets/disp.png', PNG_BYTES),
    ])
    expect(pkgRes.ok).toBe(true)
  })

  it.each([
    [
      'feImage with https url',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="https://evil.test/x.png"/></filter></svg>',
    ],
    [
      'feImage with protocol-relative url',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="//evil.test/x.png"/></filter></svg>',
    ],
    [
      'feImage with file url',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="file:///etc/passwd"/></filter></svg>',
    ],
    [
      'feImage with javascript uri',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="javascript:alert(1)"/></filter></svg>',
    ],
    [
      'feImage with vbscript uri',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="vbscript:msgbox(1)"/></filter></svg>',
    ],
    [
      'feImage with svg data uri',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+"/></filter></svg>',
    ],
    [
      'feImage with html data uri',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="data:text/html;base64,PHNjcmlwdD4="/></filter></svg>',
    ],
    [
      'feImage with spoofed png data uri',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="data:image/png;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="/></filter></svg>',
    ],
    [
      'feImage with path traversal',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="../secret.png"/></filter></svg>',
    ],
    [
      'feImage with absolute path',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="/assets/disp.png"/></filter></svg>',
    ],
    [
      'feImage with relative path without availableAssets',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="disp.png"/></filter></svg>',
    ],
    [
      'feImage with onload event handler',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="#s" onload="alert(1)"/></filter></svg>',
    ],
    [
      'filter primitive outside <filter>',
      '<svg xmlns="http://www.w3.org/2000/svg"><feGaussianBlur stdDeviation="2"/></svg>',
    ],
    [
      'nested <filter>',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="a"><filter id="b"/></filter></svg>',
    ],
    [
      'use pointing to another package file',
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="other.svg#shape"/></svg>',
    ],
    [
      'SMIL animate tag',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect><animate attributeName="x" from="0" to="10"/></rect></svg>',
    ],
    [
      'SMIL set tag',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect><set attributeName="fill" to="red"/></rect></svg>',
    ],
    [
      'xml-stylesheet processing instruction',
      '<?xml-stylesheet type="text/xsl" href="https://evil.test/x.xsl"?><svg xmlns="http://www.w3.org/2000/svg"/>',
    ],
    [
      'CDATA outside style',
      '<svg xmlns="http://www.w3.org/2000/svg"><![CDATA[<script>alert(1)</script>]]></svg>',
    ],
    [
      'unknown XML entity reference',
      '<svg xmlns="http://www.w3.org/2000/svg"><title>&xxe;</title></svg>',
    ],
    [
      'C0 control entity in attribute',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="&#x01;javascript:alert(1)"/></filter></svg>',
    ],
    [
      'unclosed url() in attribute',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.test/x"/></svg>',
    ],
    [
      'mismatched quotes in style url()',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill: url(\'#g&quot;)"/></svg>',
    ],
    [
      'duplicate root svg elements',
      '<svg xmlns="http://www.w3.org/2000/svg"/><svg xmlns="http://www.w3.org/2000/svg"/>',
    ],
    ['unbalanced svg tags', '<svg xmlns="http://www.w3.org/2000/svg"><defs></svg>'],
    ['non-SVG default xmlns', '<svg xmlns="http://www.w3.org/1999/xhtml"><rect/></svg>'],
    [
      'xml:base attribute',
      '<svg xmlns="http://www.w3.org/2000/svg" xml:base="../"><filter id="f"><feImage href="#s"/></filter></svg>',
    ],
  ])('rejects unsafe filter SVG construct: %s', (_, markup) => {
    const err = validateSvgAsset('assets/lens.svg', Buffer.from(markup, 'utf8'))
    expect(err).not.toBeNull()
    expect(err?.code).toBe('unsafe-svg')
  })

  it('rejects package theme.css referencing missing or non-filter SVG fragment ids and bad <feImage> targets', () => {
    const manifest = { kettuTheme: 2, name: 'Bad Filter Pack', dark: { colors: {} } }
    const svgWithFilterAndRect =
      '<svg xmlns="http://www.w3.org/2000/svg"><defs><rect id="shape" width="10" height="10"/><filter id="refract"><feGaussianBlur stdDeviation="2"/></filter></defs></svg>'

    expect(
      validateThemePackage([
        file('theme.json', manifest),
        file('theme.css', '.a { backdrop-filter: url("assets/lens.svg#missing"); }\n'),
        file('assets/lens.svg', svgWithFilterAndRect),
      ]),
    ).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })

    // `#shape` is a <rect>, not a <filter> -> rejected.
    expect(
      validateThemePackage([
        file('theme.json', manifest),
        file('theme.css', '.a { backdrop-filter: url("assets/lens.svg#shape"); }\n'),
        file('assets/lens.svg', svgWithFilterAndRect),
      ]),
    ).toEqual({
      ok: false,
      error: { code: 'css-url', file: 'theme.css', line: 1 },
    })

    // <feImage> pointing to a missing package asset -> missing-asset.
    const svgMissingFeImage =
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="refract"><feImage href="nope.png"/></filter></svg>'
    expect(
      validateThemePackage([
        file('theme.json', manifest),
        file('assets/lens.svg', svgMissingFeImage),
      ]),
    ).toEqual({
      ok: false,
      error: { code: 'missing-asset', asset: 'assets/nope.png', file: 'assets/lens.svg', line: 1 },
    })

    // <feImage> pointing to another .svg instead of a raster image -> unsafe-svg.
    const svgFeImageToSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="refract"><feImage href="other.svg"/></filter></svg>'
    expect(
      validateThemePackage([
        file('theme.json', manifest),
        file('assets/lens.svg', svgFeImageToSvg),
        file('assets/other.svg', SAFE_SVG),
      ]),
    ).toEqual({
      ok: false,
      error: { code: 'unsafe-svg', file: 'assets/lens.svg', line: 1 },
    })
  })
})

describe('standalone single-file validation and package export routing (#8069)', () => {
  it('accepts plain themes with built-in code schemes and bundled fonts', () => {
    const manifest = JSON.stringify(
      {
        kettuTheme: THEME_FORMAT,
        name: 'Plain Daylight',
        author: 'Tester',
        version: '1.0.0',
        fonts: { ui: 'inter', prose: 'source-serif-4', code: 'jetbrains-mono' },
        light: {
          code: 'github-light',
          colors: { 'bg-app': '#ffffff', 'text-primary': '#111111' },
        },
        dark: {
          code: 'github-dark',
          colors: { 'bg-app': '#111111', 'text-primary': '#f4f4f4' },
        },
      },
      null,
      2,
    )
    const parsed = parseStandaloneThemeFile(manifest, { file: 'plain.json' })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.assetRefs).toEqual([])
    expect(themeHasAssetRefs(parsed.theme)).toBe(false)
    expect(themeNeedsPackageExport({ theme: parsed.theme })).toBe(false)
  })

  it.each([
    [
      'variant code theme file',
      {
        kettuTheme: 2,
        name: 'Paper Code',
        light: { code: 'assets/code-paper-light.json', colors: { 'bg-app': '#faf4e8' } },
      },
      'assets/code-paper-light.json',
    ],
    [
      'dot-slash variant code theme file',
      {
        kettuTheme: 2,
        name: 'Paper Code Dot',
        dark: { code: './assets/code-paper-dark.json', colors: { 'bg-app': '#1c1612' } },
      },
      'assets/code-paper-dark.json',
    ],
    [
      'custom font face',
      {
        kettuTheme: 2,
        name: 'Custom Font',
        fonts: { ui: 'Pack Font', faces: [{ family: 'Pack Font', src: 'assets/font.woff2' }] },
        dark: { colors: { 'bg-app': '#111111' } },
      },
      'assets/font.woff2',
    ],
    [
      'background asset',
      {
        kettuTheme: 2,
        name: 'Paper Grain',
        light: {
          backgrounds: { thread: { src: 'assets/paper-grain-light.svg', fit: 'tile' } },
          colors: { 'bg-app': '#faf4e8' },
        },
      },
      'assets/paper-grain-light.svg',
    ],
    [
      'icon asset',
      {
        kettuTheme: 2,
        name: 'Icon Pack',
        icons: { app: 'assets/app-icon.png' },
        dark: { colors: { 'bg-app': '#111111' } },
      },
      'assets/app-icon.png',
    ],
    [
      'sound asset',
      {
        kettuTheme: 2,
        name: 'Sound Pack',
        sounds: { turnEnded: 'assets/beep.wav' },
        dark: { colors: { 'bg-app': '#111111' } },
      },
      'assets/beep.wav',
    ],
    [
      'preview asset',
      {
        kettuTheme: 2,
        name: 'Preview Pack',
        preview: 'assets/preview.png',
        dark: { colors: { 'bg-app': '#111111' } },
      },
      'assets/preview.png',
    ],
    [
      'option patch code asset',
      {
        kettuTheme: 2,
        name: 'Option Code Pack',
        options: [
          {
            id: 'syntax',
            type: 'toggle',
            label: 'Custom syntax',
            default: false,
            whenTrue: { light: { code: 'assets/alt-code.json' } },
          },
        ],
        light: { code: 'github-light', colors: { 'bg-app': '#ffffff' } },
      },
      'assets/alt-code.json',
    ],
  ])('rejects standalone JSON with external %s as missing-asset', (_, raw, expectedAsset) => {
    const text = `${JSON.stringify(raw, null, 2)}\n`
    const fullParsed = parseThemeFile(text, { file: 'exported.json' })
    expect(fullParsed.ok).toBe(true)
    if (!fullParsed.ok) return

    const standalone = parseStandaloneThemeFile(text, { file: 'exported.json' })
    expect(standalone.ok).toBe(false)
    if (standalone.ok) return
    expect(standalone.error.code).toBe('missing-asset')
    if (standalone.error.code === 'missing-asset') {
      expect(standalone.error.asset).toBe(expectedAsset)
      expect(standalone.error.file).toBe('exported.json')
      expect(standalone.error.line).toBeGreaterThan(1)
    }

    expect(themeHasAssetRefs(fullParsed.theme)).toBe(true)
    expect(themeNeedsPackageExport({ theme: fullParsed.theme })).toBe(true)
  })

  it('requires package export when an installed theme has theme.css or package assets', () => {
    const parsed = parseStandaloneThemeFile(
      JSON.stringify({
        kettuTheme: 2,
        name: 'CSS Only',
        light: { code: 'github-light', colors: { 'bg-app': '#ffffff' } },
      }),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(themeNeedsPackageExport({ theme: parsed.theme })).toBe(false)
    expect(themeNeedsPackageExport({ theme: parsed.theme, hasCss: true })).toBe(true)
    expect(
      themeNeedsPackageExport({ theme: parsed.theme, assets: ['assets/paper-grain-light.svg'] }),
    ).toBe(true)
  })
})
