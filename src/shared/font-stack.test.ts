import { describe, expect, it } from 'vitest'
import { fontStack, quoteFontFamily, userFontStack } from './font-stack'
import { USER_FONT_ROLES, type UserFonts } from './user-fonts'

describe('quoteFontFamily and fontStack', () => {
  it('quotes font names with spaces, CJK characters, backslashes and quotes safely', () => {
    expect(quoteFontFamily('Inter')).toBe('"Inter"')
    expect(quoteFontFamily('Maple Mono NF CN')).toBe('"Maple Mono NF CN"')
    expect(quoteFontFamily('思源黑体 CN')).toBe('"思源黑体 CN"')
    expect(quoteFontFamily('Bad"Font\\Name')).toBe('"Bad\\"Font\\\\Name"')
  })

  it('keeps fallback unchanged when no face is provided', () => {
    expect(fontStack(undefined, 'var(--font-mono)')).toBe('var(--font-mono)')
    expect(fontStack('', 'var(--font-mono)')).toBe('var(--font-mono)')
    expect(fontStack('JetBrains Mono', 'var(--font-mono)')).toBe(
      '"JetBrains Mono", var(--font-mono)',
    )
  })
})

describe('userFontStack', () => {
  it('returns null for every role when both primary and Chinese fonts are unset', () => {
    for (const role of USER_FONT_ROLES) {
      expect(userFontStack(role, {})).toBeNull()
    }
  })

  it('uses the neutral user fallback when only the primary font is set', () => {
    expect(userFontStack('ui', { ui: 'Segoe UI' })).toBe('"Segoe UI", var(--user-ui-fallback)')
    expect(userFontStack('prose', { prose: 'AnthropicSerif Text' })).toBe(
      '"AnthropicSerif Text", var(--user-prose-fallback)',
    )
    expect(userFontStack('prose', { prose: 'Inter' })).toBe(
      '"Inter", "Inter Variable", var(--user-prose-fallback)',
    )
    expect(userFontStack('code', { code: 'Fira Code' })).toBe(
      '"Fira Code", var(--user-code-fallback)',
    )
  })

  it('does not leak back into the theme prose stack when primary prose font is overridden', () => {
    const stack = userFontStack('prose', { prose: 'Georgia' })
    expect(stack).toBe('"Georgia", var(--user-prose-fallback)')
    expect(stack).not.toContain('--theme-prose-face')
  })

  it('orders primary font first, optional Chinese font second, and neutral fallback last', () => {
    const fonts: UserFonts = {
      ui: 'SF Pro',
      uiCjk: 'PingFang SC',
      prose: 'Source Serif 4',
      proseCjk: 'LXGW WenKai',
      code: 'JetBrains Mono',
      codeCjk: '思源黑体 CN',
    }
    expect(userFontStack('ui', fonts)).toBe('"SF Pro", "PingFang SC", var(--user-ui-fallback)')
    expect(userFontStack('prose', fonts)).toBe(
      '"Source Serif 4", "LXGW WenKai", var(--user-prose-fallback)',
    )
    expect(userFontStack('code', fonts)).toBe(
      '"JetBrains Mono", "思源黑体 CN", var(--user-code-fallback)',
    )
  })

  it('keeps the theme Latin prefix and theme fallback when only the Chinese font is set', () => {
    expect(userFontStack('ui', { uiCjk: 'LXGW WenKai' })).toBe(
      'var(--theme-ui-latin), "LXGW WenKai", var(--theme-ui-face)',
    )
    expect(userFontStack('prose', { proseCjk: 'Noto Serif CJK SC' })).toBe(
      'var(--theme-prose-latin), "Noto Serif CJK SC", var(--theme-prose-face)',
    )
    expect(userFontStack('code', { codeCjk: 'Sarasa Mono SC' })).toBe(
      'var(--theme-code-latin), "Sarasa Mono SC", var(--theme-code-face)',
    )
  })

  it('ignores empty, untrimmed, or unsafe font family names', () => {
    expect(userFontStack('prose', { prose: '' })).toBeNull()
    expect(userFontStack('prose', { prose: '  Inter  ' })).toBeNull()
    expect(userFontStack('prose', { prose: 'Bad;Font' })).toBeNull()
    expect(userFontStack('prose', { prose: 'Bad;Font', proseCjk: 'PingFang SC' })).toBe(
      'var(--theme-prose-latin), "PingFang SC", var(--theme-prose-face)',
    )
    expect(userFontStack('prose', { prose: 'Inter', proseCjk: 'Bad"Font' })).toBe(
      '"Inter", "Inter Variable", var(--user-prose-fallback)',
    )
  })
})
