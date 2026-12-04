import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const RENDERER_SRC = path.resolve(import.meta.dirname, '../..')

/** Extracts the declaration block for an exact CSS rule selector. */
function cssRule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  expect(match, `expected CSS rule for ${selector}`).not.toBeNull()
  return match![1]!
}

/** Extracts a balanced block starting at the first occurrence of `marker`. */
function balancedBlock(source: string, marker: string): string {
  const start = source.indexOf(marker)
  expect(start, `expected block starting with ${marker}`).toBeGreaterThanOrEqual(0)
  const open = source.indexOf('{', start)
  expect(open).toBeGreaterThanOrEqual(0)
  let depth = 1
  let i = open + 1
  for (; i < source.length && depth > 0; i++) {
    if (source[i] === '{') depth++
    else if (source[i] === '}') depth--
  }
  expect(depth).toBe(0)
  return source.slice(open + 1, i - 1)
}

describe('Settings tab entrance motion and reduce-motion compliance', () => {
  const affectCss = readFileSync(path.join(RENDERER_SRC, 'styles/affect.css'), 'utf8')
  const globalsCss = readFileSync(path.join(RENDERER_SRC, 'styles/globals.css'), 'utf8')
  const phoneCss = readFileSync(path.join(RENDERER_SRC, 'styles/phone.css'), 'utf8')

  it('uses a pure vertical translation fade for .kettu-settings__body independent of page size', () => {
    const bodyRule = cssRule(affectCss, '.kettu-settings .kettu-settings__body')
    expect(bodyRule).toContain(
      'animation: kettu-settings-body-in var(--duration-slow) var(--ease) both;',
    )
    expect(bodyRule).not.toContain('ui-as-cmd-in')

    const keyframes = balancedBlock(affectCss, '@keyframes kettu-settings-body-in')
    expect(keyframes).toContain('opacity: 0;')
    expect(keyframes).toContain('transform: translateY(4px);')
    expect(keyframes).toContain('opacity: 1;')
    expect(keyframes).toContain('transform: none;')
    expect(keyframes).not.toContain('scale(')
    expect(keyframes).not.toContain('translateX(')

    // Wide sections keep the exact same entrance animation and transform without overriding it.
    const harnessesRule = cssRule(
      affectCss,
      ".kettu-settings .kettu-settings__body[data-section='harnesses']",
    )
    const archivedRule = cssRule(
      affectCss,
      ".kettu-settings .kettu-settings__body[data-section='archived']",
    )
    expect(harnessesRule).not.toContain('animation')
    expect(harnessesRule).not.toContain('transform')
    expect(archivedRule).not.toContain('animation')
    expect(archivedRule).not.toContain('transform')
  })

  it('disables Settings modal, tab entrance, skeleton, and control motion under prefers-reduced-motion and data-reduce-motion=always', () => {
    const settingsBlockStart = affectCss.indexOf('.kettu-settings-scrim {')
    const composerBlockStart = affectCss.indexOf('/* composer:')
    expect(settingsBlockStart).toBeGreaterThan(0)
    expect(composerBlockStart).toBeGreaterThan(settingsBlockStart)
    const settingsCss = affectCss.slice(settingsBlockStart, composerBlockStart)

    const disclosurePos = settingsCss.indexOf(
      ':is(.kettu-settings, .kettu-sd) .k-disclosure > svg {',
    )
    const reduceMediaPos = settingsCss.indexOf('@media (prefers-reduced-motion: reduce)')
    expect(disclosurePos).toBeGreaterThan(0)
    expect(reduceMediaPos).toBeGreaterThan(disclosurePos)

    const reduceMediaBlock = balancedBlock(settingsCss, '@media (prefers-reduced-motion: reduce)')
    expect(reduceMediaBlock).toContain('.kettu-settings-scrim')
    expect(reduceMediaBlock).toContain('.kettu-settings.ui-as')
    expect(reduceMediaBlock).toContain('transition: none;')
    expect(reduceMediaBlock).toContain('.kettu-settings.ui-as[data-starting-style]')
    expect(reduceMediaBlock).toContain('.kettu-settings.ui-as[data-ending-style]')
    expect(reduceMediaBlock).toContain('transform: none;')
    expect(reduceMediaBlock).toContain('.kettu-settings .kettu-settings__body')
    expect(reduceMediaBlock).toContain('animation: none;')

    const alwaysCss = settingsCss.slice(reduceMediaPos)
    expect(alwaysCss).toContain(":root[data-reduce-motion='always'] .kettu-settings-scrim")
    expect(alwaysCss).toContain(":root[data-reduce-motion='always'] .kettu-settings.ui-as")
    expect(alwaysCss).toContain(
      ":root[data-reduce-motion='always'] .kettu-settings.ui-as[data-starting-style]",
    )
    expect(alwaysCss).toContain(
      ":root[data-reduce-motion='always'] .kettu-settings.ui-as[data-ending-style]",
    )
    expect(alwaysCss).toContain(
      ":root[data-reduce-motion='always'] .kettu-settings .kettu-settings__body",
    )
    expect(alwaysCss).toMatch(
      /:root\[data-reduce-motion='always'\][\s\S]*?\.ui-segc \*[\s\S]*?transition:\s*none !important;/,
    )

    // Unified Settings skeletons use Tailwind `.animate-pulse`, stopped in globals.css.
    expect(globalsCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.animate-pulse[\s\S]*?animation: none !important;/,
    )
    expect(globalsCss).toMatch(
      /:root\[data-reduce-motion='always'\][\s\S]*?& \.animate-pulse[\s\S]*?animation: none !important;/,
    )

    // CSS Selectors Level 4 forbids pseudo-elements inside :is(); ensure none sneak in.
    for (const match of settingsCss.matchAll(/:is\(([^)]*)\)/g)) {
      expect(match[1]).not.toMatch(/::(before|after)/)
    }
  })

  it('clears the phone Settings modal slide offset under both reduce-motion modes', () => {
    expect(phoneCss).toMatch(
      /@media \(max-width: 719px\) and \(prefers-reduced-motion: reduce\)\s*\{\s*:root \.kettu-settings\.ui-as\[data-starting-style\],\s*:root \.kettu-settings\.ui-as\[data-ending-style\]\s*\{\s*transform:\s*none;\s*\}\s*\}/,
    )
    expect(phoneCss).toMatch(
      /:root\[data-reduce-motion='always'\] \.kettu-settings\.ui-as\[data-starting-style\],\s*:root\[data-reduce-motion='always'\] \.kettu-settings\.ui-as\[data-ending-style\]\s*\{\s*transform:\s*none;\s*\}/,
    )
  })
})
