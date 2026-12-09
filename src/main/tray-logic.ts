// Pure tray logic (no Electron dependency): OS taskbar/panel polarity parsing, static tray asset
// resolution, premultiplied BGRA recoloring, and adaptive 0.5 px hairline outlining.

import type { AppIcon, TrayIconStyle } from '@shared/settings'
import { DARK_TILE_APP_ICONS, hexToRgb, LIGHT_TILE_APP_ICONS } from '@shared/tray-icon'

// The light value of the XDG desktop portal's org.freedesktop.appearance color-scheme.
const PREFERS_LIGHT = 2
const WINDOWS_ACCENT_COLOR_VALUE = 'AccentColor'

export interface WindowsPersonalizeValues {
  systemDark: boolean | null
  colorPrevalence: boolean | null
}

/**
 * Which static image in `resources/tray` matches a built-in `auto` / `brand` / `white` / `black`
 * style. Dynamic styles (`color`, `app-icon`, and macOS forced `white` / `black`) are composed in
 * memory by `KettuTray`.
 */
export function trayImageName(
  platform: NodeJS.Platform,
  white: boolean,
  style: TrayIconStyle = 'auto',
): string {
  if (style === 'brand') {
    if (platform === 'darwin') return 'tray-menubar-brand.png'
    return platform === 'win32' ? 'tray-brand.ico' : 'tray-brand.png'
  }
  if (platform === 'darwin') return 'tray-menubar.png'
  const useWhite = style === 'white' ? true : style === 'black' ? false : white
  const name = `tray-${useWhite ? 'white' : 'black'}`
  return platform === 'win32' ? `${name}.ico` : `${name}.png`
}

/** The color scheme in gdbus's reply to the portal, or null when it holds none. */
export function parseColorScheme(reply: string): number | null {
  const match = /uint32 (\d+)/.exec(reply)
  return match ? Number(match[1]) : null
}

/**
 * Linux trays tint nothing, so the glyph is black only where the desktop prefers light and is not
 * GNOME, whose top bar is dark in both schemes.
 */
export function linuxTrayIsWhite(
  currentDesktop: string | undefined,
  scheme: number | null,
): boolean {
  const gnome = (currentDesktop ?? '').split(':').some((name) => name.toUpperCase() === 'GNOME')
  return gnome || scheme !== PREFERS_LIGHT
}

function parseDword(output: string, valueName: string): number | null {
  const re = new RegExp(`^\\s*${valueName}\\s+REG_DWORD\\s+(0x[0-9a-f]+|\\d+)\\s*$`, 'im')
  const match = re.exec(output)
  if (!match) return null
  const raw = match[1]!
  const value = raw.toLowerCase().startsWith('0x') ? Number.parseInt(raw, 16) : Number(raw)
  return Number.isFinite(value) ? value >>> 0 : null
}

/**
 * Parses `reg.exe query HKCU\...\Themes\Personalize` output for both `SystemUsesLightTheme`
 * (`0x0` dark / `0x1` light) and `ColorPrevalence` (`0x1` accent color applied to taskbar).
 */
export function parseWindowsPersonalize(output: string): WindowsPersonalizeValues {
  const light = parseDword(output, 'SystemUsesLightTheme')
  const prevalence = parseDword(output, 'ColorPrevalence')
  return {
    systemDark: light === 0 ? true : light === 1 ? false : null,
    colorPrevalence: prevalence === 1 ? true : prevalence === 0 ? false : null,
  }
}

/**
 * Parses `reg.exe query ... /v SystemUsesLightTheme` output. Returns `true` when the Windows
 * taskbar/system UI uses the dark theme (`0x0`, needing a white tray glyph), `false` when it uses
 * the light theme (`0x1`), or `null` when the value is absent or malformed.
 */
export function parseWindowsSystemDark(output: string): boolean | null {
  return parseWindowsPersonalize(output).systemDark
}

/**
 * Parses Windows' `DWM\AccentColor` (`REG_DWORD` in `0xAABBGGRR` byte order) into `[r, g, b]`.
 */
export function parseWindowsAccentColorRgb(output: string): [number, number, number] | null {
  const value = parseDword(output, WINDOWS_ACCENT_COLOR_VALUE)
  if (value === null) return null
  const r = value & 0xff
  const g = (value >>> 8) & 0xff
  const b = (value >>> 16) & 0xff
  return [r, g, b]
}

/**
 * Matches Windows' taskbar foreground luminance check (`IsColorLight`: `5*G + 2*R + B > 8*128`):
 * returns `true` when the accent taskbar background is dark enough to require white tray glyphs.
 */
