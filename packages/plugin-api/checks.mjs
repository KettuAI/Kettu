// @ts-check
// What the calls of the plugin API take. Kettu checks a script's options with these functions, and
// so does the test harness beside this file, so a call one of them refuses is refused by the other
// with the same words. Nothing here knows the user's computer: whether a project, a session or an
// agent is there is for the side that has them.

/** @typedef {Record<string, unknown>} Args */

const NAME_CHARS = 4_096
export const PATH_CHARS = 4_096
const CURSOR_CHARS = 8_192
const ID_CHARS = 200
const KEY_CHARS = 500
const MESSAGE_CHARS = 100_000
const TITLE_CHARS = 120
const OPTION_CHARS = 200
const MODE_CHARS = 64
const TIME_MAX = 8_640_000_000_000_000

/** The most bytes `files.read` gives at once, and how many without `length`. */
export const READ_MAX_BYTES = 512 * 1024
export const READ_DEFAULT_BYTES = 256 * 1024
export const SIGNALS = /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGKILL'])
export const SESSION_ORIGINS = /** @type {const} */ ([
  'user',
  'subagent',
  'routine',
  'task',
  'bot_main',
  'bot_work',
])

// ---- One value -----------------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @param {readonly string[]} allowed
 * @param {string} [what]
 * @returns {Readonly<Args>}
 */
export function options(value, allowed, what = 'The options') {
  const given = value ?? {}
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error(`${what} must be an object`)
  }
  for (const key of Object.keys(given)) {
    if (!allowed.includes(key)) throw new Error(`${what} has no option ${key.slice(0, 100)}`)
  }
  return /** @type {Args} */ (given)
}

/**
 * @param {Readonly<Args>} o
 * @param {string} key
 * @param {number} max
 * @returns {string}
 */
export function text(o, key, max) {
  const value = o[key]
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new Error(`${key} must be non-blank text of at most ${max} characters`)
  }
  return value
}

/**
 * @param {Readonly<Args>} o
 * @param {string} key
 * @param {number} max
 * @returns {string | undefined}
 */
export function optionalText(o, key, max) {
  return o[key] === undefined ? undefined : text(o, key, max)
}

/**
 * @param {Readonly<Args>} o
 * @param {string} key
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function whole(o, key, min, max, fallback) {
  const value = o[key]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be a whole number from ${min} to ${max}`)
  }
  return value
}

/**
 * @param {Readonly<Args>} o
 * @param {string} key
 * @returns {boolean}
 */
export function flag(o, key) {
  const value = o[key]
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`${key} must be true or false`)
  }
  return value === true
}

/**
 * @template {string} T
 * @param {Readonly<Args>} o
 * @param {string} key
 * @param {readonly T[]} values
 * @returns {T | undefined}
 */
export function oneOf(o, key, values) {
  const value = o[key]
  if (value === undefined) return undefined
  if (!(/** @type {readonly unknown[]} */ (values).includes(value))) {
    throw new Error(`${key} must be one of ${values.join(', ')}`)
  }
  return /** @type {T} */ (value)
}

/**
 * A list of some of `values`, each once; `fallback` when it was left out.
 * @template {string} T
 * @param {Readonly<Args>} o
 * @param {string} key
 * @param {readonly T[]} values
 * @param {readonly T[]} fallback
 * @returns {ReadonlySet<T>}
 */
export function someOf(o, key, values, fallback) {
  const value = o[key]
  if (value === undefined) return new Set(fallback)
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => !(/** @type {readonly unknown[]} */ (values).includes(item)))
  ) {
    throw new Error(`${key} must be a list of one or more of ${values.join(', ')}`)
  }
  return new Set(/** @type {T[]} */ (value))
}

/**
 * A list of at most `most` texts, or undefined when it was left out.
 * @param {Readonly<Args>} o
 * @param {string} key
 * @param {number} most
 * @param {number} max
 * @returns {string[] | undefined}
 */
export function texts(o, key, most, max) {
  const value = o[key]
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > most ||
    !value.every((item) => typeof item === 'string' && item !== '' && item.length <= max)
  ) {
    throw new Error(`${key} must be a list of 1 to ${most} texts`)
  }
  return value
}

