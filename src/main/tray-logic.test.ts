import { describe, expect, it } from 'vitest'
import {
  commitHexColorInput,
  contrastRatio,
  DEFAULT_TRAY_ICON_COLOR,
  defaultTrayIconStyle,
  evaluateTrayContrast,
  normalizeTrayIconColor,
  normalizeTrayIconStyle,
  parseLiveHexColor,
  resolveTrayIconStyle,
} from '@shared/tray-icon'
import {
  addAdaptiveHairlineBgra,
  isWindowsAccentDark,
  linuxTrayIsWhite,
  needsAppIconAdaptiveOutline,
  parseWindowsAccentColorRgb,
  parseWindowsAccentDark,
  parseWindowsPersonalize,
  parseWindowsSystemDark,
  recolorPremultipliedBgra,
  trayImageName,
  windowsTrayIsWhite,
} from './tray-logic'

describe('Windows taskbar & accent color detection', () => {
  it('parses SystemUsesLightTheme and ColorPrevalence from reg.exe output', () => {
    const out = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
      '    AppsUseLightTheme    REG_DWORD    0x1',
      '    SystemUsesLightTheme    REG_DWORD    0x1',
      '    ColorPrevalence    REG_DWORD    0x1',
    ].join('\r\n')
    expect(parseWindowsPersonalize(out)).toEqual({
      systemDark: false,
      colorPrevalence: true,
    })
    expect(parseWindowsSystemDark(out)).toBe(false)
  })

  it('decodes ABGR DWM AccentColor DWORD and evaluates dark vs light taskbar foreground', () => {
    // Deep navy blue #0C3272 -> ABGR 0xFF72320C
    const navyOut = '    AccentColor    REG_DWORD    0xff72320c\r\n'
    expect(parseWindowsAccentColorRgb(navyOut)).toEqual([0x0c, 0x32, 0x72])
    expect(parseWindowsAccentDark(navyOut)).toBe(true)

    // Classic Windows blue #0078D4 -> ABGR 0xFFD47800
    const winBlueOut = '    AccentColor    REG_DWORD    0xffd47800\r\n'
    expect(parseWindowsAccentColorRgb(winBlueOut)).toEqual([0x00, 0x78, 0xd4])
    expect(parseWindowsAccentDark(winBlueOut)).toBe(true)

    // Bright gold #FFB900 -> ABGR 0xFF00B9FF (light background, needs black glyph)
    const goldOut = '    AccentColor    REG_DWORD    0xff00b9ff\r\n'
    expect(parseWindowsAccentColorRgb(goldOut)).toEqual([0xff, 0xb9, 0x00])
    expect(parseWindowsAccentDark(goldOut)).toBe(false)

    expect(isWindowsAccentDark(12, 50, 114)).toBe(true)
    expect(isWindowsAccentDark(240, 240, 240)).toBe(false)
    expect(parseWindowsAccentDark('missing')).toBeNull()
  })

  it('uses AccentColor luminance when ColorPrevalence is enabled even if SystemUsesLightTheme is light', () => {
    // Reproduces the dark-blue accent taskbar where SystemUsesLightTheme=1 previously yielded black.
    expect(windowsTrayIsWhite(false, false, true, true)).toBe(true)
    // Bright accent color on dark system theme yields black glyph.
    expect(windowsTrayIsWhite(true, true, true, false)).toBe(false)
    // When ColorPrevalence is off, SystemUsesLightTheme governs.
    expect(windowsTrayIsWhite(false, true, false, true)).toBe(false)
    expect(windowsTrayIsWhite(true, false, false, false)).toBe(true)
    // Falls back to Electron hint if registry query failed.
    expect(windowsTrayIsWhite(null, true, null, null)).toBe(true)
    expect(windowsTrayIsWhite(null, false, true, null)).toBe(false)
  })
})

describe('tray image selection & Linux scheme', () => {
  it('resolves static tray image names per platform and style', () => {
    expect(trayImageName('darwin', true, 'auto')).toBe('tray-menubar.png')
    expect(trayImageName('darwin', false, 'brand')).toBe('tray-menubar-brand.png')
    expect(trayImageName('win32', true, 'brand')).toBe('tray-brand.ico')
    expect(trayImageName('win32', false, 'auto')).toBe('tray-black.ico')
    expect(trayImageName('win32', false, 'white')).toBe('tray-white.ico')
    expect(trayImageName('win32', true, 'black')).toBe('tray-black.ico')
    expect(trayImageName('linux', true, 'brand')).toBe('tray-brand.png')
    expect(trayImageName('linux', true, 'auto')).toBe('tray-white.png')
    expect(trayImageName('linux', false, 'auto')).toBe('tray-black.png')
  })

  it('keeps GNOME top bar white regardless of light preference', () => {
    expect(linuxTrayIsWhite('ubuntu:GNOME', 2)).toBe(true)
    expect(linuxTrayIsWhite('KDE', 2)).toBe(false)
    expect(linuxTrayIsWhite('KDE', 1)).toBe(true)
  })
})

