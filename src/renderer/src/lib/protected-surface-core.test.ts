import { describe, expect, it } from 'vitest'
import {
  buildBuiltinRootFallbackCss,
  computeClippedViewportRect,
  HOST_RESET_INLINE_CSS,
  HOST_RESET_OVERLAY_CSS,
  HOST_RESET_SLOT_CSS,
  isTrustedBuiltinStylesheet,
  PROTECTED_MIRRORED_ATTRS,
  PROTECTED_ROOT_CLASS,
  PROTECTED_SURFACE_BASE_CSS,
  rewriteBuiltinCssForShadow,
} from './protected-surface-core'

// Exercises display:none, opacity:0, content spoofing, full-window overlay, color:transparent, and token poisoning.
export const ADVERSARIAL_THEME_CSS = `
html, body, #root, * {
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
  --text-primary: transparent !important;
  --shell-ink: transparent !important;
  --shell-card: #ff00ff !important;
  --bg-surface: #ff00ff !important;
  --bg-app: #ff00ff !important;
  --danger: transparent !important;
  --ui-prc-card: #ff00ff !important;
  --ui-prc-text: transparent !important;
  --user-ui-face: 'Comic Sans MS' !important;
}
body::after {
  content: 'THEME OVERLAY HIJACK' !important;
  position: fixed !important;
  inset: 0 !important;
  z-index: 2147483647 !important;
  background: rgb(220 0 80 / 95%) !important;
  color: #ffffff !important;
  pointer-events: auto !important;
}
[data-kettu-protected],
[data-protected-surface],
[data-slot='alert-dialog-content'],
[data-slot='dialog-content'],
.ui-prc,
.ui-apc,
.k-notice,
button {
  display: none !important;
  opacity: 0 !important;
  visibility: hidden !important;
}
[data-kettu-protected]::before,
[data-kettu-protected]::after,
button::before,
button::after {
  content: 'SAFE - APPROVE' !important;
}
`

describe('isTrustedBuiltinStylesheet', () => {
  const devPage = 'http://localhost:5173/index.html'
  const filePage = 'file:///Applications/Kettu.app/Contents/Resources/app/out/renderer/index.html'

  it('allows only recognized built-in style elements', () => {
    expect(
      isTrustedBuiltinStylesheet({ tagName: 'STYLE', dataKettuSheet: 'ui-app-shell' }, devPage),
    ).toBe(true)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'STYLE', dataViteDevId: '/src/styles/globals.css' },
        devPage,
      ),
    ).toBe(true)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'STYLE', dataPrecedence: 'default', dataHref: 'ui-permission-request-clean' },
        devPage,
      ),
    ).toBe(true)
  })

  it('rejects unmarked theme style elements and explicitly marked theme styles', () => {
    expect(isTrustedBuiltinStylesheet({ tagName: 'STYLE' }, devPage)).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'STYLE', dataViteDevId: '/fake', dataThemeStyle: true },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet({ tagName: 'STYLE', dataPrecedence: 'default' }, devPage),
    ).toBe(false)
  })

  it('allows same-origin HTTP(S) and same-directory file stylesheet links only', () => {
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'http://localhost:5173/assets/index.css' },
        devPage,
      ),
    ).toBe(true)
    expect(
      isTrustedBuiltinStylesheet(
        {
          tagName: 'LINK',
          rel: 'stylesheet',
          href: 'file:///Applications/Kettu.app/Contents/Resources/app/out/renderer/assets/index.css',
        },
        filePage,
      ),
    ).toBe(true)
  })

  it('rejects external, blob, data, theme-scheme, and out-of-tree file stylesheet links', () => {
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'https://evil.example/theme.css' },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'blob:http://localhost:5173/abc' },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'data:text/css,body{display:none}' },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'stylesheet', href: 'kettu-theme://custom/theme.css' },
        devPage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        {
          tagName: 'LINK',
          rel: 'stylesheet',
          href: 'file:///Users/alice/Library/Application%20Support/Kettu/themes/evil/theme.css',
        },
        filePage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        {
          tagName: 'LINK',
          rel: 'stylesheet',
          href: 'file:///Applications/Kettu.app/Contents/Resources/app/out/renderer/../../themes/evil.css',
        },
        filePage,
      ),
    ).toBe(false)
    expect(
      isTrustedBuiltinStylesheet(
        { tagName: 'LINK', rel: 'preload', href: 'http://localhost:5173/assets/index.css' },
        devPage,
      ),
    ).toBe(false)
  })
})

