// @ts-check
/* global window */
// Opens a built Kettu in a throwaway profile and clicks through the first run, every page of the
// sidebar, the composer's menus and every Settings section. Any crash fails the run: the
// error boundary showing, the renderer or the app exiting, an uncaught exception in the page, or
// React reporting an update loop. It also counts the frames of a running session (beat.mjs).
// A release is only made from builds that pass it.
//
//   node tools/gui-smoke/run.mjs --app <executable> [--arg <app argument>]... [--locale en|zh-CN]
//     [--sidebar classic|activity] [--out <folder>] [--no-sandbox]
//
// The app gets its own temporary HOME and data folder, a mock keychain and a free debugging port,
// so it never touches the data of the user or of another Kettu on the machine. On Windows it keeps
// the user's HOME, since Electron finds no appData folder with another USERPROFILE.
import { spawn, spawnSync } from 'node:child_process'
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'
import { checkBeat, checkRest } from './beat.mjs'
import { checkTitleBars } from './title-bar.mjs'

const { values } = parseArgs({
  options: {
    app: { type: 'string' },
    arg: { type: 'string', multiple: true, default: [] },
    locale: { type: 'string', default: 'en' },
    sidebar: { type: 'string', default: 'classic' },
    out: { type: 'string' },
    'no-sandbox': { type: 'boolean', default: false },
    'settle-ms': { type: 'string', default: '1200' },
    'timeout-ms': { type: 'string', default: '300000' },
  },
})

if (!values.app) {
  console.error('Usage: node tools/gui-smoke/run.mjs --app <executable> [--arg <arg>]...')
  process.exit(2)
}
const locale = values.locale === 'zh-CN' ? 'zh-CN' : 'en'
const sidebar = values.sidebar === 'activity' ? 'activity' : 'classic'
const out = resolve(values.out ?? join('gui-smoke-results', `${locale}-${sidebar}`))
const onWindows = process.platform === 'win32'
const settleMs = Number(values['settle-ms'])
const deadline = Date.now() + Number(values['timeout-ms'])

/** The button of a tab's window that closes it and returns the tab. */
const PUT_BACK = /^(put back|放回原处)$/i

// Where each layout of the sidebar keeps what the walk clicks.
const READY = '[data-onboarding-step], [data-kettu-region="sidebar"]'
const SETTINGS_BUTTON = '[data-ab-item="settings"], [data-kettu-slot="user-action"]'
const CLASSIC_PAGES =
  '.ui-as-side__nav > .ui-as-side__group:first-child [data-kettu-slot="sidebar-item"]'

// Console messages that only appear when a component cannot settle; React logs them before (or
// instead of) throwing, so they fail the run even when the page survives them.
const FATAL_CONSOLE = [
  /Maximum update depth exceeded/i,
  /getSnapshot should be cached/i,
  /Minified React error #\d+/i,
  /Too many re-renders/i,
]

/** @typedef {{ name: string, ok: boolean, error?: string, screenshot?: string, ms: number }} Step */
/** @type {Step[]} */
const steps = []
/** @type {string[]} */
let pending = []
/** @type {string[]} */
const consoleErrors = []

