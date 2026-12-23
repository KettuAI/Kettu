// @ts-check
// The computer a plugin's test runs on: files kept in memory, programs that a test answers for,
// and a repository whose answers it gives. Nothing here reads a disk or starts anything.

import { createHash } from 'node:crypto'

const READ_DEFAULT_BYTES = 256 * 1024
const READ_MAX_BYTES = 512 * 1024
const WATCH_MS = 200
const PLACE = ['project', 'session', 'setting', 'path']
const FIRST_COMMIT = '1'.repeat(40)
const NEXT_COMMIT = '2'.repeat(40)

/**
 * What the harness gives its parts.
 * @typedef {object} Harness
 * @property {string[]} permissions
 * @property {(permission: string) => void} need Throws when the plugin does not hold it.
 * @property {() => number} now
 * @property {(ms: number, callback: () => void) => void} later Runs on the test's clock.
 * @property {(event: string, payload: unknown) => Promise<unknown>} emit
 * @property {(key: string) => { type: string, value: unknown } | null} chosen What the user chose in
 *   a setting; null for one the manifest does not declare, and a value of undefined for a default.
 * @property {import('./testing.d.ts').PluginHarnessOptions} options
 *
 * @typedef {(...args: any[]) => any} Call
 */

/**
 * @param {unknown} value
 * @param {string[]} allowed
 * @param {string} [what]
 * @returns {Record<string, any>}
 */
function optionsOf(value, allowed, what = 'The options') {
  const given = value ?? {}
  if (typeof given !== 'object' || Array.isArray(given))
    throw new Error(`${what} must be an object`)
  for (const key of Object.keys(given)) {
    if (!allowed.includes(key)) throw new Error(`${what} has no option ${key.slice(0, 100)}`)
  }
  return /** @type {Record<string, any>} */ (given)
}

/**
 * @param {Record<string, any>} o
 * @param {string} key
 * @returns {string}
 */
function text(o, key) {
  if (typeof o[key] !== 'string' || o[key].trim() === '') throw new Error(`${key} must be text`)
  return o[key]
}

/**
 * @param {Record<string, any>} o
 * @param {string} key
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function whole(o, key, min, max, fallback) {
  const value = o[key] ?? fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be a whole number from ${min} to ${max}`)
  }
  return value
}

/**
 * @param {Record<string, any>} o
 * @param {string} key
 * @param {string[]} values
 * @param {string} fallback
 * @returns {string}
 */
function oneOf(o, key, values, fallback) {
  const value = o[key] ?? fallback
  if (!values.includes(value)) throw new Error(`${key} must be one of ${values.join(', ')}`)
  return value
}

const HOME = '/home/you'

/** @param {Record<string, any>} o */
function placeOf(o) {
  if (o.setting !== undefined) {
    if (o.project !== undefined || o.session !== undefined) {
      throw new Error('Name a project, a session or a setting, only one of them')
    }
    return 'setting'
  }
  if (o.project !== undefined && o.session !== undefined) {
    throw new Error('Name a project or a session, not both')
  }
  return o.project !== undefined ? 'project' : o.session !== undefined ? 'session' : null
}

/** @param {string} value */
function namesOf(value) {
  const names = value.split('/').filter((name) => name !== '' && name !== '.')
  if (names.includes('..')) throw new Error('path must not contain ..')
  return names
}

/** @param {Buffer} bytes */
const versionOf = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 32)

/**
 * A page of `all`, whose items have a `path`, after the path `cursor`.
 * @param {any[]} all
 * @param {number} limit
 * @param {string | null | undefined} cursor
 */
function pageAfter(all, limit, cursor) {
  const left = cursor ? all.filter((item) => item.path > cursor) : all
  const items = left.slice(0, limit)
  return { items, nextCursor: left.length > items.length ? items[items.length - 1].path : null }
}

