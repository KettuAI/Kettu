// @ts-check
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/* global window, document, innerHeight, requestAnimationFrame, cancelAnimationFrame */
// Measures what a theme costs: runs the same work in Kettu with the built-in theme and with yours,
// compares the two and names the theme's slowest selectors.
//
//   node run.mjs <theme folder> [--app <executable>] [--rounds 3] [--sidebar classic|activity]
//     [--mode light|dark] [--json <file>] [--strict]
//
// This file is all of it: it needs Node.js 22 or later and an installed Kettu, and nothing from npm.
// Kettu opens with its own temporary HOME and data folder and a scripted agent, so no account and
// no model is used, and your own Kettu, its sessions and its themes are left alone.
// Leave the window in view and the computer otherwise idle while it runs.
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism, homedir, loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const USAGE =
  'Usage: node run.mjs <theme folder> [--app <executable>] [--rounds 3] [--sidebar classic|activity] [--mode light|dark] [--json <file>] [--strict]'
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    app: { type: 'string' },
    rounds: { type: 'string', default: '3' },
    sidebar: { type: 'string', default: 'classic' },
    mode: { type: 'string', default: 'light' },
    json: { type: 'string' },
    strict: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
})
const onWindows = process.platform === 'win32'
const folder = positionals[0] ? resolve(positionals[0]) : null
if (values.help || !folder) quit(USAGE, values.help ? 0 : 2)
if (!existsSync(join(folder, 'theme.json'))) quit(`${folder} has no theme.json.`, 2)
const app = values.app ?? installedApp()
if (!app || !existsSync(app)) quit('Kettu was not found. Pass its executable with --app.', 2)
const rounds = Math.max(1, Number.parseInt(values.rounds, 10) || 3)
const sidebar = values.sidebar === 'activity' ? 'activity' : 'classic'
const mode = values.mode === 'dark' ? 'dark' : 'light'
const THEME = 'bench-theme'
const BUILT_IN = 'kettu'
/** Turns of the long conversation. */
const TURNS = 24

/**
 * What is measured. `good` and `slow` bound how far above the built-in theme a value may be, in
 * its own unit: within `good` nobody notices, past `slow` people do. A layer the size of the
 * window takes 16 MB here, so the page may have one more, and four more are too many.
 */
const METRICS = [
  { key: 'idleNew', name: 'New session page, idle', unit: '% CPU', good: 4, slow: 12 },
  { key: 'idleChat', name: 'Conversation, idle', unit: '% CPU', good: 2, slow: 8 },
  { key: 'hover', name: 'Pointer over the sidebar', unit: 'ms/frame', good: 1, slow: 4 },
  { key: 'type', name: 'Typing in the composer', unit: 'ms/key', good: 1.5, slow: 5 },
  { key: 'open', name: 'Opening a session', unit: 'ms', good: 15, slow: 50 },
  { key: 'stream', name: 'Reply streaming in', unit: '% CPU', good: 6, slow: 20 },
  { key: 'scroll', name: 'Scrolling a conversation', unit: 'ms/frame', good: 1, slow: 4 },
  { key: 'dropped', name: 'Late frames while scrolling', unit: '%', good: 3, slow: 10 },
  { key: 'layers', name: 'Graphics memory of the page', unit: 'MB', good: 17, slow: 68 },
]

const root = mkdtempSync(join(tmpdir(), 'kettu-theme-bench-'))
/** @type {import('node:child_process').ChildProcess | null} */
let child = null
process.on('exit', cleanUp)
for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM']))
  process.on(signal, () => process.exit(130))

const info = JSON.parse(readFileSync(join(folder, 'theme.json'), 'utf8'))
console.log(
  `${info.name ?? 'Theme'} ${info.version ?? ''} against the built-in theme, ${rounds} rounds, ${sidebar} sidebar, ${mode}`,
)
if (busy())
  console.log('  The computer is busy with other work, so the numbers will be less certain.')
const kettu = await launch()
await seed(kettu)

