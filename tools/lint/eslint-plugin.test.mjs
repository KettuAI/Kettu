// @ts-check
// The store selector and hook-as-state rules guard against crashes TypeScript accepts and only
// React reports at runtime (error #185, and hooks called as initializers or updaters), and the
// window contents rule against one that ends the app. The error text rule guards against a failed
// host request shown as "[object Object]", the replacement text rule against content that breaks an
// exported file, the one way out rule against a request that misses the proxy, the bare watch
// rule against a watch that never stops firing, and the one beat rule against a loop that has the
// window drawn on frames of its own.
import { RuleTester } from 'eslint'
import tseslint from 'typescript-eslint'
import { describe, it } from 'vitest'
import { rules } from './eslint-plugin.mjs'

RuleTester.describe = describe
RuleTester.it = it
RuleTester.itOnly = it.only

const tester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
})

/**
 * @param {string} code
 * @param {string} noun
 * @param {string} where
 */
const shallow = (code, noun, where) => ({
  code,
  errors: [{ messageId: 'unstableShallow', data: { noun, where } }],
})

tester.run('no-unstable-store-selector', rules['no-unstable-store-selector'], {
  valid: [
    // Primitive keys, as the fix of #8425 selects them.
    `const statusMetaKey = useAgentsStore((s) =>
      rows
        .map((row) => \`\${row.id}\\0\${s.byId[row.id as AgentId]?.disabled === true ? '1' : '0'}\`)
        .join('\\n'),
    )`,
    // A top-level object of store values.
    'useSettingsStore(useShallow((s) => ({ proxy: s.settings.proxy, agentProxies: s.settings.agentProxies })))',
    'useAgentsStore(useShallow((s) => (enabled ? { byId: s.byId, hosts: s.hosts } : { byId: null, hosts: null })))',
    'useAgentsStore(useShallow((s) => ({ label: `${s.a}-${s.b}`, count: s.list.length, done: s.list.some(isDone) })))',
    'useAgentsStore(useShallow((s) => ({ items: s.items ?? EMPTY_ITEMS, ...s.flags })))',
    "useAgentsStore(useShallow((s) => ({ short: s.title.trim().slice(0, 20), key: s.ids.join(',').concat('!') })))",
    // Store items, kept or filtered and sorted.
    'useSessionsStore(useShallow((s) => ids.map((id) => s.byId[id])))',
    'useSessionsStore(useShallow((s) => ids.map((id) => s.byId[id]).filter((x) => !!x)))',
    'useSessionsStore(useShallow((s) => ids.map((id) => s.byId[id]?.title ?? "")))',
    'useSessionsStore(useShallow((s) => s.order.filter((id) => s.byId[id]?.pinned)))',
    'useSessionsStore(useShallow((s) => Object.values(s.byId).toSorted(byName)))',
    'useSessionsStore(useShallow((s) => Object.keys(s.status)))',
    'useSettingsStore(useShallow((s) => s.status?.published ?? []))',
    'useSettingsStore(useShallow((s) => [...s.installing, ...s.queued]))',
    'useAgentsStore(useShallow((s) => [...new Set(hosts.flatMap((id) => agentsOn(s, id).order))]))',
    'useAgentsStore(useShallow((s) => (s.loaded ? GUIDE.flatMap((id) => (s.byId[id] ? [s.byId[id]] : [])) : null)))',
    'useArtifactsStore(useShallow((s) => ids.flatMap((id) => [s.byId[id]?.title, s.byId[id]?.updatedAt])))',
    // A block body that fills a local list or record with store values or primitives.
    `useSessionsStore(useShallow((s) => {
      const own = summariesOf(s.byId).filter((x) => !x.scratch)
      return [own.length, own.filter(isRunning).length, own.map((x) => x.id).sort().join('\\n')] as const
    }))`,
    `useSessionsStore(useShallow((s) => {
      const map: Record<string, SessionSummary> = {}
      for (const id of ids) {
        const summary = s.byId[id]
        if (summary) map[id] = summary
      }
      return map
    }))`,
    `useAgentsStore(useShallow((s) => {
      const listed = menuAgents(s.order, s.byId)
      const extra: typeof listed = []
      const own = s.byId[agentId]
      if (own && !listed.includes(own)) extra.push(own)
      return extra.length > 0 ? [...extra, ...listed] : listed
    }))`,
    // Without useShallow, the existing checks still apply and pass stable values.
    'useSessionsStore((s) => s.byId[id] ?? NO_SUMMARY)',
    'const pick = (s) => ({ id: s.id }); useSessionsStore(useShallow((s) => pick(s)))',
    'function make(x) { return { id: x } } make = (x) => x; useSessionsStore(useShallow((s) => ({ row: make(s.row) })))',
  ],
  invalid: [
    // #8425: useShallow does not compare the objects .map() creates.
    shallow(
      `const statusMeta = useAgentsStore(
        useShallow((s) =>
          rows.map((row) => ({
            id: row.id as AgentId,
            disabled: s.byId[row.id as AgentId]?.disabled === true,
          })),
        ),
      )`,
      'an object literal',
      'from each .map() callback',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => ({ visible: s.items.filter((item) => item.visible) })))',
      '.filter()',
      'as a property value',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => ({ items: s.items ?? [] })))',
      'an array literal',
      'as a property value',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => ({ at: new Date(s.at), id: s.id })))',
      'new Date()',
      'as a property value',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => [s.title, { status: s.status }]))',
      'an object literal',
      'as an array element',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => Object.entries(s.byId)))',
      'Object.entries() pairs',
      'as array elements',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => Array.from(ids, (id) => ({ id, title: s.byId[id]?.title }))))',
      'an object literal',
      'from each Array.from() callback',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => ids.flatMap((id) => (s.byId[id] ? [{ id }] : []))))',
      'an object literal',
      'as an array element',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => ids.map((id) => [id, s.byId[id]]).filter(([, x]) => x)))',
      'an array literal',
      'from each .map() callback',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => ids.map((id) => s.byId[id]?.tags.slice(0, 3))))',
      '.slice()',
      'from each .map() callback',
    ),
    shallow(
      'useSessionsStore(useShallow((s) => (open ? s.order.map((id) => ({ id })) : NO_ROWS)))',
      'an object literal',
      'from each .map() callback',
    ),
    shallow(
      'useViewStore(useShallow((s) => ({ onOpen: () => s.open(id) })))',
      'an inline function',
      'as a property value',
    ),
    // A block body that fills a local list with new objects.
    shallow(
      `useSessionsStore(useShallow((s) => {
        const out = []
        for (const id of ids) out.push({ id, title: s.byId[id]?.title })
        return out
      }))`,
      'an object literal',
      'as an array element',
    ),
    shallow(
      `useSessionsStore(useShallow((s) => {
        const rows = ids.map((id) => s.byId[id])
        return { rows, count: rows.length }
      }))`,
      'rows (.map())',
      'as a property value',
    ),
    // A useShallow selector assigned first, or declared as a function in the same file.
    shallow(
      `const select = useShallow((s) => s.ids.map((id) => ({ id })))
      const rows = useSessionsStore(select)`,
      'an object literal',
      'from each .map() callback',
    ),
    shallow(
      `function selectRows(s) {
        return s.ids.map((id) => ({ id }))
      }
      const rows = useSessionsStore(useShallow(selectRows))`,
      'an object literal',
      'from each .map() callback',
    ),
    // Without useShallow, a new top-level reference.
    {
      code: 'useSessionsStore((s) => s.items ?? [])',
      errors: [{ messageId: 'unstable', data: { label: 'an inline array literal' } }],
    },
    ...[
      [
        'const pick = (s) => ({ id: s.id, origin: { src: s.src } }); useSessionsStore(useShallow((s) => pick(s)))',
        'an object literal',
      ],
      [
        'function make(x: string): { id: string }; function make(x: string) { return { id: x } } useSessionsStore(useShallow((s) => ({ row: make(s.id) })))',
        'make()',
      ],
    ].map(([code, noun]) => shallow(code, noun, 'as a property value')),
  ],
})

