// The marks of a session's find in a real Chromium, which alone draws a diff in its shadow root and
// has the CSS Custom Highlight API. Runs in the Chrome of the computer, and is skipped without one.
// KETTU_FIND_MARKS_SHOTS names a folder that takes a picture of the marks in each theme.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright-core'
import { build, preview, type PreviewServer } from 'vite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import {
  CHROME,
  SMOKE_CLEANUP_TIMEOUT_MS,
  closeSmokeBrowser,
  launchSmokeBrowser,
  type SmokeBrowserHandle,
} from './browser'
import type { FindMarksPage, FindMarksThread } from './find-marks/page'

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const SHOTS = process.env.KETTU_FIND_MARKS_SHOTS

declare const window: { findMarks: FindMarksPage; innerWidth: number }

const user = (id: string): ThreadEntry =>
  ({ kind: 'user', id, content: [{ type: 'text', text: 'Please do it.' }] }) as ThreadEntry
const agent = (id: string, markdown: string): ThreadEntry =>
  ({ kind: 'agent', id, markdown, attachments: [], streaming: false }) as ThreadEntry
const turnEnd = (id: string): ThreadEntry =>
  ({ kind: 'turn_end', id, stopReason: 'end_turn' }) as ThreadEntry
const tool = (id: string, content: unknown[] = []): ThreadEntry =>
  ({
    kind: 'tool',
    id,
    title: `Step ${id}`,
    toolKind: content.length > 0 ? 'edit' : 'execute',
    status: 'completed',
    content,
    locations: [],
    permission: null,
    permissionResult: null,
    rawInput: content.length > 0 ? null : `echo ${id}`,
  }) as ThreadEntry

const NEW_LINES = ['const label = "budget-word"', 'const mirror = "budget-word"']
const SAME_LINE = 'keep("budget-word")'
const edit = (id: string): ThreadEntry =>
  tool(id, [
    {
      type: 'diff',
      path: '/project/src/labels.ts',
      oldText: `start()\n${SAME_LINE}\nconst label = "old"\nend()\n`,
      newText: `start()\n${SAME_LINE}\n${NEW_LINES.join('\n')}\nend()\n`,
    },
  ])

