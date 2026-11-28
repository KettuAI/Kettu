import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'

vi.mock('electron', () => ({
  app: { name: 'Kettu', isPackaged: false, getAppPath: () => '/app' },
  Menu: { buildFromTemplate: vi.fn() },
  nativeImage: { createFromPath: vi.fn() },
  nativeTheme: { on: vi.fn(), shouldUseDarkColorsForSystemIntegratedUI: false },
  systemPreferences: {
    getUserDefault: vi.fn(),
    subscribeNotification: vi.fn(),
    subscribeWorkspaceNotification: vi.fn(),
  },
  Tray: vi.fn(),
}))

vi.mock('./debug-mode', () => ({ isDebugRun: () => false }))
vi.mock('./log', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

const { trayImageName } = await import('./tray')

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const LINUX_HICOLOR_SIZES = [16, 24, 32, 48, 64, 128, 256, 512] as const

interface PngBBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
  spanWidth: number
  spanHeight: number
}

interface PngInfo {
  width: number
  height: number
  bitDepth: number
  colorType: number
  bbox: PngBBox
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function readPng(filePath: string): PngInfo {
  const data = readFileSync(filePath)
  expect(data.subarray(0, 8).equals(PNG_SIGNATURE), `invalid PNG signature: ${filePath}`).toBe(true)

  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatChunks: Buffer[] = []

  while (offset + 8 <= data.length) {
    const length = data.readUInt32BE(offset)
    const type = data.subarray(offset + 4, offset + 8).toString('ascii')
    const chunkData = data.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length

    if (type === 'IHDR') {
      width = chunkData.readUInt32BE(0)
      height = chunkData.readUInt32BE(4)
      bitDepth = chunkData[8]!
      colorType = chunkData[9]!
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData)
    } else if (type === 'IEND') {
      break
    }
  }

  expect(width, `missing IHDR width in ${filePath}`).toBeGreaterThan(0)
  expect(height, `missing IHDR height in ${filePath}`).toBeGreaterThan(0)
  expect(bitDepth, `expected 8-bit PNG in ${filePath}`).toBe(8)
  expect(colorType, `expected RGBA PNG in ${filePath}`).toBe(6)

  const inflated = inflateSync(Buffer.concat(idatChunks))
  const bpp = 4
  const stride = width * bpp
  const recon = new Uint8Array(height * stride)

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    const filterType = inflated[rowStart]!
    const outRow = y * stride

    for (let x = 0; x < stride; x++) {
      const raw = inflated[rowStart + 1 + x]!
      const a = x >= bpp ? recon[outRow + x - bpp]! : 0
      const b = y > 0 ? recon[outRow - stride + x]! : 0
      const c = x >= bpp && y > 0 ? recon[outRow - stride + x - bpp]! : 0

      let value = raw
      if (filterType === 1) value = (raw + a) & 0xff
      else if (filterType === 2) value = (raw + b) & 0xff
      else if (filterType === 3) value = (raw + ((a + b) >> 1)) & 0xff
      else if (filterType === 4) value = (raw + paethPredictor(a, b, c)) & 0xff
      else expect(filterType, `unsupported PNG filter ${filterType} in ${filePath}`).toBe(0)

      recon[outRow + x] = value
    }
  }

  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = recon[y * stride + x * bpp + 3]!
      if (alpha > 0) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  return {
    width,
    height,
    bitDepth,
    colorType,
    bbox: {
      minX,
      minY,
      maxX,
      maxY,
      spanWidth: maxX >= minX ? maxX - minX + 1 : 0,
      spanHeight: maxY >= minY ? maxY - minY + 1 : 0,
    },
  }
}

describe('Linux packaged hicolor icon set', () => {
  it('points electron-builder linux.icon at build/icons with standard 16..512 PNG sizes', () => {
    const config = parseYaml(readFileSync(join(REPO_ROOT, 'electron-builder.yml'), 'utf8')) as {
      linux?: { icon?: string }
    }
    expect(config.linux?.icon).toBe('build/icons')

    const iconsDir = join(REPO_ROOT, config.linux!.icon!)
    expect(existsSync(iconsDir)).toBe(true)
    expect(statSync(iconsDir).isDirectory()).toBe(true)

    const expectedFiles = LINUX_HICOLOR_SIZES.map((size) => `${size}x${size}.png`).sort()
    const actualFiles = readdirSync(iconsDir)
      .filter((name) => name.endsWith('.png'))
      .sort()
    expect(actualFiles).toEqual(expectedFiles)

    for (const size of LINUX_HICOLOR_SIZES) {
      const png = readPng(join(iconsDir, `${size}x${size}.png`))
      expect(png.width).toBe(size)
      expect(png.height).toBe(size)
      expect(png.bbox.spanWidth).toBeGreaterThan(0)
      expect(png.bbox.spanHeight).toBeGreaterThan(0)
    }

    // Keep the 1024x1024 master PNG intact alongside the multi-size Linux directory.
    const master = readPng(join(REPO_ROOT, 'build', 'icon.png'))
    expect(master.width).toBe(1024)
    expect(master.height).toBe(1024)
  })
})

