// Makes the picture a Bot keeps as its avatar out of an image the user or a template gives.

import { BOT_AVATAR_TARGET_PX, encodeSquareAvatar } from '@shared/bot-avatar-image'
import type { BotAvatarMimeType } from '@shared/bots'

export interface PendingAvatarUpload {
  mimeType: BotAvatarMimeType
  dataBase64: string
  previewUrl: string
}

interface Picture {
  image: CanvasImageSource
  width: number
  height: number
}

function drawSquareCanvas(
  { image, width, height }: Picture,
  size: number,
): HTMLCanvasElement | null {
  const side = Math.min(width, height)
  const sx = Math.floor((width - side) / 2)
  const sy = Math.floor((height - side) / 2)
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.clearRect(0, 0, size, size)
  ctx.drawImage(image, sx, sy, side, side, 0, 0, size, size)
  return canvas
}

function canvasHasTransparency(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d')
  if (!ctx) return true
  try {
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    for (let i = 3; i < data.length; i += 4) {
      if (data[i]! < 255) return true
    }
    return false
  } catch {
    return true
  }
}

/** Center-crops a picture to 160x160 and compresses it to <= 64 KB on canvas. */
function encodePicture(picture: Picture): PendingAvatarUpload | null {
  const primary = drawSquareCanvas(picture, BOT_AVATAR_TARGET_PX)
  if (!primary) return null
  const canvases = new Map<number, HTMLCanvasElement>([[BOT_AVATAR_TARGET_PX, primary]])
  let transparent: boolean | null = null
  return encodeSquareAvatar({
    hasTransparency: () => {
      transparent ??= canvasHasTransparency(primary)
      return transparent
    },
    toDataURL: (size, mime, quality) => {
      let canvas = canvases.get(size)
      if (!canvas) {
        const drawn = drawSquareCanvas(picture, size)
        if (!drawn) return ''
        canvas = drawn
        canvases.set(size, canvas)
      }
      return quality === undefined ? canvas.toDataURL(mime) : canvas.toDataURL(mime, quality)
    },
  })
}

/** The avatar made of a file the user picked; null when it stays too large. */
export async function avatarFromFile(file: File): Promise<PendingAvatarUpload | null> {
  const bitmap = await createImageBitmap(file)
  try {
    return encodePicture({ image: bitmap, width: bitmap.width, height: bitmap.height })
  } finally {
    bitmap.close()
  }
}

/** The avatar made of a template's own picture, SVG included; null when it can not be read. */
export async function avatarFromDataUrl(dataUrl: string): Promise<PendingAvatarUpload | null> {
  const image = new Image()
  image.src = dataUrl
  try {
    await image.decode()
  } catch {
    return null
  }
  // An SVG without a size of its own has none here; it is drawn at any size as well.
  const width = image.naturalWidth || BOT_AVATAR_TARGET_PX
  const height = image.naturalHeight || BOT_AVATAR_TARGET_PX
  return encodePicture({ image, width, height })
}