/** @type {Record<string, Record<string, number[]>>} */
const samples = { [BUILT_IN]: {}, [THEME]: {} }
for (let round = 0; round < rounds; round += 1) {
  // The order turns every round, so warming up favours neither.
  for (const theme of round % 2 ? [THEME, BUILT_IN] : [BUILT_IN, THEME]) {
    process.stdout.write(
      `  round ${round + 1}/${rounds}: ${theme === THEME ? 'yours' : 'built-in'}\n`,
    )
    const measured = await measure(kettu, theme)
    for (const [key, value] of Object.entries(measured)) (samples[theme][key] ??= []).push(value)
  }
}
const selectors = await slowSelectors(kettu)
report()

// ---- Work

/** @param {Kettu} k @param {string} theme @returns {Promise<Record<string, number>>} */
async function measure(k, theme) {
  await useTheme(k, theme)
  /** @type {Record<string, number>} */
  const out = {}
  await openNew(k)
  await sleep(900)
  out.idleNew = await cpu(k, () => sleep(2500))
  out.layers = await layerMemory(k)
  await focusComposer(k)
  // An animation's own cost is in the idle figures; here it would count as the keys'.
  await setMotion(k, false)
  const passes = await k.metric('RecalcStyleCount')
  out.type = await perStep(k, 30, (i) => k.type('abcdefgh '[i % 9]), 40)
  out.passes = ((await k.metric('RecalcStyleCount')) - passes) / 30
  await clearComposer(k)
  await setMotion(k, true)
  const rows = await rowPoints(k)
  out.hover = await perStep(
    k,
    60,
    (i) => k.mouse('mouseMoved', rows[i % rows.length][0], rows[i % rows.length][1]),
    16,
  )
  out.open = await openSessions(k)
  await openLong(k)
  await k.mouse('mouseMoved', 900, 400)
  await sleep(1200)
  out.idleChat = await cpu(k, () => sleep(2000))
  const frames = await scroll(k)
  out.scroll = frames.work
  out.dropped = frames.late
  out.stream = await cpu(k, () => stream(k))
  return out
}

/** Theme on, page loaded anew, sidebar and fonts there. @param {Kettu} k @param {string} theme */
async function useTheme(k, theme) {
  await k.eval(
    (id, m, s) =>
      // @ts-expect-error the app's own bridge
      window.kettu.settings.update({ appearance: { colorTheme: id, theme: m, sidebarStyle: s } }),
    theme,
    mode,
    sidebar,
  )
  await k.send('Page.reload')
  await sleep(700)
  await until(
    async () => k.eval(() => !!document.querySelector('[data-session-id]')),
    'the sidebar',
  )
  await k.eval(() => document.fonts.ready.then(() => true))
  await sleep(900)
  if (theme !== THEME) return
  const failed = await k.eval(async () => {
    // @ts-expect-error the app's own bridge
    const state = await window.kettu.themes.get()
    return state.failed ? JSON.stringify(state.failed) : null
  })
  if (failed) quit(`Kettu does not load this theme: ${failed}`, 1)
}

/** @param {Kettu} k */
async function openNew(k) {
  await k.eval(() => {
    const button = /** @type {HTMLElement | null} */ (
      document.querySelector('[data-ab-item="newSession"]') ??
        document.querySelector('.ui-as-side__nav [data-kettu-slot="sidebar-item"]')
    )
    button?.click()
  })
  await until(
    () => k.eval(() => !!document.querySelector('[data-kettu-region="new"]')),
    'New session',
  )
}

/** @param {Kettu} k */
async function openLong(k) {
  await until(
    () =>
      k.eval(() => {
        const rows = [...document.querySelectorAll('[data-session-id]')]
        const row = rows.find((r) => r.textContent?.includes('Long conversation'))
        if (row?.getAttribute('aria-current') !== 'page') {
          ;/** @type {HTMLElement | undefined} */ (row)?.click()
          return false
        }
        const thread = document.querySelector('[data-kettu-region="thread"]')
        return /Section \d/.test(thread?.textContent ?? '')
      }),
    'the long conversation',
  )
}

