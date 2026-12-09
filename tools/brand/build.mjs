// Builds the app icons, the tray's images, the renderer's icon, fox and glyphs, the README's lockups
// and the macOS disk image's backgrounds from the icon's drawing in tools/brand/fox.mjs, Kettu's
// daytime snowfield illustration in tools/brand/snowfield-day.jpg and the wordmark in
// src/shared/brand.ts, with `pnpm exec electron tools/brand/build.mjs`. No dependencies but the
// Inter font the backgrounds' text is set in.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { app, BrowserWindow } from 'electron'
import { lockupGeometry, WORDMARK } from '../../src/shared/brand.ts'
import { DMG_LAYOUT } from './dmg-layout.mjs'
import {
  APP_ICON_VARIANTS,
  appIconSvg,
  foxMarkSvg,
  foxSvg,
  GLYPH_CANVAS,
  glyphSvg,
  trayBrandGlyphSvg,
  trayGlyphSvg,
} from './fox.mjs'

const root = resolve(import.meta.dirname, '../..')
const INK = '#1c1b18'
const PAPER = '#f4f3ee'
const FOX_ORANGE = '#FA5615'
const PAW_START = '#8593B0'
// The icon's canvas, and the tile centred on it.
const ICON_CANVAS = 1024
const ICON_TILE = 960

const n = (v) => +v.toFixed(3)