/**
 * @typedef {object} Folder One project's or session's files, or those anywhere else.
 * @property {Record<string, string>} name How answers and events name it.
 * @property {Map<string, { bytes: Buffer, at: number }>} files
 * @property {Set<string>} made The folders made without a file in them.
 *
 * @typedef {object} Spot
 * @property {Folder} folder
 * @property {string} path
 * @property {string} shown
 * @property {{ key: string, root: string }} [chosen] The setting it is in, and where its folder is.
 */

/**
 * The program of the plugin's own.
 * @param {Harness} harness
 */
function computerNative({ need, emit, options }) {
  /** @type {import('./testing.d.ts').TestNative} */
  const native = {
    running: false,
    starts: 0,
    sent: [],
    async start() {
      if (native.running) return
      native.running = true
      native.starts++
      await options.nativeStart?.(native)
    },
    async say(message) {
      if (!native.running) throw new Error('The program does not run')
      await emit('native.message', { message: JSON.parse(JSON.stringify(message)) })
    },
    async exit(how = {}) {
      if (!native.running) return
      native.running = false
      const outcome = how.outcome ?? 'ended'
      await emit('native.exited', { exitCode: null, signal: null, ...how, outcome })
      if (outcome === 'restarting') await native.start()
    },
  }
  /** @param {any[]} args */
  const none = (args) => {
    need('native')
    if (args.some((arg) => arg !== undefined)) throw new Error('This call takes no arguments')
  }
  /** @type {Record<string, Call>} */
  const calls = {
    'native.start': async (...args) => {
      none(args)
      await native.start()
      return null
    },
    'native.stop': async (...args) => {
      none(args)
      await native.exit({ outcome: 'stopped' })
      return null
    },
    'native.send': async (message) => {
      need('native')
      const text = JSON.stringify(message)
      if (text === undefined) {
        throw new Error('Give the value to send: anything JSON can write')
      }
      if (!native.running) {
        throw new Error('The program does not run; start it with native.start')
      }
      native.sent.push(JSON.parse(text))
      await options.nativeSend?.(JSON.parse(text), native)
      return null
    },
  }
  return { calls, native }
}