/** The middle of every session row in view. @param {Kettu} k @returns {Promise<number[][]>} */
function rowPoints(k) {
  return k.eval(() =>
    [...document.querySelectorAll('[data-session-id]')]
      .map((row) => row.getBoundingClientRect())
      .filter((r) => r.top > 60 && r.bottom < innerHeight - 120)
      .map((r) => [r.x + r.width / 2, r.y + r.height / 2]),
  )
}

/** Opens six sessions in turn: from the press to the frame that shows each. @param {Kettu} k */
async function openSessions(k) {
  const took = await k.eval(async () => {
    const wait = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))
    const frame = () => new Promise((r) => requestAnimationFrame(r))
    const ids = [...document.querySelectorAll('[data-session-id]')]
      .map((row) => row.getAttribute('data-session-id'))
      .slice(0, 7)
    const times = []
    for (const id of ids) {
      const row = /** @type {HTMLElement | null} */ (
        document.querySelector(`[data-session-id="${id}"]`)
      )
      const start = performance.now()
      row?.click()
      await frame()
      await frame()
      times.push(performance.now() - start)
      await wait(160)
    }
    return times.slice(1)
  })
  return median(took)
}

/** Wheels through the conversation. @param {Kettu} k */
async function scroll(k) {
  await k.eval(() => {
    const w = /** @type {any} */ (window)
    w.__frames = []
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      w.__frames.push(now - last)
      last = now
      w.__raf = requestAnimationFrame(tick)
    }
    w.__raf = requestAnimationFrame(tick)
  })
  const place = () =>
    k.eval(() =>
      [...document.querySelectorAll('[data-kettu-region="thread"] *')].reduce(
        (sum, element) => sum + element.scrollTop,
        0,
      ),
    )
  const start = await place()
  let moved = false
  const work = await perStep(
    k,
    70,
    async (i) => {
      await k.mouse('mouseWheel', 900, 400, {
        deltaX: 0,
        deltaY: Math.floor(i / 28) % 2 ? 220 : -220,
      })
      if (i === 20) moved = (await place()) !== start
    },
    16,
  )
  if (!moved) quit('The conversation did not scroll. Does the theme cover it?', 1)
  const frames = /** @type {number[]} */ (
    await k.eval(() => {
      const w = /** @type {any} */ (window)
      cancelAnimationFrame(w.__raf)
      return w.__frames.slice(5)
    })
  )
  // Late is half as long again as this display's own frame.
  const usual = median(frames)
  return { work, late: (100 * frames.filter((f) => f > usual * 1.5).length) / frames.length }
}

/** A reply streaming into the open conversation, about two and a half seconds. @param {Kettu} k */
async function stream(k) {
  const id = await k.eval(() =>
    document
      .querySelector('[data-session-id][aria-current="page"]')
      ?.getAttribute('data-session-id'),
  )
  await k.host('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: 'bench:stream' }],
  })
  await sleep(2600)
}

/** @param {Kettu} k */
async function clearComposer(k) {
  await k.eval(() => {
    document.execCommand('selectAll')
    document.execCommand('delete')
  })
}

/**
 * Main-thread time one step costs in script, style, layout and paint.
 * @param {Kettu} k @param {number} count @param {(i: number) => Promise<unknown>} step @param {number} gap
 */
async function perStep(k, count, step, gap) {
  const before = await k.metric('TaskDuration')
  for (let i = 0; i < count; i += 1) {
    const started = performance.now()
    await step(i)
    await sleep(Math.max(0, gap - (performance.now() - started)))
  }
  await sleep(120)
  return (1000 * ((await k.metric('TaskDuration')) - before)) / count
}

/** Holds the page's running animations, or lets them go on. @param {Kettu} k @param {boolean} on */
async function setMotion(k, on) {
  await k.eval((play) => {
    const w = /** @type {any} */ (window)
    w.__held ??= document.getAnimations().filter((animation) => animation.playState === 'running')
    for (const animation of w.__held) {
      if (play) animation.play()
      else animation.pause()
    }
    if (play) delete w.__held
  }, on)
}