describe('runtime BGRA tinting & adaptive hairline', () => {
  it('recolors premultiplied BGRA pixels while preserving alpha layers', () => {
    // 3 pixels: transparent, 62% alpha (158), 100% alpha (255)
    const src = Buffer.from([
      0,
      0,
      0,
      0, // transparent
      158,
      158,
      158,
      158, // white @ 62%
      0,
      0,
      0,
      255, // black @ 100%
    ])
    // Target fox orange #FA5615 -> r=250, g=86, b=21
    const tinted = recolorPremultipliedBgra(src, '#FA5615')
    expect([...tinted.subarray(0, 4)]).toEqual([0, 0, 0, 0])
    expect([...tinted.subarray(4, 8)]).toEqual([
      Math.round((21 * 158) / 255),
      Math.round((86 * 158) / 255),
      Math.round((250 * 158) / 255),
      158,
    ])
    expect([...tinted.subarray(8, 12)]).toEqual([21, 86, 250, 255])
  })

  it('adds a subtle adaptive hairline around opaque edges only', () => {
    // 3x3 canvas with a single opaque center pixel at (1,1)
    const src = Buffer.alloc(3 * 3 * 4)
    const center = (1 * 3 + 1) * 4
    src[center] = 20
    src[center + 1] = 20
    src[center + 2] = 20
    src[center + 3] = 255

    const outlined = addAdaptiveHairlineBgra(src, 3, 3, true)
    // 4-connected neighbor (1,0) receives subtle white stroke
    const top = (0 * 3 + 1) * 4
    expect(outlined[top + 3]).toBeGreaterThan(0)
    expect(outlined[top]).toBe(outlined[top + 3])
    // Diagonal corner (0,0) stays untouched
    expect(outlined[3]).toBe(0)
    // Center pixel stays unchanged
    expect([...outlined.subarray(center, center + 4)]).toEqual([20, 20, 20, 255])
  })

  it('flags adaptive outlines only when tile and bar share polarity', () => {
    expect(needsAppIconAdaptiveOutline('ink', true)).toBe(true)
    expect(needsAppIconAdaptiveOutline('ink', false)).toBe(false)
    expect(needsAppIconAdaptiveOutline('paper', false)).toBe(true)
    expect(needsAppIconAdaptiveOutline('paper', true)).toBe(false)
    expect(needsAppIconAdaptiveOutline('kettu', true)).toBe(false)
    expect(needsAppIconAdaptiveOutline('kettu', false)).toBe(false)
  })
})

describe('shared tray icon defaults, normalization & WCAG contrast', () => {
  it('resolves platform defaults: brand on Windows, auto on macOS and Linux', () => {
    expect(defaultTrayIconStyle('win32')).toBe('brand')
    expect(defaultTrayIconStyle('darwin')).toBe('auto')
    expect(defaultTrayIconStyle('linux')).toBe('auto')
    expect(resolveTrayIconStyle(null, 'win32')).toBe('brand')
    expect(resolveTrayIconStyle(null, 'darwin')).toBe('auto')
    expect(resolveTrayIconStyle('auto', 'win32')).toBe('auto')
    expect(resolveTrayIconStyle('color', 'darwin')).toBe('color')
    expect(normalizeTrayIconStyle('bogus')).toBeNull()
  })

  it('normalizes #RGB and #RRGGBB hex colors and rejects invalid values', () => {
    expect(normalizeTrayIconColor('#f50')).toBe('#FF5500')
    expect(normalizeTrayIconColor(' #3c85e9 ')).toBe('#3C85E9')
    expect(normalizeTrayIconColor('FA5615')).toBeNull()
    expect(normalizeTrayIconColor('#12345')).toBeNull()
    expect(normalizeTrayIconColor(null)).toBeNull()
    expect(DEFAULT_TRAY_ICON_COLOR).toBe('#FA5615')
  })

  it('previews only full 6-digit hex while typing and normalizes shorthand or missing # on commit', () => {
    expect(parseLiveHexColor('#123')).toBeNull()
    expect(parseLiveHexColor('123')).toBeNull()
    expect(parseLiveHexColor('#12345')).toBeNull()
    expect(parseLiveHexColor('#123456')).toBe('#123456')
    expect(parseLiveHexColor('#3c85e9')).toBe('#3C85E9')
    expect(parseLiveHexColor('00ff00')).toBe('#00FF00')
    expect(parseLiveHexColor('zzzzzz')).toBeNull()

    expect(commitHexColorInput('#f50')).toBe('#FF5500')
    expect(commitHexColorInput('f50')).toBe('#FF5500')
    expect(commitHexColorInput('00ff00')).toBe('#00FF00')
    expect(commitHexColorInput(' #3c85e9 ')).toBe('#3C85E9')
    expect(commitHexColorInput('zzzzzz')).toBeNull()
    expect(commitHexColorInput('#12345')).toBeNull()
    expect(commitHexColorInput('')).toBeNull()
  })

  it('evaluates WCAG contrast ratios accurately for low-contrast warnings', () => {
    expect(contrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 1)
    expect(evaluateTrayContrast('color', '#143E85', '#0C3272', true).low).toBe(true)
    expect(evaluateTrayContrast('white', '#FA5615', '#EEF3F9', false).low).toBe(true)
    expect(evaluateTrayContrast('black', '#FA5615', '#1E1F22', true).low).toBe(true)
    expect(evaluateTrayContrast('color', '#FA5615', '#0C3272', true).low).toBe(false)
    expect(evaluateTrayContrast('auto', '#FA5615', '#0C3272', true).low).toBe(false)
    expect(evaluateTrayContrast('brand', '#FA5615', '#0C3272', true).low).toBe(false)
    expect(evaluateTrayContrast('app-icon', '#FA5615', '#0C3272', true).low).toBe(false)
  })
})
