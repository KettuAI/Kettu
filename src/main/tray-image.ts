// Electron NativeImage builders for runtime tray / menu bar icon tinting and adaptive app-icon
// outlines. Pure pixel math lives in ./tray-logic so it can be unit-tested without Electron.

import { nativeImage, type NativeImage } from 'electron'
import type { AppIcon } from '@shared/settings'
import {
  addAdaptiveHairlineBgra,
  needsAppIconAdaptiveOutline,
  recolorPremultipliedBgra,
} from './tray-logic'

export { addAdaptiveHairlineBgra, needsAppIconAdaptiveOutline, recolorPremultipliedBgra }

/**
 * Recolors every scale representation of `source` to `hex` (`#RRGGBB`) and returns a non-template
 * multi-resolution `NativeImage`.
 */
export function buildTintedNativeImage(source: NativeImage, hex: string): NativeImage {
  if (source.isEmpty()) return source
  const dip = source.getSize()
  if (dip.width <= 0 || dip.height <= 0) return source
  const scales = source.getScaleFactors()
  const factors = scales.length > 0 ? scales : [1]
  const out = nativeImage.createEmpty()

  for (const scaleFactor of factors) {
    const bmp = source.toBitmap({ scaleFactor })
    const physW = Math.round(dip.width * scaleFactor)
    const physH = Math.round(dip.height * scaleFactor)
    if (bmp.length !== physW * physH * 4) continue
    const tinted = recolorPremultipliedBgra(bmp, hex)
    const png = nativeImage
      .createFromBitmap(tinted, { width: physW, height: physH, scaleFactor })
      .toPNG()
    out.addRepresentation({ scaleFactor, width: dip.width, height: dip.height, buffer: png })
  }

  out.setTemplateImage(false)
  return out.isEmpty() ? source : out
}

/**
 * Scales a 512 px runtime app-icon PNG down to crisp tray/menu bar representations, cropping its
 * outer drop-shadow margin and applying an adaptive 0.5 px hairline when tile and bar match.
 */
export function buildAppIconTrayImage(
  pngPath: string,
  platform: NodeJS.Platform,
  icon: AppIcon,
  barDark: boolean,
): NativeImage {
  const source = nativeImage.createFromPath(pngPath)
  if (source.isEmpty()) return source

  const full = source.getSize()
  // Runtime app-icon PNGs carry an 824/1024 centered tile with drop-shadow padding (~9% each side).
  const insetX = Math.round(full.width * 0.088)
  const insetY = Math.round(full.height * 0.088)
  const cropW = Math.max(1, full.width - insetX * 2)
  const cropH = Math.max(1, full.height - insetY * 2)
  const tile = source.crop({ x: insetX, y: insetY, width: cropW, height: cropH })

  const dip = platform === 'darwin' ? 18 : platform === 'win32' ? 16 : 24
  const scales = platform === 'darwin' ? [1, 2] : platform === 'win32' ? [1, 1.5, 2, 3] : [1, 2]
  const outline = needsAppIconAdaptiveOutline(icon, barDark)
  const out = nativeImage.createEmpty()

  for (const scaleFactor of scales) {
    const phys = Math.round(dip * scaleFactor)
    const pad = platform === 'linux' ? Math.round(2 * scaleFactor) : outline ? 1 : 0
    const inner = Math.max(8, phys - pad * 2)
    const resized = tile.resize({ width: inner, height: inner, quality: 'best' })
    const innerBmp = resized.toBitmap({ scaleFactor: 1 })
    if (innerBmp.length !== inner * inner * 4) continue

    let canvasBmp: Buffer
    if (pad > 0) {
      canvasBmp = Buffer.alloc(phys * phys * 4)
      for (let y = 0; y < inner; y++) {
        const srcOff = y * inner * 4
        const dstOff = ((y + pad) * phys + pad) * 4
        innerBmp.copy(canvasBmp, dstOff, srcOff, srcOff + inner * 4)
      }
    } else {
      canvasBmp = innerBmp
    }

    const finalBmp = outline ? addAdaptiveHairlineBgra(canvasBmp, phys, phys, barDark) : canvasBmp
    const png = nativeImage
      .createFromBitmap(finalBmp, { width: phys, height: phys, scaleFactor })
      .toPNG()
    out.addRepresentation({ scaleFactor, width: dip, height: dip, buffer: png })
  }

  out.setTemplateImage(false)
  return out.isEmpty() ? source : out
}