/** @param {Kettu} k */
async function focusComposer(k) {
  await k.eval(() =>
    /** @type {HTMLElement | null} */ (
      document.querySelector('[data-kettu-region="composer"] .cm-content')
    )?.focus(),
  )
}

/** Processor time of the page and graphics processes, in percent of one core. @param {Kettu} k @param {() => Promise<unknown>} work */
async function cpu(k, work) {
  const start = performance.now()
  const before = await k.processTime()
  await work()
  return (100_000 * ((await k.processTime()) - before)) / (performance.now() - start)
}

/** What the page's drawn layers take; their sizes are in the display's own pixels. @param {Kettu} k */
async function layerMemory(k) {
  const layers = await k.layers()
  const drawn = layers.filter((layer) => layer.drawsContent && !layer.invisible)
  return drawn.reduce((sum, layer) => sum + layer.width * layer.height * 4, 0) / 1_048_576
}

/** Where the time goes: the theme's selectors that took the longest to match, and its endless animations. @param {Kettu} k */
async function slowSelectors(k) {
  await useTheme(k, THEME)
  await openNew(k)
  await sleep(600)
  const endless = await endlessAnimations(k)
  const events = await k.trace('disabled-by-default-blink.debug', async () => {
    const rows = await rowPoints(k)
    await focusComposer(k)
    await perStep(k, 12, (i) => k.type('abcdefgh '[i % 9]), 30)
    await clearComposer(k)
    await perStep(
      k,
      24,
      (i) => k.mouse('mouseMoved', rows[i % rows.length][0], rows[i % rows.length][1]),
      16,
    )
    await openSessions(k)
  })
  const own = await ownStyle(k)
  const mine = new Set(own.selectors)
  /** @type {Map<string, { ms: number, tries: number, matches: number }>} */
  const bySelector = new Map()
  let all = 0
  for (const event of events) {
    for (const t of event.args?.selector_stats?.selector_timings ?? []) {
      const ms = t['elapsed (us)'] / 1000
      all += ms
      if (!mine.has(t.selector)) continue
      const seen = bySelector.get(t.selector) ?? { ms: 0, tries: 0, matches: 0 }
      seen.ms += ms
      seen.tries += t.match_attempts
      seen.matches += t.match_count
      bySelector.set(t.selector, seen)
    }
  }
  const list = [...bySelector].map(([selector, stats]) => ({ selector, ...stats }))
  list.sort((a, b) => b.ms - a.ms)
  return { all, own: list.reduce((sum, s) => sum + s.ms, 0), slowest: list.slice(0, 8), endless }
}

/** The selectors and the names of the animations in the theme's own style. @param {Kettu} k @returns {Promise<{ selectors: string[], animations: string[] }>} */
function ownStyle(k) {
  return k.eval(() => {
    /** @type {string[]} */
    const selectors = []
    /** @type {string[]} */
    const animations = []
    /** @param {CSSRuleList} rules */
    const walk = (rules) => {
      for (const rule of rules) {
        const { selectorText, style, cssRules } = /** @type {any} */ (rule)
        if (selectorText) selectors.push(selectorText)
        if (style?.animationName) animations.push(...style.animationName.split(/,\s*/))
        if (cssRules) walk(cssRules)
      }
    }
    for (const name of ['custom', 'components']) {
      const element = document.querySelector(`style[data-kettu-theme-style="${name}"]`)
      const sheet = /** @type {HTMLStyleElement | null} */ (element)?.sheet
      if (sheet) walk(sheet.cssRules)
    }
    return { selectors, animations }
  })
}