/** @param {Harness} harness */
function computerFiles({ permissions, need, now, later, emit, options, chosen }) {
  /** @type {Map<string, Folder>} */
  const folders = new Map()
  /** @type {string[]} */
  const trashed = []
  /** @type {Map<string, { spot: Spot, changed: Set<string>, due: boolean }>} */
  const watches = new Map()
  let nextWatch = 1

  /**
   * @param {string} key
   * @param {Record<string, string>} name
   * @param {import('./testing.d.ts').TestFiles} [given]
   */
  const add = (key, name, given = {}) => {
    const files = Object.entries(given).map(
      ([at, content]) =>
        /** @type {const} */ ([
          namesOf(at.replace(/^~(?=\/)/, HOME)).join('/'),
          { bytes: Buffer.from(content), at: now() },
        ]),
    )
    folders.set(key, { name, files: new Map(files), made: new Set() })
  }
  for (const [project, given] of Object.entries(options.files?.projects ?? {})) {
    add(`project ${project}`, { project }, given)
  }
  for (const [session, given] of Object.entries(options.files?.sessions ?? {})) {
    add(`session ${session}`, { session }, given)
  }
  add('anywhere', {}, options.files?.anywhere)

  /**
   * A path in what the user chose in a setting, which is one of those anywhere else.
   * @param {Record<string, any>} o
   * @param {boolean} root
   * @returns {Spot}
   */
  const chosenSpot = (o, root) => {
    const key = text(o, 'setting')
    const setting = chosen(key)
    if (setting?.type !== 'folder' && setting?.type !== 'file') {
      throw new Error(`The plugin declares no folder or file setting "${key}"`)
    }
    const { type, value } = setting
    if (value === undefined) {
      throw new Error(`The setting "${key}" holds a ${type} the user did not choose`)
    }
    if (value === null || value === '') {
      throw new Error(`The user has chosen no ${type} in the setting "${key}"`)
    }
    const at = namesOf(String(value).replace(/^~(?=\/|$)/, HOME)).join('/')
    if (type === 'folder' && `${HOME}/`.startsWith(at === '' ? '/' : `/${at}/`)) {
      throw new Error(
        `The setting "${key}" holds the home folder or a whole disk: it opens nothing`,
      )
    }
    if (
      o.path !== undefined &&
      (typeof o.path !== 'string' || /^(?:[\\/~]|[A-Za-z]:)/.test(o.path))
    ) {
      throw new Error('path must be relative to the folder in the setting')
    }
    const below = namesOf(o.path ?? '').join('/')
    const cut = at.lastIndexOf('/') + 1
    const base = type === 'file' ? at.slice(0, Math.max(0, cut - 1)) : at
    const path = type === 'file' ? at.slice(cut) : below
    if (type === 'file' && below !== '' && below !== path) {
      throw new Error('The user chose a file in this setting: leave path out')
    }
    if (path === '' && !root) throw new Error('path must name a file or folder')
    if (path.split('/').some((name) => name.toLowerCase() === '.git')) {
      throw new Error(`${path} is in a .git folder, which only the git calls reach`)
    }
    return {
      folder: /** @type {Folder} */ (folders.get('anywhere')),
      path: [base, path].filter(Boolean).join('/'),
      shown: path || '.',
      chosen: { key, root: base },
    }
  }

  /**
   * @param {Record<string, any>} o
   * @param {{ root?: boolean, held?: string[] }} [settings]
   * @returns {Spot}
   */
  const spotOf = (o, { root = false, held = permissions } = {}) => {
    const place = placeOf(o)
    if (place === 'setting') return chosenSpot(o, root)
    const given = o.path ?? ''
    if (typeof given !== 'string') throw new Error('path must be text')
    if (place === null) {
      if (!/^(?:\/|~\/|[A-Za-z]:[\\/])/.test(given)) {
        throw new Error('Name a project or a session, and a path in it')
      }
      if (!held.includes('files.anywhere')) {
        throw new Error('A path outside the projects needs the permission files.anywhere')
      }
    } else if (/^(?:[\\/]|[A-Za-z]:)/.test(given)) {
      throw new Error('path must be relative to the project or session')
    }
    const folder = folders.get(place === null ? 'anywhere' : `${place} ${o[place]}`)
    if (!folder) throw new Error(`There is no such ${place}`)
    const names = namesOf(given.replace(/^~(?=\/)/, HOME))
    if (names.some((name) => name.toLowerCase() === '.git')) {
      throw new Error(`${given} is in a .git folder, which only the git calls reach`)
    }
    if (names.length === 0 && !root) throw new Error('path must name a file or folder')
    const path = names.join('/')
    return { folder, path, shown: place === null ? given : path || '.' }
  }

  /**
   * @param {Spot} spot
   * @param {string} path
   */
  const shownBelow = ({ folder, path: base, shown, chosen: within }, path) =>
    within
      ? path.slice(within.root === '' ? 0 : within.root.length + 1)
      : folder.name.project === undefined && folder.name.session === undefined
        ? shown.replace(/\/+$/, '') + path.slice(base.length)
        : path

  /** @param {Spot} spot */
  const isFolder = ({ folder, path, chosen: within }) =>
    path === '' ||
    path === within?.root ||
    folder.made.has(path) ||
    [...folder.files.keys(), ...folder.made].some((at) => at.startsWith(`${path}/`))

  /** @param {Spot} spot */
  const infoOf = (spot) => {
    const file = spot.folder.files.get(spot.path)
    if (!file && !isFolder(spot)) return null
    return {
      path: spot.shown,
      kind: file ? 'file' : 'folder',
      size: file ? file.bytes.length : null,
      modifiedAt: file?.at ?? now(),
      link: false,
    }
  }

  /** @param {Spot} spot */
  const fileAt = (spot) => {
    const file = spot.folder.files.get(spot.path)
    if (file) return file
    throw new Error(
      isFolder(spot) ? `${spot.shown} is a folder` : `There is nothing at ${spot.shown}`,
    )
  }

  /** @param {Folder} folder @param {string} path @param {string} shown */
  const checkAbove = (folder, path, shown) => {
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
      if (folder.files.has(path.slice(0, at))) {
        throw new Error(`${shown} goes through something that is not a folder`)
      }
    }
  }

  /**
   * The entries at and below a path: `[path, file]`, the file null for a folder that was made.
   * @param {Spot} spot
   * @returns {[string, { bytes: Buffer, at: number } | null][]}
   */
  const below = ({ folder, path }) =>
    [
      ...[...folder.files].map(([at, file]) => /** @type {[string, any]} */ ([at, file])),
      ...[...folder.made].map((at) => /** @type {[string, any]} */ ([at, null])),
    ].filter(([at]) => at === path || path === '' || at.startsWith(`${path}/`))

  /** @param {string} id */
  const tell = async (id) => {
    const watch = watches.get(id)
    if (!watch || watch.changed.size === 0) return
    const paths = [...watch.changed].sort()
    watch.changed.clear()
    await emit('files.changed', {
      watch: id,
      ...(watch.spot.chosen ? { setting: watch.spot.chosen.key } : watch.spot.folder.name),
      paths: paths.slice(0, 200),
      more: paths.length > 200,
    })
  }

  /**
   * Notes changed paths for the watches that cover them, which are told on the test's clock.
   * @param {Folder} folder
   * @param {string[]} paths
   */
  const changed = (folder, paths) => {
    for (const [id, watch] of watches) {
      if (watch.spot.folder !== folder) continue
      const { path: base } = watch.spot
      for (const path of paths) {
        if (base === '' || path === base || path.startsWith(`${base}/`)) {
          watch.changed.add(shownBelow(watch.spot, path))
        }
      }
      if (watch.changed.size === 0 || watch.due) continue
      watch.due = true
      later(WATCH_MS, () => {
        watch.due = false
        void tell(id)
      })
    }
  }

  /** @param {any} input */
  const pairOf = (input) => {
    const o = optionsOf(input, ['from', 'to', 'replace'])
    for (const key of ['from', 'to']) {
      if (o[key] === undefined) {
        throw new Error(`${key} must say where: { project, path } or { setting, path }`)
      }
    }
    const [from, to] = [o.from, o.to].map((at, index) =>
      spotOf(optionsOf(at, PLACE, index === 0 ? 'from' : 'to')),
    )
    return { from: /** @type {Spot} */ (from), to: /** @type {Spot} */ (to), replace: o.replace }
  }

  /** @param {any} input @param {boolean} keep Whether what is there stays. */
  const transfer = (input, keep) => {
    const { from, to, replace } = pairOf(input)
    const entries = below(from)
    if (entries.length === 0) throw new Error(`There is nothing at ${from.shown}`)
    const there = infoOf(to)
    if (there && !(replace === true && there.kind === 'file' && from.folder.files.has(from.path))) {
      throw new Error(`There is already something at ${to.shown}`)
    }
    if (from.folder === to.folder && to.path.startsWith(`${from.path}/`)) {
      throw new Error(`${to.shown} is inside the folder itself`)
    }
    checkAbove(to.folder, to.path, to.shown)
    const names = entries.map(([at]) => at)
    if (!keep) {
      for (const at of names) {
        from.folder.files.delete(at)
        from.folder.made.delete(at)
      }
      changed(from.folder, names)
    }
    const landed = entries.map(([at, file]) => {
      const next = to.path + at.slice(from.path.length)
      if (file) to.folder.files.set(next, { bytes: file.bytes, at: now() })
      else to.folder.made.add(next)
      return next
    })
    changed(to.folder, landed)
    return { path: to.shown }
  }

  /** @type {Record<string, Call>} */
  const calls = {
    'files.stat': (input) => {
      need('files.read')
      return infoOf(spotOf(optionsOf(input, PLACE), { root: true }))
    },
    'files.list': (input) => {
      need('files.read')
      const o = optionsOf(input, [...PLACE, 'recursive', 'limit', 'cursor'])
      const spot = spotOf(o, { root: true })
      const limit = whole(o, 'limit', 1, 5_000, 1_000)
      if (!isFolder(spot)) {
        throw new Error(
          infoOf(spot) ? `${spot.shown} is not a folder` : `There is nothing at ${spot.shown}`,
        )
      }
      const start = spot.path === '' ? 0 : spot.path.length + 1
      const paths = new Set(
        below(spot)
          .map(([at]) => at)
          .filter((at) => at.length > start)
          .map((at) => {
            const end = at.indexOf('/', start)
            return o.recursive === true || end < 0 ? at : at.slice(0, end)
          }),
      )
      const all = [...paths].sort().map((path) => {
        const shown = shownBelow(spot, path)
        const info = infoOf({ folder: spot.folder, path, shown })
        return o.recursive === true ? { path: shown, kind: info?.kind } : info
      })
      const { items, nextCursor } = pageAfter(all, limit, o.cursor)
      return { entries: items, nextCursor, more: false }
    },
    'files.read': (input) => {
      need('files.read')
      const o = optionsOf(input, [...PLACE, 'as', 'offset', 'length'])
      const spot = spotOf(o)
      const { bytes } = fileAt(spot)
      const as = oneOf(o, 'as', ['text', 'base64'], 'text')
      const offset = whole(o, 'offset', 0, Number.MAX_SAFE_INTEGER, 0)
      let end = offset + whole(o, 'length', 1, READ_MAX_BYTES, READ_DEFAULT_BYTES)
      if (as === 'text') {
        // Only whole characters.
        while (end < bytes.length && end > offset && (bytes[end] ?? 0) >> 6 === 2) end--
      }
      const part = bytes.subarray(offset, end)
      let content
      try {
        content =
          as === 'text'
            ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(part)
            : part.toString('base64')
      } catch {
        throw new Error(`${spot.shown} is not UTF-8 text: read it with as: 'base64'`)
      }
      return {
        path: spot.shown,
        size: bytes.length,
        offset,
        nextOffset: end < bytes.length ? end : null,
        version: versionOf(bytes),
        [as]: content,
      }
    },
    'files.write': (input) => {
      need('files.write')
      const o = optionsOf(input, [...PLACE, 'text', 'base64', 'mode', 'version'])
      const spot = spotOf(o)
      const mode = oneOf(o, 'mode', ['replace', 'create', 'append'], 'replace')
      if ((o.text === undefined) === (o.base64 === undefined)) {
        throw new Error('Give the content as text or as base64, one of the two')
      }
      const given =
        o.text === undefined ? Buffer.from(o.base64, 'base64') : Buffer.from(o.text, 'utf8')
      const there = spot.folder.files.get(spot.path)
      if (!there && isFolder(spot)) throw new Error(`${spot.shown} is a folder`)
      if (there && mode === 'create') throw new Error(`There is already something at ${spot.shown}`)
      if (o.version !== undefined && (!there || versionOf(there.bytes) !== o.version)) {
        throw new Error(`${spot.shown} changed since it was read: read it again`)
      }
      checkAbove(spot.folder, spot.path, spot.shown)
      const bytes = mode === 'append' && there ? Buffer.concat([there.bytes, given]) : given
      spot.folder.files.set(spot.path, { bytes, at: now() })
      changed(spot.folder, [spot.path])
      return { path: spot.shown, size: bytes.length, version: versionOf(bytes) }
    },
    'files.mkdir': (input) => {
      need('files.write')
      const spot = spotOf(optionsOf(input, PLACE))
      if (spot.folder.files.has(spot.path)) {
        throw new Error(`There is already a file at ${spot.shown}`)
      }
      if (isFolder(spot)) return { path: spot.shown, created: false }
      checkAbove(spot.folder, spot.path, spot.shown)
      spot.folder.made.add(spot.path)
      changed(spot.folder, [spot.path])
      return { path: spot.shown, created: true }
    },
    'files.move': (input) => {
      need('files.write')
      return transfer(input, false)
    },
    'files.copy': (input) => {
      need('files.write')
      need('files.read')
      return transfer(input, true)
    },
    'files.delete': (input) => {
      need('files.write')
      const spot = spotOf(optionsOf(input, PLACE))
      const names = below(spot).map(([at]) => at)
      if (names.length === 0) return { deleted: false }
      for (const at of names) {
        spot.folder.files.delete(at)
        spot.folder.made.delete(at)
      }
      trashed.push(spot.shown)
      changed(spot.folder, names)
      return { deleted: true }
    },
    'files.search': (input) => {
      need('files.read')
      const o = optionsOf(input, [...PLACE, 'query', 'in', 'limit', 'cursor'])
      const spot = spotOf(o, { root: true })
      const query = text(o, 'query').toLowerCase()
      const names = oneOf(o, 'in', ['names', 'content'], 'content') === 'names'
      const limit = whole(o, 'limit', 1, 1_000, 200)
      const found = below(spot)
        .filter(([, file]) => file !== null)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([at, file]) => {
          const path = shownBelow(spot, at)
          if (names) return at.toLowerCase().includes(query) ? [{ path }] : []
          return String(file?.bytes)
            .split('\n')
            .map((line, index) => ({ path, line: index + 1, text: line }))
            .filter((line) => line.text.toLowerCase().includes(query))
        })
      const from = Number(o.cursor ?? 0)
      const matches = found.slice(from, from + limit)
      const next = from + matches.length
      return { matches, nextCursor: next < found.length ? String(next) : null, more: false }
    },
    'files.watch': (input) => {
      need('files.read')
      const spot = spotOf(optionsOf(input, PLACE), { root: true })
      if (!infoOf(spot)) throw new Error(`There is nothing at ${spot.shown}`)
      const watch = `watch-${nextWatch++}`
      watches.set(watch, { spot, changed: new Set(), due: false })
      return { watch }
    },
    'files.unwatch': (input) => {
      need('files.read')
      return { stopped: watches.delete(text(optionsOf(input, ['watch']), 'watch')) }
    },
  }

  // A test sees every file, whatever the plugin may.
  const held = ['files.anywhere']
  /** @type {import('./testing.d.ts').PluginTestFiles} */
  const files = {
    text: (at) => files.bytes(at)?.toString() ?? null,
    bytes(at) {
      const { folder, path } = spotOf(at, { held })
      return folder.files.get(path)?.bytes ?? null
    },
    async change(at, content) {
      const { folder, path } = spotOf(at, { held })
      if (content === null) folder.files.delete(path)
      else folder.files.set(path, { bytes: Buffer.from(content), at: now() })
      changed(folder, [path])
      for (const id of [...watches.keys()]) await tell(id)
    },
    trashed,
  }
  /** The user chose something else in a setting: what was watched there is not any more. */
  const settingChanged = (/** @type {string} */ key) => {
    for (const [id, { spot }] of watches) if (spot.chosen?.key === key) watches.delete(id)
  }
  return { calls, files, settingChanged }
}