/**
 * The `cursor` of a call that pages. Null, the `nextCursor` of a last page, means left out, so a
 * loop can start with it.
 * @param {Readonly<Args>} o
 * @param {number} max
 * @returns {string | undefined}
 */
const cursorText = (o, max) => (o.cursor === null ? undefined : optionalText(o, 'cursor', max))

/** @param {Readonly<Args>} o */
const cursorIn = (o) => cursorText(o, CURSOR_CHARS) ?? null

/**
 * The cursor of a list whose cursors count its items.
 * @param {string | null | undefined} cursor
 * @returns {number}
 */
function countedCursor(cursor) {
  if (cursor === null || cursor === undefined) return 0
  if (!/^\d{1,9}$/.test(cursor)) {
    throw new Error('cursor must be the nextCursor of the answer before')
  }
  return Number(cursor)
}

// ---- Where a call works --------------------------------------------------------------------------

export const PLACE_KEYS = /** @type {const} */ (['project', 'session'])
/** For the file calls, which also take what the user chose in a setting. */
export const FILE_PLACE_KEYS = /** @type {const} */ ([...PLACE_KEYS, 'setting'])

/**
 * The one place the options name; null when they name none.
 * @param {Readonly<Args>} o
 * @returns {{ kind: 'project' | 'session' | 'setting', name: string } | null}
 */
export function placeOf(o) {
  if (o.setting !== undefined) {
    if (o.project !== undefined || o.session !== undefined) {
      throw new Error('Name a project, a session or a setting, only one of them')
    }
    return { kind: 'setting', name: text(o, 'setting', NAME_CHARS) }
  }
  const project = optionalText(o, 'project', NAME_CHARS)
  const session = optionalText(o, 'session', NAME_CHARS)
  if (project !== undefined && session !== undefined) {
    throw new Error('Name a project or a session, not both')
  }
  if (project !== undefined) return { kind: 'project', name: project }
  return session === undefined ? null : { kind: 'session', name: session }
}

/**
 * The `path` of a file call; '' when it was left out.
 * @param {Readonly<Args>} o
 * @returns {string}
 */
export function pathOf(o) {
  const value = o.path
  if (value !== undefined && (typeof value !== 'string' || value.length > PATH_CHARS)) {
    throw new Error(`path must be text of at most ${PATH_CHARS} characters`)
  }
  const given = value ?? ''
  if (given.includes('\0')) throw new Error('path must not contain a NUL character')
  return given
}

/**
 * Refuses a path that does not start in the place its call names.
 * @param {string} given
 * @param {boolean} windows
 */
export function checkRelative(given, windows) {
  if ((windows ? /^(?:[\\/]|[A-Za-z]:[\\/])/ : /^\//).test(given)) {
    throw new Error(
      'path must be relative to the project, session or setting; leave those out for an absolute path',
    )
  }
}

/**
 * Refuses a path without a place, unless it is absolute and the plugin may use files anywhere.
 * @param {string} given
 * @param {boolean} absolute
 * @param {readonly string[]} permissions
 */
export function checkAnywhere(given, absolute, permissions) {
  if (!absolute) {
    throw new Error(
      given === ''
        ? 'Name a project or a session, and a path in it'
        : 'Name the project or the session the path is in',
    )
  }
  if (!permissions.includes('files.anywhere')) {
    throw new Error(
      'A path outside the projects needs the permission files.anywhere; name a project or a session and a path in it',
    )
  }
}

const RESERVED =
  /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i

/** @param {string} value */
function hasControl(value) {
  for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) < 0x20) return true
  return false
}

/**
 * A path's segments, or an error for one that the platform would read as something else.
 * @param {string} value
 * @param {boolean} windows
 * @returns {string[]}
 */