/** The theme's animations on this page that never end, which keep it drawing. @param {Kettu} k @returns {Promise<string[]>} */
async function endlessAnimations(k) {
  const { animations } = await ownStyle(k)
  return k.eval((names) => {
    const running = document.getAnimations().filter((animation) => {
      const name = /** @type {any} */ (animation).animationName
      const timing = animation.effect?.getComputedTiming()
      return (
        animation.playState === 'running' && timing?.endTime === Infinity && names.includes(name)
      )
    })
    return [...new Set(running.map((animation) => /** @type {any} */ (animation).animationName))]
  }, animations)
}

// ---- Report

function report() {
  const rows = METRICS.map((metric) => {
    const builtIn = median(samples[BUILT_IN][metric.key])
    const yours = median(samples[THEME][metric.key])
    const over = yours - builtIn
    const bound = over <= metric.good ? 'good' : over <= metric.slow ? 'fair' : 'slow'
    // Rounds that overlap show no certain difference, as on a computer busy with other work.
    const overlap =
      rounds > 1 &&
      Math.min(...samples[THEME][metric.key]) <= Math.max(...samples[BUILT_IN][metric.key])
    const verdict = bound !== 'good' && overlap ? 'unsure' : bound
    return { ...metric, builtIn, yours, over, verdict }
  })
  const round = (/** @type {number} */ n) => (Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1))
  const cells = rows.map((r) => [
    r.name,
    `${round(r.builtIn)}`,
    `${round(r.yours)}`,
    r.unit,
    `${r.over >= 0 ? '+' : ''}${round(r.over)}`,
    r.verdict,
  ])
  const table = [['', 'Built-in', 'Yours', '', 'Over', ''], ...cells]
  const widths = table[0].map((_, i) => Math.max(...table.map((line) => line[i].length)))
  console.log()
  for (const line of table)
    console.log(
      line
        .map((c, i) =>
          i === 1 || i === 2 || i === 4 ? c.padStart(widths[i]) : c.padEnd(widths[i]),
        )
        .join('  ')
        .trimEnd(),
    )
  const share = selectors.all ? Math.round((100 * selectors.own) / selectors.all) : 0
  console.log(
    `\nMatching the theme's selectors: ${round(selectors.own)} ms, ${share}% of all matching. The slowest:`,
  )
  for (const s of selectors.slowest)
    console.log(
      `  ${s.ms.toFixed(2).padStart(7)} ms  ${String(s.tries).padStart(6)} tries  ${String(s.matches).padStart(5)} matches  ${s.selector.replace(/\s+/g, ' ').slice(0, 150)}`,
    )
  const passes = [BUILT_IN, THEME].map((theme) => median(samples[theme]['passes']))
  if (passes[1] - passes[0] > 1.5)
    console.log(
      `\nA key takes ${round(passes[1])} style passes, ${round(passes[0])} with the built-in theme. A size in container units (cqw, cqi) in the composer does that.`,
    )
  if (selectors.endless.length)
    console.log(
      `\nAnimations that never end: ${selectors.endless.join(', ')}. They cost as long as the page is open.`,
    )
  const slow = rows.filter((r) => r.verdict === 'slow')
  const fair = rows.filter((r) => r.verdict === 'fair')
  const unsure = rows.filter((r) => r.verdict === 'unsure')
  if (unsure.length)
    console.log(
      `\nThe rounds differ too much to tell: ${unsure.map((r) => r.name).join(', ')}. Run it again with less open, or with more rounds.`,
    )
  console.log(
    slow.length
      ? `\nSlow: ${slow.map((r) => r.name).join(', ')}.`
      : fair.length
        ? `\nNo problem people would notice. Worth a look: ${fair.map((r) => r.name).join(', ')}.`
        : '\nAs fast as the built-in theme.',
  )
  if (values.json) {
    const file = resolve(values.json)
    writeFileSync(
      file,
      `${JSON.stringify({ theme: { name: info.name, version: info.version }, kettu: kettu.version, platform: process.platform, rounds, sidebar, mode, metrics: rows, samples, selectors }, null, 2)}\n`,
    )
    console.log(`Saved ${file}`)
  }
  process.exit(values.strict && slow.length ? 1 : 0)
}

