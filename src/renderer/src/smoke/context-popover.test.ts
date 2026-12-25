// The context popover in a real Chromium, whose layout alone says whether it moves while its
// breakdown is read again (#10819). Runs in the Chrome of the computer, and is skipped without one.
// KETTU_CONTEXT_POPOVER_SHOTS names a folder that takes a picture of it in each theme.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright-core'
import { build, preview, type PreviewServer } from 'vite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ContextBreakdown, ContextEstimates, ContextReport } from '@shared/context'
import {
  CHROME,
  SMOKE_CLEANUP_TIMEOUT_MS,
  closeSmokeBrowser,
  launchSmokeBrowser,
  type SmokeBrowserHandle,
} from './browser'
import type { ContextButtonState, ContextPopoverPage } from './context-popover/page'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const SHOTS = process.env.KETTU_CONTEXT_POPOVER_SHOTS

declare const window: { contextPopover: ContextPopoverPage }

const DEFINITIONS: ContextEstimates = {
  skills: Array.from({ length: 5 }, (_, i) => ({
    name: `made-up-skill-${i + 1}`,
    tokens: 120 + i,
  })),
  mcpServers: [{ name: 'made-up-server', tokens: 900 }],
}
const breakdown = (used: number, over: Partial<ContextBreakdown> = {}): ContextBreakdown => ({
  model: 'fake',
  used,
  size: 256_000,
  categories: [
    { name: 'Messages', tokens: used - 4_000, share: null },
    { name: 'Skills', tokens: 4_000, share: null },
    { name: 'Free space', tokens: 256_000 - used, share: null },
  ],
  lists: [
    { name: 'Skills', items: [{ name: 'made-up-skill', detail: null, tokens: '4k' }] },
    { name: 'Agents', items: [{ name: 'made-up-agent', detail: null, tokens: '1k' }] },
  ],
  observedAt: Date.now(),
  ...over,
})
const report = (over: Partial<ContextReport>): ContextReport => ({
  key: '63000/256000',
  breakdown: null,
  loading: false,
  error: null,
  ...over,
})
/** An agent whose connection reads the context and that can size what it loads. */
const ESTIMATING: ContextButtonState = {
  agentId: 'antigravity',
  agentName: 'Fake agent',
  idle: true,
  direct: true,
  live: false,
  estimates: true,
  usage: { used: 63_000, size: 256_000 },
  context: report({}),
}
/** An agent asked on demand, whose own count need not be the one its usage events give. */
const ON_DEMAND: ContextButtonState = {
  ...ESTIMATING,
  agentId: 'codex',
  direct: false,
  estimates: false,
  context: undefined,
}