export function segments(value, windows) {
  const parts = value.split(windows ? /[\\/]/ : '/').filter((part) => part !== '' && part !== '.')
  for (const part of parts) {
    if (part === '..') throw new Error('path must not contain ..')
    if (!windows) continue
    // A colon names a drive or a stream of the file, and Windows drops a dot or space at the end.
    if (/[<>:"|?*]/.test(part) || hasControl(part) || /[. ]$/.test(part) || RESERVED.test(part)) {
      throw new Error(`path has a name Windows does not take: ${part.slice(0, 100)}`)
    }
  }
  return parts
}

/**
 * The options of a file call with where it works, both checked.
 * @param {unknown} value
 * @param {readonly string[]} [more]
 * @param {string} [what]
 */
function atPlace(value, more = [], what) {
  const o = options(value, [...FILE_PLACE_KEYS, 'path', ...more], what)
  pathOf(o)
  placeOf(o)
  return o
}

// ---- Files ---------------------------------------------------------------------------------------

/** @param {unknown} value */
function pairOf(value) {
  const o = options(value, ['from', 'to', 'replace'])
  /** @param {'from' | 'to'} key */
  const spot = (key) => {
    if (o[key] === undefined) {
      throw new Error(
        `${key} must say where: { project, path }, { session, path } or { setting, path }`,
      )
    }
    return atPlace(o[key], [], key)
  }
  return { from: spot('from'), to: spot('to'), replace: flag(o, 'replace') }
}

/** @param {Readonly<Args>} o @returns {Buffer} */
function contentOf(o) {
  if ((o.text === undefined) === (o.base64 === undefined)) {
    throw new Error('Give the content as text or as base64, one of the two')
  }
  if (o.text !== undefined) {
    if (typeof o.text !== 'string') throw new Error('text must be text')
    return Buffer.from(o.text, 'utf8')
  }
  if (typeof o.base64 !== 'string') throw new Error('base64 must be text')
  const bytes = Buffer.from(o.base64, 'base64')
  if (bytes.toString('base64') !== o.base64) throw new Error('base64 is not valid base64')
  return bytes
}

export const files = {
  /** Of `files.stat`, `files.mkdir`, `files.delete` and `files.watch`. @param {unknown} value */
  at: (value) => ({ o: atPlace(value) }),
  /** @param {unknown} value */
  list(value) {
    const o = atPlace(value, ['recursive', 'limit', 'cursor'])
    return {
      o,
      limit: whole(o, 'limit', 1, 5_000, 1_000),
      cursor: cursorIn(o),
      recursive: flag(o, 'recursive'),
    }
  },
  /** @param {unknown} value */
  read(value) {
    const o = atPlace(value, ['as', 'offset', 'length'])
    return {
      o,
      as: oneOf(o, 'as', /** @type {const} */ (['text', 'base64'])) ?? 'text',
      offset: whole(o, 'offset', 0, Number.MAX_SAFE_INTEGER, 0),
      length: whole(o, 'length', 1, READ_MAX_BYTES, READ_DEFAULT_BYTES),
    }
  },
  /** @param {unknown} value */
  write(value) {
    const o = atPlace(value, ['text', 'base64', 'mode', 'version'])
    const modes = /** @type {const} */ (['replace', 'create', 'append'])
    const mode = oneOf(o, 'mode', modes) ?? 'replace'
    const version = optionalText(o, 'version', 200)
    if (mode === 'create' && version !== undefined) {
      throw new Error("version is for a file that is there: leave it out with mode 'create'")
    }
    return { o, mode, version, bytes: contentOf(o) }
  },
  /** Of `files.move` and `files.copy`. */
  pair: pairOf,
  /** @param {unknown} value */
  search(value) {
    const o = atPlace(value, ['query', 'in', 'limit', 'cursor'])
    const query = text(o, 'query', 1_000)
    if (/[\r\n\0]/.test(query)) throw new Error('query must be one line')
    const limit = whole(o, 'limit', 1, 1_000, 200)
    const cursor = cursorIn(o)
    const names = oneOf(o, 'in', ['names', 'content']) === 'names'
    // Names go on after the last one, content after a count.
    return { o, query, limit, cursor, names, from: names ? 0 : countedCursor(cursor) }
  },
  /** @param {unknown} value */
  unwatch: (value) => ({ watch: text(options(value, ['watch']), 'watch', 100) }),
}

// ---- Programs ------------------------------------------------------------------------------------

const PROGRAM_KEYS = [...PLACE_KEYS, 'command', 'args', 'cwd', 'env', 'shell']
const ARGS_MAX = 10_000
const ENV_MAX = 1_000

/** @param {Readonly<Args>} o @returns {string[]} */
function argsOf({ args }) {
  if (args === undefined) return []
  if (
    !Array.isArray(args) ||
    args.length > ARGS_MAX ||
    args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))
  ) {
    throw new Error(`args must be a list of at most ${ARGS_MAX} texts, one for each argument`)
  }
  return args
}