mkdirSync(out, { recursive: true })
const root = mkdtempSync(join(tmpdir(), 'kettu-gui-smoke-'))
const home = join(root, 'home')
const data = join(root, 'data')
mkdirSync(home, { recursive: true })
mkdirSync(data, { recursive: true })
// The first run's walk needs onboarding on, and a fixed language and sidebar make each run
// deterministic whatever the machine's own settings are. Updates are off: a build older than the
// latest release would otherwise download it and, on quit, have Squirrel.Mac replace the app under
// test through a launchd job that this HOME does not contain and that outlives the run. Every other
// setting keeps its default.
writeFileSync(
  join(data, 'settings.json'),
  JSON.stringify({
    version: 1,
    general: { language: locale },
    appearance: { sidebarStyle: sidebar },
    onboarding: { done: false, step: 'welcome' },
    updates: { automatic: 'off' },
  }),
)
// Seed a couple of settled Inbox messages so `walkPages()` verifies both the Overview tab and the
// embedded Inbox tab (with real message rows) in both packaged and unpackaged builds.
const smokeNow = Date.now()
mkdirSync(join(data, 'state'), { recursive: true })
writeFileSync(
  join(data, 'state', 'agent-inbox.json'),
  JSON.stringify({
    version: 1,
    legacyAutoReportsArchivedAt: smokeNow,
    inboxOnlySentCleanedAt: smokeNow,
    items: [
      {
        id: 'ibx-smoke-1',
        sessionId: 'smoke-inbox-session-1',
        routineId: 'smoke-inbox-routine',
        sender: { kind: 'routine', id: 'smoke-inbox-routine' },
        agentId: 'claude-code',
        kind: 'report',
        renderKind: 'report',
        title: 'Weekly dependency audit',
        intro:
          'Checked all workspace packages.\n\n| Package | Current | Latest |\n|---|---|---|\n| charts | 3.8.1 | 4.0.2 |',
        context:
          'Checked all workspace packages.\n\n| Package | Current | Latest |\n|---|---|---|\n| charts | 3.8.1 | 4.0.2 |',
        items: [
          {
            id: 'upgrade',
            title: 'Upgrade build tools',
            choices: [
              { id: 'now', title: 'Merge now', recommended: true },
              { id: 'later', title: 'Wait' },
            ],
            answered: { choiceId: 'now', label: 'Merge now', at: smokeNow - 60_000 },
          },
        ],
        facts: [{ label: 'Checks', value: 'All passing' }],
        taskTitle: 'Dependency audit',
        createdAt: smokeNow - 120_000,
        updatedAt: smokeNow - 60_000,
        unread: true,
        status: 'done',
        done: {
          answer: { items: [{ itemId: 'upgrade', choiceId: 'now' }] },
          at: smokeNow - 60_000,
          label: 'Merge now',
          outcome: 'Sent follow-up to session',
        },
      },
      {
        id: 'ibx-smoke-0',
        sessionId: 'smoke-inbox-session-0',
        routineId: 'smoke-inbox-routine',
        sender: { kind: 'routine', id: 'smoke-inbox-routine' },
        agentId: 'claude-code',
        kind: 'failed',
        renderKind: 'failure',
        title: 'Earlier upload timed out',
        context: 'Transient network error on the previous run.',
        times: 2,
        taskTitle: 'Dependency audit',
        createdAt: smokeNow - 3_600_000,
        updatedAt: smokeNow - 3_500_000,
        unread: false,
        status: 'done',
        done: {
          answer: 'approve',
          at: smokeNow - 3_500_000,
          label: 'Done',
          outcome: 'Done',
        },
      },
    ],
  }),
)

