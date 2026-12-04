import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { badgeInUse } from './row-badges'

const AFFECT_CSS_PATH = fileURLToPath(new URL('../../styles/affect.css', import.meta.url))
const APP_SHELL_PATH = fileURLToPath(
  new URL('../../components/affect/app-shell.tsx', import.meta.url),
)
const PHONE_CSS_PATH = fileURLToPath(new URL('../../styles/phone.css', import.meta.url))
const GLOBALS_CSS_PATH = fileURLToPath(new URL('../../styles/globals.css', import.meta.url))
// The theme the window's stylesheet imports, which holds its custom variants.
const THEME_CSS_PATH = fileURLToPath(new URL('../../styles/theme.css', import.meta.url))
const NAV_ENDS_PATH = fileURLToPath(new URL('./nav-ends.tsx', import.meta.url))

describe('badgeInUse', () => {
  it('returns false when row is null or has no active badge match', () => {
    expect(badgeInUse(null)).toBe(false)
    const row = { querySelector: () => null } as unknown as HTMLElement
    expect(badgeInUse(row)).toBe(false)
  })

  it('queries hovered or popup-open subagent, worktree, and PR badges', () => {
    let seenSelector = ''
    const row = {
      querySelector: (selector: string) => {
        seenSelector = selector
        return {}
      },
    } as unknown as HTMLElement

    expect(badgeInUse(row)).toBe(true)
    expect(seenSelector).toContain('[data-subagent-badge]')
    expect(seenSelector).toContain('[data-worktree-mark]')
    expect(seenSelector).toContain('[data-pr-badge]')
    expect(seenSelector).toContain(':hover')
    expect(seenSelector).toContain('[data-popup-open]')
  })
})

describe('sidebar badged row spacing styles', () => {
  const css = readFileSync(AFFECT_CSS_PATH, 'utf8')
  const globalsCss = readFileSync(GLOBALS_CSS_PATH, 'utf8')
  const start = css.indexOf("/* A session's or task's row keeps no room")
  const end = css.indexOf("/* A deleted row's dust")
  const section = css.slice(start, end)

  it('keeps the permanent 42px end reservation on folder rows only, not idle badged session rows', () => {
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(section).toMatch(
      /\.ui-as-chat-folder-row\[data-has-tools\] \.kettu-row-end\s*\{\s*min-width: 42px;/,
    )
    expect(section).not.toMatch(
      /\.ui-as-chat-folder-row\[data-has-tools\] \.kettu-row-end,\s*\.ui-as-chat-row\[data-has-badges\]/,
    )
  })

  it('isolates row layout/style containment and avoids layout-reflow transitions, per-frame mask animations, and heavy :has() selectors', () => {
    expect(section).toMatch(
      /\.ui-as-chat-row,\s*\.ui-as-chat-folder-row\s*\{\s*contain:\s*layout style;\s*\}/,
    )
    // No custom-property gradient animation or per-frame mask interpolation.
    expect(css).not.toContain('@property --kettu-row-cover')
    expect(section).not.toContain('--kettu-row-cover')
    expect(section).not.toContain('color-mix(')
    // No layout-triggering hover transitions on badge rows.
    expect(section).not.toMatch(/transition:[^;]*\b(?:width|min-width|margin-left)\b/s)
    // Heavy subtree :has() selectors are replaced by explicit React data-* attributes.
    expect(section).not.toContain(':has([data-subagent-badge]')
    expect(section).not.toContain(':has(> .ui-as-chat-row__tools > *)')
    expect(section).not.toContain(':not(:has(> :not(:empty)))')
    expect(section).not.toContain('[data-popup-open]')
  })

  it('collapses empty idle end slots and reserves 16px for active indicators on badged rows', () => {
    expect(section).toContain('.ui-as-chat-row[data-has-badges]')
    expect(section).toMatch(/\.kettu-row-end\s*\{[^}]*min-width:\s*16px;[^}]*margin-left:\s*0;/s)
    expect(section).toMatch(
      /\.kettu-row-end\[data-empty\]\s*\{[^}]*width:\s*0;[^}]*min-width:\s*0;[^}]*margin-left:\s*-8px;[^}]*overflow:\s*hidden;/s,
    )
  })

  it('swaps the end slot to 42px on hover, focus-visible, open menu, or open badge popup without layout animation', () => {
    expect(section).toMatch(
      /&\[data-has-tools\]:is\(:hover,\s*:has\(:focus-visible\),\s*\[data-menu\],\s*\[data-badge-open\]\)/,
    )
    expect(section).toMatch(/\.kettu-row-end\s*\{\s*min-width:\s*42px;\s*\}/)
    expect(section).toMatch(
      /\.kettu-row-end\[data-empty\]\s*\{\s*width:\s*42px;\s*margin-left:\s*0;\s*\}/,
    )
    expect(section).toMatch(
      /\.ui-as-chat-row\[data-has-tools\]:not\(\[data-has-badges\]\):is\(\s*:hover,\s*:has\(:focus-visible\),\s*\[data-menu\]\s*\)\s*\.kettu-row-body\s*\{\s*mask-image:\s*linear-gradient\(\s*to right,\s*black calc\(100% - 66px\),\s*transparent calc\(100% - 50px\)\s*\);/s,
    )
  })

  it('disables all sidebar row, expand/collapse, and panel sliding transitions for prefers-reduced-motion and data-reduce-motion', () => {
    // Plain and badged row transitions.
    expect(section).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.ui-as-chat-row \.kettu-row-end,[^}]*\.ui-as-chat-row \.kettu-row-body,[^}]*\.ui-as-chat-row > \.ui-as-chat-row__tools,[^}]*transition:\s*none !important;/s,
    )
    expect(section).toMatch(
      /:root\[data-reduce-motion='always'\]\s*:is\([^)]*\.ui-as-chat-row \.kettu-row-end,[^)]*\.ui-as-chat-row \.kettu-row-body,[^)]*\.ui-as-chat-row > \.ui-as-chat-row__tools,[^)]*\)\s*\{\s*transition:\s*none !important;\s*\}/s,
    )
    // Sidebar shell expand/collapse and peek transitions.
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.kettu-frame\.ui-as-app,[^}]*\.kettu-frame\.ui-as-app > \.ui-as-side,[^}]*transition:\s*none !important;/s,
    )
    expect(css).toMatch(
      /:root\[data-reduce-motion='always'\] \.kettu-frame\.ui-as-app,[^}]*transition:\s*none !important;/s,
    )
    // Resizable panel group sliding flex-grow transition in globals.css.
    expect(globalsCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\[data-slot='resizable-panel-group'\]\[data-sliding\] > \[data-panel\]\s*\{\s*transition:\s*none !important;\s*\}/,
    )
    expect(globalsCss).toMatch(
      /:root\[data-reduce-motion='always'\]\s*\{[\s\S]*?& \[data-slot='resizable-panel-group'\]\[data-sliding\] > \[data-panel\]\s*\{\s*transition:\s*none !important;\s*\}/,
    )
  })

  it('scopes hover-only row spacing to fine-pointer desktop widths and keeps touch/phone widths clear', () => {
    expect(section).toContain('@media (hover: none), (pointer: coarse), (max-width: 719px)')
    expect(section).toContain('@media (hover: hover) and (pointer: fine) and (min-width: 720px)')
    expect(section).not.toMatch(/@media \(hover: hover\)\s*\{/)
    expect(section).toMatch(
      /:is\(\.ui-as-chat-row,\s*\.ui-as-chat-folder-row\)\s+\.kettu-row-end\[data-empty\]\s*\{\s*display:\s*none;\s*\}/,
    )
    expect(css).toMatch(
      /@media \(hover: none\),\s*\(pointer: coarse\),\s*\(max-width: 719px\)\s*\{\s*\.kettu-side-label__arrow\s*\{\s*opacity:\s*1;\s*\}\s*\}/,
    )
  })
})