/** @param {Readonly<Args>} o @returns {Record<string, string>} */
function envOf({ env }) {
  if (env === undefined) return {}
  if (typeof env !== 'object' || env === null || Array.isArray(env)) {
    throw new Error('env must be an object of names and texts')
  }
  const entries = Object.entries(env)
  if (entries.length > ENV_MAX) throw new Error(`env must have at most ${ENV_MAX} names`)
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][\w.()-]*$/.test(name)) {
      throw new Error(`env has a name no program takes: ${name.slice(0, 100)}`)
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error(`env.${name.slice(0, 100)} must be text`)
    }
  }
  return Object.fromEntries(entries)
}

/** @param {unknown} value @param {readonly string[]} [more] */
function programOf(value, more = []) {
  const o = options(value, [...PROGRAM_KEYS, ...more])
  const command = text(o, 'command', 32_768)
  if (command.includes('\0')) throw new Error('command must not contain a NUL character')
  const shell = flag(o, 'shell')
  const args = argsOf(o)
  if (shell && args.length > 0) {
    throw new Error('With shell: true the whole line goes in command, without args')
  }
  const env = envOf(o)
  const cwd = optionalText(o, 'cwd', PATH_CHARS)
  if (cwd?.includes('\0')) throw new Error('cwd must not contain a NUL character')
  placeOf(o)
  return { o, command, args, shell, env, cwd }
}

export const programs = {
  /** Of `process.start`. @param {unknown} value */
  start: (value) => programOf(value),
  /** @param {unknown} value */
  run(value) {
    const program = programOf(value, ['input', 'timeoutMs'])
    const { input } = program.o
    if (input !== undefined && typeof input !== 'string') throw new Error('input must be text')
    return { ...program, input, timeoutMs: whole(program.o, 'timeoutMs', 1, 600_000, 60_000) }
  },
  /**
   * What goes into a running program: `bytes` is null when only its input ends.
   * @param {unknown} value
   */
  write(value) {
    const o = options(value, ['id', 'text', 'base64', 'end'])
    const end = flag(o, 'end')
    const id = text(o, 'id', 100)
    if (o.text !== undefined && o.base64 !== undefined) {
      throw new Error('Give the input as text or as base64, one of the two')
    }
    const input = o.text ?? o.base64
    if (input === undefined) {
      if (!end) throw new Error('Give the input as text or as base64, or end: true')
      return { id, bytes: null, end }
    }
    if (typeof input !== 'string') throw new Error('The input must be text')
    return { id, bytes: Buffer.from(input, o.text === undefined ? 'base64' : 'utf8'), end }
  },
  /** @param {unknown} value */
  kill(value) {
    const o = options(value, ['id', 'signal'])
    return { signal: oneOf(o, 'signal', SIGNALS) ?? 'SIGTERM', id: text(o, 'id', 100) }
  },
}

// ---- Git -----------------------------------------------------------------------------------------

const PATHS_MAX = 5_000
const BODY_CHARS = 200_000

/**
 * A path as Git gives it: from the repository's top folder, with `/`.
 * @param {string} value
 * @param {string} key
 */
function repositoryPath(value, key) {
  if (
    value.includes('\0') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    value.split(/[\\/]/).some((part) => part === '..' || part.toLowerCase() === '.git')
  ) {
    throw new Error(
      `${key} must be a path from the repository's top folder, as git.changes gives it`,
    )
  }
  return value
}

/** @param {Readonly<Args>} o @returns {string[] | null} */
function pathsOf({ paths }) {
  if (paths === undefined) return null
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > PATHS_MAX) {
    throw new Error(`paths must be a list of 1 to ${PATHS_MAX} paths, as git.changes gives them`)
  }
  return [
    ...new Set(
      paths.map((item, index) => {
        const key = `paths[${index}]`
        return repositoryPath(text({ [key]: item }, key, PATH_CHARS), key)
      }),
    ),
  ]
}

/** @param {Readonly<Args>} o */
function commitOf(o) {
  const value = optionalText(o, 'commit', 64)
  if (value !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) {
    throw new Error('commit must be a full commit id, as git.log gives it')
  }
  return value
}