const appLog = createWriteStream(join(out, 'app.log'))
const child = spawn(
  values.app,
  [
    ...(values.arg ?? []),
    `--user-data-dir=${data}`,
    '--use-mock-keychain',
    '--remote-debugging-port=0',
    ...(values['no-sandbox'] ? ['--no-sandbox'] : []),
  ],
  {
    // Without kettu-core unless it is asked for, as in what users install.
    env: {
      KETTU_CORE: '0',
      ...process.env,
      ...(onWindows ? {} : { HOME: home, USERPROFILE: home }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    // Its own process group, so the helpers and hosts it starts go with it at the end.
    detached: !onWindows,
  },
)
/** @type {string | null} */
let appExit = null
child.on('exit', (code, signal) => {
  appExit = `the app exited (code ${code}, signal ${signal})`
})

const endpoint = await new Promise((resolveEndpoint, reject) => {
  let buffer = ''
  const timer = setTimeout(
    () => reject(new Error('the app opened no debugging port in 60 s')),
    60_000,
  )
  /** @param {Buffer} chunk */
  const read = (chunk) => {
    appLog.write(chunk)
    buffer += chunk.toString()
    const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer)
    if (match) {
      clearTimeout(timer)
      resolveEndpoint(match[1])
    }
  }
  // A packaged Windows app may print nothing, so its port is read from the file Chromium leaves in
  // the profile: the port, then the path of the browser's address.
  if (onWindows) {
    const poll = setInterval(() => {
      let text = ''
      try {
        text = readFileSync(join(data, 'DevToolsActivePort'), 'utf8')
      } catch {
        // Not written yet.
      }
      const match = /^(\d+)\r?\n(\/devtools\/browser\/\S+)/.exec(text)
      if (!match) return
      clearInterval(poll)
      clearTimeout(timer)
      resolveEndpoint(`ws://127.0.0.1:${match[1]}${match[2]}`)
    }, 250)
  }
  child.stdout?.on('data', read)
  child.stderr?.on('data', read)
  child.on('exit', () => reject(new Error(appExit ?? 'the app exited')))
}).catch((error) => fail('launch', error))

const browser = await chromium.connectOverCDP(String(endpoint))
const page = await findMainWindow()
// A step that cannot click or find what it needs fails fast; the crash checks explain why.
page.setDefaultTimeout(10_000)
watch(page)

try {
  // The settings file turns onboarding on, so the first screen must be its welcome step; the
  // sidebar renders beneath it before it loads.
  await page.locator('[data-onboarding-step="welcome"]').waitFor({ timeout: 60_000 })
  await check('first screen')
  await walkOnboarding()
  await walkPages()
  await walkMarketplace()
  await walkBotSettings()
  await walkProjectSettings()
  await walkSessionImport()
  await walkComposerMenus()
  await walkSettings()
  await step('frames of a running session', () => checkBeat(browser, page, join(root, 'project')))
  await step('frames of a Bot at rest', () => checkRest(browser, page))
  const sessionId = await fakeSession()
  if (sessionId) {
    await walkSessionWindow(sessionId)
    await walkTabWindows(sessionId)
  }
  await walkTitleBars()
} catch (error) {
  steps.push({ name: 'walk', ok: false, error: describe(error), ms: 0 })
  await shoot('walk-error').catch(() => {})
}

await finish()

// ---- The walks

async function walkOnboarding() {
  await step('onboarding: welcome', async () => {
    await page.locator('[data-onboarding-step="welcome"]').waitFor()
  })
  await step('onboarding: choose', async () => {
    await page.getByTestId('onboarding-start').click()
    await page.locator('[data-onboarding-step="choose"]').waitFor()
    await page.getByTestId('onboarding-choice-self-hosted').click()
    await page.getByTestId('onboarding-continue').click()
  })
  await step('onboarding: agents', async () => {
    await page.locator('[data-onboarding-step="agents"]').waitFor()
    // The agents step looks for harnesses first; it can be started or skipped once that is done.
    const start = page.getByTestId('onboarding-finish')
    const skip = page.getByTestId('onboarding-skip')
    const until = Date.now() + 30_000
    while (Date.now() < until) {
      if (await start.isEnabled().catch(() => false)) break
      if (await skip.isVisible().catch(() => false)) break
      await page.waitForTimeout(250)
    }
    await sleep(settleMs)
    await check('onboarding: agents (settled)')
    if (await start.isEnabled().catch(() => false)) await start.click()
    else await skip.click()
    await page.locator('[data-onboarding-step]').first().waitFor({ state: 'detached' })
    await page.locator('[data-kettu-region="sidebar"]').waitFor()
  })
}

async function verifyOverviewPage() {
  await page.locator('[data-kettu-region="overview"]').waitFor()
  await page.getByRole('tab', { name: /inbox|收件箱/i }).click()
  await page.locator('[data-kettu-region="overview-inbox"]').waitFor()
  await page.locator('.k-ib-row').first().waitFor()
  await page.getByRole('tab', { name: /overview|总览/i }).click()
}

async function walkPages() {
  if (sidebar === 'activity') {
    await step('page: newSession', () => page.locator('[data-ab-item="newSession"]').click())
    await page.locator('button[data-page="overview"]').waitFor({ timeout: 10_000 })
    const ids = await page
      .locator('button[data-page]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-page') ?? ''))
    if (ids.length === 0) throw new Error('the activity bar shows no pages')
    if (!ids.includes('overview')) throw new Error('the activity bar skipped the Overview page')
    for (const id of ids) {
      await step(`page: ${id}`, async () => {
        await page.locator(`button[data-page="${id}"]`).click()
        if (id === 'overview') await verifyOverviewPage()
      })
    }
    return
  }
  const overviewPattern = /overview|总览/i
  await page.locator(CLASSIC_PAGES).filter({ hasText: overviewPattern }).first().waitFor({
    timeout: 10_000,
  })
  const names = await page
    .locator(CLASSIC_PAGES)
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? '').trim()))
  if (names.length === 0) throw new Error('the sidebar shows no pages')
  if (!names.some((name) => overviewPattern.test(name))) {
    throw new Error('the sidebar skipped the Overview page')
  }
  for (const [index, name] of names.entries()) {
    await step(`page: ${name || index + 1}`, async () => {
      await page.locator(CLASSIC_PAGES).nth(index).click()
      if (overviewPattern.test(name)) await verifyOverviewPage()
    })
  }
}