/** @param {Harness} harness */
function computerPrograms({ need, now, emit, options }) {
  /** @type {import('./testing.d.ts').RecordedCommand[]} */
  const commands = []
  /** @type {import('./testing.d.ts').TestProgram[]} */
  const programs = []

  /**
   * @param {any} input
   * @param {string[]} more
   */
  const programOf = (input, more) => {
    need('process.run')
    const known = ['command', 'args', 'project', 'session', 'cwd', 'env', 'shell']
    const o = optionsOf(input, [...known, ...more])
    text(o, 'command')
    const args = o.args ?? []
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new Error('args must be a list of texts, one for each argument')
    }
    if (o.shell === true && args.length > 0) {
      throw new Error('With shell: true the whole line goes in command, without args')
    }
    const place = placeOf(o)
    if (o.cwd !== undefined && place === null && !/^(?:\/|[A-Za-z]:[\\/])/.test(o.cwd)) {
      throw new Error('A relative cwd needs the project or the session it is in')
    }
    commands.push(/** @type {any} */ (o))
    return /** @type {any} */ (o)
  }

  /** @param {any} o */
  const running = (o) => {
    const program = programs.find((item) => item.id === o.id && item.running)
    if (!program) throw new Error('No program of this plugin with this id is running')
    return program
  }

  /** @type {Record<string, Call>} */
  const calls = {
    'process.run': async (input) => {
      const o = programOf(input, ['input', 'timeoutMs'])
      whole(o, 'timeoutMs', 1, 600_000, 60_000)
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        stdoutCut: 0,
        stderrCut: 0,
        durationMs: 0,
        ...(await options.processRun?.(o)),
      }
    },
    'process.start': async (input) => {
      const o = programOf(input, [])
      const id = `program-${programs.length + 1}`
      /** @type {import('./testing.d.ts').TestProgram} */
      const program = {
        id,
        pid: 1_000 + programs.length,
        options: o,
        startedAt: now(),
        running: true,
        input: '',
        inputEnded: false,
        async output(content, stream = 'stdout') {
          await emit('process.output', { id, stream, text: content })
        },
        async exit(exitCode = 0, signal = null) {
          if (!program.running) return
          program.running = false
          await emit('process.exit', { id, exitCode: signal === null ? exitCode : null, signal })
        },
      }
      programs.push(program)
      await options.processStart?.(program)
      return { id, pid: program.pid }
    },
    'process.write': (input) => {
      need('process.run')
      const o = optionsOf(input, ['id', 'text', 'base64', 'end'])
      const program = running(o)
      if (program.inputEnded) throw new Error('The input of this program was ended')
      program.input += o.base64 === undefined ? (o.text ?? '') : Buffer.from(o.base64, 'base64')
      program.inputEnded = o.end === true
      return null
    },
    'process.kill': async (input) => {
      need('process.run')
      const o = optionsOf(input, ['id', 'signal'])
      const signals = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGKILL']
      const signal = oneOf(o, 'signal', signals, 'SIGTERM')
      await running(o).exit(0, signal)
      return null
    },
    'process.list': () => {
      need('process.run')
      return programs
        .filter((program) => program.running)
        .map(({ id, pid, startedAt, options: { command, args = [] } }) => ({
          id,
          pid,
          command: [command, ...args].join(' '),
          startedAt,
        }))
    },
  }
  return { calls, commands, programs }
}