describe('mobile and touch sidebar tool visibility styles', () => {
  const appShell = readFileSync(APP_SHELL_PATH, 'utf8')
  const phoneCss = readFileSync(PHONE_CSS_PATH, 'utf8')
  const globalsCss = readFileSync(GLOBALS_CSS_PATH, 'utf8') + readFileSync(THEME_CSS_PATH, 'utf8')
  const navEnds = readFileSync(NAV_ENDS_PATH, 'utf8')

  it('reveals sidebar row tools and folder arrows for coarse pointers and phone viewports too', () => {
    expect(appShell).toContain('@media (hover: none), (pointer: coarse), (max-width: 719px)')
    expect(appShell).toMatch(
      /@media \(hover: none\), \(pointer: coarse\), \(max-width: 719px\) \{[^}]*\.ui-as-chat-row__tools, \.ui-as-chat-folder-row \.ui-as-chat-row__tools \{ opacity: 1; \}/s,
    )
    expect(appShell).toMatch(
      /@media \(hover: none\), \(pointer: coarse\), \(max-width: 719px\) \{[\s\S]*?\.ui-as-chat-folder__arrow \{ opacity: 1; \}/,
    )
    expect(appShell).toMatch(
      /\.ui-as-chat-folder-row:has\(> \.ui-as-chat-row__tools > :not\(\.ui-as-chat-row__pin\) ~ :not\(\.ui-as-chat-row__pin\)\) > \.ui-as-chat-folder \{ padding-right: 60px; \}/,
    )
  })

  it('hides NavShortcut on phone viewports and defines the no-hover custom variant', () => {
    expect(navEnds).toContain('<kbd')
    expect(navEnds).toContain('kettu-nav-shortcut')
    expect(navEnds).toContain('phone:hidden')
    expect(phoneCss).toContain('.kettu-nav-shortcut')
    expect(phoneCss).toContain("[data-slot='dropdown-menu-shortcut']")
    expect(phoneCss).toContain("[data-slot='context-menu-shortcut']")
    expect(globalsCss).toContain(
      '@custom-variant no-hover (@media (hover: none), (pointer: coarse), (max-width: 719px));',
    )
  })
})