/** @param {Readonly<Args>} o */
const countIn = (o) => countedCursor(cursorText(o, 20))

/**
 * What each call takes beside the repository, as it reads it.
 * @template T
 * @param {readonly string[]} keys
 * @param {(o: Readonly<Args>) => T} read
 */
const gitCall = (keys, read) => (/** @type {unknown} */ value) => {
  const o = options(value, [...PLACE_KEYS, 'in', ...keys])
  // `path` names a file in several calls, so the repository below a project goes by `in`.
  const place = { project: o.project, session: o.session, path: o.in }
  if (placeOf(place) === null) throw new Error('Name a project or a session')
  pathOf(place)
  return { o, place, ...read(o) }
}
const none = () => ({})
/** @param {Readonly<Args>} o */
const branchIn = (o) => ({ branch: text(o, 'branch', 250) })

export const git = {
  'git.status': gitCall([], none),
  'git.branches': gitCall([], none),
  'git.changes': gitCall(['commit', 'limit', 'cursor'], (o) => ({
    commit: commitOf(o),
    limit: whole(o, 'limit', 1, 2_000, 500),
    from: countIn(o),
  })),
  'git.diff': gitCall(['path', 'oldPath', 'commit'], (o) => {
    const path = repositoryPath(text(o, 'path', PATH_CHARS), 'path')
    const oldPath = optionalText(o, 'oldPath', PATH_CHARS)
    if (oldPath !== undefined) repositoryPath(oldPath, 'oldPath')
    return { path, oldPath, commit: commitOf(o) }
  }),
  'git.log': gitCall(['all', 'limit', 'cursor'], (o) => ({
    limit: whole(o, 'limit', 1, 200, 50),
    from: countIn(o),
    all: flag(o, 'all'),
  })),
  'git.pullRequest': gitCall(['number'], (o) => ({
    number: o.number === undefined ? undefined : whole(o, 'number', 1, 1_000_000_000, 1),
  })),
  'git.commit': gitCall(['message', 'paths'], (o) => ({
    message: text(o, 'message', MESSAGE_CHARS),
    paths: pathsOf(o),
  })),
  'git.push': gitCall(['remote'], (o) => ({ remote: optionalText(o, 'remote', 200) })),
  'git.pull': gitCall([], none),
  'git.fetch': gitCall([], none),
  'git.switch': gitCall(['branch'], branchIn),
  'git.createBranch': gitCall(['branch'], branchIn),
  'git.discard': gitCall(['paths'], (o) => {
    const paths = pathsOf(o)
    if (!paths) throw new Error('paths must name the changed files to put back')
    return { paths }
  }),
  'git.stash': gitCall(['action', 'message', 'untracked', 'stash', 'commit'], (o) => {
    const actions = /** @type {const} */ (['save', 'list', 'apply', 'pop', 'drop'])
    const action = oneOf(o, 'action', actions)
    if (!action) throw new Error(`action must be one of ${actions.join(', ')}`)
    const one = action !== 'list' && action !== 'save'
    const stash = one ? text(o, 'stash', 100) : ''
    if (one && !/^stash@\{(?:0|[1-9]\d{0,5})\}$/.test(stash)) {
      throw new Error('stash must be one that list gives: stash@{0}')
    }
    const commit = one ? optionalText(o, 'commit', 64) : undefined
    if (commit !== undefined && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(commit)) {
      throw new Error('commit must be the full commit that list gives with the stash')
    }
    return {
      action,
      message: action === 'save' ? optionalText(o, 'message', 500) : undefined,
      untracked: action === 'save' && flag(o, 'untracked'),
      stash,
      commit,
    }
  }),
  'git.createPullRequest': gitCall(['title', 'body', 'base', 'draft'], (o) => {
    const body = o.body ?? ''
    if (typeof body !== 'string' || body.length > BODY_CHARS) {
      throw new Error(`body must be text of at most ${BODY_CHARS} characters`)
    }
    return {
      body,
      base: optionalText(o, 'base', 250),
      title: text(o, 'title', 1_000),
      draft: flag(o, 'draft'),
    }
  }),
  'git.mergePullRequest': gitCall(['method', 'commit'], (o) => ({
    method: oneOf(o, 'method', /** @type {const} */ (['squash', 'merge', 'rebase'])),
    commit: commitOf(o),
  })),
}