describe.skipIf(!CHROME)('the marks of a find in Chromium', () => {
  let dir: string
  let server: PreviewServer | undefined
  let launched: SmokeBrowserHandle | undefined
  let browser: Browser
  let page: Page
  const errors: Error[] = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'kettu-find-marks-'))
    const root = join(ROOT, 'src/renderer/src/smoke/find-marks')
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

  async function find(thread: FindMarksThread, query: string): Promise<void> {
    page = await browser.newPage({
      viewport: { width: 1500, height: 800 },
      reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(8_000)
    page.on('pageerror', (error) => errors.push(error))
    await page.goto(server!.resolvedUrls!.local[0]!)
    // Wide enough for a diff side by side.
    await page.addStyleTag({ content: '.ks-thread__column { max-width: none !important; }' })
    await page.evaluate((shown) => window.findMarks.show(shown), thread)
    await page.waitForSelector('[data-message-id]')
    await page.evaluate(() => window.findMarks.openFind())
    await page.fill('.ks-find__input', query)
  }

  const painted = () => page.evaluate(() => window.findMarks.painted())
  const count = () => page.textContent('.ks-find__count')
  const lines = async () => {
    const { others, current } = await painted()
    return { others: others.map((mark) => mark.line), current: current.map((mark) => mark.line) }
  }
  const shoot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) })
  }

  it('marks the words between the steps of a folded turn, and Enter goes on to the next', async () => {
    const words = 'First needle-token and second needle-token.'
    await find(
      {
        entries: [
          user('u'),
          tool('a'),
          agent('between', words),
          tool('b'),
          agent('reply', 'All done.'),
          turnEnd('e'),
        ],
        matches: [{ entryId: 'between', pos: 2, role: 'agent', occurrences: 2 }],
        fold: true,
      },
      'needle-token',
    )
    await expect.poll(async () => (await painted()).current.length).toBe(1)
    expect(await page.locator('[data-message-id^="turn_steps:"]').count()).toBe(1)
    expect(await count()).toBe('1 / 2')
    const first = await painted()
    expect(first.others.map((mark) => mark.text)).toEqual(['needle-token'])
    expect(first.current[0]).toMatchObject({ text: 'needle-token', shown: true })

    const currentAt = () =>
      page.evaluate(() => {
        const [range] = CSS.highlights.get('find-current') ?? []
        return range?.startOffset
      })
    expect(await currentAt()).toBe(words.indexOf('needle-token'))
    await page.press('.ks-find__input', 'Enter')
    await expect.poll(currentAt).toBe(words.lastIndexOf('needle-token'))
    expect(await count()).toBe('2 / 2')
    expect((await painted()).others).toHaveLength(1)
  })

  it('marks the lines of a diff in either layout, and again after it is drawn anew', async () => {
    await find(
      {
        entries: [user('u'), edit('edit'), agent('reply', 'All done.'), turnEnd('e')],
        matches: [{ entryId: 'edit', pos: 1, role: 'agent', occurrences: 2 }],
        fold: false,
      },
      'budget-word',
    )
    const [label, mirror] = NEW_LINES
    await expect.poll(lines).toEqual({ others: [label, mirror], current: [SAME_LINE] })
    await page.press('.ks-find__input', 'Enter')
    await expect.poll(lines).toEqual({ others: [SAME_LINE, mirror], current: [label] })
    expect(await count()).toBe('2 / 3')
    const { others, current } = await painted()
    expect(current[0]).toMatchObject({ text: 'budget-word', inDiff: true, shown: true })
    // Both have a color of their own inside the shadow root.
    const clear = 'rgba(0, 0, 0, 0)'
    expect(new Set([clear, current[0]!.color, others[0]!.color]).size).toBe(3)
    await shoot('diff-light')

    await page.evaluate(() => window.findMarks.setTheme('dark'))
    await expect.poll(async () => (await painted()).others[0]?.color).not.toBe(others[0]!.color)
    await expect.poll(lines).toEqual({ others: [SAME_LINE, mirror], current: [label] })
    await shoot('diff-dark')

    // Side by side the unchanged line is in both columns, and one match still.
    await page.evaluate(() => window.findMarks.setDiffStyle('split'))
    await expect.poll(lines).toEqual({ others: [SAME_LINE, SAME_LINE, mirror], current: [label] })
    expect(await count()).toBe('2 / 3')
    await shoot('diff-split-dark')
    await page.press('.ks-find__input', 'Shift+Enter')
    await expect.poll(lines).toEqual({ others: [label, mirror], current: [SAME_LINE, SAME_LINE] })
    expect(await count()).toBe('1 / 3')
    await page.evaluate(() => window.findMarks.setDiffStyle('unified'))
    await expect.poll(lines).toEqual({ others: [label, mirror], current: [SAME_LINE] })
  })

  it.each([true, false])('marks a diff in a step not drawn yet (folded turn: %s)', async (fold) => {
    const steps = Array.from({ length: 200 }, (_, i) => (i === 90 ? edit('edit') : tool(`s${i}`)))
    await find(
      {
        entries: [user('u'), ...steps, agent('reply', 'All done, budget-word.'), turnEnd('e')],
        matches: [
          { entryId: 'edit', pos: 91, role: 'agent', occurrences: 2 },
          { entryId: 'reply', pos: 201, role: 'agent', occurrences: 1 },
        ],
        fold,
      },
      'budget-word',
    )
    await expect.poll(async () => (await painted()).current.length).toBe(1)
    await page.press('.ks-find__input', 'Shift+Enter')
    await expect
      .poll(async () => (await painted()).current)
      .toMatchObject([{ line: NEW_LINES[1], inDiff: true, shown: true }])
    expect(await count()).toBe('3 / 4')
  })
})
