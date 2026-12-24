// @ts-check
/* global document, getComputedStyle, innerWidth, window */
// Measures what of the title bars drags the window, the way Electron works it out: every box with a
// drag region of its own or from what it is in counts, in document order, and the later one wins.

/** Room a title bar always keeps to drag by, in the page's pixels; `--bar-room` in theme.css. */
export const DRAG_ROOM = 48

/** Window widths and zooms every bar is measured at. */
export const WIDTHS = [720, 1000, 1440]
export const ZOOMS = [1, 1.25, 1.5]

/**
 * What is wrong with the title bars on screen, empty when nothing is. Runs in the page.
 * @param {{ room: number }} options
 * @returns {{ problems: string[], bars: { name: string, room: number, width: number }[] }}
 */
export function measureTitleBars({ room }) {
  /** @typedef {{ left: number, top: number, right: number, bottom: number }} Box */
  /** @type {{ box: Box, drag: boolean }[]} */
  const regions = []
  /** @param {Element} el @param {string} [pseudo] */
  const regionOf = (el, pseudo) =>
    /** @type {any} */ (getComputedStyle(el, pseudo)).webkitAppRegion ?? 'none'
  for (const el of document.querySelectorAll('body, body *')) {
    if (!el.checkVisibility()) continue
    const box = el.getBoundingClientRect()
    const own = regionOf(el)
    // Only a box has a region: text in a line takes the one it is in.
    const boxed = getComputedStyle(el).display !== 'inline' || el.matches('svg, img, button, input')
    if (own !== 'none' && boxed && box.width > 0 && box.height > 0) {
      regions.push({ box, drag: own === 'drag' })
    }
    // The desk and the sheets mark a pseudo-element drawn first in them (features/shell/sheet.ts).
    const before = getComputedStyle(el, '::before')
    const drawn = regionOf(el, '::before')
    if (before.content === 'none' || drawn === 'none' || drawn === own) continue
    if (before.position !== 'absolute') continue
    const left = box.left + el.clientLeft + parseFloat(before.left)
    const top = box.top + el.clientTop + parseFloat(before.top)
    regions.push({
      box: {
        left,
        top,
        right: left + parseFloat(before.width),
        bottom: top + parseFloat(before.height),
      },
      drag: drawn === 'drag',
    })
  }
  /** @param {number} x @param {number} y */
  const drags = (x, y) => {
    for (let at = regions.length - 1; at >= 0; at--) {
      const { box, drag } = regions[at]
      if (x >= box.left && x < box.right && y >= box.top && y < box.bottom) return drag
    }
    return false
  }

  /** @param {Element} el */
  const nameOf = (el) =>
    `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}"`

  /** @type {string[]} */
  const problems = []
  const bars = []

  // Electron does not cut a region off where its scroller ends, so one in content that scrolls
  // takes the drag from the title bar it scrolled away under.
  for (const el of document.querySelectorAll('[data-kettu-region] *')) {
    if (regionOf(el) === 'none' || el.closest('.app-region-drag') || !el.checkVisibility()) continue
    if (el.parentElement && regionOf(el.parentElement) !== 'none') continue
    for (let up = el.parentElement; up; up = up.parentElement) {
      if (!/auto|scroll/.test(getComputedStyle(up).overflowY)) continue
      problems.push(`${nameOf(el)} (${el.className}) scrolls with a drag region of its own`)
      break
    }
  }
  const CONTROLS =
    'a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="radio"], .kp-stab'
  const rows = document.querySelectorAll(
    '[data-kettu-region="topbar"], .kp-head.app-region-drag, .ui-as-corner',
  )
  for (const row of rows) {
    const at = row.getBoundingClientRect()
    if (!row.checkVisibility() || at.width === 0 || at.top > 50) continue
    for (const control of row.querySelectorAll(CONTROLS)) {
      const box = control.getBoundingClientRect()
      if (!control.checkVisibility({ visibilityProperty: true }) || box.width === 0) continue
      for (const [fx, fy] of [
        [0.5, 0.5],
        [0.1, 0.5],
        [0.9, 0.5],
        [0.5, 0.1],
        [0.5, 0.9],
      ]) {
        const x = box.left + box.width * fx
        const y = box.top + box.height * fy
        // Only where a press would reach it: not where the row cut it off or something covers it.
        const hit = document.elementFromPoint(x, y)
        if (!hit || !control.contains(hit) || !drags(x, y)) continue
        problems.push(`${nameOf(control)} takes no clicks: it drags the window`)
        break
      }
    }
    if (row.matches('.ui-as-corner')) continue
    // The widest stretch that drags over the whole height of the bar's buttons.
    // A short window's artifact bar has two rows, and the first is the title row.
    const middle = at.top + Math.min(at.height, 44) / 2
    let widest = 0
    let run = 0
    for (let x = Math.ceil(at.left); x < at.right; x++) {
      run = [middle - 12, middle, middle + 12].every((y) => drags(x, y)) ? run + 1 : 0
      widest = Math.max(widest, run)
    }
    const name = row.closest('[data-kettu-region]:not([data-kettu-region="topbar"])')
    const bar = {
      name: name?.getAttribute('data-kettu-region') ?? row.className.toString().slice(0, 30),
      room: widest,
      width: Math.round(at.width),
    }
    bars.push(bar)
    // The agent's mark and other icons outside a button say something and do nothing.
    for (const icon of row.querySelectorAll('svg')) {
      if (icon.closest(`${CONTROLS}, [role="radiogroup"], [data-slot="toggle-group"]`)) continue
      const box = icon.getBoundingClientRect()
      if (box.width === 0 || !icon.checkVisibility({ visibilityProperty: true })) continue
      const x = box.left + box.width / 2
      const y = box.top + box.height / 2
      const hit = document.elementFromPoint(x, y)
      if (hit && icon.contains(hit) && !drags(x, y)) {
        problems.push(`${bar.name}: an icon that does nothing does not drag the window`)
      }
    }
  }
  // Bars side by side are one title row: the narrowest ones share the room that another keeps.
  const widest = Math.max(0, ...bars.map((bar) => bar.room))
  for (const bar of bars) {
    const least = widest >= room - 1 ? Math.min(room, 24) : room
    // A pixel for a stretch that starts between two.
    if (bar.room >= (bars.length > 1 ? least : room) - 1) continue
    problems.push(`${bar.name}: only ${bar.room} of ${bar.width} px in a row drag the window`)
  }
  return { problems, bars }
}