// ---- Sessions ------------------------------------------------------------------------------------

/**
 * The one session a call names, and the call's other options as it reads them.
 * @template T
 * @param {readonly string[]} keys
 * @param {(o: Readonly<Args>) => T} read
 */
const onSession = (keys, read) => (/** @type {unknown} */ value) => {
  const o = options(value, ['id', ...keys])
  return { id: text(o, 'id', ID_CHARS), ...read(o) }
}

/** The error for a `project` of `sessions.start` the user does not have. @param {string} path */
export const notAProject = (path) => `${path.slice(0, 200)} is not a project of the user's`

export const sessions = {
  /** @param {unknown} value */
  'sessions.list'(value) {
    const o = options(value, [
      'project',
      'projectKey',
      'origins',
      'includeSubagents',
      'parentId',
      'includeArchived',
      'limit',
    ])
    const project = optionalText(o, 'project', PATH_CHARS)
    const projectKey = optionalText(o, 'projectKey', KEY_CHARS)
    if (project !== undefined && projectKey !== undefined) {
      throw new Error('Give project or projectKey, not both')
    }
    const parentId = optionalText(o, 'parentId', ID_CHARS)
    // What a session started is of any kind, so a parent alone asks for all of them.
    const origins = new Set(
      someOf(o, 'origins', SESSION_ORIGINS, parentId === undefined ? ['user'] : SESSION_ORIGINS),
    )
    if (flag(o, 'includeSubagents')) origins.add('subagent')
    const archived = flag(o, 'includeArchived')
    const limit = whole(o, 'limit', 1, 200, 50)
    return { project, projectKey, parentId, origins, archived, limit }
  },
  /** @param {unknown} given */
  'sessions.get': (given) => ({ id: text({ id: given }, 'id', ID_CHARS) }),
  /** @param {unknown} given */
  'sessions.plan': (given) => ({ id: text({ id: given }, 'id', ID_CHARS) }),
  'sessions.read': onSession(['before', 'limit', 'tools', 'toolOutput'], (o) => {
    const before = o.before === undefined ? undefined : whole(o, 'before', 1, 1e9, 1)
    const limit = whole(o, 'limit', 1, 20, 5)
    const tools = flag(o, 'tools')
    const output = whole(o, 'toolOutput', 0, 64_000, 4_000)
    if (o.toolOutput !== undefined && !tools) {
      throw new Error('toolOutput cuts the output of tool calls; ask for them with tools: true')
    }
    return { before, limit, tools, output }
  }),
  'sessions.search': onSession(['text', 'limit'], (o) => ({
    query: text(o, 'text', 200),
    limit: whole(o, 'limit', 1, 100, 20),
  })),
  /**
   * `project` is a folder, which is an absolute path on every system: the key of a project is none.
   * @param {unknown} value
   */
  'sessions.start'(value) {
    const o = options(value, ['prompt', 'project', 'agent', 'mode', 'title'])
    const prompt = text(o, 'prompt', MESSAGE_CHARS)
    const title = optionalText(o, 'title', TITLE_CHARS)
    const { project, agent, mode } = o
    if (project !== undefined && typeof project !== 'string') {
      throw new Error('project must be a folder path')
    }
    if (project !== undefined && !/^(?:[\\/]|[A-Za-z]:[\\/])/.test(project)) {
      throw new Error(notAProject(project))
    }
    if (agent !== undefined && (typeof agent !== 'string' || agent === '')) {
      throw new Error('agent must be an agent id')
    }
    if (
      mode !== undefined &&
      (typeof mode !== 'string' || mode === '' || mode.length > MODE_CHARS)
    ) {
      throw new Error('mode must be a mode id')
    }
    return { prompt, title, project, agent, mode }
  },
  'sessions.send': onSession(['text', 'now'], (o) => ({
    message: text(o, 'text', MESSAGE_CHARS),
    now: flag(o, 'now'),
  })),
  'sessions.fork': onSession(['entry'], (o) => ({ entry: optionalText(o, 'entry', ID_CHARS) })),
  'sessions.stop': onSession([], none),
  'sessions.resume': onSession([], none),
  'sessions.archive': onSession([], none),
  'sessions.unarchive': onSession([], none),
  /** A `title` of null gives the session its own title back. */
  'sessions.rename': onSession(['title'], (o) => ({
    title: o.title === null ? null : text(o, 'title', TITLE_CHARS),
  })),
  'sessions.pin': onSession(['pinned'], (o) => ({
    pinned: o.pinned === undefined || flag(o, 'pinned'),
  })),
  'sessions.setAgent': onSession(['agent', 'model', 'effort', 'mode'], (o) => {
    const { agent } = o
    if (agent !== undefined && (typeof agent !== 'string' || agent === '')) {
      throw new Error('agent must be an agent id')
    }
    const mode = optionalText(o, 'mode', OPTION_CHARS)
    const model = optionalText(o, 'model', OPTION_CHARS)
    const effort = optionalText(o, 'effort', OPTION_CHARS)
    if (![agent, mode, model, effort].some((value) => value !== undefined)) {
      throw new Error('Name what to change: agent, model, effort or mode')
    }
    return { agent, mode, model, effort }
  }),
  'sessions.queue': onSession([], none),
  'sessions.clearQueue': onSession(['items'], (o) => ({
    items: texts(o, 'items', 200, ID_CHARS),
  })),
}