describe.skipIf(!CHROME)('the context popover in Chromium', () => {
  let dir: string
  let server: PreviewServer | undefined
  let launched: SmokeBrowserHandle | undefined
  let browser: Browser
  let page: Page
  const errors: Error[] = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'kettu-context-popover-'))
    const root = join(ROOT, 'src/renderer/src/smoke/context-popover')
    await build({
      configFile: join(ROOT, 'vite.web.config.mts'),
      root,
      publicDir: false,
      logLevel: 'error',
      build: { outDir: dir, emptyOutDir: true, minify: false },
    })
    server = await preview({
      configFile: false,
      root,
      logLevel: 'error',
      build: { outDir: dir },
      preview: { host: '127.0.0.1', port: 0 },
    })
    launched = await launchSmokeBrowser(CHROME!)
    browser = launched.browser
  }, 240_000)

  afterAll(async () => {
    await closeSmokeBrowser({
      browser: launched?.browser,
      browserServer: launched?.browserServer,
      server,
      dir,
    })
  }, SMOKE_CLEANUP_TIMEOUT_MS)

  afterEach(async () => {
    await page?.close()
    expect(errors.splice(0)).toEqual([])
  })

  const show = (state: ContextButtonState) =>
    page.evaluate((next) => window.contextPopover.show(next), state)
  const popup = () => page.locator('[data-slot="popover-content"]')
  const asked = (method: string) =>
    page.evaluate((name) => window.contextPopover.requests(name), method)

  async function open(
    state: ContextButtonState,
    answers: (ContextBreakdown | null)[] = [null],
    height = 800,
  ): Promise<void> {
    page = await browser.newPage({ viewport: { width: 700, height }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(8_000)
    page.on('pageerror', (error) => errors.push(error))
    await page.goto(server!.resolvedUrls!.local[0]!)
    await page.evaluate(([given, sizes]) => window.contextPopover.host(given, sizes), [
      answers,
      DEFINITIONS,
    ] as const)
    await show(state)
    await page.locator('[data-slot="popover-trigger"]').click()
    await popup().waitFor()
  }
  const openDetails = () => page.getByRole('button', { name: 'Details' }).click()
  /** The popover once nothing in it moves. */
  const settled = async () => {
    let last = -1
    await expect
      .poll(async () => {
        const height = (await popup().boundingBox())!.height
        const still = height === last
        last = height
        return still
      })
      .toBe(true)
    await page.waitForTimeout(350)
  }
  /** Goes through `states` as the host pushes them, and gives what the frames between showed. */
  async function frames(states: ContextButtonState[]) {
    await settled()
    await page.evaluate(() => window.contextPopover.record())
    for (const state of states) {
      await show(state)
      await page.waitForTimeout(120)
    }
    await page.waitForTimeout(350)
    const seen = await page.evaluate(() => window.contextPopover.recorded())
    expect(seen.length).toBeGreaterThan(5)
    return {
      heights: [...new Set(seen.map((frame) => Math.round(frame.height)))],
      bottoms: [...new Set(seen.map((frame) => Math.round(frame.bottom)))],
      skeletons: Math.max(...seen.map((frame) => frame.skeletons)),
    }
  }
  const shoot = async (name: string) => {
    if (!SHOTS) return
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((next) => window.contextPopover.setTheme(next), theme)
      await page.waitForTimeout(300)
      await page.screenshot({ path: join(SHOTS, `${name}-${theme}.png`) })
    }
    await page.evaluate(() => window.contextPopover.setTheme('light'))
  }

  it.each([
    ['idle', { idle: true, live: false }],
    ['through a turn', { idle: false, live: true }],
  ])('keeps what it can load open while an empty breakdown is read again, %s', async (_, turn) => {
    const state = { ...ESTIMATING, ...turn }
    await open(state)
    await openDetails()
    await page.getByRole('button', { name: /^Skill catalog/ }).click()
    await page.getByRole('button', { name: /^MCP tool definitions/ }).click()
    await expect.poll(() => page.getByText('made-up-skill-5').isVisible()).toBe(true)

    const reads = [1, 2, 3].flatMap(() => [
      { ...state, context: report({ loading: true }) },
      { ...state, context: report({}) },
    ])
    const seen = await frames(reads)
    expect(seen).toMatchObject({ skeletons: 0, heights: [expect.any(Number)] })
    expect(seen.bottoms).toHaveLength(1)
    expect(await page.getByText('made-up-skill-5').isVisible()).toBe(true)
    expect(await page.getByText('made-up-server').isVisible()).toBe(true)
    expect(await asked('sessions.contextEstimates')).toBe(1)
    await shoot(turn.idle ? 'estimates' : 'estimates-running')
  })

  it('keeps the bottom edge still as its lists open, in a window too low for them', async () => {
    await open(ESTIMATING, [null], 330)
    await settled()
    const bottom = (await popup().boundingBox())!
    await page.evaluate(() => window.contextPopover.record())
    await openDetails()
    await page.waitForTimeout(400)
    await page.getByRole('button', { name: /^Skill catalog/ }).click()
    await page.waitForTimeout(500)
    const seen = await page.evaluate(() => window.contextPopover.recorded())
    const bottoms = new Set(seen.map((frame) => Math.round(frame.bottom)))
    expect([...bottoms]).toEqual([Math.round(bottom.y + bottom.height)])
    // It only grows: no frame is lower than the one before.
    const heights = seen.map((frame) => Math.round(frame.height))
    expect(heights).toEqual([...heights].sort((a, b) => a - b))
  })

  it('keeps the rows and their open lists while a newer breakdown is read', async () => {
    const at = (used: number, over: Partial<ContextReport> = {}) =>
      report({ key: `${used}/256000`, breakdown: breakdown(used), ...over })
    const state = { ...ESTIMATING, estimates: false, context: at(63_000) }
    await open(state)
    await openDetails()
    await page.getByRole('button', { name: /^Skills/ }).click()
    await page.getByRole('button', { name: /^Agents/ }).click()
    await expect.poll(() => page.getByText('made-up-agent').isVisible()).toBe(true)
    const newer = { ...state, usage: { used: 64_000, size: 256_000 } }
    const seen = await frames([
      // The count moved on, the host has not read it yet, reads it, and has it.
      newer,
      { ...newer, context: at(63_000, { loading: true }) },
      { ...newer, context: at(64_000) },
    ])
    expect(seen).toMatchObject({ skeletons: 0, heights: [expect.any(Number)] })
    expect(await page.getByText('made-up-agent').isVisible()).toBe(true)
    expect(await page.locator('.kettu-ctx__part-items').innerText()).toContain('made-up-skill')
    await shoot('rows')
  })

  it.each([
    ['another count', () => breakdown(61_500)],
    ['no breakdown', () => null],
  ])('asks once for a count its answer does not match: %s', async (_, answer) => {
    await open(ON_DEMAND, [answer()])
    await page.waitForTimeout(2_600)
    expect(await asked('sessions.context')).toBe(1)
    // A count that moves many times is read at most every two seconds, and its last one is read.
    for (let used = 63_100; used <= 63_900; used += 100) {
      await show({ ...ON_DEMAND, usage: { used, size: 256_000 } })
      await page.waitForTimeout(100)
    }
    expect(await asked('sessions.context')).toBe(2)
    await expect.poll(() => asked('sessions.context')).toBe(3)
    await page.waitForTimeout(2_300)
    expect(await asked('sessions.context')).toBe(3)
  })
})
