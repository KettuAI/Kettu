import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { css as toasterCss } from '@renderer/components/affect/toaster'

const toastSource = readFileSync(fileURLToPath(new URL('./toast.tsx', import.meta.url)), 'utf8')
const affectToasterSource = readFileSync(
  fileURLToPath(new URL('../affect/toaster.tsx', import.meta.url)),
  'utf8',
)

function ruleBody(stylesheet: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = stylesheet.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  expect(match, `expected CSS rule for ${selector}`).not.toBeNull()
  return match![1]!
}

describe('Toaster overflow and line-clamp CSS contract', () => {
  it('clamps .ui-ts__title to 2 lines with overflow hidden and anywhere wrapping', () => {
    const titleRule = ruleBody(toasterCss, '.ui-ts__title')
    expect(titleRule).toContain('display: -webkit-box;')
    expect(titleRule).toContain('-webkit-box-orient: vertical;')
    expect(titleRule).toContain('-webkit-line-clamp: 2;')
    expect(titleRule).toContain('overflow: hidden;')
    expect(titleRule).toContain('overflow-wrap: anywhere;')
  })

  it('clamps .ui-ts__desc to 3 lines with overflow hidden and anywhere wrapping', () => {
    const descRule = ruleBody(toasterCss, '.ui-ts__desc')
    expect(descRule).toContain('display: -webkit-box;')
    expect(descRule).toContain('-webkit-box-orient: vertical;')
    expect(descRule).toContain('-webkit-line-clamp: 3;')
    expect(descRule).toContain('overflow: hidden;')
    expect(descRule).toContain('overflow-wrap: anywhere;')
  })

  it('keeps .ui-ts__text shrinkable inside the flex card so long tokens wrap instead of widening', () => {
    const textRule = ruleBody(toasterCss, '.ui-ts__text')
    expect(textRule).toContain('flex: 1;')
    expect(textRule).toContain('min-width: 0;')
  })
})

describe('Toaster overlay layer and zero-height anchor contract', () => {
  it('registers toasts as passive overlays so they never hold a hover-peeking sidebar open', () => {
    expect(toastSource).toMatch(
      /useOverlayStore\.getState\(\)\.set\(id,\s*shown,\s*\{\s*passive:\s*true\s*\}\)/,
    )
  })

  it('anchors .kettu-toasts as a zero-height strip and moves data-overlay-layer onto .ui-ts', () => {
    expect(toastSource).toContain("box.style.height = '0px'")
    expect(toastSource).toContain("box.style.inset = 'auto 0 0 0'")
    expect(toastSource).not.toMatch(/ref=\{frame\}[^>]*data-overlay-layer/)
    expect(toastSource).toContain('overlayLayer={shown}')
    expect(toastSource).toContain('pointer-events-auto app-region-no-drag')
    expect(affectToasterSource).toContain('data-overlay-layer={overlayLayer ? "" : undefined}')
  })
})
