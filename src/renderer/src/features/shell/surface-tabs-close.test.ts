import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const RENDERER_ROOT = path.resolve(import.meta.dirname, '../../..')
const readRenderer = (rel: string): string => readFileSync(path.join(RENDERER_ROOT, rel), 'utf8')

/** Extract the body of a CSS rule whose selector matches `selectorPattern`. */
function extractRuleBody(css: string, selectorPattern: RegExp): string | null {
  const match = css.match(new RegExp(`${selectorPattern.source}\\s*\\{([^}]*)\\}`, 'm'))
  return match?.[1] ?? null
}

describe('surface, bottom terminal, and file tab close button layout (#3084)', () => {
  const affectCss = readRenderer('src/styles/affect.css')
  const surfaceTabs = readRenderer('src/features/shell/surface-tabs.tsx')
  const bottomDock = readRenderer('src/features/terminal/terminal-bottom-dock.tsx')
  const fileTabBar = readRenderer('src/features/files/file-tabbar.tsx')

  it('keeps the left kind icon permanently visible and never hides or blurs it on hover or focus', () => {
    expect(affectCss).toContain('.kp-stab:is([data-selected], :hover) .kp-stab__icon')
    expect(affectCss).not.toMatch(/\.kp-stab[^\n{]*\.kp-stab__icon\s*>\s*:first-child/)
    expect(affectCss).not.toContain('--stab-wait')
  })

  it('places .kp-stab__x on the right edge, softly visible on active tabs without status dots and hover/focus-revealed on inactive tabs', () => {
    const closeBase = extractRuleBody(affectCss, /^\.kp-stab__x/)
    expect(closeBase).not.toBeNull()
    expect(closeBase).toMatch(/\bright:\s*5px;/)
    expect(closeBase).not.toMatch(/\bleft:\s*\d/)
    expect(closeBase).toMatch(/\bopacity:\s*0;/)
    expect(closeBase).toMatch(/\bvisibility:\s*hidden;/)
    expect(closeBase).toMatch(/\bpointer-events:\s*none;/)

    const activeRestReveal = extractRuleBody(
      affectCss,
      /^\.kp-stab\[data-selected\]:not\(\[data-editing\],\s*\[data-dragging\]\):not\(:has\(\.kp-stab__dot\)\)\s+\.kp-stab__x/,
    )
    expect(activeRestReveal).not.toBeNull()
    expect(activeRestReveal).toMatch(/\bopacity:\s*0\.54;/)
    expect(activeRestReveal).toMatch(/\bvisibility:\s*visible;/)
    expect(activeRestReveal).toMatch(/\bpointer-events:\s*auto;/)

    const closeReveal = extractRuleBody(
      affectCss,
      /^\.kp-stab:is\(:hover,\s*:has\(:focus-visible\)\):not\(\[data-editing\],\s*\[data-dragging\]\)\s+\.kp-stab__x/,
    )
    expect(closeReveal).not.toBeNull()
    expect(closeReveal).toMatch(/\bopacity:\s*1;/)
    expect(closeReveal).toMatch(/\bvisibility:\s*visible;/)
    expect(closeReveal).toMatch(/\bpointer-events:\s*auto;/)

    // Never reveal .kp-stab__x from :focus-within alone (mouse click focus would stick).
    expect(affectCss).not.toMatch(/\.kp-stab:focus-within\s+\.kp-stab__x/)
  })

  it('reserves the full right-side close slot on all closable and editing tabs so hover and switching never shift text', () => {
    const slotRule = extractRuleBody(
      affectCss,
      /^\.kp-stab:is\(:has\(\.kp-stab__x\),\s*\[data-editing\]\)\s+\.kp-stab__btn/,
    )
    expect(slotRule).not.toBeNull()
    expect(slotRule).toMatch(/\bpadding:\s*0 28px 0 10px;/)

    // Never cover short tab labels with a solid close-button backdrop or shadow smudge.
    expect(affectCss).not.toContain('--pane-tab-hover-solid')
    expect(affectCss).not.toMatch(/\.kp-stab:not\(\[data-selected\]\)[^\n{]*\.kp-stab__x\s*\{/)
  })

  it('matches unselected tab hover to the browser-integrated silhouette beneath the seam with working close hover', () => {
    const seamRule = extractRuleBody(affectCss, /^\.kp-head--tabs::after/)
    expect(seamRule).not.toBeNull()
    expect(seamRule).toMatch(/\bz-index:\s*2;/)

    // Unselected tabs stay full height (no 4 px bottom offset) so baseline never shifts on click.
    expect(affectCss).not.toMatch(
      /^\.kp-stab:not\(\[data-selected\]\):not\(\[data-control\]\)\s*\{[^}]*margin-bottom:\s*4px;/m,
    )

    const hoverFillets = extractRuleBody(
      affectCss,
      /^\.kp-stab:not\(\[data-selected\]\):not\(\[data-control\]\):not\(\[data-dragging\]\):not\(\[data-editing\]\)::before,\s*\.kp-stab:not\(\[data-selected\]\):not\(\[data-control\]\):not\(\[data-dragging\]\):not\(\[data-editing\]\)::after/,
    )
    expect(hoverFillets).not.toBeNull()
    expect(hoverFillets).toMatch(/\bz-index:\s*1;/)
    expect(hoverFillets).toMatch(/\bbackground:\s*var\(--pane-tab-hover\);/)

    const closeHover = extractRuleBody(affectCss, /^\.kp-stab__x:hover/)
    expect(closeHover).not.toBeNull()
    expect(closeHover).toMatch(/\bbackground:\s*var\(--pane-tab-x-hover\);/)
    expect(closeHover).toMatch(/\bcolor:\s*var\(--pane-tab-ink-active\);/)
  })

  it('aligns .kp-stab__dot in the right close slot and cross-fades it out on hover or keyboard focus', () => {
    const dotSlot = extractRuleBody(affectCss, /^\.kp-stab:has\(\.kp-stab__x\)\s+\.kp-stab__dot/)
    expect(dotSlot).not.toBeNull()
    expect(dotSlot).toMatch(/\bposition:\s*absolute;/)
    expect(dotSlot).toMatch(/\bright:\s*10px;/)
    expect(dotSlot).toMatch(/\bpointer-events:\s*none;/)

    const dotHide = extractRuleBody(
      affectCss,
      /^\.kp-stab:has\(\.kp-stab__x\):is\(:hover,\s*:has\(:focus-visible\)\):not\(\[data-editing\],\s*\[data-dragging\]\)\s+\.kp-stab__dot/,
    )
    expect(dotHide).not.toBeNull()
    expect(dotHide).toMatch(/\bopacity:\s*0;/)
  })

  it('keeps compact tight mode clean for non-selected tabs so clicking them only selects', () => {
    const tightPadding = extractRuleBody(
      affectCss,
      /^\.kp-stabs\[data-tight\]:not\(\[data-measuring\]\)\s+\.kp-stab:not\(\[data-selected\]\)\s+\.kp-stab__btn/,
    )
    expect(tightPadding).not.toBeNull()
    expect(tightPadding).toMatch(/\bpadding:\s*0 7px;/)

    const tightHidden = extractRuleBody(
      affectCss,
      /^\.kp-stabs\[data-tight\]:not\(\[data-measuring\]\)\s+\.kp-stab:not\(\[data-selected\]\)\s+:is\(\.kp-stab__name,\s*\.kp-stab__code,\s*\.kp-stab__needs,\s*\.kp-stab__dot,\s*\.kp-stab__x\)/,
    )
    expect(tightHidden).not.toBeNull()
    expect(tightHidden).toMatch(/\bdisplay:\s*none;/)
  })

  it('aligns file tabs (.kp-ftab) to hover/focus-visible close reveal and in-place dirty dot swap', () => {
    const closeBase = extractRuleBody(affectCss, /^\.kp-ftab__close/)
    expect(closeBase).not.toBeNull()
    expect(closeBase).toMatch(/\bopacity:\s*0;/)
    expect(closeBase).toMatch(/\bvisibility:\s*hidden;/)
    expect(closeBase).toMatch(/\bpointer-events:\s*none;/)

    const closeReveal = extractRuleBody(
      affectCss,
      /^\.kp-ftab:is\(:hover,\s*:has\(:focus-visible\)\):not\(\[data-dragging\]\)\s+\.kp-ftab__close/,
    )
    expect(closeReveal).not.toBeNull()
    expect(closeReveal).toMatch(/\bopacity:\s*1;/)
    expect(closeReveal).toMatch(/\bvisibility:\s*visible;/)
    expect(closeReveal).toMatch(/\bpointer-events:\s*auto;/)

    // Active file tabs must also stay hover-revealed rather than permanently showing close.
    expect(affectCss).not.toMatch(/\.kp-ftab\[data-selected\]\s+\.kp-ftab__close/)
    expect(affectCss).not.toMatch(/\.kp-ftab:focus-within\s+\.kp-ftab__close/)

    const dirtySlot = extractRuleBody(affectCss, /^\.kp-ftab__dirty/)
    expect(dirtySlot).not.toBeNull()
    expect(dirtySlot).toMatch(/\bposition:\s*absolute;/)
    expect(dirtySlot).toMatch(/\bright:\s*10px;/)
    expect(dirtySlot).toMatch(/\bpointer-events:\s*none;/)

    const dirtyHide = extractRuleBody(
      affectCss,
      /^\.kp-ftab:is\(:hover,\s*:has\(:focus-visible\)\):not\(\[data-dragging\]\)\s+\.kp-ftab__dirty/,
    )
    expect(dirtyHide).not.toBeNull()
    expect(dirtyHide).toMatch(/\bopacity:\s*0;/)
  })

  it('respects prefers-reduced-motion and data-reduce-motion=always for tab close and status dots', () => {
    expect(affectCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.kp-stab__x,\s*\.kp-stab__dot,\s*\.kp-ftab__close,\s*\.kp-ftab__dirty\s*\{\s*transition:\s*none !important;/,
    )
    expect(affectCss).toMatch(
      /:root\[data-reduce-motion='always'\]\s*:is\(\.kp-stab__x,\s*\.kp-stab__dot,\s*\.kp-ftab__close,\s*\.kp-ftab__dirty\)\s*\{\s*transition:\s*none;/,
    )
  })

  it('preserves middle-click close, stopPropagation on close, editing, and dragging across tab components', () => {
    for (const source of [surfaceTabs, bottomDock]) {
      expect(source).toContain('kp-head--tabs')
      expect(source).toContain('onAuxClick={(event) => event.button === 1 && onClose()}')
      expect(source).toContain('data-editing={editing || undefined}')
      expect(source).toContain('data-dragging={isDragging || undefined}')
      expect(source.indexOf('className="kp-stab__btn"')).toBeLessThan(
        source.indexOf('className="kp-stab__x"'),
      )
      expect(source).toMatch(/className="kp-stab__x"/)
    }

    expect(fileTabBar).toContain('onAuxClick={(event) => event.button === 1 && onClose()}')
    expect(fileTabBar).toContain('data-dragging={isDragging || undefined}')
    expect(fileTabBar.indexOf('className="kp-ftab__btn"')).toBeLessThan(
      fileTabBar.indexOf('className="kp-ftab__close"'),
    )
  })
})