/**
 * @param {string} code
 * @param {string} name
 * @param {string} callee
 * @param {string} effect
 */
const hookAsState = (code, name, callee, effect) => ({
  code,
  errors: [{ messageId: 'hookAsState', data: { name, callee, effect } }],
})

tester.run('no-hook-as-state', rules['no-hook-as-state'], {
  valid: [
    'const [prevStore, setPrevStore] = useState(() => useSettingsStore)',
    'setPrevStore(() => useSettingsStore)',
    'const [value, setValue] = useState(useSettingsStore.getState().value)',
    'const [state, dispatch] = useReducer(reducer, initial, init)',
    'setError(useGitStore.getState().failed[path]?.log ?? "")',
    'setUser(user)',
    'store.setState(useSettingsStore)',
  ],
  invalid: [
    // #8397: React called the hook as the lazy initializer, then as an updater.
    hookAsState(
      'const [prevStore, setPrevStore] = useState(useSettingsStore)',
      'useSettingsStore',
      'useState',
      'which calls it as the lazy initializer',
    ),
    hookAsState(
      `if (prevStore !== useSettingsStore) {
        setPrevStore(useSettingsStore)
        setError(null)
      }`,
      'useSettingsStore',
      'setPrevStore',
      'which calls a function it is given as an updater',
    ),
    hookAsState(
      'const [store] = React.useState(useScopedStore as typeof useSettingsStore)',
      'useScopedStore',
      'useState',
      'which calls it as the lazy initializer',
    ),
    hookAsState(
      'const [state, dispatch] = useReducer(reducer, useSettingsStore)',
      'useSettingsStore',
      'useReducer',
      'which keeps the hook itself as state',
    ),
    hookAsState(
      'const [state, dispatch] = useReducer(reducer, null, useInitialState)',
      'useInitialState',
      'useReducer',
      'which calls it as the initializer',
    ),
  ],
})