const TITLES = [
  'Fix it',
  'Work out why the window can hardly be dragged by its title bar while the title of its session is as long as this one and goes on well past the end of any window',
]

/**
 * Measures every title bar on screen at each width and zoom, with the sidebar shown and hidden and
 * a short and a long session title. A narrow window's sidebar is a drawer over all of it, whose
 * scrim takes every press, so there it is measured closed only.
 * @param {import('playwright-core').Page} page
 * @param {{ sessionId?: string }} [options] The session on screen, whose title is changed.
 * @returns {Promise<string[]>} What is wrong, empty when nothing is.
 */
export async function checkTitleBars(page, { sessionId } = {}) {
  /** @type {Map<string, string[]>} */
  const found = new Map()
  const before = page.viewportSize()
  let measured = 0
  /** @param {number} zoom */
  const setZoom = (zoom) =>
    page.evaluate(
      (to) => /** @type {any} */ (window).kettu.settings.update({ appearance: { zoom: to } }),
      zoom,
    )
  for (const title of sessionId ? TITLES : [null]) {
    if (title) {
      await page.evaluate(
        (params) => /** @type {any} */ (window).kettu.agents.request('sessions.rename', params),
        { sessionId, title },
      )
    }
    for (const zoom of ZOOMS) {
      await setZoom(zoom)
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 })
        await page.waitForFunction((want) => Math.abs(innerWidth - want) <= 1, width / zoom)
        for (const shown of width / zoom >= 760 ? [true, false] : [false]) {
          const toggle = page.locator('[data-sidebar-toggle]').first()
          if ((await toggle.getAttribute('aria-expanded')) !== String(shown)) await toggle.click()
          // The sidebar slides, and the bar folds what has no room once it stands still.
          await page.waitForTimeout(350)
          const { problems, bars } = await page.evaluate(measureTitleBars, { room: DRAG_ROOM })
          measured += bars.length
          const at = `${width} px, ${zoom * 100}%, sidebar ${shown ? 'shown' : 'hidden'}${title ? `, ${title.length} letters` : ''}`
          for (const problem of problems) found.set(problem, [...(found.get(problem) ?? []), at])
        }
      }
    }
  }
  await setZoom(1)
  if (before) await page.setViewportSize(before)
  if (measured === 0) return ['no title bar was found to measure']
  return [...found].map(([problem, at]) => `${problem} (${at.length} times, first at ${at[0]})`)
}