async function walkMarketplace() {
  await step('marketplace: open', async () => {
    if (sidebar === 'activity') {
      await page.locator('button[data-page="marketplace"]').click()
    } else {
      // The classic pass runs in English, so the page is found by its name.
      await page.locator(CLASSIC_PAGES).filter({ hasText: 'Marketplace' }).first().click()
    }
    await page.locator('[data-market-tab]').first().waitFor()
  })
  const tabs = await page
    .locator('[data-market-tab]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-market-tab') ?? ''))
  const cards = page.locator('[data-kettu-slot="marketplace-card"]')
  for (const id of tabs) {
    await step(`marketplace: ${id}`, () => page.locator(`[data-market-tab="${id}"]`).click())
    if (id === 'all' || id === 'installed' || id === 'published') continue
    // The catalog needs the network, so a kind may show nothing to open.
    if ((await cards.count()) === 0) continue
    await step(`marketplace: ${id}, first item`, () =>
      cards.first().click({ position: { x: 24, y: 24 } }),
    )
  }
  await step('marketplace: installed', () => page.locator('[data-market-tab="installed"]').click())
  const filters = page.locator('.mkt-filters .mkt-chips > button')
  for (let index = 0; index < (await filters.count()); index += 1) {
    await step(`marketplace: installed filter ${index + 1}`, () => filters.nth(index).click())
  }
  await step('marketplace: add', () => page.locator('.mkt-add').click())
  await step('marketplace: add closed', () => page.keyboard.press('Escape'))
}

/** A Bot's skills and MCP page and its add dialog, which only a Bot has. */
async function walkBotSettings() {
  await step('bot settings: skills and MCP', async () => {
    await page.evaluate(() =>
      /** @type {any} */ (window).kettu.agents.request('bots.create', {
        name: 'Smoke',
        handle: 'smoke',
        agentId: 'claude-code',
      }),
    )
    await page.locator('[data-bot-id]').first().click()
    await page.locator('.kbw-ident').first().click()
    await page.locator('[data-bot-settings-page="tools"]').click()
    await page.locator('.kbt-row [role="switch"]').waitFor()
  })
  await step('bot settings: add skills and MCP', async () => {
    await page.locator('.kbs-head--act button').click()
    await page.locator('.kbt-dialog').waitFor()
  })
  await step('bot settings: close the add dialog', async () => {
    // The first Escape only leaves the search field.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.locator('.kbt-dialog').waitFor({ state: 'detached' })
  })
}

/** Every page of a project's settings, from its menu in the sidebar. */
async function walkProjectSettings() {
  await step('project settings: open', async () => {
    const project = join(root, 'settings-project')
    mkdirSync(project, { recursive: true })
    spawnSync('git', ['init', '--quiet', project])
    await page.evaluate(
      (path) => /** @type {any} */ (window).kettu.agents.request('projects.add', { path }),
      project,
    )
    await page
      .locator('[data-project-row]', { hasText: 'settings-project' })
      .first()
      .click({ button: 'right' })
    await page.locator('[data-project-settings-item]').click()
    await page.locator('.kettu-ps__nav [data-page="worktrees"]').waitFor()
  })
  for (const id of ['folders', 'skills', 'mcp', 'worktrees', 'general']) {
    await step(`project settings: ${id}`, async () => {
      await page.locator(`.kettu-ps__nav [data-page="${id}"]`).click()
    })
  }
  await step('project settings: close', async () => {
    await page.keyboard.press('Escape')
    await page.locator('.kettu-ps').waitFor({ state: 'detached' })
  })
}

async function walkSessionImport() {
  await step('session-import: open', async () => {
    // Import sessions… lives in the Projects heading's More menu.
    const head = page
      .locator(
        sidebar === 'activity'
          ? '[data-view="projects"] .kettu-ab-view__head'
          : '.kettu-projects-label',
      )
      .first()
    await head.hover()
    await head.locator('[data-heading-more]').first().click()
    const trigger = page.locator('[data-import-sessions-trigger]').first()
    await trigger.waitFor()
    await trigger.click()
    await page.locator('[data-session-import-dialog]').first().waitFor()
  })
  await step('session-import: close', async () => {
    await page.keyboard.press('Escape')
    await page.locator('[data-session-import-dialog]').first().waitFor({ state: 'detached' })
  })
}