/** @param {string} code */
const unguarded = (code) => ({ code, errors: [{ messageId: 'unguarded' }] })

tester.run('no-unguarded-window-contents', rules['no-unguarded-window-contents'], {
  valid: [
    'liveContents(window)?.send(channel, payload)',
    "window.webContents.on('did-finish-load', () => sync(window))",
    'const contents = window.webContents',
    // A tab's own view, which the browser checks.
    'tab.view?.webContents.stop()',
    'const focused = webContents.getFocusedWebContents()',
  ],
  invalid: [
    // The crash of #9262: the window is checked, its page is not.
    unguarded(
      'getAllWindows().filter((window) => !window.isDestroyed() && !window.webContents?.isOffscreen?.())',
    ),
    unguarded("page.window.webContents.send('state', state)"),
    unguarded('(win as BrowserWindow).webContents!.focus()'),
    unguarded("sendEvent(window.webContents, 'app:command', command)"),
    unguarded('const own = window.webContents === event.sender'),
  ],
})

/** @param {string} code */
const rawError = (code) => ({ code, errors: [{ messageId: 'raw' }] })

tester.run('no-raw-error-text', rules['no-raw-error-text'], {
  valid: [
    'try { run() } catch (error) { toast(errorMessage(error)) }',
    'request().catch((error: unknown) => console.warn(`No draft: ${errorLogSummary(error)}`))',
    // Names that hold a known reason or a message, not what was thrown.
    'toast(t(`hosts.failed.${reason}`))',
    'const label = (error: string | null) => `${name} failed: ${error}`',
    'run().then((reason) => t(`ended.${reason}`), noop)',
    'ids.map((error) => String(error))',
    'try { run() } catch (error) { return `failed.${error.code}` }',
    'try { run() } catch (error) { return (error: string) => String(error) }',
    // An Error is made of it, or a fixed text stands in for it.
    'const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))',
    "const text = error instanceof Error ? error.message : ''",
    'const text = error instanceof Error ? error.message : String(other)',
  ],
  invalid: [
    // #9557: the reason a translation failed was shown as "[object Object]".
    rawError(`scope.request('market.translateListing', params).catch((error: unknown) =>
      setTranslation({ state: 'failed', error: error instanceof Error ? error.message : String(error) }),
    )`),
    rawError(
      'const format = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason))',
    ),
    rawError(
      'const text = result.reason instanceof Error ? result.reason.message : `${result.reason}`',
    ),
    rawError(
      'try { run() } catch (e) { log(e instanceof Error ? e.message || e.name : String(e)) }',
    ),
    rawError('try { await run() } catch (error) { setState({ error: String(error) }) }'),
    rawError('try { await run() } catch (error) { toast((error as Error).toString()) }'),
    rawError('try { await run() } catch (error) { toast(`Failed: ${error}`) }'),
    rawError("try { await run() } catch (error) { toast('Failed: ' + error) }"),
    rawError('run().then(done, (reason) => toast(String(reason)))'),
    rawError('run().catch(function (reason) { toast(String(reason)) })'),
  ],
})

/** @param {string} code @param {string} messageId */
const handMade = (code, messageId) => ({ code, errors: [{ messageId }] })

