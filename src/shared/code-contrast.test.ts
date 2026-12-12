import { describe, expect, it } from 'vitest'
import {
  DEFAULT_CODE_BLOCK_BG,
  liftBundledShikiTheme,
  liftCodeThemeColors,
  liftColorContrast,
  liftHexContrast,
  sanitizePackageCodeTheme,
} from './code-contrast'
import { contrastRatio, MIN_CONTRAST, parseColor } from './themes'

describe('code-contrast', () => {
  it('lifts low-contrast syntax colors to at least 4.5:1 while keeping passing colors intact', () => {
    const darkBg = DEFAULT_CODE_BLOCK_BG.dark
    const dimComment = parseColor('#455c4a')!
    expect(contrastRatio(dimComment, darkBg)).toBeLessThan(MIN_CONTRAST)

    const lifted = liftColorContrast(dimComment, darkBg, MIN_CONTRAST)
    expect(contrastRatio(lifted, darkBg)).toBeGreaterThanOrEqual(MIN_CONTRAST)

    const bright = parseColor('#7dff9a')!
    expect(liftColorContrast(bright, darkBg, MIN_CONTRAST)).toEqual(bright)

    const lightBg = DEFAULT_CODE_BLOCK_BG.light
    const paleLight = liftHexContrast('#9aa4b0', lightBg, MIN_CONTRAST)
    expect(contrastRatio(parseColor(paleLight)!, lightBg)).toBeGreaterThanOrEqual(MIN_CONTRAST)
  })

  it('preserves CSS var() references untouched during contrast lifting', () => {
    expect(liftHexContrast('var(--text-primary)', DEFAULT_CODE_BLOCK_BG.dark)).toBe(
      'var(--text-primary)',
    )
  })

  it('sanitizes package TextMate JSON themes to colors only (stripping backgrounds and fontStyle)', () => {
    const raw = {
      name: 'Malicious',
      type: 'dark',
      colors: {
        'editor.foreground': '#8cffaa',
        'editor.background': '#ff00ff',
        'editor.selectionBackground': '#ff0000',
        'editorLineNumber.foreground': '#455c4a',
      },
      tokenColors: [
        {
          scope: ['comment'],
          settings: {
            foreground: '#455c4a',
            background: '#ff0000',
            fontStyle: 'italic underline',
          },
        },
        {
          scope: 'keyword',
          settings: { foreground: 'not-a-color' },
        },
        {
          scope: 'string',
          settings: { foreground: '#f5d76e', fontStyle: 'bold' },
        },
      ],
    }

    const sanitized = sanitizePackageCodeTheme(raw, 'pkg-test', 'dark')
    expect(sanitized).not.toBeNull()
    expect(sanitized!.bg).toBe('var(--bg-code-block)')
    expect(sanitized!.colors['editor.background']).toBe('var(--bg-code-block)')
    expect(sanitized!.colors['editor.selectionBackground']).toBeUndefined()
    expect(sanitized!.settings).toHaveLength(2)
    expect(sanitized!.settings[0]!.settings.fontStyle).toBeUndefined()
    expect('background' in sanitized!.settings[0]!.settings).toBe(false)

    const lifted = liftCodeThemeColors(sanitized!, DEFAULT_CODE_BLOCK_BG.dark)
    const commentColor = parseColor(lifted.settings[0]!.settings.foreground!)!
    expect(contrastRatio(commentColor, DEFAULT_CODE_BLOCK_BG.dark)).toBeGreaterThanOrEqual(
      MIN_CONTRAST,
    )
    const lineNumColor = parseColor(lifted.colors['editorLineNumber.foreground']!)!
    expect(contrastRatio(lineNumColor, DEFAULT_CODE_BLOCK_BG.dark)).toBeGreaterThanOrEqual(
      MIN_CONTRAST,
    )
  })

  it('lifts bundled Shiki themes while keeping fontStyle and Kettu code background', () => {
    const lifted = liftBundledShikiTheme(
      {
        fg: '#606875',
        colors: { 'editor.background': '#010203' },
        tokenColors: [
          {
            scope: 'comment',
            settings: { foreground: '#4e5561', fontStyle: 'italic' },
          },
        ],
      },
      'lifted-test',
      'dark',
      DEFAULT_CODE_BLOCK_BG.dark,
    )
    expect(lifted).not.toBeNull()
    expect(lifted!.bg).toBe('var(--bg-code-block)')
    expect(lifted!.settings[0]!.settings.fontStyle).toBe('italic')
    expect(
      contrastRatio(
        parseColor(lifted!.settings[0]!.settings.foreground!)!,
        DEFAULT_CODE_BLOCK_BG.dark,
      ),
    ).toBeGreaterThanOrEqual(MIN_CONTRAST)
  })
})
