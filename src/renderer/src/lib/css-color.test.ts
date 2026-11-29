import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  _resetCssColorSamplerForTests,
  createCssColorResolver,
  formatCssColor,
  normalizeCssColor,
  parseCssColor,
} from './css-color'

describe('css-color', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    _resetCssColorSamplerForTests()
  })

  it('normalizes issue #3212 color-mix(in srgb, ...) tokens to exact #rrggbb values', () => {
    // Verified against Headless Chrome:
    // color-mix(in srgb, #a3441c 12%, #ffffff) -> color(srgb 0.956706 0.912 0.893176) -> #f4e9e4
    expect(normalizeCssColor('color-mix(in srgb, #a3441c 12%, #ffffff)')).toBe('#f4e9e4')
    expect(normalizeCssColor('color-mix(in srgb, #a3441c 38%, #ffffff)')).toBe('#dcb8a9')
    // Percentage placed before the color is valid per CSS Color 5.
    expect(normalizeCssColor('color-mix(in srgb, 12% #a3441c, #ffffff)')).toBe('#f4e9e4')
  })

  it('handles translucent color-mix with premultiplied alpha interpolation', () => {
    // Mixing with transparent preserves the opaque color channels and scales alpha to 0.12.
    expect(normalizeCssColor('color-mix(in srgb, #a3441c 12%, transparent)')).toBe(
      'rgba(163, 68, 28, 0.12)',
    )
    // Both percentages omitted defaults to 50% / 50%.
    expect(normalizeCssColor('color-mix(in srgb, #ff0000, transparent)')).toBe(
      'rgba(255, 0, 0, 0.5)',
    )
    // Sum < 100% normalizes weights and scales resulting alpha by sum / 100.
    expect(normalizeCssColor('color-mix(in srgb, #ff0000 20%, #0000ff 30%)')).toBe(
      'rgba(102, 0, 153, 0.5)',
    )
    // Sum > 100% normalizes weights with alpha multiplier = 1.
    expect(normalizeCssColor('color-mix(in srgb, #ff0000 60%, #0000ff 60%)')).toBe('#800080')
    // Fractional percentages and two translucent stops.
    expect(
      normalizeCssColor('color-mix(in srgb, rgba(255, 0, 0, 0.5) 50%, rgba(0, 0, 255, 1))'),
    ).toBe('rgba(85, 0, 170, 0.75)')
    // Mixing two transparent stops yields transparent without NaN.
    expect(normalizeCssColor('color-mix(in srgb, transparent 40%, rgba(10, 20, 30, 0))')).toBe(
      'rgba(0, 0, 0, 0)',
    )
  })

  it('handles nested color-mix expressions', () => {
    // Verified against Headless Chrome: color(srgb 0.795882 0.74 0.716471) -> #cbbdb7
    expect(
      normalizeCssColor(
        'color-mix(in srgb, color-mix(in srgb, #a3441c 50%, #000000) 30%, #ffffff)',
      ),
    ).toBe('#cbbdb7')

    expect(
      normalizeCssColor(
        'color-mix(in srgb, color-mix(in srgb, #a3441c 50%, transparent) 40%, #ffffff)',
      ),
    ).toBe('rgba(232, 208, 198, 0.8)')
  })

  it('normalizes Chromium color(srgb ...), color(srgb-linear ...), oklch(), oklab(), and space rgb/hsl', () => {
    // Chromium serializes computed color-mix(in srgb, ...) to color(srgb r g b [/ a]).
    expect(normalizeCssColor('color(srgb 0.956706 0.912 0.893176)')).toBe('#f4e9e4')
    expect(normalizeCssColor('color(srgb 0.639216 0.266667 0.109804 / 0.12)')).toBe(
      'rgba(163, 68, 28, 0.12)',
    )
    expect(normalizeCssColor('color(srgb 100% 50% 0% / 50%)')).toBe('rgba(255, 128, 0, 0.5)')
    expect(normalizeCssColor('color(srgb-linear 1 0 0)')).toBe('#ff0000')

    // Modern CSS Color 4 formats.
    expect(normalizeCssColor('oklch(0.65 0.18 45)')).toBe('#e46212')
    expect(normalizeCssColor('oklch(0.65 0.18 45 / 0.5)')).toBe('rgba(228, 98, 18, 0.5)')
    expect(normalizeCssColor('oklab(0.812779 0.0390135 0.0340552)')).toBe('#e0b7a8')
    expect(normalizeCssColor('oklab(0.65 0.1 0.1 / 40%)')).toBe('rgba(212, 111, 63, 0.4)')
    expect(normalizeCssColor('rgb(16 22 30 / 18%)')).toBe('rgba(16, 22, 30, 0.18)')
    expect(normalizeCssColor('hsl(210 50% 40% / 50%)')).toBe('rgba(51, 102, 153, 0.5)')
    expect(normalizeCssColor('#abc')).toBe('#aabbcc')
    expect(normalizeCssColor('#a3441c80')).toBe('rgba(163, 68, 28, 0.502)')
    expect(normalizeCssColor('transparent')).toBe('rgba(0, 0, 0, 0)')
    expect(normalizeCssColor('white')).toBe('#ffffff')
    expect(normalizeCssColor('black')).toBe('#000000')
  })

  it('evaluates color-mix in oklab, oklch, and srgb-linear spaces', () => {
    // Verified against Headless Chrome: color-mix(in oklab, #a3441c 38%, #ffffff) -> #e0b7a8
    expect(normalizeCssColor('color-mix(in oklab, #a3441c 38%, #ffffff)')).toBe('#e0b7a8')
    // Verified against Headless Chrome: #ffffff has powerless hue, preserving #a3441c hue (~41.13 deg)
    expect(normalizeCssColor('color-mix(in oklch, #a3441c 38%, #ffffff)')).toBe('#e0b7a8')
    // srgb-linear 50% mix of black and white is gamma-encoded (~188 = 0xbc).
    expect(normalizeCssColor('color-mix(in srgb-linear, black 50%, white)')).toBe('#bcbcbc')
  })

  it('formats tiny alphas without scientific notation so khroma and xterm accept them', () => {
    expect(formatCssColor({ r: 1, g: 0, b: 0, a: 1e-5 })).toBe('rgba(255, 0, 0, 0)')
    expect(formatCssColor({ r: 1, g: 0, b: 0, a: 0.0001 })).toBe('rgba(255, 0, 0, 0.0001)')
    expect(formatCssColor({ r: 1, g: 0, b: 0, a: 0.99999 })).toBe('#ff0000')
  })

  it('expands var() custom properties with fallback and cycle protection', () => {
    const vars: Record<string, string> = {
      '--control-on': '#a3441c',
      '--bg-surface': '#ffffff',
      '--cycle-a': 'var(--cycle-b)',
      '--cycle-b': 'var(--cycle-a)',
    }
    const resolveVar = (name: string) => vars[name] ?? ''

    expect(
      normalizeCssColor('color-mix(in srgb, var(--control-on) 12%, var(--bg-surface))', {
        resolveVar,
      }),
    ).toBe('#f4e9e4')
    expect(normalizeCssColor('var(--missing, #112233)', { resolveVar })).toBe('#112233')
    expect(normalizeCssColor('var(--cycle-a)', { resolveVar })).toBeNull()
  })

  it('falls back to browser DOM probe for light-dark() and named colors, then cleans up probe', () => {
    const appended: Array<{ style: { display: string; color: string }; remove: () => void }> = []
    let removed = 0
    const root = {
      appendChild: (node: { style: { display: string; color: string }; remove: () => void }) => {
        appended.push(node)
        return node
      },
    } as unknown as Element

    vi.stubGlobal('document', {
      documentElement: root,
      createElement: (tag: string) => {
        if (tag !== 'span') return null
        return {
          style: { display: '', color: '' },
          remove: () => {
            removed += 1
          },
        }
      },
    })
    vi.stubGlobal('getComputedStyle', (el: { style: { color: string } }) => ({
      color:
        el.style.color === 'light-dark(#112233, #ddeeff)'
          ? 'rgb(221, 238, 255)'
          : el.style.color === 'rebeccapurple'
            ? 'rgb(102, 51, 153)'
            : el.style.color === 'light-dark(color-mix(in srgb, #a3441c 12%, #fff), #222)'
              ? 'color(srgb 0.956706 0.912 0.893176)'
              : '',
    }))

    const resolver = createCssColorResolver({ root })
    expect(resolver.resolve('light-dark(#112233, #ddeeff)')).toBe('#ddeeff')
    expect(resolver.resolve('rebeccapurple')).toBe('#663399')
    expect(resolver.resolve('light-dark(color-mix(in srgb, #a3441c 12%, #fff), #222)')).toBe(
      '#f4e9e4',
    )
    // Reuses a single probe across multiple calls in one batch.
    expect(appended).toHaveLength(1)
    resolver.dispose()
    expect(removed).toBe(1)
  })

  it('falls back to 1x1 sRGB canvas pixel sampling for wide-gamut colors like display-p3', () => {
    const sentinel = { kind: 'gradient' }
    let currentFill: unknown = ''
    const fakeCtx = {
      get fillStyle() {
        return currentFill
      },
      set fillStyle(val: unknown) {
        if (val === sentinel || val === 'color(display-p3 0.9 0.2 0.1)') {
          currentFill = val
        }
      },
      globalCompositeOperation: 'source-over',
      createLinearGradient: () => sentinel,
      fillRect: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray([250, 5, 0, 255]) }),
    }
    vi.stubGlobal('document', {
      documentElement: {},
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => fakeCtx,
          }
        }
        return null
      },
    })

    expect(normalizeCssColor('color(display-p3 0.9 0.2 0.1)')).toBe('#fa0500')
    expect(normalizeCssColor('not-a-valid-color')).toBeNull()
  })

  it('rejects invalid color expressions cleanly without throwing', () => {
    expect(parseCssColor('')).toBeNull()
    expect(parseCssColor('not-a-color')).toBeNull()
    expect(parseCssColor('color-mix(in srgb, #ffffff 0%, #000000 0%)')).toBeNull()
    expect(parseCssColor('color-mix(in srgb, #ffffff 120%, #000000)')).toBeNull()
    expect(parseCssColor('color-mix(in srgb, #ffffff -10%, #000000)')).toBeNull()
    expect(parseCssColor('color-mix(in srgb, #ffffff, #000000')).toBeNull()
    expect(normalizeCssColor('not-a-color')).toBeNull()
  })
})