// ---- What Kettu holds, and use -------------------------------------------------------------------

export const workspace = {
  /** Of the lists that take no options. @param {unknown} value */
  all(value) {
    options(value, [])
  },
  /** @param {unknown} value */
  projects: (value) => ({ archived: flag(options(value, ['includeArchived']), 'includeArchived') }),
  /** @param {unknown} value */
  tasks(value) {
    const o = options(value, ['includeArchived', 'limit', 'cursor'])
    return { archived: flag(o, 'includeArchived'), ...workspace.page(o) }
  },
  /** @param {unknown} value */
  artifacts: (value) => workspace.page(options(value, ['limit', 'cursor'])),
  /** @param {Readonly<Args>} o */
  page: (o) => ({
    limit: whole(o, 'limit', 1, 1_000, 200),
    cursor: cursorText(o, 200),
  }),
}

/** Of `usage.buckets.list`. @param {unknown} value */
export function usageBuckets(value) {
  const o = options(value, ['from', 'to', 'agentId', 'projectKey', 'source', 'limit', 'cursor'])
  for (const key of ['from', 'to']) {
    if (o[key] === undefined) throw new Error(`${key} is missing: give a time in milliseconds`)
  }
  const from = whole(o, 'from', 0, TIME_MAX, 0)
  const to = whole(o, 'to', 0, TIME_MAX, 0)
  if (to <= from) throw new Error('to must be later than from')
  const { agentId } = o
  if (agentId !== undefined && (typeof agentId !== 'string' || agentId === '')) {
    throw new Error('agentId must be a valid agent id')
  }
  const cursor = cursorText(o, 20)
  if (cursor !== undefined && !/^[0-9]{1,12}$/.test(cursor)) {
    throw new Error('cursor must be the nextCursor of the page before')
  }
  return {
    from,
    to,
    agentId,
    cursor: cursor === undefined ? undefined : Number(cursor),
    source: oneOf(o, 'source', /** @type {const} */ (['kettu', 'log'])),
    limit: whole(o, 'limit', 1, 2_000, 500),
    projectKey: optionalText(o, 'projectKey', KEY_CHARS),
  }
}

// ---- The interface -------------------------------------------------------------------------------

/** Of `ui.compose`. @param {unknown} value */
export function uiCompose(value) {
  const o = options(value, ['text', 'project', 'workflowId', 'focus'])
  const draft = optionalText(o, 'text', MESSAGE_CHARS)
  const project = o.project === null ? null : optionalText(o, 'project', PATH_CHARS)
  const workflowId = optionalText(o, 'workflowId', ID_CHARS)
  if (o.focus !== undefined && typeof o.focus !== 'boolean') {
    throw new Error('focus must be true or false')
  }
  const focus = o.focus !== false
  if (project === null && workflowId !== undefined) {
    throw new Error('workflowId needs a project and cannot be used with project: null')
  }
  return { text: draft, project, workflowId, focus }
}