function svg(width, height, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`
}

/** The icon's tile framing, its canvas `size` wide with its top left at x, y. */
function icon(x, y, size, variant = 'kettu') {
  const text = appIconSvg(variant, 'tile')
  const body = text.slice(text.indexOf('>') + 1, text.lastIndexOf('</svg>'))
  return `<svg x="${n(x)}" y="${n(y)}" width="${n(size)}" height="${n(size)}" viewBox="0 0 ${ICON_CANVAS} ${ICON_CANVAS}">${body}</svg>`
}

/** The icon with its tile `tile` wide and centred on cx, cy. */
function centredTile(cx, cy, tile, variant = 'kettu') {
  const size = (tile * ICON_CANVAS) / ICON_TILE
  return icon(cx - size / 2, cy - size / 2, size, variant)
}

/** A lockup with the wordmark at `fontSize`, on a transparent ground. */
function lockup(layout, fontSize, color) {
  const g = lockupGeometry(layout)
  const s = fontSize / 100
  const body =
    icon(g.icon.x * s, g.icon.y * s, g.icon.size * s) +
    `<path fill="${color}" transform="translate(${n(g.text.x * s)} ${n(g.text.y * s)}) scale(${s})" d="${WORDMARK.path}"/>`
  return { width: g.width * s, height: g.height * s, body }
}

function lockupSvg(layout, fontSize, color) {
  const l = lockup(layout, fontSize, color)
  return svg(n(l.width), n(l.height), l.body)
}

/** Linux's icon, on Apple's grid before Liquid Glass: an 824 px tile on 1024 px with a soft shadow. */
function linuxIcon(size, variant = 'kettu') {
  const k = size / 1024
  const body = `
<defs><filter id="s" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="${n(10 * k)}" stdDeviation="${n(12 * k)}" flood-color="#000" flood-opacity="0.3"/></filter></defs>
<g filter="url(#s)">${centredTile(size / 2, size / 2, 824 * k, variant)}</g>`
  return svg(size, size, body)
}

/** The Windows icon: the tile filling the canvas, with its own corners. */
function windowsIcon(size, variant = 'kettu') {
  return svg(size, size, centredTile(size / 2, size / 2, size, variant))
}

/**
 * The macOS icon as an Icon Composer document, which macOS 26 draws in Liquid Glass and actool
 * compiles for older versions. The system draws the tile, so the 1024 px canvas is the tile: the
 * background behind the fox, each a layer without glass or shadow so the drawing keeps its own
 * lighting. They are PNGs because the drawing relies on SVG filters.
 */
async function iconComposer(dir) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'Assets'), { recursive: true })
  for (const part of ['fox', 'background']) {
    writeFileSync(join(dir, 'Assets', `${part}.png`), await render(foxSvg(part), 1024, 1024))
  }
  const layer = (name) => ({
    layers: [{ glass: false, 'image-name': `${name}.png`, name }],
    shadow: { kind: 'none', opacity: 0.5 },
  })
  // Groups run from front to back.
  const document = {
    groups: [layer('fox'), layer('background')],
    'supported-platforms': { squares: 'shared' },
  }
  writeFileSync(join(dir, 'icon.json'), `${JSON.stringify(document, null, 2)}\n`)
}

// The first-launch lines of a build that is not signed with a Developer ID.
const FIRST_LAUNCH_LINES = [
  {
    question: 'Blocked on first launch? ',
    steps: ['System Settings', 'Privacy & Security', 'Open Anyway'],
  },
  {
    question: '首次打开被阻止？',
    steps: ['系统设置', '隐私与安全性', '仍要打开'],
  },
]
const PAW_XS = [258, 287, 316, 345, 374]
const SHIELD_ICON =
  `<svg width="18" height="18" viewBox="0 0 18 18">` +
  `<path d="M9 1.6 L15.2 3.9 V8.4 C15.2 12.3 12.6 15.3 9 16.5 C5.4 15.3 2.8 12.3 2.8 8.4 V3.9 Z" fill="none" stroke="${FOX_ORANGE}" stroke-width="1.6" stroke-linejoin="round"/>` +
  `<path d="M9 5.6 V9.4" stroke="${FOX_ORANGE}" stroke-width="1.7" stroke-linecap="round"/>` +
  `<circle cx="9" cy="12" r="1.05" fill="${FOX_ORANGE}"/></svg>`

const escapeHtml = (text) => text.replaceAll('&', '&amp;')

function mixHex(a, b, t) {
  const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  const [from, to] = [channels(a), channels(b)]
  return (
    '#' +
    from
      .map((v, i) =>
        Math.round(v + (to[i] - v) * t)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  )
}

/** A single fox paw print with an offset white highlight behind it, as if pressed into snow. */
function pawPrint(x, y, rotation, fill, opacity) {
  const shape = (color) =>
    `<path d="M6 13.4c-2.5 0-4.1-1.25-4.1-2.95 0-1.85 1.85-3.9 4.1-3.9s4.1 2.05 4.1 3.9c0 1.7-1.6 2.95-4.1 2.95z" fill="${color}"/>` +
    `<ellipse cx="2.1" cy="5.5" rx="1.2" ry="1.6" transform="rotate(-20 2.1 5.5)" fill="${color}"/>` +
    `<ellipse cx="4.75" cy="2.35" rx="1.28" ry="1.72" fill="${color}"/>` +
    `<ellipse cx="7.25" cy="2.35" rx="1.28" ry="1.72" fill="${color}"/>` +
    `<ellipse cx="9.9" cy="5.5" rx="1.2" ry="1.6" transform="rotate(20 9.9 5.5)" fill="${color}"/>`
  return (
    `<g transform="translate(${n(x)} ${n(y)}) rotate(${rotation}) scale(1.4) translate(-6 -7.5)">` +
    `<g transform="translate(-0.7 0)" opacity="${n(Math.min(1, opacity + 0.25))}">${shape('#ffffff')}</g>` +
    `<g opacity="${n(opacity)}">${shape(fill)}</g></g>`
  )
}

/** Five fox paw prints walking from the app icon toward Applications. */
function pawTrail(width, height, cy) {
  const prints = PAW_XS.map((x, i) => {
    const t = i / (PAW_XS.length - 1)
    const y = cy + 2 - 6 * Math.sin(Math.PI * t) + (i % 2 ? 5.5 : -5.5)
    const fill = mixHex(PAW_START, FOX_ORANGE, Math.pow(t, 1.4))
    const opacity = 0.3 + 0.65 * t
    return pawPrint(x, y, 90, fill, opacity)
  }).join('')
  return `<svg class="lyr" style="left:0;top:0;z-index:2" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${prints}</svg>`
}

/** The Inter the interface is set in, embedded so the page needs no font on the machine. */
function interFaceRule() {
  const file = createRequire(import.meta.url).resolve(
    '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  )
  const data = readFileSync(file).toString('base64')
  return `@font-face{font-family:'Inter Variable';font-weight:100 900;src:url(data:font/woff2;base64,${data}) format('woff2')}`
}

/** Kettu's daytime snowfield illustration, embedded as a data URI for offscreen rendering. */
function snowfieldDataUri() {
  const data = readFileSync(join(import.meta.dirname, 'snowfield-day.jpg')).toString('base64')
  return `data:image/jpeg;base64,${data}`
}

/** The frosted card explaining how to open a build without a Developer ID signature. */
function firstLaunchCard() {
  const lines = FIRST_LAUNCH_LINES.map(({ question, steps }) => {
    const path = steps
      .map((step) => `<b>${escapeHtml(step)}</b>`)
      .join('<span class="sep"> › </span>')
    return `<span><span class="guide__q">${escapeHtml(question)}</span>${path}</span>`
  }).join('')
  return `<div class="guide">${SHIELD_ICON}<div class="guide__lines">${lines}</div></div>`
}

/**
 * The disk image's background at `scale` pixels to the point, drawn for the Finder window in
 * DMG_LAYOUT: Kettu's daytime snowfield illustration, a warm light and white veil behind the icon
 * row, and five fox paw prints between the icons. `firstLaunch` adds the frosted card that tells
 * how to open a build macOS does not trust yet.
 */
function dmgBackground(scale, firstLaunch) {
  const { width, height, app } = DMG_LAYOUT
  const css =
    (firstLaunch ? interFaceRule() : '') +
    `*{box-sizing:border-box}` +
    `body{-webkit-font-smoothing:antialiased}` +
    `.dmg{position:relative;width:${width}px;height:${height}px;overflow:hidden;isolation:isolate;zoom:${scale}}` +
    `.lyr{position:absolute;pointer-events:none}` +
    `.photo{left:0;top:-4px;width:640px;height:427px;object-fit:cover}` +
    `.sun{inset:0;background:radial-gradient(circle 240px at 560px -20px,rgba(255,238,220,.7),rgba(255,238,220,0) 70%)}` +
    `.veil{inset:0;background:radial-gradient(ellipse 330px 120px at 320px 196px,rgba(255,255,255,.62),rgba(255,255,255,0) 72%),radial-gradient(ellipse 260px 70px at 320px 336px,rgba(255,255,255,.55),rgba(255,255,255,0) 80%)}` +
    `.guide{position:absolute;z-index:2;left:50%;top:312px;transform:translateX(-50%);display:flex;align-items:center;gap:11px;padding:9px 16px 9px 12px;border-radius:13px;font:450 11px/15px 'Inter Variable','PingFang SC',sans-serif;letter-spacing:-.003em;white-space:nowrap;color:#2f3340;background:rgba(255,255,255,.74);backdrop-filter:blur(6px);box-shadow:0 0 0 .5px rgba(40,50,80,.14),0 4px 14px rgba(60,75,110,.10)}` +
    `.guide svg{flex:none}` +
    `.guide b{font-weight:620}` +
    `.guide .sep{opacity:.45;padding:0 1px}` +
    `.guide__lines{display:grid;gap:2px}` +
    `.guide__q{color:#6a7080}`
  return (
    `<style>${css}</style>` +
    `<div class="dmg">` +
    `<img class="lyr photo" src="${snowfieldDataUri()}">` +
    `<div class="lyr sun"></div>` +
    `<div class="lyr veil"></div>` +
    pawTrail(width, height, app.y) +
    (firstLaunch ? firstLaunchCard() : '') +
    `</div>`
  )
}

let window
async function render(markup, width, height) {
  window.setContentSize(width, height)
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:transparent;overflow:hidden">${markup}</body></html>`
  await window.loadURL(`data:text/html;base64,${Buffer.from(html).toString('base64')}`)
  // Lets the page lay out, decode any images, load the fonts it uses and paint again before capture.
  const frames = 'new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))'
  await window.webContents.executeJavaScript(
    `${frames}.then(() => Promise.all([document.fonts.ready, ...[...document.images].map((img) => img.decode())])).then(() => ${frames})`,
  )
  const image = await window.webContents.capturePage({ x: 0, y: 0, width, height })
  const { width: w, height: h } = image.getSize()
  if (w !== width || h !== height)
    throw new Error(`Captured ${w}x${h}, expected ${width}x${height}`)
  return image.toPNG()
}

/** An .ico holding each size as a PNG, which Windows reads from Vista on. */
function ico(pngs) {
  const header = Buffer.alloc(6 + 16 * pngs.length)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(pngs.length, 4)
  let offset = header.length
  pngs.forEach(({ size, data }, i) => {
    const entry = 6 + 16 * i
    header.writeUInt8(size >= 256 ? 0 : size, entry)
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1)
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(data.length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += data.length
  })
  return Buffer.concat([header, ...pngs.map((p) => p.data)])
}

async function main() {
  window = new BrowserWindow({
    show: false,
    transparent: true,
    frame: false,
    useContentSize: true,
    webPreferences: { offscreen: true },
  })

  const assets = join(root, 'assets')
  const build = join(root, 'build')

  // The README's lockups, the wordmark in ink or paper with the reader's color scheme.
  const write = (path, text) => writeFileSync(path, `${text}\n`)
  write(join(assets, 'lockup-horizontal.svg'), lockupSvg('horizontal', 100, INK))
  write(join(assets, 'lockup-horizontal-dark.svg'), lockupSvg('horizontal', 100, PAPER))
  writeFileSync(join(root, 'src/renderer/src/assets/kettu-icon.svg'), foxSvg('tile'))
  for (const variant of APP_ICON_VARIANTS) {
    if (variant === 'kettu') continue
    writeFileSync(
      join(root, `src/renderer/src/assets/kettu-icon-${variant}.svg`),
      appIconSvg(variant, 'tile'),
    )
  }
  // The fox without its tile, one drawing for light and dark grounds.
  writeFileSync(join(root, 'src/renderer/src/assets/kettu-fox.svg'), foxMarkSvg())
  // The launch cover's fox, masks the renderer fills with the theme's text color.
  for (const ground of ['dark', 'light']) {
    writeFileSync(
      join(root, `src/renderer/src/assets/kettu-glyph-on-${ground}.svg`),
      glyphSvg('tray', { color: '#fff', ground }),
    )
  }

  await iconComposer(join(build, 'icon.icon'))

  writeFileSync(join(build, 'icon.png'), await render(linuxIcon(1024), 1024, 1024))

  const linuxSizes = [16, 24, 32, 48, 64, 128, 256, 512]
  const linuxIconsDir = join(build, 'icons')
  rmSync(linuxIconsDir, { recursive: true, force: true })
  mkdirSync(linuxIconsDir, { recursive: true })
  for (const size of linuxSizes) {
    writeFileSync(
      join(linuxIconsDir, `${size}x${size}.png`),
      await render(linuxIcon(size), size, size),
    )
  }

  const windowsSizes = [16, 24, 32, 48, 64, 128, 256]
  const pngs = []
  for (const size of windowsSizes) {
    pngs.push({ size, data: await render(windowsIcon(size), size, size) })
  }
  writeFileSync(join(build, 'icon.ico'), ico(pngs))

  // Runtime selectable app icons, read by src/main/app-icon.ts on macOS (Dock), Linux and Windows.
  const appIconsDir = join(root, 'resources', 'app-icons')
  rmSync(appIconsDir, { recursive: true, force: true })
  mkdirSync(appIconsDir, { recursive: true })
  for (const variant of APP_ICON_VARIANTS) {
    writeFileSync(
      join(appIconsDir, `${variant}.png`),
      await render(linuxIcon(512, variant), 512, 512),
    )
    const variantPngs = []
    for (const size of windowsSizes) {
      variantPngs.push({ size, data: await render(windowsIcon(size, variant), size, size) })
    }
    writeFileSync(join(appIconsDir, `${variant}.ico`), ico(variantPngs))
  }

  // The tray's images, read by src/main/tray.ts, all from one map: the macOS menu bar's template
  // image, and the glyph in black and in white for Windows (.ico, filling the square) and Linux
  // (PNG, padded on a 20 pt canvas). The icon is the same in every state.
  const tray = join(root, 'resources', 'tray')
  rmSync(tray, { recursive: true, force: true })
  mkdirSync(tray, { recursive: true })
  for (const [scale, suffix] of [
    [1, ''],
    [2, '@2x'],
  ]) {
    const size = GLYPH_CANVAS * scale
    const png = await render(trayGlyphSvg('menubar', { size }), size, size)
    writeFileSync(join(tray, `tray-menubar${suffix}.png`), png)
    const brandPng = await render(trayBrandGlyphSvg('menubar', { size }), size, size)
    writeFileSync(join(tray, `tray-menubar-brand${suffix}.png`), brandPng)
  }
  // Square-filling monochrome masks for runtime custom color tinting on Windows (1x/2x/3x).
  for (const [size, suffix] of [
    [16, ''],
    [32, '@2x'],
    [48, '@3x'],
  ]) {
    writeFileSync(
      join(tray, `tray-mask${suffix}.png`),
      await render(trayGlyphSvg('tray', { size, color: '#fff' }), size, size),
    )
  }
  // Flat three-tone brand orange fox for Windows (.ico) and Linux (padded PNG).
  {
    const sizes = []
    for (const size of [16, 20, 24, 32, 40, 48]) {
      sizes.push({ size, data: await render(trayBrandGlyphSvg('tray', { size }), size, size) })
    }
    writeFileSync(join(tray, 'tray-brand.ico'), ico(sizes))
    for (const [size, suffix] of [
      [24, ''],
      [48, '@2x'],
    ]) {
      writeFileSync(
        join(tray, `tray-brand${suffix}.png`),
        await render(trayBrandGlyphSvg('linux-tray', { size }), size, size),
      )
    }
  }
  for (const [name, color] of [
    ['black', '#000'],
    ['white', '#fff'],
  ]) {
    const file = `tray-${name}`
    const sizes = []
    for (const size of [16, 20, 24, 32, 40, 48]) {
      sizes.push({ size, data: await render(trayGlyphSvg('tray', { size, color }), size, size) })
    }
    writeFileSync(join(tray, `${file}.ico`), ico(sizes))
    for (const [size, suffix] of [
      [24, ''],
      [48, '@2x'],
    ]) {
      writeFileSync(
        join(tray, `${file}${suffix}.png`),
        await render(trayGlyphSvg('linux-tray', { size, color }), size, size),
      )
    }
  }

  // The Chinese line is set in PingFang SC, which only macOS has; elsewhere the files stay as is.
  if (process.platform !== 'darwin') {
    console.warn('Left the disk image backgrounds as they are: they are drawn on macOS only.')
    return
  }
  // electron-builder joins each name with its @2x into one HiDPI image.
  for (const [name, firstLaunch] of [
    ['dmg-background', true],
    ['dmg-background-signed', false],
  ]) {
    for (const scale of [1, 2]) {
      const file = `${name}${scale === 1 ? '' : '@2x'}.png`
      const { width, height } = DMG_LAYOUT
      const png = await render(dmgBackground(scale, firstLaunch), width * scale, height * scale)
      writeFileSync(join(build, file), png)
    }
  }
}

app.commandLine.appendSwitch('force-device-scale-factor', '1')
app.dock?.hide()
app
  .whenReady()
  .then(main)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error)
      app.exit(1)
    },
  )