tester.run('shared-parts', rules['shared-parts'], {
  valid: [
    '<Ring value={share} className="meter" />',
    '<circle cx="8" cy="8" r="6" strokeDasharray="4 4" />',
    // A donut chart, one of its parts.
    '<circle r={r} strokeDasharray={`${part} ${length}`} strokeDashoffset={-start} />',
    '<path d={line} strokeDasharray={dashed ? "4 3" : undefined} />',
    '<Glyph icon={RefreshIcon} spin={busy ? "animate-spin" : undefined} />',
    '<div role="radiogroup" className="theme-cards">{cards}</div>',
    '<span className="limit-segments">{parts}</span>',
  ],
  invalid: [
    handMade('<circle r={r} strokeDasharray={`${share * c} ${c}`} />', 'ring'),
    handMade(
      '<div role="progressbar" aria-valuenow={percent}><i style={{ width }} /></div>',
      'bar',
    ),
    handMade('<span className="size-3 animate-spin rounded-full border" />', 'spinner'),
    handMade("<span className={cn('inline-flex', busy && 'animate-spin')} />", 'spinner'),
    handMade('<div className="diag__seg" role="group">{levels}</div>', 'segmented'),
    handMade('<div role="tablist" className="logs-segmented">{tabs}</div>', 'segmented'),
  ],
})

/** @param {string} code */
const expands = (code) => ({ code, errors: [{ messageId: 'text' }] })

tester.run('no-replacement-text', rules['no-replacement-text'], {
  valid: [
    'xml = xml.replace(/<a\\/>/, () => filter)',
    'xml.replaceAll(short, function () { return long })',
    "text.replace(/&/g, '&amp;').replace(/(a)(b)/, '$2$1')",
    'types.replace("</Types>", `<Override PartName="x"/></Types>`)',
    "const END = '</Types>'; types.replace(/x/, `<Override/>${END}`)",
    'const mark = (c) => `<${c}>`; text.replace(/x/g, mark)',
    'function mark(c) { return c } text.replace(/x/g, mark)',
    'href.replace(/[()]/g, encodeURIComponent)',
    // A store's own replace, with one argument.
    'history.replace(entry)',
  ],
  invalid: [
    // #9842: a filter's text, already escaped for XML.
    expands('const filter = filterXml(sheet.filter); xml = xml.replace(/<a\\/>/, filter)'),
    expands('function put(xml, part) { return xml.replace("</Types>", part) }'),
    expands('types.replace("</Types>", `<Override PartName="/${part.path}"/></Types>`)'),
    expands("xml.replaceAll('NAME', escapeXml(name))"),
    expands("xml?.replace('NAME', '<b>' + sheet.name)"),
    expands("let end = '</a>'; xml.replace('x', end)"),
    expands("xml.replace('x', (on ? name.text : '') as string)"),
  ],
})

/** @param {string} code @param {number} [count] */
const past = (code, count = 1) => ({
  code,
  errors: Array.from({ length: count }, () => ({ messageId: 'past' })),
})

tester.run('one-way-out', rules['one-way-out'], {
  valid: [
    "import { hostFetch } from './network'; await hostFetch(url)",
    'function read(fetch) { return fetch(url) }',
    'interface Deps { fetch?: typeof globalThis.fetch; other: typeof fetch }',
    'const { fetch } = this.deps; await fetch(url)',
    'await this.deps.fetch(url)',
    "import http from 'node:http'; http.createServer(answer)",
    "import type { ClientRequest } from 'node:http'; import { createServer } from 'node:http'",
    "import type { WebSocket } from 'ws'; let socket: WebSocket",
    "import WebSocket from 'ws'; socket.readyState === WebSocket.OPEN",
    "import type { Fetch } from './proxy-fetch'; import { isLoopback } from './proxy-fetch'",
  ],
  invalid: [
    past('await fetch(url)'),
    past('const net = options.fetch ?? fetch'),
    past('function read(fetcher = fetch) { return fetcher(url) }'),
    past('await globalThis.fetch(url)'),
    past("import http from 'node:http'; http.request(url)"),
    past("import * as https from 'https'; https.get(url)"),
    past("import { request } from 'node:https'"),
    past("import { fetch } from 'undici'"),
    past("import { proxyFetch } from '../proxy-fetch'"),
    past("import { createProxyAgent, resolveProxyForUrl } from './proxy-resolve'", 2),
    past("import WebSocket from 'ws'; new WebSocket(url)"),
    past('new WebSocket(url)'),
  ],
})