async function walkComposerMenus() {
  await step('page: new session (composer)', async () => {
    // New session is the first page in either layout.
    const target =
      sidebar === 'activity'
        ? page.locator('[data-ab-item="newSession"]')
        : page.locator(CLASSIC_PAGES).first()
    await target.click()
    await page.locator('[data-kettu-region="composer"]').first().waitFor()
  })
  const triggers = page.locator('[data-kettu-region="composer"] button[aria-haspopup]:visible')
  const count = await triggers.count()
  for (let index = 0; index < count; index += 1) {
    const trigger = triggers.nth(index)
    if (!(await trigger.isEnabled().catch(() => false))) continue
    const label = (await trigger.getAttribute('aria-label')) ?? `#${index + 1}`
    await step(`composer menu: ${label}`, async () => {
      await trigger.click()
      await sleep(400)
      await check(`composer menu open: ${label}`)
      await page.keyboard.press('Escape')
    })
  }
}

async function walkSettings() {
  await step('settings: open', async () => {
    await page.locator(SETTINGS_BUTTON).first().click()
    await page.locator('[data-settings-section]').first().waitFor()
  })
  const ids = await page
    .locator('[data-settings-section]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-settings-section') ?? ''))
  if (ids.length === 0) throw new Error('Settings shows no sections')
  for (const id of ids) {
    await step(`settings: ${id}`, async () => {
      // A failed step reloads the window, which closes Settings; open it again first.
      if (!(await page.locator('[data-settings-section]').first().isVisible())) {
        await page.locator(SETTINGS_BUTTON).first().click()
      }
      const nav = page.locator(`[data-settings-section="${id}"]`)
      await nav.click()
      await page.locator(`[data-settings-section="${id}"][aria-current="page"]`).waitFor()
    })
    if (id === 'remote') await walkTopology()
    if (id === 'advanced') await walkToast()
  }
  await walkSshAddDialog(ids)
  await step('settings: close', () => page.keyboard.press('Escape'))
}

/** Every title bar keeps room to drag the window by, and no control in it drags the window. */
async function walkTitleBars() {
  await step('title bar: drag regions', async () => {
    const sessionId = await fakeSession()
    if (sessionId) await page.locator(`[data-session-id="${sessionId}"]`).first().click()
    await sleep(settleMs)
    // The pointer opens the hover card of the row it is on, which was seen over the sidebar's toggle
    // once the sidebar was hidden, where it took the next press.
    await page.mouse.move(0, 0)
    await page.locator('[data-slot="hover-card-content"]').first().waitFor({ state: 'detached' })
    const problems = await checkTitleBars(page, { sessionId })
    if (problems.length > 0) throw new Error(problems.join('; '))
  })
}

/**
 * A session with the fake agent, which only an unpackaged build has: a packaged one is measured with
 * the page it shows, whose title is short.
 * @returns {Promise<string | undefined>}
 */
async function fakeSession() {
  const project = join(root, 'project')
  mkdirSync(project, { recursive: true })
  return page.evaluate(async (path) => {
    const { agents } = /** @type {any} */ (window).kettu
    await agents.request('projects.add', { path })
    const made = await agents
      .request('sessions.create', {
        agentId: 'fake-agent',
        projectPath: path,
        prompt: [{ type: 'text', text: 'hello' }],
      })
      .catch(() => null)
    return made?.id
  }, project)
}

/**
 * A toast raised from Settings shows above its window, and its button takes the click without
 * closing Settings.
 */
async function walkToast() {
  // Deleting the detailed records, of which this profile has none, always answers with a toast.
  const remove = page.locator('[data-setting-row="detailed-records"] button:not([role="switch"])')
  await step('settings: advanced › toast', async () => {
    await remove.first().click()
    const toast = page.locator('[data-toast-id]:not([data-removing])').first()
    // Playwright clicks only what no other element covers, so a toast under the window fails here.
    await toast.locator('button').last().click()
    await toast.waitFor({ state: 'detached' })
    if (!(await page.locator('[data-settings-dialog]').isVisible())) {
      throw new Error('clicking a toast closed Settings')
    }
  })
}

/** Network topology over Settings: opened from its card, in both of its views. */
async function walkTopology() {
  const expand = page.locator('[data-topology-expand]').first()
  if ((await expand.count()) === 0) return
  await step('settings: remote › network topology', async () => {
    await expand.click()
    await page.locator('.topo-sheet').first().waitFor()
  })
  await step('settings: remote › network topology › details', async () => {
    await page.locator('[data-topology-details]').click()
    await page.locator('.topo-side').waitFor()
  })
  const fleet = page.locator('.topo-head [role="radio"]').nth(1)
  if ((await fleet.count()) > 0) {
    await step('settings: remote › network topology › all computers', () => fleet.click())
  }
  await step('settings: remote › network topology › close', async () => {
    await page.keyboard.press('Escape')
    await page
      .locator('.topo-sheet')
      .first()
      .waitFor({ state: 'detached' })
      .catch(() => {})
  })
}