const CLEAN = {
  files: 0,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  conflicted: 0,
  insertions: 0,
  deletions: 0,
}

/** @param {Harness} harness */
function computerGit({ need, now, options }) {
  /** @type {import('./testing.d.ts').RecordedGitCall[]} */
  const gitCalls = []
  let branch = 'main'
  let commit = FIRST_COMMIT
  /** @type {Record<string, any> | null} */
  let pullRequest = null

  const status = () => ({
    branch,
    commit,
    detached: false,
    folder: '',
    upstream: { name: `origin/${branch}`, ahead: 0, behind: 0 },
    base: null,
    defaultBranch: 'main',
    changes: CLEAN,
    operation: null,
    remote: {
      name: 'origin',
      url: 'https://github.com/example/app.git',
      owner: 'example',
      repo: 'app',
    },
    push: { remote: 'origin', branch, first: false },
    fetchedAt: null,
  })

  /** @param {any} given */
  const asked = async (given) => {
    const own = options.git?.['git.status']
    return typeof own === 'function' ? own(given) : own === undefined ? status() : own
  }
  /** @param {any} o */
  const done = async ({ project, session, in: folder }) => ({
    status: await asked({ project, session, in: folder }),
    log: '',
  })
  /** @param {any} o @param {string} key */
  const branchTo = async (o, key) => {
    branch = text(o, key)
    return done(o)
  }

  /** @type {Record<string, [permission: string, keys: string[], answer: (o: any) => unknown]>} */
  const known = {
    'git.status': ['git.read', [], status],
    'git.branches': [
      'git.read',
      [],
      () => ({
        branches: [{ name: branch, commit, committedAt: now(), current: true, inWorktree: false }],
        remoteBranches: [],
        remotes: [status().remote],
      }),
    ],
    'git.changes': [
      'git.read',
      ['commit', 'limit', 'cursor'],
      () => ({ files: [], nextCursor: null }),
    ],
    'git.diff': [
      'git.read',
      ['path', 'oldPath', 'commit'],
      (o) => {
        throw new Error(`${text(o, 'path')} has not changed`)
      },
    ],
    'git.log': ['git.read', ['all', 'limit', 'cursor'], () => ({ commits: [], nextCursor: null })],
    'git.pullRequest': ['git.read', ['number'], () => pullRequest],
    'git.commit': [
      'git.write',
      ['message', 'paths'],
      async (o) => {
        text(o, 'message')
        commit = NEXT_COMMIT
        return { commit, ...(await done(o)) }
      },
    ],
    'git.push': ['git.write', ['remote'], done],
    'git.pull': ['git.write', [], done],
    'git.fetch': ['git.write', [], done],
    'git.switch': ['git.write', ['branch'], (o) => branchTo(o, 'branch')],
    'git.createBranch': ['git.write', ['branch'], (o) => branchTo(o, 'branch')],
    'git.discard': [
      'git.write',
      ['paths'],
      (o) => {
        if (!Array.isArray(o.paths) || o.paths.length === 0) {
          throw new Error('paths must name the changed files to put back')
        }
        return done(o)
      },
    ],
    'git.stash': [
      'git.write',
      ['action', 'message', 'untracked', 'stash', 'commit'],
      (o) => {
        const actions = ['save', 'list', 'apply', 'pop', 'drop']
        const action = oneOf(o, 'action', actions, '')
        if (action === 'list') return { stashes: [] }
        if (action !== 'save') text(o, 'stash')
        return done(o)
      },
    ],
    'git.createPullRequest': [
      'git.write',
      ['title', 'body', 'base', 'draft'],
      (o) => {
        const existing = pullRequest !== null
        pullRequest ??= {
          url: 'https://github.com/example/app/pull/1',
          owner: 'example',
          repo: 'app',
          number: 1,
          title: text(o, 'title'),
          state: o.draft === true ? 'draft' : 'open',
          head: branch,
          base: o.base ?? 'main',
          commit,
          author: 'you',
          checks: { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] },
          review: null,
          mergeable: 'clean',
          additions: 0,
          deletions: 0,
          changedFiles: 0,
          createdAt: now(),
          updatedAt: now(),
          mergedAt: null,
          closedAt: null,
        }
        return { ...pullRequest, existing }
      },
    ],
    'git.mergePullRequest': [
      'git.write',
      ['method', 'commit'],
      () => {
        if (!pullRequest) throw new Error('The current branch has no pull request')
        pullRequest = { ...pullRequest, state: 'merged', mergedAt: now(), closedAt: now() }
        return pullRequest
      },
    ],
  }

  /** @type {Record<string, Call>} */
  const calls = Object.fromEntries(
    Object.entries(known).map(([name, [permission, keys, answer]]) => [
      name,
      async (/** @type {unknown} */ input) => {
        need(permission)
        const o = optionsOf(input, ['project', 'session', 'in', ...keys])
        if (placeOf(o) === null) throw new Error('Name a project or a session')
        gitCalls.push(/** @type {any} */ ({ call: name, options: o }))
        const own = /** @type {any} */ (options.git)?.[name]
        if (own === undefined) return answer(o)
        return typeof own === 'function' ? own(o) : own
      },
    ]),
  )
  return { calls, gitCalls }
}

/**
 * The calls of `files.*`, `process.*` and `git.*`, and what a test looks at.
 *
 * @param {Harness} harness
 */
export function testComputer(harness) {
  const { calls: fileCalls, files, settingChanged } = computerFiles(harness)
  const { calls: programCalls, commands, programs } = computerPrograms(harness)
  const { calls: nativeCalls, native } = computerNative(harness)
  const { calls: repositoryCalls, gitCalls } = computerGit(harness)
  return {
    calls: { ...fileCalls, ...programCalls, ...nativeCalls, ...repositoryCalls },
    files,
    settingChanged,
    commands,
    programs,
    native,
    gitCalls,
  }
}
