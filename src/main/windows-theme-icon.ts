// Turns a theme's app icon into the multi-size `.ico` the Windows taskbar and shortcuts need, kept
// in Kettu's own data folder so a theme that is updated or removed never leaves them without one.

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { nativeImage } from 'electron'

/** Folder under the app's data folder that holds the generated icons. */
export const WINDOWS_THEME_ICON_DIR = 'theme-app-icons'

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]
const MAX_ICO_SIZE = 256
// Below the size of a window's own icon, the taskbar would show little but a blur.
const MIN_SOURCE_SIZE = 32
const MANAGED_ICO = /^theme-[0-9a-f]{12}\.ico$/
const MANAGED_FILE = /^theme-[0-9a-f]{12}\.ico(\.\d+\.tmp)?$/

export interface IcoImage {
  size: number
  png: Buffer
}

export interface WindowsThemeIcon {
  /** Changes with the image, so Explorer does not show a cached icon of another theme. */
  id: string
  path: string
}

export interface WindowsThemeIconStore {
  /** Writes the `.ico` for a theme's image, or gives null when it is unreadable or too small. */
  prepare: (sourcePath: string) => Promise<WindowsThemeIcon | null>
  /** Removes generated icons other than those at the `keep` paths. */
  prune: (keep: readonly string[]) => Promise<void>
  flush: () => Promise<void>
}

export interface WindowsThemeIconDeps {
  dir: string
  render?: (source: Buffer) => IcoImage[] | null
  warn: (message: string) => void
}

/** Whether `filePath` names an icon this module generated, in this or an earlier data folder. */
export function isWindowsThemeIcon(filePath: string): boolean {
  return MANAGED_ICO.test(win32.basename(filePath).toLowerCase())
}

/** The sizes to draw from an image whose longer side is `side`, or none when it is too small. */
export function icoSizes(side: number): number[] {
  if (side < MIN_SOURCE_SIZE) return []
  const largest = Math.min(side, MAX_ICO_SIZE)
  return [...ICO_SIZES.filter((size) => size < largest), largest]
}

/** Packs square PNG images into one `.ico`. */
export function encodeIco(images: readonly IcoImage[]): Buffer {
  const header = Buffer.alloc(6 + 16 * images.length)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  let offset = header.length
  images.forEach(({ size, png }, index) => {
    const entry = 6 + 16 * index
    // A byte holds the size, where 0 stands for 256.
    header.writeUInt8(size % 256, entry)
    header.writeUInt8(size % 256, entry + 1)
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(png.length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += png.length
  })
  return Buffer.concat([header, ...images.map((image) => image.png)])
}

/** Draws the image at every icon size, centered on a transparent square. */
function renderIcoImages(source: Buffer): IcoImage[] | null {
  const image = nativeImage.createFromBuffer(source)
  if (image.isEmpty()) return null
  const { width, height } = image.getSize()
  const side = Math.max(width, height)
  const sizes = icoSizes(side)
  if (sizes.length === 0) return null
  return sizes.map((size) => {
    const w = Math.max(1, Math.round((width * size) / side))
    const h = Math.max(1, Math.round((height * size) / side))
    const scaled = image.resize({ width: w, height: h, quality: 'best' })
    if (w === h) return { size, png: scaled.toPNG() }
    const pixels = scaled.toBitmap()
    const square = Buffer.alloc(size * size * 4)
    const left = Math.floor((size - w) / 2)
    const top = Math.floor((size - h) / 2)
    for (let y = 0; y < h; y++) {
      pixels.copy(square, ((top + y) * size + left) * 4, y * w * 4, (y + 1) * w * 4)
    }
    return {
      size,
      png: nativeImage.createFromBitmap(square, { width: size, height: size }).toPNG(),
    }
  })
}

export function createWindowsThemeIconStore(deps: WindowsThemeIconDeps): WindowsThemeIconStore {
  const render = deps.render ?? renderIcoImages
  // One at a time, so a prune never removes an icon a later prepare has just found in place.
  let queue: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run)
    queue = next.catch(() => undefined)
    return next
  }

  const write = async (sourcePath: string): Promise<WindowsThemeIcon | null> => {
    try {
      const source = await readFile(sourcePath)
      const id = `theme-${createHash('sha256').update(source).digest('hex').slice(0, 12)}`
      const path = join(deps.dir, `${id}.ico`)
      const existing = await stat(path).catch(() => null)
      if (existing?.isFile() && existing.size > 0) return { id, path }
      const images = render(source)
      if (!images) {
        deps.warn(
          `Theme app icon is unreadable or smaller than ${MIN_SOURCE_SIZE} px: ${sourcePath}`,
        )
        return null
      }
      const temp = `${path}.${process.pid}.tmp`
      await mkdir(deps.dir, { recursive: true })
      try {
        await writeFile(temp, encodeIco(images))
        await rename(temp, path)
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {})
        throw error
      }
      return { id, path }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      deps.warn(`Could not make a Windows icon from ${sourcePath}: ${message}`)
      return null
    }
  }

  const prune = async (keep: readonly string[]): Promise<void> => {
    const kept = new Set(keep.map((path) => win32.basename(path).toLowerCase()))
    const names = await readdir(deps.dir).catch(() => [])
    for (const name of names) {
      if (!MANAGED_FILE.test(name) || kept.has(name)) continue
      // A file Explorer still holds open is removed by a later prune.
      await rm(join(deps.dir, name), { force: true }).catch(() => {})
    }
  }

  return {
    prepare: (sourcePath) => enqueue(() => write(sourcePath)),
    prune: (keep) => enqueue(() => prune(keep)),
    flush: async () => {
      await queue
    },
  }
}