/**
 * Opens and closes SSH servers' Add server dialog, wherever the section that has it sits.
 * @param {string[]} ids
 */
async function walkSshAddDialog(ids) {
  const section = ids.includes('ssh-servers') ? 'ssh-servers' : 'devtools'
  if (!ids.includes(section)) return
  await step('settings: ssh add dialog', async () => {
    if (!(await page.locator('[data-settings-section]').first().isVisible())) {
      await page.locator(SETTINGS_BUTTON).first().click()
    }
    await page.locator(`[data-settings-section="${section}"]`).click()
    const trigger = page.locator('[data-ssh-add-trigger]').first()
    await trigger.waitFor()
    await trigger.scrollIntoViewIfNeeded()
    await trigger.click()
    await page.locator('[data-ssh-add-dialog]').first().waitFor()
  })
  await step('settings: ssh add dialog close', async () => {
    await page.keyboard.press('Escape')
    await page.locator('[data-ssh-add-dialog]').first().waitFor({ state: 'detached' })
  })
}

/**
 * A session's own window shows its thread, and brings the session back when it closes.
 * @param {string} sessionId
 */
async function walkSessionWindow(sessionId) {
  const row = page.locator(`[data-session-id="${sessionId}"]`).first()
  /** @type {import('playwright-core').Page | undefined} */
  let own
  await step('session window: open', async () => {
    await row.click({ button: 'right' })
    // The menu shows a moment before it takes the keyboard.
    await page.locator('[role="menu"]:focus-within').first().waitFor()
    await page.keyboard.press('w')
    own = await openedWindow()
    await own.locator('[data-kettu-region="composer"]').first().waitFor({ timeout: 15_000 })
    await row.locator('[data-own-window-mark]').waitFor({ state: 'attached' })
    if ((await own.locator('[data-error-boundary], [data-session-id]').count()) > 0) {
      throw new Error('the window shows more than its session')
    }
  })
  await step('session window: back to the main window', async () => {
    if (!own) throw new Error('the session has no window to come back from')
    await own.getByRole('button', { name: /bring back to main window|放回主窗口/i }).click()
    await row.locator('[data-own-window-mark]').waitFor({ state: 'detached' })
    await page.locator('[data-composer]:visible').first().waitFor()
    if (appPages().length !== 1) throw new Error('the window of the session stayed open')
  })
}

/**
 * Each kind of tab shows in a window of its own, and goes back to its panel.
 * @param {string} sessionId the session the main window shows
 */
async function walkTabWindows(sessionId) {
  const site = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html')
    response.end('<title>Smoke page</title><p>A page</p>')
  })
  await new Promise((listening) => site.listen(0, '127.0.0.1', () => listening(undefined)))
  const { port } = /** @type {import('node:net').AddressInfo} */ (site.address())
  // Sessions shown before stay in the page, out of sight, with buttons and tabs of their own.
  const tab = page.locator('.kp-stab[data-selected]:visible')
  await step('tab window: terminal in the panel', async () => {
    await page
      .getByRole('button', { name: /^(show side panel|显示侧边面板)/i })
      .filter({ visible: true })
      .click()
    await page.locator('[data-surface-list] [data-opens="pane:terminal"]:visible').click()
    await tab.waitFor()
    await page.locator('[data-kettu-pane="terminal"] .xterm-screen:visible').waitFor()
  })
  await walkTabWindow('terminal', '.xterm-screen')
  await step('tab window: page in the panel', async () => {
    await page.evaluate(
      ([id, url]) => /** @type {any} */ (window).kettu.browser.openTab(id, url),
      [sessionId, `http://127.0.0.1:${port}/`],
    )
    await page.locator('.kp-stab:visible').filter({ hasText: 'Smoke page' }).click()
    await tab.filter({ hasText: 'Smoke page' }).waitFor()
  })
  await walkTabWindow('browser', '.k-tw-slot:not([hidden])')
  site.close()
  for (const kind of ['files', 'git', 'artifacts', 'requests', 'side']) {
    await step(`tab window: ${kind} in the panel`, async () => {
      await page
        .getByRole('button', { name: /^(new tab|新标签页)$/i })
        .filter({ visible: true })
        .click()
      await page.locator(`[data-surface-list] [data-opens="pane:${kind}"]:visible`).click()
      await page
        .locator(`${paneOf(kind)}:visible`)
        .first()
        .waitFor()
    })
    await walkTabWindow(kind, `${paneOf(kind)} > *`)
  }
  // The board floats beside the thread here, where it is no tab of the panel.
  /** @type {import('playwright-core').Page | undefined} */
  let board
  await step('tab window: board › open', async () => {
    await page.evaluate(
      ([id, projectPath]) =>
        /** @type {any} */ (window).kettu.tabWindows.open({
          kind: 'board',
          id,
          sessionId: id,
          projectPath,
        }),
      [sessionId, join(root, 'project')],
    )
    board = await openedWindow()
    await showsTab(board, 'board', `${paneOf('board')} > *`)
  })
  await step('tab window: board › put back', async () => {
    if (!board) throw new Error('the board has no window to come back from')
    const closed = board.waitForEvent('close')
    await board.getByRole('button', { name: PUT_BACK }).click()
    await closed
  })
}