export function isWindowsAccentDark(r: number, g: number, b: number): boolean {
  return 5 * g + 2 * r + b <= 8 * 128
}

/** Parses `DWM\AccentColor` registry output into whether a white tray glyph is needed. */
export function parseWindowsAccentDark(output: string): boolean | null {
  const rgb = parseWindowsAccentColorRgb(output)
  return rgb ? isWindowsAccentDark(rgb[0], rgb[1], rgb[2]) : null
}

/**
 * Windows trays follow the taskbar's actual visual surface: when "Show accent color on Start and
 * taskbar" (`ColorPrevalence = 1`) is enabled, foreground polarity follows `AccentColor`'s
 * luminance; otherwise it follows `SystemUsesLightTheme`, falling back to Electron's system UI hint.
 */
export function windowsTrayIsWhite(
  systemDark: boolean | null,
  fallbackDark: boolean,
  colorPrevalence: boolean | null = null,
  accentDark: boolean | null = null,
): boolean {
  if (colorPrevalence === true && accentDark !== null) return accentDark
  return systemDark ?? fallbackDark
}

/**
 * Recolors a premultiplied BGRA8888 bitmap to `hex` (`#RRGGBB`) while preserving each pixel's
 * original alpha channel (e.g. the 100 / 85 / 55 / 62% flat-layered fox mask).
 */
export function recolorPremultipliedBgra(bgra: Buffer, hex: string): Buffer {
  const [r, g, b] = hexToRgb(hex)
  const out = Buffer.allocUnsafe(bgra.length)
  for (let i = 0; i + 3 < bgra.length; i += 4) {
    const a = bgra[i + 3]!
    if (a === 0) {
      out[i] = 0
      out[i + 1] = 0
      out[i + 2] = 0
      out[i + 3] = 0
      continue
    }
    out[i] = Math.round((b * a) / 255)
    out[i + 1] = Math.round((g * a) / 255)
    out[i + 2] = Math.round((r * a) / 255)
    out[i + 3] = a
  }
  return out
}

/**
 * Adds a subtle 1-physical-pixel adaptive hairline around the non-transparent silhouette of a
 * premultiplied BGRA bitmap so dark app-icon tiles remain legible on dark bars and light tiles on
 * light bars.
 */
export function addAdaptiveHairlineBgra(
  bgra: Buffer,
  width: number,
  height: number,
  lightStroke: boolean,
): Buffer {
  if (width <= 0 || height <= 0 || bgra.length !== width * height * 4) return Buffer.from(bgra)
  const out = Buffer.from(bgra)
  const strokeVal = lightStroke ? 255 : 0
  const strokeAlpha = lightStroke ? 105 : 64
  const invAlpha = 255 - strokeAlpha

  const alphaAt = (x: number, y: number): number => {
    if (x < 0 || y < 0 || x >= width || y >= height) return 0
    return bgra[(y * width + x) * 4 + 3]!
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4
      const a = bgra[idx + 3]!
      const isOuterVoidNeighbor =
        a < 120 &&
        (alphaAt(x - 1, y) >= 140 ||
          alphaAt(x + 1, y) >= 140 ||
          alphaAt(x, y - 1) >= 140 ||
          alphaAt(x, y + 1) >= 140)
      const isCanvasEdgeOpaque =
        a >= 140 && (x === 0 || y === 0 || x === width - 1 || y === height - 1)

      if (!isOuterVoidNeighbor && !isCanvasEdgeOpaque) continue

      const srcPre = Math.round((strokeVal * strokeAlpha) / 255)
      out[idx] = Math.min(255, srcPre + Math.round((bgra[idx]! * invAlpha) / 255))
      out[idx + 1] = Math.min(255, srcPre + Math.round((bgra[idx + 1]! * invAlpha) / 255))
      out[idx + 2] = Math.min(255, srcPre + Math.round((bgra[idx + 2]! * invAlpha) / 255))
      out[idx + 3] = Math.min(255, strokeAlpha + Math.round((a * invAlpha) / 255))
    }
  }
  return out
}

/** Whether `icon` benefits from a subtle adaptive outline against a dark or light system bar. */
export function needsAppIconAdaptiveOutline(icon: AppIcon, barDark: boolean): boolean {
  return (DARK_TILE_APP_ICONS.has(icon) && barDark) || (LIGHT_TILE_APP_ICONS.has(icon) && !barDark)
}