/** @param {number[]} list */
function median(list) {
  const sorted = [...list].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

// ---- Kettu, over its debugging port

/** @typedef {Awaited<ReturnType<typeof launch>>} Kettu */

async function launch() {
  const home = join(root, 'home')
  const data = join(root, 'data')
  const bin = join(root, 'bin')
  for (const dir of [home, bin, join(data, 'themes')]) mkdirSync(dir, { recursive: true })
  cpSync(/** @type {string} */ (folder), join(data, 'themes', THEME), {
    recursive: true,
    filter: (source) => !/[\\/](?:\.git|node_modules)(?:[\\/]|$)/.test(source),
  })
  writeAgent(bin)
  writeFileSync(
    join(data, 'settings.json'),
    JSON.stringify({
      version: 1,
      general: { language: 'en' },
      // Kettu pauses a theme's motion while another app is in front; here it always runs.
      appearance: { sidebarStyle: sidebar, theme: mode, backgroundMotion: true },
      onboarding: { done: true },
      agents: { goose: { enabled: true } },
      updates: { automatic: 'off' },
    }),
  )
  child = spawn(
    /** @type {string} */ (app),
    [
      `--user-data-dir=${data}`,
      '--use-mock-keychain',
      '--remote-debugging-port=0',
      '--disable-features=CalculateNativeWinOcclusion',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
    {
      env: {
        ...process.env,
        // No other agent is found this way, which Kettu would look up and check for updates.
        PATH: onWindows
          ? `${bin};${process.env['PATH'] ?? ''}`
          : `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
        // Electron finds no appData folder on Windows with another USERPROFILE.
        ...(onWindows ? {} : { HOME: home, USERPROFILE: home }),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: !onWindows,
    },
  )
  child.on('exit', () => quit('Kettu exited before the run was over.', 1))
  child.stderr?.resume()
  const portFile = join(data, 'DevToolsActivePort')
  await until(async () => existsSync(portFile), 'its debugging port')
  await sleep(200)
  const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/)
  const browser = await connect(`ws://127.0.0.1:${port}${path}`)
  const target = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
    return list.find((/** @type {any} */ t) => t.type === 'page' && /index\.html/.test(t.url))
  }, 'its window')
  const page = await connect(target.webSocketDebuggerUrl)
  await page.send('Page.enable')
  await page.send('Performance.enable', { timeDomain: 'threadTicks' })
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1300,
    height: 816,
    deviceScaleFactor: 2,
    mobile: false,
  })
  /** @type {any[]} */
  let layers = []
  page.on('LayerTree.layerTreeDidChange', (params) => {
    if (params.layers) layers = params.layers
  })
  /** @param {(...args: any[]) => unknown} fn @param {unknown[]} args @returns {Promise<any>} */
  const evaluate = async (fn, ...args) => {
    const result = await page.send('Runtime.evaluate', {
      expression: `(${fn})(...${JSON.stringify(args)})`,
      awaitPromise: true,
      returnByValue: true,
      generatePreview: true,
    })
    if (result.exceptionDetails) {
      const { exception, text } = result.exceptionDetails
      const fields = (exception?.preview?.properties ?? []).map(
        (/** @type {any} */ p) => `${p.name}: ${p.value}`,
      )
      throw new Error(fields.join(', ') || exception?.description || text)
    }
    return result.result.value
  }
  const version = (await browser.send('Browser.getVersion')).userAgent.match(/Kettu\/([\w.-]+)/i)
  return {
    version: version?.[1] ?? null,
    send: page.send,
    eval: evaluate,
    /** @param {string} method @param {unknown} params @returns {Promise<any>} */
    host: (method, params) =>
      evaluate(
        // @ts-expect-error the app's own bridge
        (m, p) => window.kettu.agents.request(m, p),
        method,
        params,
      ),
    /** @param {string} type @param {number} x @param {number} y */
    mouse: (type, x, y, more = {}) =>
      page.send('Input.dispatchMouseEvent', { type, x, y, button: 'none', ...more }),
    /** @param {string} text */
    type: (text) => page.send('Input.insertText', { text }),
    /** One of the page's running totals; times are main-thread seconds. @param {string} name @returns {Promise<number>} */
    metric: async (name) => {
      const { metrics } = await page.send('Performance.getMetrics')
      return metrics.find((/** @type {any} */ m) => m.name === name).value
    },
    /** Processor seconds so far of the page and graphics processes. */
    processTime: async () => {
      const { processInfo } = await browser.send('SystemInfo.getProcessInfo')
      return processInfo
        .filter((/** @type {any} */ p) => p.type === 'renderer' || p.type === 'GPU')
        .reduce((/** @type {number} */ sum, /** @type {any} */ p) => sum + p.cpuTime, 0)
    },
    layers: async () => {
      layers = []
      await page.send('LayerTree.enable')
      // They come with a page's next frame, which a page at rest does not draw by itself.
      await until(async () => {
        await evaluate(() => {
          const { style } = document.documentElement
          style.outline = style.outline ? '' : '0 solid transparent'
        })
        return layers.length > 0
      }, 'its layers')
      await page.send('LayerTree.disable')
      await evaluate(() => {
        document.documentElement.style.outline = ''
      })
      return layers
    },
    /** @param {string} categories @param {() => Promise<unknown>} work */
    trace: async (categories, work) => {
      /** @type {any[]} */
      const events = []
      const stop = browser.on('Tracing.dataCollected', (params) => events.push(...params.value))
      await browser.send('Tracing.start', {
        transferMode: 'ReportEvents',
        traceConfig: { includedCategories: categories.split(',') },
      })
      await work()
      const done = new Promise((resolveDone) => browser.on('Tracing.tracingComplete', resolveDone))
      await browser.send('Tracing.end')
      await done
      stop()
      return events
    },
  }
}

/** @param {string} url */
async function connect(url) {
  const socket = new WebSocket(url)
  await new Promise((resolveOpen, reject) => {
    socket.onopen = resolveOpen
    socket.onerror = () => reject(new Error('Kettu refused the debugging connection'))
  })
  let last = 0
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  const waiting = new Map()
  /** @type {Set<{ method: string, listener: (params: any) => void }>} */
  const listeners = new Set()
  socket.onmessage = (message) => {
    const data = JSON.parse(String(message.data))
    if (!data.id) {
      for (const l of listeners) if (l.method === data.method) l.listener(data.params)
      return
    }
    const call = waiting.get(data.id)
    waiting.delete(data.id)
    if (data.error) call?.reject(new Error(data.error.message))
    else call?.resolve(data.result)
  }
  return {
    /** @param {string} method @param {object} [params] @returns {Promise<any>} */
    send: (method, params = {}) =>
      new Promise((resolveCall, reject) => {
        last += 1
        waiting.set(last, { resolve: resolveCall, reject })
        socket.send(JSON.stringify({ id: last, method, params }))
      }),
    /** @param {string} method @param {(params: any) => void} listener */
    on: (method, listener) => {
      const entry = { method, listener }
      listeners.add(entry)
      return () => listeners.delete(entry)
    },
  }
}

// ---- Sessions to measure with

/** A full sidebar and one long conversation, all by the scripted agent. @param {Kettu} k */
async function seed(k) {
  const agentId = 'goose'
  await until(async () => {
    const agents = await k.host('agents.list', {}).catch(() => [])
    return agents.some((/** @type {any} */ a) => a.id === agentId && a.state === 'available')
  }, 'the scripted agent')
  /** @type {string[]} */
  const paths = []
  for (let i = 1; i <= 4; i += 1) {
    const path = join(root, 'projects', `project-${i}`)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'README.md'), `# Project ${i}\n`)
    spawnSync('git', ['init', '-q', path])
    paths.push((await k.host('projects.add', { path })).path)
  }
  const say = (/** @type {string} */ text) => [{ type: 'text', text }]
  process.stdout.write('  making sessions\n')
  const numbers = Array.from({ length: 36 }, (_, i) => i + 1)
  await Promise.all(
    [0, 1, 2, 3].map(async (lane) => {
      for (const n of numbers.filter((n) => n % 4 === lane))
        await k.host('sessions.create', {
          agentId,
          projectPath: paths[lane],
          title: `Session ${n} of the benchmark`,
          prompt: say('bench:short'),
        })
    }),
  )
  const long = await k.host('sessions.create', {
    agentId,
    projectPath: paths[0],
    title: 'Long conversation',
  })
  for (let i = 0; i < TURNS; i += 1) {
    // Refused while the turn before still ends.
    await until(
      async () => {
        await k.host('sessions.prompt', { sessionId: long.id, content: say(`bench:section ${i}`) })
        return true
      },
      'a turn of the scripted agent',
      40,
    )
  }
  await sleep(1500)
}