describe('Linux tray PNG padding', () => {
  const trayDir = join(REPO_ROOT, 'resources', 'tray')

  it('gives idle Linux tray PNGs balanced transparent padding at 1x and 2x', () => {
    for (const white of [false, true]) {
      const baseName = trayImageName('linux', white, 'idle')
      expect(baseName).toBe(white ? 'tray-white.png' : 'tray-black.png')

      for (const [fileName, expectedSize] of [
        [baseName, 24],
        [baseName.replace(/\.png$/, '@2x.png'), 48],
      ] as const) {
        const png = readPng(join(trayDir, fileName))
        expect(png.width).toBe(expectedSize)
        expect(png.height).toBe(expectedSize)

        const { minX, minY, maxX, maxY, spanWidth, spanHeight } = png.bbox
        const leftPad = minX
        const rightPad = png.width - 1 - maxX
        const topPad = minY
        const bottomPad = png.height - 1 - maxY

        expect(leftPad, `${fileName} touches left edge`).toBeGreaterThan(0)
        expect(rightPad, `${fileName} touches right edge`).toBeGreaterThan(0)
        expect(topPad, `${fileName} touches top edge`).toBeGreaterThan(0)
        expect(bottomPad, `${fileName} touches bottom edge`).toBeGreaterThan(0)

        expect(Math.abs(leftPad - rightPad), `${fileName} horizontal balance`).toBeLessThanOrEqual(
          1,
        )
        expect(Math.abs(topPad - bottomPad), `${fileName} vertical balance`).toBeLessThanOrEqual(1)

        const horizontalMarginRatio = 1 - spanWidth / png.width
        const verticalMarginRatio = 1 - spanHeight / png.height
        expect(horizontalMarginRatio, `${fileName} horizontal margin`).toBeGreaterThanOrEqual(0.12)
        expect(horizontalMarginRatio, `${fileName} horizontal margin`).toBeLessThanOrEqual(0.25)
        expect(verticalMarginRatio, `${fileName} vertical margin`).toBeGreaterThanOrEqual(0.12)
        expect(verticalMarginRatio, `${fileName} vertical margin`).toBeLessThanOrEqual(0.25)
      }
    }
  })

  it('keeps waiting-dot Linux tray PNGs inside canvas bounds without edge clipping', () => {
    for (const white of [false, true]) {
      const idleName = trayImageName('linux', white, 'idle')
      const waitingName = trayImageName('linux', white, 'waiting')
      expect(waitingName).toBe(white ? 'tray-white-dot.png' : 'tray-black-dot.png')

      for (const [suffix, expectedSize] of [
        ['', 24],
        ['@2x', 48],
      ] as const) {
        const idle = readPng(join(trayDir, idleName.replace(/\.png$/, `${suffix}.png`)))
        const waitingFile = waitingName.replace(/\.png$/, `${suffix}.png`)
        const waiting = readPng(join(trayDir, waitingFile))

        expect(waiting.width).toBe(expectedSize)
        expect(waiting.height).toBe(expectedSize)
        expect(waiting.bbox.minX, `${waitingFile} touches left edge`).toBeGreaterThan(0)
        expect(waiting.bbox.minY, `${waitingFile} touches top edge`).toBeGreaterThan(0)
        expect(waiting.bbox.maxX, `${waitingFile} touches right edge`).toBeLessThan(
          waiting.width - 1,
        )
        expect(waiting.bbox.maxY, `${waitingFile} touches bottom edge`).toBeLessThan(
          waiting.height - 1,
        )
        // The bottom-right status dot extends beyond the idle fox without clipping at the edge.
        expect(waiting.bbox.maxX).toBeGreaterThan(idle.bbox.maxX)
        expect(waiting.bbox.maxY).toBeGreaterThan(idle.bbox.maxY)
      }
    }
  })
})