/**
 * @param {import('playwright-core').Page} own the window of a tab
 * @param {string} kind
 * @param {string} shows what the window has once the tab shows there
 */
async function showsTab(own, kind, shows) {
  await own.locator(`[data-tab-window="${kind}"]`).waitFor({ timeout: 15_000 })
  await own.locator(shows).first().waitFor()
  if ((await own.locator('[data-error-boundary]').count()) > 0) {
    throw new Error(`the window of the ${kind} shows an error`)
  }
}

/** @param {string} kind */
function paneOf(kind) {
  return `[data-kettu-pane="${kind === 'side' ? 'side-chat' : kind}"]`
}

/**
 * Moves the panel's selected tab to a window of its own and back.
 * @param {string} kind
 * @param {string} shows what its window has once the tab shows there
 */
async function walkTabWindow(kind, shows) {
  const tabs = page.locator('.kp-stab:visible')
  const away = page.locator('[data-tab-away]:visible')
  /** @type {import('playwright-core').Page | undefined} */
  let own
  await step(`tab window: ${kind} › open`, async () => {
    const alone = (await tabs.count()) === 1
    await page.locator('.kp-stab[data-selected]:visible').click({ button: 'right' })
    await page
      .getByRole('menuitem', { name: /^(open in its own window|在独立窗口中打开)$/i })
      .click()
    own = await openedWindow()
    await showsTab(own, kind, shows)
    // The tab stays in its row, and the panel folds when it has no other tab to show.
    if (alone) await tabs.waitFor({ state: 'detached' })
    else await away.waitFor()
  })
  await step(`tab window: ${kind} › put back`, async () => {
    if (!own) throw new Error(`the ${kind} has no window to come back from`)
    await own.getByRole('button', { name: PUT_BACK }).click()
    await away.waitFor({ state: 'detached' })
    await page
      .locator(`${paneOf(kind)}:visible`)
      .first()
      .waitFor()
    if (appPages().length !== 1) throw new Error(`the window of the ${kind} stayed open`)
  })
}

/** The window that opened beside the main one, which fails the step under way if it crashes. */
async function openedWindow() {
  const until = Date.now() + 15_000
  while (Date.now() < until) {
    const own = appPages().find((candidate) => candidate !== page)
    if (own) {
      watch(own)
      return own
    }
    await sleep(200)
  }
  throw new Error('no window opened')
}

// ---- Steps and checks

/**
 * Runs one step, lets the page settle and checks it, then saves a screenshot. A failed step
 * reloads the window so the walk can go on and report every broken page, not just the first.
 * @param {string} name
 * @param {() => Promise<unknown>} action
 */
async function step(name, action) {
  if (Date.now() > deadline) throw new Error('the walk ran out of time')
  const started = Date.now()
  /** @type {string | undefined} */
  let error
  try {
    await action()
    await sleep(settleMs)
    await check(name)
  } catch (caught) {
    // A click or wait that times out is usually the symptom; a crash found now is the cause.
    error = await check(name).then(
      () => describe(caught),
      (crash) => describe(crash),
    )
  }
  const screenshot = await shoot(name).catch(() => undefined)
  steps.push({ name, ok: !error, error, screenshot, ms: Date.now() - started })
  console.log(`${error ? 'FAIL' : 'ok  '} ${name}${error ? `\n     ${error}` : ''}`)
  if (error && !appExit) {
    await page.reload().catch(() => {})
    await page
      .locator(READY)
      .first()
      .waitFor({ timeout: 30_000 })
      .catch(() => {})
    pending = []
  }
}