/** The agent: an ACP server in the place of one Kettu knows, in this run's PATH only. @param {string} bin */
function writeAgent(bin) {
  const script = join(bin, 'agent.mjs')
  writeFileSync(
    script,
    `import { createInterface } from 'node:readline'
if (process.argv.includes('--version')) { console.log('1.9.0'); process.exit(0) }
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const section = (i) => \`## Section \${i}\\n\\nIt reads \\\`config-\${i}.json\\\` and **checks** every entry before the next step.\\n\\n- the first point, about what goes in\\n- the second point, with [a link](https://example.com/\${i})\\n\\n\\\`\\\`\\\`ts\\nexport function load\${i}(path: string): Config {\\n  const raw = readFileSync(path, 'utf8')\\n  return JSON.parse(raw) as Config\\n}\\n\\\`\\\`\\\`\\n\\n| Case | Result |\\n| --- | --- |\\n| empty | refused |\\n| valid | kept |\\n\\n\`
let count = 0
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, agentInfo: { name: 'goose', version: '1.9.0' }, authMethods: [] } })
  if (method === 'session/new') return send({ id, result: { sessionId: 'bench-' + ++count } })
  if (method === 'session/prompt') {
    const say = (text) => send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
    const asked = params.prompt.map((p) => p.text ?? '').join('')
    if (asked.includes('bench:stream')) {
      const text = [1, 2, 3].map(section).join('')
      for (let at = 0; at < text.length; at += 10) { say(text.slice(at, at + 10)); await sleep(20) }
    } else say(asked.includes('bench:section') ? section(asked.replace(/\\D/g, '')) : 'Done.')
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } })
})
`,
  )
  if (onWindows) {
    writeFileSync(join(bin, 'goose.cmd'), `@"${process.execPath}" "${script}" %*\r\n`)
    return
  }
  const command = join(bin, 'goose')
  writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(command, 0o755)
}