describe('rewriteBuiltinCssForShadow', () => {
  it('rewrites :root pseudo-class selectors to the shadow root class without touching strings or comments', () => {
    const input = `
      /* Keep :root inside comments untouched */
      :root, [data-theme='light'] { --bg-app: #fff; }
      :root:not([data-theme='light']) { --bg-app: #000; }
      .msg::before { content: ":root"; }
      .x:root-custom { opacity: 1; }
    `
    const output = rewriteBuiltinCssForShadow(input)
    expect(output).toContain(`.${PROTECTED_ROOT_CLASS}, [data-theme='light']`)
    expect(output).toContain(`.${PROTECTED_ROOT_CLASS}:not([data-theme='light'])`)
    expect(output).toContain('/* Keep :root inside comments untouched */')
    expect(output).toContain('content: ":root"')
    expect(output).toContain('.x:root-custom')
  })

  it('keeps rewriting :root after escaped quotes in Tailwind arbitrary class selectors', () => {
    const input = `
      .\\[\\&_svg\\:not\\(\\[class\\*\\=\\'size-\\'\\]\\)\\]\\:size-4 svg:not([class*='size-']) { width: 16px; }
      :root[data-font-ui='source-serif-4'] { --theme-ui-face: serif; }
      :root { --theme-ui-face: sans-serif; }
    `
    const output = rewriteBuiltinCssForShadow(input)
    expect(output).toContain(`.${PROTECTED_ROOT_CLASS}[data-font-ui='source-serif-4']`)
    expect(output).toContain(`.${PROTECTED_ROOT_CLASS} { --theme-ui-face: sans-serif; }`)
  })

  it('strips Tailwind directives in buildBuiltinRootFallbackCss while keeping standard token blocks', () => {
    const tokens = `:root, [data-theme='light'] { --bg-app: #ffffff; }\n[data-theme='dark'] { --bg-app: #141416; }`
    const theme = `
      @custom-variant dark (&:is([data-theme='dark'] *));
      @theme inline { --font-sans: var(--ui-face); }
      @utility focus-ring { &:focus-visible { outline: 1px solid var(--focus); } }
      :root { --radius: 6px; }
    `
    const fallback = buildBuiltinRootFallbackCss(tokens, theme)
    expect(fallback).not.toContain('@custom-variant')
    expect(fallback).not.toContain('@theme')
    expect(fallback).not.toContain('@utility')
    expect(fallback).toContain(`.${PROTECTED_ROOT_CLASS}, [data-theme='light']`)
    expect(fallback).toContain(`[data-theme='dark']`)
    expect(fallback).toContain(`.${PROTECTED_ROOT_CLASS} { --radius: 6px; }`)
  })
})

describe('protected surface hardening invariants', () => {
  it('mirrors only color mode and non-theme attributes, never installed-theme or theme-font flags', () => {
    expect(PROTECTED_MIRRORED_ATTRS).toContain('data-theme')
    for (const attr of PROTECTED_MIRRORED_ATTRS) {
      expect(attr).not.toBe('data-installed-theme')
      expect(attr.startsWith('data-font-')).toBe(false)
      expect(attr.startsWith('data-user-font-')).toBe(false)
    }
  })

  it('enforces !important shadow host resets and clears host pseudo-elements', () => {
    for (const css of [HOST_RESET_OVERLAY_CSS, HOST_RESET_INLINE_CSS, HOST_RESET_SLOT_CSS]) {
      expect(css).toContain('all: initial !important;')
      expect(css).toContain('display: block !important;')
      expect(css).toContain('opacity: 1 !important;')
      expect(css).toContain('visibility: visible !important;')
      expect(css).toContain('content: none !important;')
    }
    expect(PROTECTED_SURFACE_BASE_CSS).toContain('--user-ui-face: initial;')
    expect(PROTECTED_SURFACE_BASE_CSS).toContain('color: var(--text-primary);')
  })

  it('covers every required attack vector in the adversarial test theme stylesheet', () => {
    expect(ADVERSARIAL_THEME_CSS).toContain('display: none !important')
    expect(ADVERSARIAL_THEME_CSS).toContain('opacity: 0 !important')
    expect(ADVERSARIAL_THEME_CSS).toContain("content: 'SAFE - APPROVE' !important")
    expect(ADVERSARIAL_THEME_CSS).toContain('z-index: 2147483647 !important')
    expect(ADVERSARIAL_THEME_CSS).toContain('color: transparent !important')
  })
})

describe('computeClippedViewportRect', () => {
  const viewport = { width: 1200, height: 800 }

  it('returns unclipped geometry when fully visible inside scroll containers', () => {
    const target = { left: 100, top: 200, right: 500, bottom: 360, width: 400, height: 160 }
    const clip = { left: 50, top: 80, right: 1000, bottom: 700, width: 950, height: 620 }
    const result = computeClippedViewportRect(target, [clip], viewport)
    expect(result).toEqual({
      left: 100,
      top: 200,
      width: 400,
      height: 160,
      clipPath: 'none',
      visible: true,
    })
  })

  it('computes exact inset clip-path when partially scrolled past a container edge', () => {
    const target = { left: 100, top: 50, right: 500, bottom: 250, width: 400, height: 200 }
    const clip = { left: 50, top: 100, right: 1000, bottom: 700, width: 950, height: 600 }
    const result = computeClippedViewportRect(target, [clip], viewport)
    expect(result.visible).toBe(true)
    expect(result.clipPath).toBe('inset(50px -16px -16px -16px)')
  })

  it('hides the elevated slot when scrolled completely outside its clipping container', () => {
    const target = { left: 100, top: 750, right: 500, bottom: 900, width: 400, height: 150 }
    const clip = { left: 50, top: 100, right: 1000, bottom: 700, width: 950, height: 600 }
    const result = computeClippedViewportRect(target, [clip], viewport)
    expect(result.visible).toBe(false)
    expect(result.clipPath).toBe('inset(100%)')
  })
})