/** Throws when the app crashed in any way since the last check. @param {string} where */
async function check(where) {
  if (appExit) throw new Error(appExit)
  const boundary = page.locator('[data-error-boundary]')
  if ((await boundary.count()) > 0) {
    const text = (
      await boundary
        .first()
        .innerText()
        .catch(() => '')
    ).replace(/\s+/g, ' ')
    throw new Error(`error boundary at ${where}: ${text.slice(0, 400)}`)
  }
  if (pending.length > 0) {
    const found = pending.join(' | ')
    pending = []
    throw new Error(found.slice(0, 800))
  }
  const text = (await page.locator('body').innerText()).trim().length
  if (text === 0) throw new Error(`the window is blank at ${where}`)
}

/** @param {string} name */
async function shoot(name) {
  const file = join(out, `${String(steps.length + 1).padStart(2, '0')}-${slug(name)}.png`)
  await page.screenshot({ path: file, timeout: 10_000 })
  return file
}

/** The pages of the app's windows: the main one and those of single sessions and tabs. */
function appPages() {
  return browser
    .contexts()
    .flatMap((context) => context.pages())
    .filter((candidate) => /(?:\/renderer|^kettu-app:\/\/app)\/index\.html/.test(candidate.url()))
}

/** Fails the step under way on a crash of `target`. @param {import('playwright-core').Page} target */
function watch(target) {
  target.on('pageerror', (error) => pending.push(`uncaught exception: ${error.message}`))
  target.on('crash', () => pending.push('the renderer process crashed'))
  target.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (FATAL_CONSOLE.some((pattern) => pattern.test(text))) pending.push(`console: ${text}`)
    else consoleErrors.push(text.slice(0, 500))
  })
}

async function findMainWindow() {
  const until = Date.now() + 60_000
  while (Date.now() < until) {
    const [found] = appPages()
    if (found) return found
    if (appExit) break
    await sleep(250)
  }
  return fail('main window', new Error(appExit ?? 'no main window in 60 s'))
}

async function finish() {
  const failed = steps.filter((entry) => !entry.ok)
  const report = {
    locale,
    sidebar,
    passed: failed.length === 0 && steps.length > 0,
    steps,
    consoleErrors: consoleErrors.slice(0, 50),
    appExit,
  }
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.log(
    `\n${report.passed ? 'PASSED' : 'FAILED'}: ${steps.length - failed.length}/${steps.length} steps (${locale}, ${sidebar} sidebar), report in ${out}`,
  )
  await browser.close().catch(() => {})
  stop()
  process.exit(report.passed ? 0 : 1)
}

/** @param {string} name @param {unknown} error @returns {never} */
function fail(name, error) {
  steps.push({ name, ok: false, error: describe(error), ms: 0 })
  writeFileSync(
    join(out, 'report.json'),
    `${JSON.stringify({ locale, sidebar, passed: false, steps, consoleErrors, appExit }, null, 2)}\n`,
  )
  console.error(`FAIL ${name}: ${describe(error)}`)
  stop()
  process.exit(1)
}

function stop() {
  if (child.exitCode === null && child.pid) {
    try {
      if (onWindows) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
      } else {
        process.kill(-child.pid, 'SIGKILL')
      }
    } catch {
      child.kill('SIGKILL')
    }
  }
  // A macOS app opened from a temporary folder registers itself with Launch Services; forget it.
  const bundle = /^(.*?\.app)\//.exec(values.app ?? '')?.[1]
  if (process.platform === 'darwin' && bundle) {
    spawnSync(
      '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
      ['-u', bundle],
    )
  }
  appLog.end()
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: onWindows ? 10 : 3 })
  } catch (error) {
    // Windows can hold files of a process that just ended; a folder left behind is no crash.
    if (!onWindows) throw error
    console.warn(`left ${root} behind: ${describe(error)}`)
  }
}

/** @param {unknown} error */
function describe(error) {
  return error instanceof Error ? error.message.split('\n')[0] : String(error)
}

/** @param {string} text */
function slug(text) {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'step'
  )
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}