// ---- Small things

/** Whether other programs already use much of the processor; Windows does not say. */
function busy() {
  return loadavg()[0] > availableParallelism() * 0.7
}

function installedApp() {
  const places = onWindows
    ? [join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Kettu', 'Kettu.exe')]
    : process.platform === 'darwin'
      ? ['/Applications', join(homedir(), 'Applications')].map((dir) =>
          join(dir, 'Kettu.app', 'Contents', 'MacOS', 'Kettu'),
        )
      : ['/opt/Kettu/kettu', '/usr/bin/kettu']
  return places.find((place) => existsSync(place)) ?? null
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/** @template T @param {() => Promise<T>} check @param {string} what @returns {Promise<NonNullable<T>>} */
async function until(check, what, every = 150) {
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    const value = await check().catch(() => null)
    if (value) return value
    await sleep(every)
  }
  return quit(`Kettu did not show ${what} in 45 seconds.`, 1)
}

/** @param {string} message @param {number} code @returns {never} */
function quit(message, code) {
  ;(code ? console.error : console.log)(message)
  process.exit(code)
}

function cleanUp() {
  if (child?.pid) {
    child.removeAllListeners('exit')
    if (onWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
    else {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
  // A helper that was still ending may write once more after the first time.
  for (let i = 0; i < 2; i += 1) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
