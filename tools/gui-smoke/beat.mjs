// @ts-check
/* global window, document */
// Counts how often the window is drawn while a scripted session runs and nothing new comes in. All
// that moves or counts then keeps to one beat (src/renderer/src/lib/beat.ts), so a loop or a clock
// that goes by itself shows up here as extra frames, wherever it was added. It also starts many
// animations at once, as the words of a long paragraph do, and times how long the window freezes.
import { mkdirSync } from 'node:fs'

/**
 * One beat is 60 ms, which makes 16.7 frames a second. The browser's own text caret adds up to 2
 * where the system's blinking is not known to be the usual, 18.7 in all; good runs measured 18.4 to
 * 18.7. One frame more or less in a count of 4 seconds moves the reading by 0.25, so 19 was too
 * close. An animation that runs away measured 59.
 */
const MOST_FRAMES = 20
/** Fewer than this and the window was not drawing, so the count would prove nothing. */
const LEAST_FRAMES = 4
const COUNT_MS = 4_000

/**
 * Animations started at once beside each other. Asking the browser for the animations of each one
 * froze the window for 5 s on a fast Mac, and for 47 s with twice as many; it takes 0.1 s without.
 */
const MANY = 1_000
const LONGEST_FREEZE_MS = 1_500

/**
 * Frames a second the app draws over the next seconds.
 * @param {import('playwright-core').CDPSession} browser
 */
async function countFrames(browser) {
  let frames = 0
  /** @param {{ value: any[] }} part */
  const collect = ({ value }) => {
    frames += value.filter((e) => e.name === 'Display::DrawAndSwap' && e.ph !== 'E').length
  }
  browser.on('Tracing.dataCollected', collect)
  const started = performance.now()
  await browser.send('Tracing.start', {
    transferMode: 'ReportEvents',
    traceConfig: { includedCategories: ['viz'], excludedCategories: ['*'] },
  })
  await new Promise((done) => setTimeout(done, COUNT_MS))
  const complete = new Promise((done) => browser.once('Tracing.tracingComplete', done))
  await browser.send('Tracing.end')
  const seconds = (performance.now() - started) / 1000
  await complete
  browser.off('Tracing.dataCollected', collect)
  return frames / seconds
}

/**
 * The longest the page stood still, in ms, as many animations started in one frame.
 * @param {import('playwright-core').Page} page
 */
function freezeOfMany(page) {
  return page.evaluate(async (many) => {
    const style = document.createElement('style')
    style.textContent = `@keyframes many { from { opacity: 0 } }
      .many i { animation: many 200ms both } .many :nth-child(9n) { animation-iteration-count: infinite }`
    const box = document.createElement('div')
    box.className = 'many'
    box.style.cssText = 'position: fixed; inset: auto 0 0 auto; height: 9px; overflow: hidden'
    box.innerHTML = '<i>word </i>'.repeat(many)
    let started = 0
    box.addEventListener('animationstart', () => (started += 1))
    /** @returns {Promise<number>} */
    const frame = () =>
      new Promise((done) => window.requestAnimationFrame(() => done(performance.now())))
    let last = await frame()
    const from = last
    document.body.append(style, box)
    let longest = 0
    let after = 0
    while (after < 5 && last - from < 30_000) {
      const now = await frame()
      longest = Math.max(longest, now - last)
      last = now
      if (started >= many) after += 1
    }
    style.remove()
    box.remove()
    return longest
  }, MANY)
}

/**
 * Starts the scripted session, opens it with the text caret in the composer and counts the frames.
 * @param {import('playwright-core').Browser} app
 * @param {import('playwright-core').Page} page
 * @param {string} folder an empty folder to use as the project
 */
export async function checkBeat(app, page, folder) {
  mkdirSync(folder, { recursive: true })
  /** @param {string} method @param {unknown} params @returns {Promise<any>} */
  const host = (method, params) =>
    page.evaluate(
      ([m, p]) =>
        /** @type {any} */ (window).kettu.agents.request(m, p).catch((/** @type {any} */ error) => {
          throw new Error(`${m}: ${error?.message ?? error}`)
        }),
      /** @type {const} */ ([method, params]),
    )
  const agents = await host('agents.list', {})
  // Only a build that runs from the repository has the scripted agent.
  if (!agents.some((/** @type {any} */ agent) => agent.id === 'fake-agent')) return
  await host('projects.add', { path: folder })
  const session = await host('sessions.create', {
    agentId: 'fake-agent',
    projectPath: folder,
    prompt: [{ type: 'text', text: '/quiet-turn' }],
  })
  const own = await page.context().newCDPSession(page)
  const browser = await app.newBrowserCDPSession()
  try {
    // Loops rest and the caret is gone without the focus, which a test display may not give.
    await own.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await page.locator(`[data-session-id="${session.id}"]`).first().click()
    await page.locator('.ui-tcc[data-status="running"]').first().waitFor()
    await page.locator('[data-kettu-region="composer"] .cm-content').first().click()
    await page.mouse.move(0, 0)
    // A loop of a theme's own must keep to the beat too, without having been told.
    await page.evaluate(() => {
      const style = document.createElement('style')
      style.id = 'beat-loop'
      style.textContent = `@keyframes beat-loop { to { rotate: 1turn } }
        body::after { content: ''; position: fixed; inset: auto 0 0 auto; width: 9px; height: 9px;
          background: currentColor; animation: beat-loop 1s linear infinite }`
      document.head.append(style)
    })
    await page.waitForTimeout(2_000)
    const frames = await countFrames(browser)
    console.log(`     ${frames.toFixed(1)} frames a second while a session runs`)
    if (frames > MOST_FRAMES || frames < LEAST_FRAMES) {
      throw new Error(
        `the window is drawn ${frames.toFixed(1)} times a second while a session runs, not ${LEAST_FRAMES} to ${MOST_FRAMES}: ${frames > MOST_FRAMES ? 'something moves or counts off the beat (src/renderer/src/lib/beat.ts)' : 'its marks stand still'}`,
      )
    }
    const freeze = await freezeOfMany(page)
    console.log(`     ${Math.round(freeze)} ms still as ${MANY} animations start at once`)
    if (freeze > LONGEST_FREEZE_MS) {
      throw new Error(
        `the window froze for ${Math.round(freeze)} ms as ${MANY} animations started at once: something does work for each of them that grows with their number (src/renderer/src/lib/loop-beat.ts)`,
      )
    }
  } finally {
    await page.evaluate(() => document.getElementById('beat-loop')?.remove())
    await host('sessions.cancel', { sessionId: session.id })
    await own.detach()
    await browser.detach()
  }
}