/** @param {string} code @param {string} [messageId] */
const unproxied = (code, messageId = 'bare') => ({ code, errors: [{ messageId }] })
const SPAWN = "import { spawn, execFile } from 'node:child_process'; "

tester.run('child-env', rules['child-env'], {
  valid: [
    `${SPAWN}spawn(file, args, { cwd, env: this.env.agentEnv() })`,
    `${SPAWN}execFile(file, args, { env, timeout }, done)`,
    `${SPAWN}spawn(file, args, { env: { ...base, ROOT: process.env.SystemRoot } })`,
    `${SPAWN}spawn(file, args, { ...options, detached: true })`,
    `${SPAWN}spawn(file, args, options)`,
    'this.context.spawn({ command, args })',
    "import type { spawn } from 'node:child_process'; let start: typeof spawn",
    "import { spawn } from './agent-process'; spawn(file, args)",
  ],
  invalid: [
    unproxied(`${SPAWN}spawn(file, args)`),
    unproxied(`${SPAWN}spawn(file, args, { cwd })`),
    unproxied(`${SPAWN}execFile(file, args, { timeout }, () => {})`),
    unproxied(`${SPAWN}spawn(file, args, { env: process.env })`),
    unproxied(`${SPAWN}spawn(file, args, { env: { ...process.env, LANG } })`),
    unproxied(`${SPAWN}spawn(file, args, { env: options.env ?? process.env })`),
    unproxied(`${SPAWN}const run = promisify(execFile)`),
    unproxied("import { spawn as start } from 'child_process'; start(file, [])"),
    unproxied("import * as child from 'node:child_process'; child.fork(file)"),
    unproxied('const env = this.env.ownEnv(agentId)', 'own'),
  ],
})

/** @param {string} code */
const bare = (code) => ({ code, errors: [{ messageId: 'bare' }] })

tester.run('no-bare-watch', rules['no-bare-watch'], {
  valid: [
    "import { watchUntilGone } from './watch-until-gone'; watchUntilGone(dir, {}, changed)",
    "import type { FSWatcher } from 'node:fs'; import { readFileSync, type watch } from 'node:fs'",
    "import fs from 'node:fs'; fs.readFileSync(file)",
    'const watch = this.options.watch; watch(dir, {}, changed)',
    "import { watch } from './git/watch'; watch(dir)",
    'function read(fs) { return fs.watch(dir) }',
  ],
  invalid: [
    bare("import { watch } from 'node:fs'"),
    bare("import { watch as fsWatch, type FSWatcher } from 'fs'"),
    bare("import { watch } from 'node:fs/promises'"),
    bare("export { watch } from 'node:fs'"),
    bare("import fs from 'node:fs'; fs.watch(dir, changed)"),
    bare("import * as fs from 'fs'; fs['watch'](dir, changed)"),
    bare("import fs from 'node:fs'; fs.promises.watch(dir)"),
    bare("import { promises } from 'node:fs'; promises.watch(dir)"),
    bare("import fs from 'node:fs'; const { watch } = fs"),
    bare("const { watch } = await import('node:fs')"),
    bare("require('fs').watch(dir, changed)"),
  ],
})

/** @param {string} code @param {string} messageId */
const loose = (code, messageId) => ({ code, errors: [{ messageId }] })

tester.run('one-beat', rules['one-beat'], {
  valid: [
    'const id = setBeatInterval(() => setNow(Date.now()), 1000)',
    'const poll = setInterval(() => void load(), 5000)',
    'const step = () => { cancel = nextLoopFrame(step) }',
    'const step = () => { place(); if (moving) requestAnimationFrame(step) }',
    'const step = () => { if (done) return; requestAnimationFrame(step) }',
    'requestAnimationFrame(() => setOpen(true))',
    'const once = { repeat: 2, iterations: 1 }',
  ],
  invalid: [
    loose('const id = setInterval(() => setNow(Date.now()), 1000)', 'timer'),
    loose('const tick = () => { setNow(Date.now()) }; window.setInterval(tick, 1000)', 'timer'),
    loose('const step = () => { requestAnimationFrame(step); draw() }', 'frames'),
    loose('function step() { draw(); frame = window.requestAnimationFrame(step) }', 'frames'),
    loose('element.animate(frames, { duration: 900, iterations: Infinity })', 'endless'),
    loose("const spin = { repeat: Infinity, ease: 'linear' }", 'endless'),
  ],
})
