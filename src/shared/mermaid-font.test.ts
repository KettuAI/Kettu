import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STANDALONE_MERMAID_FONT_FAMILY,
  resolveStandaloneMermaidFontFamily,
} from './mermaid-font'

describe('resolveStandaloneMermaidFontFamily', () => {
  it('replaces bundled Inter Variable and Platform Chinese with matching OS Latin and CJK fallbacks', () => {
    const raw =
      '"Inter Variable", "Platform Chinese", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif'
    expect(resolveStandaloneMermaidFontFamily(raw, ['Inter Variable', 'Platform Chinese'])).toBe(
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Liberation Sans', 'DejaVu Sans', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif",
    )
  })

  it('strips known bundled page-only fonts even when document.fonts is unavailable', () => {
    const raw =
      '"Inter Variable", "Platform Chinese", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif'
    expect(resolveStandaloneMermaidFontFamily(raw)).toBe(
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Liberation Sans', 'DejaVu Sans', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif",
    )
  })

  it('preserves system-ui preset without prepending redundant Latin faces', () => {
    const raw =
      'system-ui, "Platform Chinese", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    expect(resolveStandaloneMermaidFontFamily(raw, ['Platform Chinese'])).toBe(
      "system-ui, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
    )
  })

  it('keeps the built-in interface stack in the platform font, as Chromium computes it', () => {
    const raw =
      '-apple-system, "system-ui", "Segoe UI", system-ui, "Platform Chinese", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
    expect(resolveStandaloneMermaidFontFamily(raw, ['Platform Chinese'])).toBe(
      "-apple-system, system-ui, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif",
    )
  })

  it('prepends native serif Latin fallbacks when Source Serif 4 Variable is stripped', () => {
    const raw =
      '"Source Serif 4 Variable", "Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", STSong, "Platform Chinese", "PingFang SC", "Microsoft YaHei", serif'
    expect(
      resolveStandaloneMermaidFontFamily(raw, ['Source Serif 4 Variable', 'Platform Chinese']),
    ).toBe(
      "Georgia, 'Times New Roman', 'Liberation Serif', 'DejaVu Serif', 'Noto Serif CJK SC', 'Source Han Serif SC', 'Songti SC', STSong, 'PingFang SC', 'Microsoft YaHei', serif",
    )
  })

  it('prepends native monospace Latin fallbacks when JetBrains Mono Variable is stripped', () => {
    const raw =
      '"JetBrains Mono Variable", "Platform Chinese", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", ui-monospace, monospace'
    expect(
      resolveStandaloneMermaidFontFamily(raw, ['JetBrains Mono Variable', 'Platform Chinese']),
    ).toBe(
      "'SF Mono', 'Cascadia Code', Menlo, Consolas, 'Liberation Mono', 'DejaVu Sans Mono', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', ui-monospace, monospace",
    )
  })

  it('keeps user-selected local primary fonts first while stripping page-only aliases', () => {
    const raw =
      '"Avenir Next", "SF Pro Text", "Helvetica Neue", "Segoe UI", "Liberation Sans", "DejaVu Sans", "Platform Chinese", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif'
    expect(resolveStandaloneMermaidFontFamily(raw, ['Inter Variable', 'Platform Chinese'])).toBe(
      "'Avenir Next', 'SF Pro Text', 'Helvetica Neue', 'Segoe UI', 'Liberation Sans', 'DejaVu Sans', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif",
    )
  })

  it('preserves user-selected local Chinese font after native Latin faces when default UI font is stripped', () => {
    const raw =
      '"Inter Variable", "LXGW WenKai", "Inter Variable", "Platform Chinese", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif'
    expect(resolveStandaloneMermaidFontFamily(raw, ['Inter Variable', 'Platform Chinese'])).toBe(
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Liberation Sans', 'DejaVu Sans', 'LXGW WenKai', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', system-ui, sans-serif",
    )
  })

  it('strips custom theme @font-face entries reported via pageFontFamilies (with or without quotes)', () => {
    const raw = '"Geist Sans", "PingFang SC", "Microsoft YaHei", sans-serif'
    expect(resolveStandaloneMermaidFontFamily(raw, ['"Geist Sans"'])).toBe(
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Liberation Sans', 'DejaVu Sans', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    )
  })

  it('keeps system-ui directly when a custom webfont precedes system-ui', () => {
    const raw = '"Geist Sans", system-ui, sans-serif'
    expect(resolveStandaloneMermaidFontFamily(raw, ['Geist Sans'])).toBe('system-ui, sans-serif')
  })

  it('falls back cleanly when input is empty, only page-only fonts, or contains unsafe CSS tokens', () => {
    expect(resolveStandaloneMermaidFontFamily('')).toBe(DEFAULT_STANDALONE_MERMAID_FONT_FAMILY)
    expect(resolveStandaloneMermaidFontFamily('"Inter Variable"', ['Inter Variable'])).toBe(
      "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Liberation Sans', 'DejaVu Sans', system-ui, sans-serif",
    )
    expect(resolveStandaloneMermaidFontFamily('Bad;Font, "PingFang SC", sans-serif', [])).toBe(
      "'PingFang SC', sans-serif",
    )
  })
})
