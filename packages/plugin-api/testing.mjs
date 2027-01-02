// @ts-check
// Standalone zero-dependency sandbox harness for testing Kettu plugin scripts locally; copied
// elsewhere it needs `checks.mjs` and the other `testing-*.mjs` files beside it.
// Runs a plugin's script in an isolated `node:vm` context with no Node or Web globals,
// enforces manifest permissions and network allowlists, clones values across the boundary
// as JSON text, and exposes deterministic clock and fake host handlers.

import { isUtf8 } from 'node:buffer'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import vm from 'node:vm'
import {
  options as optionsOf,
  sessions as sessionChecks,
  text as textOf,
  uiCompose,
  usageBuckets,
  whole,
  workspace,
} from './checks.mjs'
import { backgroundCalls } from './testing-background.mjs'
import { testComputer } from './testing-computer.mjs'
import { sessionStandIns } from './testing-sessions.mjs'
import { toolCalls } from './testing-tools.mjs'

const CRYPTO_MAX_BYTES = 1024 * 1024
const MAX_BASE64_CHARS = Math.ceil(CRYPTO_MAX_BYTES / 3) * 4
const MAX_HEX_CHARS = CRYPTO_MAX_BYTES * 2
const HEX_PATTERN = /^[0-9a-fA-F]*$/
const BASE64_STANDARD_CHARS = /^[A-Za-z0-9+/]*={0,2}$/
const BASE64_URL_CHARS = /^[A-Za-z0-9_-]*={0,2}$/
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024
const MAX_STORAGE_KEY_CHARS = 128
const MAX_KEY_CHARS = 200
const MAX_KEY_TITLE_CHARS = 120
const MAX_ROLES = 24
const ROLE_ID = /^[a-z][a-z0-9-]{0,39}$/
const ROLE_ACCESS = ['ignore', 'ask', 'act']
const MAX_PART_BYTES = 512 * 1024
const MAX_REDIRECTS = 10
const PROTOCOLS = ['anthropic', 'chat', 'responses', 'gemini']
/** What `network:*` leaves out, by address; a test has no names to look up. */
const PRIVATE = new net.BlockList()
for (const [address, bits] of /** @type {const} */ ([
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
])) {
  PRIVATE.addSubnet(address, bits, 'ipv4')
}
PRIVATE.addAddress('::1', 'ipv6')
PRIVATE.addSubnet('fc00::', 7, 'ipv6')
PRIVATE.addSubnet('fe80::', 10, 'ipv6')

/** @param {string} hostname */
function isPublicName(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '')
  const family = net.isIP(host)
  if (family !== 0) return !PRIVATE.check(host, family === 4 ? 'ipv4' : 'ipv6')
  return host.includes('.') && !/\.(?:localhost|local|internal|lan|home\.arpa)$/.test(host)
}

/** The most characters of one message to a page. */
const MAX_MESSAGE = 1024 * 1024 - 4096
/** The events a user's click sends, and how long the click lets the script take the user somewhere. */
const CLICK_EVENTS = ['slot.run', 'view.action', 'action.run', 'ui.message']
const CLICK_MS = 30_000
const AFTER_ANSWER_MS = 5_000
const TONES = ['neutral', 'info', 'success', 'warning', 'danger']
const MAX_BADGE = 999_999
const ITEM_SLOTS = ['statusbar.item', 'board.status', 'tray.widget', 'island.item']

/**
 * @param {unknown} value
 * @param {string[]} allowed
 * @param {string} what
 * @returns {Record<string, any>}
 */
function requireOptions(value, allowed, what) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${what} must be an object`)
  }
  const obj = /** @type {Record<string, any>} */ (value)
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`${what} has no option "${key.slice(0, 100)}"`)
    }
  }
  return obj
}

/**
 * @param {string} value
 * @param {string} field
 */
function decodeBase64Strict(value, field) {
  if (value.length > MAX_BASE64_CHARS) {
    throw new Error(`${field} exceeds the ${CRYPTO_MAX_BYTES}-byte limit`)
  }
  if (value.length === 0) return Buffer.alloc(0)
  const standard = BASE64_STANDARD_CHARS.test(value)
  const urlSafe = !standard && BASE64_URL_CHARS.test(value)
  if (!standard && !urlSafe) throw new Error(`${field} must be valid Base64`)
  const padIndex = value.indexOf('=')
  if (padIndex >= 0 && value.length % 4 !== 0) throw new Error(`${field} must be valid Base64`)
  const unpaddedLen = padIndex >= 0 ? padIndex : value.length
  if (unpaddedLen % 4 === 1) throw new Error(`${field} must be valid Base64`)
  const normalized = urlSafe ? value.replace(/-/g, '+').replace(/_/g, '/') : value
  const padded =
    normalized.length % 4 === 0 ? normalized : normalized + '='.repeat(4 - (normalized.length % 4))
  const buf = Buffer.from(padded, 'base64')
  if (buf.byteLength > CRYPTO_MAX_BYTES) {
    throw new Error(`${field} exceeds the ${CRYPTO_MAX_BYTES}-byte limit`)
  }
  return buf
}

/**
 * @param {string} value
 * @param {string} field
 */
function decodeHexStrict(value, field) {
  if (value.length > MAX_HEX_CHARS) {
    throw new Error(`${field} exceeds the ${CRYPTO_MAX_BYTES}-byte limit`)
  }
  if (value.length % 2 !== 0 || !HEX_PATTERN.test(value)) {
    throw new Error(`${field} must be valid hexadecimal`)
  }
  return Buffer.from(value, 'hex')
}

/**
 * @param {unknown} value
 * @param {unknown} encoding
 * @param {string[]} allowedEncodings
 * @param {string} field
 * @param {string} encodingField
 */
function decodeEncodedString(value, encoding, allowedEncodings, field, encodingField) {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`)
  const resolved = encoding === undefined ? 'utf8' : encoding
  if (typeof resolved !== 'string' || !allowedEncodings.includes(resolved)) {
    throw new Error(`${encodingField} must be one of ${allowedEncodings.join(', ')}`)
  }
  if (resolved === 'utf8') {
    if (Buffer.byteLength(value, 'utf8') > CRYPTO_MAX_BYTES) {
      throw new Error(`${field} exceeds the ${CRYPTO_MAX_BYTES}-byte limit`)
    }
    return Buffer.from(value, 'utf8')
  }
  if (resolved === 'base64') return decodeBase64Strict(value, field)
  return decodeHexStrict(value, field)
}

const EMPTY_SESSION = {
  title: null,
  projectKey: null,
  projectName: null,
  project: '/scratch',
  agent: 'claude-code',
  state: 'ready',
  doing: null,
  parentId: null,
  createdAt: 0,
  updatedAt: 0,
  archived: false,
  origin: 'user',
  model: null,
  effort: null,
  mode: null,
  branch: null,
  pullRequests: [],
  attention: 'none',
  waiting: 0,
  activity: null,
  plan: null,
  background: null,
  turnStartedAt: null,
  lastTurn: null,
}

/**
 * A session a test gave, whole, without what the plugin's permissions do not show.
 *
 * @param {Record<string, any>} given
 * @param {string[]} permissions
 */
function sessionFor(given, permissions) {
  const { projectPath, ...info } = /** @type {Record<string, any>} */ ({
    ...EMPTY_SESSION,
    ...given,
  })
  const content = permissions.includes('sessions.content')
  const { title, detail, ...activity } = info.activity ?? {}
  const { step, ...plan } = info.plan ?? {}
  return {
    ...info,
    ...(permissions.includes('projects.paths') ? { projectPath: projectPath ?? info.project } : {}),
    activity: info.activity && {
      ...activity,
      ...(content && title !== undefined ? { title } : {}),
      ...(content && detail !== undefined ? { detail } : {}),
    },
    plan: info.plan && { ...plan, ...(content && step !== undefined ? { step } : {}) },
  }
}

/**
 * A page of a list whose next one starts after the item the cursor names.
 *
 * @param {any[]} all
 * @param {{ limit: number, cursor: string | undefined }} page
 */
function pageAfter(all, { limit, cursor }) {
  const at = cursor === undefined ? -1 : all.findIndex((item) => item.id === cursor)
  if (cursor !== undefined && at < 0) {
    throw new Error('The list changed since; read it again without a cursor')
  }
  const items = all.slice(at + 1, at + 1 + limit)
  const more = at + 1 + items.length < all.length
  return { items, nextCursor: more ? items[items.length - 1].id : null }
}

const QUARTER_MS = 900_000
const EMPTY_BUCKET = {
  source: 'kettu',
  counted: true,
  agentId: 'claude-code',
  harnessId: 'claude-code',
  accountKey: 'acct_test',
  projectKey: null,
  model: '',
  rows: 1,
  turns: 1,
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  estUsd: null,
}

/**
 * The buckets of a range, in pages that end at a whole quarter hour.
 *
 * @param {Record<string, any>[]} given
 * @param {unknown} asked
 */
function bucketPage(given, asked) {
  /** @type {Record<string, any> & { from: number, to: number, limit: number }} */
  const opts = usageBuckets(asked)
  const from = Math.max(opts.from, opts.cursor === undefined ? 0 : opts.cursor * QUARTER_MS)
  const { limit } = opts
  const all = given
    .map((bucket) => /** @type {Record<string, any>} */ ({ ...EMPTY_BUCKET, ...bucket }))
    .filter(
      (bucket) =>
        bucket.quarterMs >= from &&
        bucket.quarterMs < opts.to &&
        ['agentId', 'projectKey', 'source'].every(
          (key) => opts[key] === undefined || bucket[key] === opts[key],
        ),
    )
    .sort((a, b) => a.quarterMs - b.quarterMs)
  if (all.length <= limit) return { buckets: all, nextCursor: null }
  const cut = all[limit]?.quarterMs
  const whole = all.filter((bucket) => bucket.quarterMs < cut)
  const buckets = whole.length > 0 ? whole : all.filter((b) => b.quarterMs === cut)
  const next = whole.length > 0 ? cut : cut + QUARTER_MS
  return { buckets, nextCursor: String(next / QUARTER_MS) }
}

/** @param {unknown} rawInput */
function cryptoSha256(rawInput) {
  const input = requireOptions(rawInput, ['data', 'encoding'], 'crypto.sha256 input')
  const bytes = decodeEncodedString(
    input.data,
    input.encoding,
    ['utf8', 'base64'],
    'data',
    'encoding',
  )
  const digest = createHash('sha256').update(bytes).digest()
  return { hex: digest.toString('hex'), base64: digest.toString('base64') }
}

/** @param {unknown} rawInput */
function cryptoHmacSha256(rawInput) {
  const input = requireOptions(
    rawInput,
    ['key', 'keyEncoding', 'data', 'dataEncoding'],
    'crypto.hmacSha256 input',
  )
  const key = decodeEncodedString(
    input.key,
    input.keyEncoding,
    ['utf8', 'base64', 'hex'],
    'key',
    'keyEncoding',
  )
  const data = decodeEncodedString(
    input.data,
    input.dataEncoding,
    ['utf8', 'base64'],
    'data',
    'dataEncoding',
  )
  const digest = createHmac('sha256', key).update(data).digest()
  return { hex: digest.toString('hex'), base64: digest.toString('base64') }
}

/** @param {unknown} rawInput */
function encodingBase64Encode(rawInput) {
  const input = requireOptions(
    rawInput,
    ['data', 'bytes', 'urlSafe'],
    'encoding.base64Encode input',
  )
  if (input.urlSafe !== undefined && typeof input.urlSafe !== 'boolean') {
    throw new Error('urlSafe must be a boolean')
  }
  const hasData = input.data !== undefined
  const hasBytes = input.bytes !== undefined
  if (hasData === hasBytes) {
    throw new Error('Provide exactly one of data (string) or bytes (number[])')
  }
  /** @type {Buffer} */
  let buf
  if (hasData) {
    if (typeof input.data !== 'string') throw new Error('data must be a string')
    if (Buffer.byteLength(input.data, 'utf8') > CRYPTO_MAX_BYTES) {
      throw new Error(`data exceeds the ${CRYPTO_MAX_BYTES}-byte limit`)
    }
    buf = Buffer.from(input.data, 'utf8')
  } else {
    if (!Array.isArray(input.bytes)) throw new Error('bytes must be an array of integers 0..255')
    if (input.bytes.length > CRYPTO_MAX_BYTES) {
      throw new Error(`bytes exceeds the ${CRYPTO_MAX_BYTES}-byte limit`)
    }
    for (const byte of input.bytes) {
      if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
        throw new Error('bytes must contain integers in range 0..255')
      }
    }
    buf = Buffer.from(input.bytes)
  }
  const base64 = input.urlSafe
    ? buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    : buf.toString('base64')
  return { base64, byteLength: buf.byteLength }
}

/** @param {unknown} rawInput */
function encodingBase64Decode(rawInput) {
  const input = requireOptions(rawInput, ['data', 'output'], 'encoding.base64Decode input')
  if (typeof input.data !== 'string') throw new Error('data must be a string')
  const output = input.output === undefined ? 'utf8' : input.output
  if (output !== 'utf8' && output !== 'bytes') {
    throw new Error('output must be "utf8" or "bytes"')
  }
  const buf = decodeBase64Strict(input.data, 'data')
  if (output === 'bytes') {
    return { bytes: [...buf], byteLength: buf.byteLength }
  }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    throw new Error('Decoded bytes are not valid UTF-8; pass output: "bytes" for binary data')
  }
  return { text, byteLength: buf.byteLength }
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
const json = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)))
const macrotask = () => new Promise((resolve) => setImmediate(resolve))

/**
 * A fake answer as `network.fetch` gives it.
 * @param {import('./testing.d.ts').FakeFetchResponse} reply
 */
const fetchReply = (reply) => ({
  status: reply.status ?? 200,
  headers: Object.fromEntries(
    Object.entries(reply.headers ?? {}).map(([key, value]) => [key.toLowerCase(), String(value)]),
  ),
  body:
    reply.body === undefined
      ? ''
      : typeof reply.body === 'string'
        ? reply.body
        : JSON.stringify(reply.body),
})

/** @param {unknown} body */
const bytesOf = (body) => {
  if (body === undefined || body === null) return Buffer.alloc(0)
  if (Buffer.isBuffer(body)) return body
  return Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
}

/** @param {Record<string, string> | undefined} headers */
const lowerCased = (headers) =>
  Object.fromEntries(
    Object.entries(headers ?? {}).map(([key, value]) => [key.toLowerCase(), String(value)]),
  )

/**
 * @param {string} domain
 * @param {string} host
 */
function covers(domain, host) {
  if (!domain.startsWith('*.')) return host === domain
  return host.endsWith(domain.slice(1)) && host.length > domain.length - 1
}

/** @param {unknown} raw */
function customOrigin(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return null
    if (parsed.username !== '' || parsed.password !== '') return null
    const proto =
      parsed.protocol === 'ws:' ? 'http:' : parsed.protocol === 'wss:' ? 'https:' : parsed.protocol
    return `${proto}//${parsed.host}`.toLowerCase()
  } catch {
    return null
  }
}

/**
 * What a setting holds with nothing set and no default.
 * @param {any} setting
 */
function emptySetting(setting) {
  switch (setting.type) {
    case 'boolean':
      return false
    case 'number':
    case 'model':
      return null
    case 'multiselect':
      return []
    case 'select':
      return setting.options?.[0]?.value ?? ''
    default:
      return ''
  }
}

/** @param {unknown} value @param {number} max */
const oneLine = (value, max) =>
  typeof value === 'string'
    ? value
        .replace(/[\s\p{Cc}]+/gu, ' ')
        .trim()
        .slice(0, max)
    : ''

/**
 * A channel message with its key and its sender's role as Kettu reads them; an older Kettu reads
 * neither.
 * @param {Record<string, any>} message
 * @param {boolean} older
 * @returns {any}
 */
function readMessage(message, older) {
  const { key: rawKey, keyTitle: rawTitle, role: rawRole, fromBot, ...rest } = message
  if (older) return rest
  const key = typeof rawKey === 'string' ? rawKey.trim() : ''
  if (key.length > MAX_KEY_CHARS) {
    throw new Error(`key must be at most ${MAX_KEY_CHARS} characters`)
  }
  const keyTitle = oneLine(rawTitle, MAX_KEY_TITLE_CHARS)
  const role = oneLine(rawRole, 40)
  return {
    ...rest,
    ...(key ? { key } : {}),
    ...(keyTitle ? { keyTitle } : {}),
    ...(role ? { role } : {}),
    ...(fromBot === true ? { fromBot } : {}),
  }
}

/**
 * A text, or one for each language.
 * @param {unknown} value
 * @param {number} max
 */
function isRoleText(value, max) {
  const texts = typeof value === 'string' ? [value.trim()] : Object.values(value ?? {})
  return (
    texts.every((text) => typeof text === 'string' && text.length <= max) &&
    texts.some((text) => text.trim() !== '')
  )
}

/**
 * The roles a connection reports, refused where Kettu refuses them.
 * @param {any} roles
 * @returns {any[]}
 */
function checkRoles(roles) {
  /** @param {string} field */
  const invalid = (field) => new Error(`roles${field} is not valid`)
  if (!Array.isArray(roles) || roles.length > MAX_ROLES) throw invalid('')
  const ids = new Set()
  for (const [index, role] of roles.entries()) {
    const at = `[${index}]`
    if (typeof role?.id !== 'string' || !ROLE_ID.test(role.id) || ids.has(role.id)) {
      throw invalid(`${at}.id`)
    }
    ids.add(role.id)
    const { title, description, choices } = role
    if (title === undefined ? role.id !== 'owner' : !isRoleText(title, 40)) {
      throw invalid(`${at}.title`)
    }
    if (description !== undefined && !isRoleText(description, 200)) {
      throw invalid(`${at}.description`)
    }
    if (!ROLE_ACCESS.includes(role.default)) throw invalid(`${at}.default`)
    if (
      choices !== undefined &&
      !(
        Array.isArray(choices) &&
        choices.every((access) => ROLE_ACCESS.includes(access)) &&
        choices.includes(role.default)
      )
    ) {
      throw invalid(`${at}.choices`)
    }
  }
  return roles
}

/**
 * Loads a plugin from an in-memory manifest and script source into an isolated `node:vm` sandbox.
 *
 * @param {import('./testing.d.ts').InlinePluginSource} input
 * @param {import('./testing.d.ts').PluginHarnessOptions} [options]
 * @returns {import('./testing.d.ts').PluginTestHarness}
 */
export function loadPluginFromSource(input, options = {}) {
  const manifest = /** @type {Record<string, any>} */ (json(input.manifest))
  const entry = manifest?.extensions?.['sh.kettu']
  if (!entry || typeof entry !== 'object') {
    throw new Error('Manifest is missing extensions["sh.kettu"]')
  }
  const source = input.source
  if (typeof source !== 'string') {
    throw new Error('Plugin script source must be a string')
  }
  const filename = input.filename ?? `${manifest.name ?? 'plugin'}/${entry.script ?? 'main.js'}`

  /** @type {string[]} */
  const permissions = Array.isArray(entry.permissions) ? [...entry.permissions] : []
  const domains = permissions.filter((p) => p.startsWith('network:')).map((p) => p.slice(8))
  const hasCustomNetwork = permissions.includes('network.custom')
  const declared = new Map(
    (entry.settings ?? []).map((/** @type {any} */ setting) => [setting.key, setting]),
  )
  const connectionFields = (entry.botChannels ?? []).flatMap((/** @type {any} */ channel) =>
    (channel.connection?.fields ?? []).map((/** @type {any} */ field) => ({
      channel: channel.id,
      field,
    })),
  )

  /** @type {Record<string, any>} */
  const settings = { ...options.settings }
  /** @type {Record<string, Record<string, string>>} */
  const credentials = { ...options.credentials }
  /** @type {Record<string, string | null>} */
  const secrets = { ...options.secrets }
  /** @type {Map<string, any>} */
  const storage = new Map(Object.entries(options.storage ?? {}).map(([k, v]) => [k, json(v)]))
  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map()
  /** @type {any[]} */
  const requests = []
  /** @type {any[]} */
  const answers = []
  /** @type {any[]} */
  const inbounds = []
  /** @type {Map<string, { url: string, bytes: Buffer }>} */
  const downloads = new Map()
  /** @type {Map<string, { url: string, bytes: Buffer }>} */
  const used = new Map()
  let nextDownload = 1
  /** @type {Map<string, { name: string, mimeType: string, bytes: Buffer }>} */
  const outbound = new Map()
  let nextOutbound = 1
  /** @type {any[]} */
  const channelStatuses = []
  /** @type {Map<string, any>} */
  const wsSockets = new Map()
  /** @type {any[]} */
  const wsSent = []
  /**
   * What `network.read`, `network.write` and `network.finish` work on.
   * @type {Map<string, { parts?: Buffer[], write?: (bytes: Buffer) => void, finish?: () => any, close?: () => void }>}
   */
  const handles = new Map()
  let nextHandle = 1
  /** @type {Map<string, any>} */
  const listening = new Map()
  /** @type {any[]} */
  const questions = []
  /** @type {Map<string, any>} */
  const addedProviders = new Map()
  /** @type {Map<string, any>} */
  const addedAgents = new Map()
  /** @type {any[]} */
  const remoteSent = []
  /** @type {any[]} */
  const projectAdditions = []
  let nextSocketId = 1
  let nextTunnelId = 1
  /** @type {Map<string, any>} */
  /** @returns {Record<string, any>[]} */
  const knownSessions = () =>
    steering.list().map((/** @type {any} */ session) => ({ ...EMPTY_SESSION, ...session }))
  /**
   * Items without their folder, for a plugin that may not see paths.
   *
   * @param {readonly any[]} items
   * @returns {any[]}
   */
  const placed = (items) =>
    permissions.includes('projects.paths')
      ? [...items]
      : items.map((item) => {
          const shown = { ...item }
          delete shown.projectPath
          return shown
        })
  const forwardTunnels = new Map()
  /** @type {Array<{ level: string, text: string }>} */
  const logs = []
  /** @type {Array<string | null>} */
  const statuses = []
  /** @type {number[]} */
  const quotaInvalidations = []
  /** @type {any[]} */
  const toasts = []
  /** @type {any[]} */
  const opened = []
  /** @type {Map<string, number | true>} */
  const badges = new Map()
  /** @type {Map<string, any>} */
  const items = new Map()
  /** The clicks being answered, or answered just now: when each stops counting. */
  /** @type {Set<{ until: number }>} */
  const clicks = new Set()
  let lastQuotaInvalidateAt = -Infinity
  const older = options.olderKettu === true
  /** What connections reported in place of the manifest's roles. @type {Map<string, any[]>} */
  const connectionRoles = new Map()
  const clock = {
    now: options.now ?? Date.UTC(2026, 10, 24, 12, 0, 0),
    /** @type {Array<{ id: number, at: number, callback: () => void }>} */
    timers: [],
    next: 1,
  }

  /** @param {string} permission */
  const need = (permission) => {
    if (!permissions.includes(permission)) {
      throw new Error(`This call needs the permission "${permission}"`)
    }
  }

  /** @type {Array<{ call: string, options: Record<string, unknown> }>} */
  const sessionActions = []
  const started = /** @type {Set<string>} */ (new Set())
  const steering = sessionStandIns({
    options,
    permissions,
    now: () => clock.now,
    actions: sessionActions,
    show: (session) => json(sessionFor(session, permissions)),
    owned: started,
  })

  const customOrigins = () => {
    if (!hasCustomNetwork) return []
    const origins = []
    for (const [key, setting] of declared.entries()) {
      if (setting.type !== 'url') continue
      const val = key in settings ? settings[key] : setting.default
      const origin = customOrigin(val)
      if (origin) origins.push(origin)
    }
    for (const values of Object.values(credentials)) {
      for (const { field } of connectionFields) {
        if (field.type !== 'url') continue
        const origin = customOrigin(values?.[field.key])
        if (origin) origins.push(origin)
      }
    }
    return origins
  }

  /**
   * @param {string} target
   * @param {boolean} allowWs
   */
  const assertAllowedUrl = (target, allowWs) => {
    const url = new URL(target)
    const proto = url.protocol
    const isHttp = proto === 'https:' || proto === 'http:'
    const isWs = proto === 'wss:' || proto === 'ws:'
    if (!(allowWs ? isWs : isHttp)) {
      throw new Error(
        allowWs ? 'Only ws/wss addresses can be reached' : 'Only https addresses can be reached',
      )
    }
    if (url.username !== '' || url.password !== '') {
      throw new Error('Embedded credentials in URLs are not allowed')
    }
    const normalizedOrigin =
      `${proto === 'ws:' ? 'http:' : proto === 'wss:' ? 'https:' : proto}//${url.host}`.toLowerCase()
    if (hasCustomNetwork && customOrigins().includes(normalizedOrigin)) return url
    if (permissions.includes('network:*')) {
      if (isPublicName(url.hostname)) return url
      throw new Error(`${url.hostname} is on this computer or a private network`)
    }
    if (allowWs ? proto !== 'wss:' : proto !== 'https:') {
      throw new Error(
        allowWs ? 'Only wss addresses can be reached' : 'Only https addresses can be reached',
      )
    }
    if (url.port !== '') throw new Error('Only the default port can be reached')
    if (!domains.some((domain) => covers(domain, url.hostname))) {
      throw new Error(
        `${url.hostname} is not among the domains this plugin may reach (${domains.join(', ')})`,
      )
    }
    return url
  }

  /** @param {typeof handles extends Map<string, infer H> ? H : never} held */
  const hold = (held) => {
    const handle = `io-${nextHandle++}`
    handles.set(handle, held)
    return handle
  }

  /** @param {unknown} handle */
  const held = (handle) => {
    const found = handles.get(/** @type {string} */ (handle))
    if (!found) throw new Error('The handle is unknown, or what it stood for has ended')
    return found
  }

  /**
   * The bytes a request sends, and what a test sees of them as `body` and `raw`.
   * @param {unknown} given
   */
  const sentBody = (given) => {
    if (given === undefined || given === null) return { body: undefined, raw: undefined }
    if (typeof given === 'string') {
      try {
        return { body: JSON.parse(given), raw: given }
      } catch {
        // Non-JSON text or form body stays as sent.
        return { body: given, raw: given }
      }
    }
    const { base64, handle } = /** @type {any} */ (given)
    if (typeof base64 === 'string') {
      const bytes = decodeBase64Strict(base64, 'body.base64')
      return { body: bytes, raw: bytes.toString('utf8') }
    }
    const file = downloads.get(handle)
    if (!file) throw new Error('The file handle is unknown, already used or expired')
    downloads.delete(handle)
    used.set(handle, file)
    return { body: file.bytes, raw: file.bytes.toString('utf8') }
  }

  /**
   * Sends a request to the test's `fetch`, and on to where it redirects.
   * @param {any} first
   * @param {unknown} redirect
   */
  const exchange = async (first, redirect) => {
    const follow =
      redirect === undefined ? permissions.includes('network:*') : redirect === 'follow'
    let sent = first
    for (let count = 0; ; count++) {
      assertAllowedUrl(sent.url, false)
      requests.push(sent)
      if (!options.fetch) throw new Error(`No fetch handler for ${sent.method} ${sent.url}`)
      const reply = await options.fetch(sent)
      const location = lowerCased(reply.headers).location
      const moved = [301, 302, 303, 307, 308].includes(reply.status ?? 200) && location
      if (!follow || !moved) return { reply, url: sent.url, redirected: count > 0 }
      if (count >= MAX_REDIRECTS) throw new Error(`${first.url} redirects too often`)
      sent = { ...sent, url: new URL(location, sent.url).href }
    }
  }

  /**
   * An answer whose body is read in parts.
   * @param {{ reply: any, url: string }} answer
   */
  const inParts = ({ reply, url }) => {
    const parts = (reply.parts ?? [reply.body]).map(bytesOf)
    return {
      handle: hold({ parts: parts.filter((/** @type {Buffer} */ part) => part.length > 0) }),
      status: reply.status ?? 200,
      headers: lowerCased(reply.headers),
      url,
    }
  }

  /** @param {string} key */
  const checkStorageKey = (key) => {
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_STORAGE_KEY_CHARS) {
      throw new Error(`storage key must be 1..${MAX_STORAGE_KEY_CHARS} characters`)
    }
  }

  /**
   * What Kettu answers a channel message with on a new connection, whose roles are at what the
   * plugin suggests. Who is paired is not known here, so the owner and a sender without a role pass.
   * @param {any} message
   */
  const inboundAnswer = (message) => {
    const { channel, connection, senderId, role } = message
    const ignored = { accepted: false, action: 'ignored' }
    const own = channelStatuses.some(
      (status) => status.channel === channel && status.identity?.id === senderId,
    )
    if (!older && (message.fromBot || own)) return { ...ignored, reason: 'Bots are not answered' }
    if (role && role !== 'owner') {
      const reported = connectionRoles.get(connection) ?? []
      const declared = (entry.botChannels ?? []).find((/** @type {any} */ c) => c.id === channel)
      const roles = reported.length > 0 ? reported : (declared?.roles ?? [])
      const access = roles.find((/** @type {any} */ item) => item.id === role)?.default
      if (access !== 'ask' && access !== 'act') {
        return { ...ignored, reason: 'The sender gets no answer' }
      }
    }
    return { accepted: true, action: 'routed', deduplicated: false, botId: 'bot-1' }
  }

  const computer = testComputer({
    permissions,
    need,
    now: () => clock.now,
    later: (ms, callback) => {
      clock.timers.push({ id: clock.next++, at: clock.now + ms, callback })
    },
    emit: (event, payload) => plugin.emit(event, payload),
    chosen: (key) =>
      declared.has(key) ? { type: declared.get(key).type, value: settings[key] } : null,
    options,
  })

  /** Whether a click is still open, without using it up. */
  const hasClick = () => [...clicks].some((click) => click.until > clock.now)

  /** Uses up the clicks that still count, if there is one. */
  const takeClick = () => {
    const clicked = hasClick()
    clicks.clear()
    return clicked
  }

  /** @param {string} call */
  const needClick = (call) => {
    if (takeClick()) return
    throw new Error(
      `${call} works only as the answer to a user's click: call it from your listener of ` +
        `${CLICK_EVENTS.slice(0, -1).join(', ')} or ${CLICK_EVENTS.at(-1)}, once for each click`,
    )
  }

  /**
   * @param {any} value
   * @param {string} what
   * @param {number} max
   */
  const needText = (value, what, max) => {
    if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
      throw new Error(`${what} must be a text of 1 to ${max} characters`)
    }
    return value
  }

  /** @type {{ view?: string, params?: Record<string, string> }[]} */
  const refreshes = []
  /** @type {{ message: any, view?: string, frame?: string }[]} */
  const posted = []
  const tools = toolCalls(permissions, options, declared, started)

  /** @param {unknown} input */
  const addProvider = (input) => {
    const provider = requireOptions(
      input,
      ['id', 'name', 'protocol', 'baseUrl', 'models', 'keySetting', 'auth'],
      'The provider',
    )
    if (typeof provider.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(provider.id)) {
      throw new Error('id must be at most 48 lowercase letters, digits, "-" and "_"')
    }
    if (!PROTOCOLS.includes(provider.protocol)) {
      throw new Error(`protocol must be one of ${PROTOCOLS.join(', ')}`)
    }
    if (!Array.isArray(provider.models) || provider.models.length === 0) {
      throw new Error('models must be a list of at least one model')
    }
    const { keySetting } = provider
    if (typeof keySetting === 'string' && declared.get(keySetting)?.type !== 'secret') {
      throw new Error(`keySetting must be the key of a "secret" setting; "${keySetting}" is not`)
    }
    const base = new URL(provider.baseUrl)
    const typed = customOrigins().includes(base.origin.toLowerCase())
    if (!typed && (base.protocol !== 'https:' || !isPublicName(base.hostname))) {
      throw new Error('baseUrl must be https on a public host, or an origin the user entered')
    }
    addedProviders.set(provider.id, provider)
    return { provider: `p000000000000-${provider.id}` }
  }

  const background = backgroundCalls({
    entry,
    clock,
    need,
    emit: (event, payload) => plugin.emit(event, payload),
    takeClick,
    opened,
    options,
  })

  /** @type {Record<string, (...args: any[]) => any>} */
  const calls = {
    ...computer.calls,
    ...tools.api,
    ...background.api,
    'api.version': () => 1,
    'app.locale': () => options.locale ?? 'en',
    'views.refresh': (/** @type {any} */ given = {}) => {
      const { view, params } = requireOptions(given, ['view', 'params'], 'views.refresh')
      if (view === undefined && params !== undefined) {
        throw new Error('params needs the view that has them')
      }
      const declared = (entry.views ?? []).some((/** @type {any} */ item) => item.id === view)
      if (view !== undefined && !declared) {
        throw new Error(`${view} is not a view the plugin's manifest declares`)
      }
      for (const [key, value] of Object.entries(params ?? {})) {
        if (typeof value !== 'string') throw new Error(`params.${key} must be text`)
      }
      refreshes.push(json({ view, params }))
      return null
    },
    'app.colorMode': () => (options.colorMode === undefined ? 'light' : options.colorMode),
    'settings.get': (key) => {
      const setting = declared.get(key)
      if (!setting || setting.type === 'secret') throw new Error(`No setting "${key}"`)
      if (key in settings) return settings[key]
      return json(setting.default ?? emptySetting(setting))
    },
    'settings.secret': (key) => {
      if (declared.get(key)?.type !== 'secret') throw new Error(`No secret "${key}"`)
      return secrets[key] ?? null
    },
    'status.set': (text) => {
      if (text !== null && typeof text !== 'string') {
        throw new Error('status.set takes a string or null')
      }
      if (typeof text === 'string') {
        const folded = text.replace(/\s+/g, ' ').trim()
        if (folded.length > 120) throw new Error('status.set exceeds 120 characters')
        statuses.push(folded === '' ? null : folded)
        return null
      }
      statuses.push(null)
      return null
    },
    'storage.get': (key) => (storage.has(key) ? json(storage.get(key)) : null),
    'storage.set': (key, value) => {
      checkStorageKey(key)
      storage.set(key, json(value ?? null))
      return null
    },
    'storage.delete': (key) => (storage.delete(key), null),
    'storage.keys': () => [...storage.keys()].sort(),
    'network.fetch': async (target, init = {}) => {
      assertAllowedUrl(target, false)
      const sent = {
        url: target,
        method: init.method ?? 'GET',
        headers: lowerCased(init.headers),
        ...sentBody(init.body),
        timeoutMs: init.timeoutMs,
      }
      const { reply, url, redirected } = await exchange(sent, init.redirect)
      return { ...fetchReply(reply), ...(redirected ? { url } : {}) }
    },
    'network.open': async (target, init = {}) => {
      assertAllowedUrl(target, false)
      const sent = {
        url: target,
        method: init.method ?? 'GET',
        headers: lowerCased(init.headers),
        ...sentBody(init.body),
        timeoutMs: init.timeoutMs,
      }
      return inParts(await exchange(sent, init.redirect))
    },
    'network.start': (target, init = {}) => {
      assertAllowedUrl(target, false)
      /** @type {Buffer[]} */
      const written = []
      /** @type {string} */
      const handle = hold({
        write: (bytes) => void written.push(bytes),
        finish: async () => {
          const bytes = Buffer.concat(written)
          if (init.size !== undefined && bytes.length !== init.size) {
            throw new Error(
              `${bytes.length} of the ${init.size} bytes the request named were written`,
            )
          }
          const sent = {
            url: target,
            method: init.method ?? 'POST',
            headers: lowerCased(init.headers),
            ...sentBody(
              isUtf8(bytes) ? bytes.toString('utf8') : { base64: bytes.toString('base64') },
            ),
          }
          const answer = inParts(await exchange(sent, 'manual'))
          handles.set(handle, held(answer.handle))
          handles.delete(answer.handle)
          return { ...answer, handle }
        },
      })
      return { handle }
    },
    'network.read': (handle, opts = {}) => {
      const { parts } = held(handle)
      if (!parts) throw new Error('There is nothing to read behind this handle')
      const part = parts.shift() ?? Buffer.alloc(0)
      const bytes = part.subarray(0, MAX_PART_BYTES)
      if (bytes.length < part.length) parts.unshift(part.subarray(MAX_PART_BYTES))
      const done = parts.length === 0
      if (done) handles.delete(handle)
      return { data: bytes.toString(opts.encoding === 'base64' ? 'base64' : 'utf8'), done }
    },
    'network.write': (handle, data, opts = {}) => {
      const { write } = held(handle)
      if (!write) throw new Error('There is nothing to write to behind this handle')
      const bytes =
        opts.encoding === 'base64' ? decodeBase64Strict(data, 'data') : Buffer.from(data, 'utf8')
      if (bytes.length > MAX_PART_BYTES) throw new Error('One part is at most 512 KB')
      write(bytes)
      return null
    },
    'network.finish': (handle) => {
      const { finish } = held(handle)
      if (!finish) throw new Error('There is nothing to finish behind this handle')
      return finish()
    },
    'network.close': (handle) => {
      const found = handles.get(handle)
      handles.delete(handle)
      found?.close?.()
      return null
    },
    'network.listen': (input) => {
      need('network.listen')
      /** @type {Record<string, any>} */
      const opts = optionsOf(input, ['name', 'port', 'origins', 'hosts'], 'The listener')
      const name = textOf(opts, 'name', 60).trim()
      const port = whole(opts, 'port', 1024, 65_535, 49_152 + listening.size)
      const url = `http://127.0.0.1:${port}/${'x'.repeat(32)}`
      const handle = hold({ close: () => void listening.delete(name) })
      const listener = { handle, name, url, port }
      listening.set(name, { ...listener, origins: opts.origins ?? [], hosts: opts.hosts ?? [] })
      return listener
    },
    'models.ask': async (input) => {
      need('models.ask')
      const question = requireOptions(
        input,
        [
          'prompt',
          'messages',
          'system',
          'format',
          'schema',
          'model',
          'provider',
          'maxTokens',
          'stream',
          'id',
        ],
        'The question',
      )
      if ((question.prompt === undefined) === (question.messages === undefined)) {
        throw new Error('Give either prompt or messages')
      }
      if (question.stream && question.id === undefined) {
        throw new Error('With stream, give an id: the "models.delta" events carry it')
      }
      questions.push(question)
      if (!options.modelsAsk) throw new Error('No modelsAsk handler answers models.ask')
      const given = await options.modelsAsk(/** @type {any} */ (question))
      const { text, ...about } = typeof given === 'string' ? { text: given } : given
      if (question.stream) await plugin.emit('models.delta', { id: question.id, text })
      return json({
        text,
        ...(question.format === 'json' ? { json: JSON.parse(text) } : {}),
        model: question.model ?? null,
        provider: question.provider ?? null,
        agent: question.provider === undefined ? 'claude-code' : null,
        usage: null,
        truncated: false,
        ...about,
      })
    },
    'providers.register': (input) => {
      need('providers.register')
      return addProvider(input)
    },
    'providers.update': (input) => {
      need('providers.register')
      const before = addedProviders.get(input?.id)
      if (!before) throw new Error(`The plugin has registered no provider "${input?.id}"`)
      return addProvider({ ...before, ...input })
    },
    'providers.unregister': (id) => {
      need('providers.register')
      addedProviders.delete(id)
      return null
    },
    'agents.register': (input) => {
      need('agents.register')
      const agent = requireOptions(
        input,
        ['id', 'name', 'command', 'args', 'env', 'icon'],
        'The agent',
      )
      if (typeof agent.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(agent.id)) {
        throw new Error('id must be at most 24 lowercase letters, digits and "-"')
      }
      if (typeof agent.name !== 'string' || typeof agent.command !== 'string') {
        throw new Error('name and command must be text')
      }
      addedAgents.set(agent.id, agent)
      return { agent: `plugin~p000000000000-${agent.id}`, available: true }
    },
    'agents.unregister': (id) => {
      need('agents.register')
      addedAgents.delete(id)
      return null
    },
    'network.download': async (target, init = {}) => {
      assertAllowedUrl(target, false)
      const headers = Object.fromEntries(
        Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
      )
      const sent = {
        url: target,
        method: 'GET',
        headers,
        download: true,
        timeoutMs: init.timeoutMs,
      }
      requests.push(sent)
      if (!options.fetch) throw new Error(`No fetch handler for download ${target}`)
      const reply = await options.fetch(sent)
      const status = reply.status ?? 200
      const replyHeaders = Object.fromEntries(
        Object.entries(reply.headers ?? {}).map(([key, value]) => [
          key.toLowerCase(),
          String(value),
        ]),
      )
      if (status < 200 || status >= 300) {
        return { status, headers: replyHeaders, file: null }
      }
      const bytes = Buffer.isBuffer(reply.body)
        ? reply.body
        : Buffer.from(
            typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? ''),
          )
      if (bytes.byteLength > MAX_DOWNLOAD_BYTES) {
        throw new Error(`Download exceeds the ${MAX_DOWNLOAD_BYTES}-byte limit`)
      }
      const handle = `dl-${nextDownload++}`
      downloads.set(handle, { url: target, bytes })
      return { status, headers: replyHeaders, file: { handle, size: bytes.byteLength } }
    },
    'network.upload': async (input) => {
      const opts = requireOptions(
        input,
        ['url', 'method', 'headers', 'timeoutMs', 'file', 'fields'],
        'network.upload input',
      )
      assertAllowedUrl(opts.url, false)
      const method = opts.method ?? 'POST'
      if (method !== 'POST' && method !== 'PUT') {
        throw new Error('The method must be one of POST, PUT')
      }
      const file = requireOptions(opts.file, ['handle', 'field', 'name', 'contentType'], 'file')
      const headers = Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
      )
      if (file.field === undefined && opts.fields !== undefined) {
        throw new Error('fields go only with a form, which file.field names the file in')
      }
      if (file.field !== undefined && headers['content-type'] !== undefined) {
        throw new Error('The header "content-type" of a form is set by Kettu')
      }
      const saved = outbound.get(file.handle)
      if (!saved) {
        throw new Error('The file handle is unknown, or the event it came with is already done')
      }
      const sent = {
        url: opts.url,
        method,
        headers,
        timeoutMs: opts.timeoutMs,
        upload: {
          field: file.field,
          name: file.name ?? saved.name,
          contentType: file.contentType ?? headers['content-type'] ?? saved.mimeType,
          fields: { ...opts.fields },
          bytes: saved.bytes,
        },
      }
      requests.push(sent)
      if (!options.fetch) throw new Error(`No fetch handler for upload ${opts.url}`)
      return fetchReply(await options.fetch(sent))
    },
    'network.ws.open': async (opts = {}) => {
      assertAllowedUrl(opts.url, true)
      const id = `ws-${nextSocketId++}`
      const record = { id, url: opts.url, headers: opts.headers ?? {}, open: true }
      wsSockets.set(id, record)
      await options.wsOpen?.(record)
      return { id }
    },
    'network.ws.send': (opts = {}) => {
      const record = wsSockets.get(opts.id)
      if (!record || !record.open) throw new Error(`WebSocket "${opts.id}" is not open`)
      const frame = { id: opts.id, data: opts.data, encoding: opts.encoding ?? 'text' }
      wsSent.push(frame)
      options.wsSend?.(frame)
      return null
    },
    'network.ws.close': (opts = {}) => {
      const record = wsSockets.get(opts.id)
      if (record) {
        record.open = false
        wsSockets.delete(opts.id)
      }
      return null
    },
    'sessions.list': async (opts = {}) => {
      need('sessions.summary')
      const { limit } = sessionChecks['sessions.list'](opts)
      const listed = options.sessionsList
        ? await options.sessionsList(opts)
        : knownSessions().filter(
            (session) =>
              (opts.origins ?? (opts.parentId ? [session.origin] : ['user'])).includes(
                session.origin,
              ) ||
              (opts.includeSubagents === true && session.origin === 'subagent'),
          )
      const sessions = Array.isArray(listed) ? listed : (listed.sessions ?? [])
      const shown = options.sessionsList
        ? sessions
        : sessions.filter(
            (session) =>
              (opts.projectKey === undefined || session.projectKey === opts.projectKey) &&
              (opts.project === undefined || session.project === opts.project) &&
              (opts.parentId === undefined || session.parentId === opts.parentId) &&
              (opts.includeArchived === true || !session.archived),
          )
      return json({
        sessions: shown.slice(0, limit).map((session) => sessionFor(session, permissions)),
      })
    },
    'sessions.get': (id) => {
      need('sessions.summary')
      sessionChecks['sessions.get'](id)
      const session = knownSessions().find((item) => item.id === id)
      if (!session) throw new Error(`No session ${id}`)
      return json(sessionFor(session, permissions))
    },
    'sessions.usage': (given) => {
      need('usage.read')
      need('sessions.summary')
      const { id } = sessionChecks['sessions.get'](given)
      if (!knownSessions().some((item) => item.id === id)) throw new Error(`No session ${id}`)
      const values = options.sessionUsage
      return json(
        values && Object.hasOwn(values, id)
          ? values[id]
          : {
              context: null,
              tokens: null,
              lastRequest: null,
              speed: null,
            },
      )
    },
    'sessions.read': async (opts) => {
      need('sessions.content')
      const { limit } = sessionChecks['sessions.read'](opts)
      if (options.sessionsRead) return json(await options.sessionsRead(opts))
      const all = options.turns?.[opts?.id] ?? []
      const page = all
        .filter((turn) => opts.before === undefined || turn.number < opts.before)
        .slice(-limit)
      const first = page[0]?.number ?? null
      return json({
        total: all.length,
        turns: page.map(({ tools, ...turn }) => ({
          ...turn,
          ...(opts.tools === true ? { tools: tools ?? [] } : {}),
        })),
        moreBefore: first !== null && first > 1 ? first : null,
      })
    },
    'sessions.search': (opts) => {
      need('sessions.content')
      const { query, limit } = sessionChecks['sessions.search'](opts)
      const words = query.toLowerCase().split(/\s+/).filter(Boolean)
      if (words.join('').length < 2) {
        throw new Error('text must hold at least 2 characters to look for')
      }
      const found = (options.turns?.[opts.id] ?? [])
        .flatMap((turn) =>
          /** @type {const} */ (['user', 'assistant']).map((role) => ({
            turn: turn.number,
            role,
            excerpt: turn[role].slice(0, 200),
            count: turn[role].toLowerCase().split(/** @type {string} */ (words[0])).length - 1,
            text: turn[role].toLowerCase(),
          })),
        )
        .filter((match) => words.every((word) => match.text.includes(word)))
        .reverse()
      return json({
        matches: found.slice(0, limit).map(({ turn, role, excerpt, count }) => ({
          turn,
          role,
          excerpt,
          count,
        })),
        more: found.length > limit,
      })
    },
    ...steering.calls,
    'bots.list': (opts = {}) => {
      need('bots.bridge')
      const answer = json(
        options.botsList?.(opts) ?? {
          bots: [
            {
              id: 'bot-1',
              handle: 'dev',
              name: 'Dev Bot',
              paused: false,
              isDefault: true,
              replyMode: null,
              scope: [],
            },
          ],
          defaultBotId: 'bot-1',
        },
      )
      return { ...answer, roles: older ? undefined : true }
    },
    'bots.credentials': (opts = {}) => {
      need('bots.bridge')
      return json(credentials[opts.connection] ?? {})
    },
    'bots.inbound': async (message) => {
      need('bots.bridge')
      const clean = readMessage(json(message), older)
      for (const file of clean.files ?? []) {
        if (file && typeof file.handle === 'string') {
          const saved = downloads.get(file.handle)
          if (!saved) throw new Error(`Unknown or expired download handle "${file.handle}"`)
          downloads.delete(file.handle)
          used.set(file.handle, saved)
        }
      }
      inbounds.push(clean)
      return json((await options.botsInbound?.(clean)) ?? inboundAnswer(clean))
    },
    'bots.channelStatus': (status) => {
      need('bots.bridge')
      const clean = json(status)
      if (older) delete clean.roles
      if (clean.connection && clean.roles) {
        connectionRoles.set(clean.connection, checkRoles(clean.roles))
      }
      channelStatuses.push(clean)
      return null
    },
    'connector.session': async () => {
      need('kettu.connector')
      return json(
        (await options.connectorSession?.()) ?? {
          signedIn: true,
          connectorUrl: 'https://connectors.kettu.sh',
          hostId: 'host-test-1',
          accessToken: 'tok-connector',
        },
      )
    },
    'random.bytes': (length) => {
      if (!Number.isInteger(length) || length < 1 || length > 256) {
        throw new Error('random.bytes takes 1 to 256 bytes')
      }
      return randomBytes(length).toString('hex')
    },
    'crypto.sha256': (arg) => cryptoSha256(arg),
    'crypto.hmacSha256': (arg) => cryptoHmacSha256(arg),
    'encoding.base64Encode': (arg) => encodingBase64Encode(arg),
    'encoding.base64Decode': (arg) => encodingBase64Decode(arg),
    'requests.answer': async (arg) => {
      need('requests.answer')
      answers.push(json(arg))
      await options.answer?.(arg)
      return { request: arg.request, decision: arg.decision }
    },
    'remote.hosts.list': async () => {
      need('remote.hosts')
      return json(
        (await options.remoteHosts?.()) ?? [
          { id: 'host-mac-mini', name: 'Mac Mini', platform: 'darwin', online: true },
        ],
      )
    },
    'remote.forward.listPorts': async (hostId) => {
      need('remote.forward')
      return json((await options.remoteForwardListPorts?.(hostId)) ?? [])
    },
    'remote.forward.open': async (params) => {
      need('remote.forward')
      const tunnel = (await options.remoteForwardOpen?.(params)) ?? {
        id: `tun-${nextTunnelId++}`,
        hostId: params.hostId,
        remotePort: params.remotePort,
        localPort: params.localPort ?? 18080,
      }
      forwardTunnels.set(tunnel.id, json(tunnel))
      return json(tunnel)
    },
    'remote.forward.close': async (tunnelId) => {
      need('remote.forward')
      forwardTunnels.delete(tunnelId)
      await options.remoteForwardClose?.(tunnelId)
      return null
    },
    'remote.forward.list': () => {
      need('remote.forward')
      return json([...forwardTunnels.values()])
    },
    'remote.inbox.status': async () => {
      need('remote.stream')
      return json(
        (await options.remoteInboxStatus?.()) ?? {
          enabled: true,
          recent: [],
        },
      )
    },
    'remote.inbox.send': async (params) => {
      need('remote.stream')
      const saved = downloads.get(params.handle)
      if (!saved) throw new Error(`Unknown or expired download handle "${params.handle}"`)
      downloads.delete(params.handle)
      used.set(params.handle, saved)
      const out = (await options.remoteInboxSend?.(params, saved)) ?? {
        id: `inbox-${nextDownload}`,
        bytes: saved.bytes.byteLength,
      }
      return json(out)
    },
    'remote.stream.send': async (params = {}) => {
      need('remote.stream')
      const entryMsg = json(params)
      remoteSent.push(entryMsg)
      await options.remoteStreamSend?.(entryMsg)
      return null
    },
    'usage.limits.list': async (opts = {}) => {
      need('usage.read')
      return json(
        (await options.usageLimitsList?.(opts)) ?? {
          accounts: options.usageLimits ?? [],
        },
      )
    },
    'usage.buckets.list': (opts) => {
      need('usage.read')
      return json({ hostId: 'host_test', ...bucketPage(options.usageBuckets ?? [], opts) })
    },
    ...Object.fromEntries(
      /** @type {const} */ ([
        'projects',
        'workflows',
        'routines',
        'agents',
        'mcpServers',
        'commands',
        'roles',
        'bots',
      ]).map((list) => [
        `workspace.${list}`,
        (/** @type {unknown} */ opts) => {
          need('workspace.read')
          const all =
            list === 'projects' ? workspace.projects(opts).archived : (workspace.all(opts), true)
          const items = placed(options.workspace?.[list] ?? [])
          return json({
            [list]: all ? items : items.filter((item) => !item.archived),
          })
        },
      ]),
    ),
    'workspace.tasks': (opts = {}) => {
      need('workspace.read')
      const { archived, ...page } = workspace.tasks(opts)
      const all = placed(options.workspace?.tasks ?? [])
      const { items, nextCursor } = pageAfter(
        archived ? all : all.filter((task) => !task.archived),
        page,
      )
      return json({ tasks: items, nextCursor })
    },
    'workspace.artifacts': (opts = {}) => {
      need('workspace.read')
      const { items, nextCursor } = pageAfter(
        placed(options.workspace?.artifacts ?? []),
        workspace.artifacts(opts),
      )
      return json({ artifacts: items, nextCursor })
    },
    'providers.list': () => {
      need('providers.read')
      return json(options.providers ?? [])
    },
    'quota.invalidate': () => {
      if (!entry.quotaSource) {
        throw new Error('quota.invalidate requires a declared quotaSource in plugin.json')
      }
      if (clock.now - lastQuotaInvalidateAt < 5000) {
        return { accepted: false }
      }
      lastQuotaInvalidateAt = clock.now
      quotaInvalidations.push(clock.now)
      return { accepted: true }
    },
    'projects.add': async (arg) => {
      need('projects.add')
      const clean = json(arg)
      projectAdditions.push(clean)
      return json((await options.projectsAdd?.(clean)) ?? { status: 'added', path: clean.path })
    },
    'ui.toast': (text, tone) => {
      const line = needText(text, 'text', 300).replace(/\s+/g, ' ').trim()
      if (tone !== undefined && tone !== null && !TONES.includes(tone)) {
        throw new Error(`tone must be one of ${TONES.join(', ')}`)
      }
      toasts.push({ text: line, tone: tone ?? 'neutral' })
      return null
    },
    'ui.openView': (view, params) => {
      const decl = (entry.views ?? []).find((/** @type {any} */ item) => item.id === view)
      if (!decl || decl.page) {
        throw new Error(`${view} is not a view this plugin declares outside its own page`)
      }
      const clicked = takeClick()
      opened.push({ kind: 'view', view, params: params ?? {}, clicked })
      return { opened: clicked }
    },
    'ui.setBadge': (id, value) => {
      const page = (entry.slots ?? []).find((/** @type {any} */ item) => item.id === id)
      if (page?.slot !== 'sidebar.page') {
        throw new Error(`${id} is not an entry of this plugin's slots that shows a badge`)
      }
      const counts = Number.isInteger(value) && value >= 0 && value <= MAX_BADGE
      if (value !== null && value !== true && !counts) {
        throw new Error(
          `The badge must be a whole number from 0 to ${MAX_BADGE}, true for a dot, or null for none`,
        )
      }
      if (value === null || value === 0) badges.delete(id)
      else badges.set(id, value)
      return null
    },
    'ui.postMessage': (message, /** @type {any} */ to = {}) => {
      const { view, frame } = requireOptions(to ?? {}, ['view', 'frame'], 'ui.postMessage')
      const custom = (entry.views ?? []).filter((/** @type {any} */ v) => v.kind === 'custom')
      if (view !== undefined && !custom.some((/** @type {any} */ item) => item.id === view)) {
        throw new Error(`${view} is not a custom view of this plugin`)
      }
      const said = message ?? null
      if (JSON.stringify(said).length > MAX_MESSAGE) {
        throw new Error('The message is larger than 1 MB')
      }
      posted.push(json({ message: said, view, frame }))
      return options.openPages ?? 1
    },
    'ui.setItem': (id, value, setOptions) => {
      const { session } = requireOptions(setOptions ?? {}, ['session', 'refreshSeconds'], 'options')
      const slot = (entry.slots ?? []).find((/** @type {any} */ item) => item.id === id)?.slot
      if (!ITEM_SLOTS.includes(slot)) {
        throw new Error(`${id} is not an entry of this plugin's slots that shows an item`)
      }
      if (session !== undefined) {
        if (slot === 'tray.widget' || slot === 'island.item') {
          throw new Error(`${slot} is not in a session, so it takes no session`)
        }
        need('sessions.summary')
      }
      const list = Array.isArray(value) ? value : value === null ? [] : [value]
      const max = slot === 'board.status' ? 50 : 1
      if (list.length > max) throw new Error(`${slot} shows ${max} at most`)
      for (const item of list) needText(item?.text, 'text', Infinity)
      const key = session === undefined ? id : `${id}/${session}`
      if (list.length === 0) items.delete(key)
      else items.set(key, value)
      return null
    },
    'ui.focusSession': (id) => {
      needText(id, 'id', 200)
      needClick('ui.focusSession')
      const known = options.sessions?.some((session) => session.id === id) ?? true
      if (!known) throw new Error(`There is no session ${id}`)
      opened.push({ kind: 'session', id })
      return null
    },
    'ui.openArtifact': (id) => {
      needText(id, 'id', 200)
      needClick('ui.openArtifact')
      opened.push({ kind: 'artifact', id })
      return null
    },
    'ui.compose': (given) => {
      const { text, project, workflowId, focus } = uiCompose(given)
      if (!hasClick()) needClick('ui.compose')
      if (typeof project === 'string') {
        const isAbs = /^(?:[\\/]|[A-Za-z]:[\\/])/.test(project)
        if (isAbs && !permissions.includes('projects.paths')) {
          throw new Error(
            'A project path needs the permission projects.paths; pass projectKey instead',
          )
        }
        const projects = options.workspace?.projects
        if (projects !== undefined) {
          const found = projects.find((item) =>
            isAbs ? item.projectPath === project : item.projectKey === project,
          )
          if (!found) {
            throw new Error(
              isAbs
                ? `${project.slice(0, 200)} is not one of the user's projects on this computer`
                : `No project here has the key ${project.slice(0, 200)}`,
            )
          }
          if (found.archived) throw new Error('That project is archived')
          if (found.missing) {
            throw new Error('The folder of that project is not available on this computer')
          }
        }
      }
      if (workflowId !== undefined) {
        const workflows = options.workspace?.workflows
        if (workflows !== undefined) {
          const found = workflows.find((item) => item.id === workflowId)
          if (!found) throw new Error(`There is no workflow ${workflowId}`)
          if (found.enabled === false) throw new Error(`Workflow ${workflowId} is turned off`)
          if (found.usable === false) {
            throw new Error(`Workflow ${workflowId} has errors and cannot be used`)
          }
          if (found.approval !== undefined && found.approval !== 'approved') {
            throw new Error(`Workflow ${workflowId} is not approved`)
          }
        }
      }
      takeClick()
      opened.push({
        kind: 'compose',
        ...(text !== undefined ? { text } : {}),
        ...(project !== undefined ? { project } : {}),
        ...(workflowId !== undefined ? { workflowId } : {}),
        focus,
      })
      return null
    },
  }

  const sandbox = vm.createContext({})
  const kettu = {
    /**
     * @param {string} call
     * @param {...any} args
     */
    call: async (call, ...args) => {
      if (!Object.hasOwn(calls, call)) throw new Error(`The plugin API has no call "${call}"`)
      return json(await calls[call](...json(args)))
    },
    /**
     * @param {string} event
     * @param {Function} listener
     */
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)?.add(listener)
      return () => listeners.get(event)?.delete(listener)
    },
  }
  const timers = {
    /**
     * @param {() => void} callback
     * @param {number} [ms]
     */
    setTimeout(callback, ms = 0) {
      const id = clock.next++
      clock.timers.push({ id, at: clock.now + Math.max(1, Number(ms) || 0), callback })
      return id
    },
    /** @param {number} id */
    clearTimeout(id) {
      clock.timers = clock.timers.filter((timer) => timer.id !== id)
    },
  }
  /** @param {string} level */
  const log =
    (level) =>
    (/** @type {any[]} */ ...args) =>
      logs.push({ level, text: args.map(String).join(' ') })
  const module = { exports: /** @type {Record<string, any>} */ ({}) }
  Object.assign(sandbox, {
    kettu,
    module,
    exports: module.exports,
    console: Object.freeze({
      log: log('info'),
      info: log('info'),
      warn: log('warn'),
      error: log('error'),
      debug: log('debug'),
    }),
    ...timers,
  })
  vm.runInContext('delete globalThis.Intl; delete globalThis.WebAssembly', sandbox)
  vm.runInContext('(function (now) { Date.now = now })', sandbox)(() => clock.now)
  vm.runInContext(source, sandbox, { filename })

  /**
   * The payload with handles in place of its files' bytes, and those handles.
   * @param {string} event
   * @param {any} payload
   */
  const lendFiles = (event, payload) => {
    const files = payload?.payload?.files
    if ((event !== 'botChannel.reply' && event !== 'botChannel.send') || !files) {
      return { payload, handles: [] }
    }
    const channel = (entry.botChannels ?? []).find(
      (/** @type {any} */ item) => item.id === payload.channel,
    )
    const message = { ...payload.payload }
    delete message.files
    if (channel?.capabilities?.outboundFiles !== true) {
      return { payload: { ...payload, payload: message }, handles: [] }
    }
    const lent = files.map((/** @type {any} */ file) => {
      const { name, mimeType = 'application/octet-stream', kind = 'file' } = file
      const bytes = Buffer.from(file.bytes ?? '')
      const handle = `out-${nextOutbound++}`
      outbound.set(handle, { name, mimeType, bytes })
      return { handle, name, size: bytes.byteLength, mimeType, kind }
    })
    return {
      payload: { ...payload, payload: { ...message, files: lent } },
      handles: lent.map((/** @type {any} */ file) => file.handle),
    }
  }

  const plugin = {
    manifest,
    entry,
    call: kettu.call,
    exports: module.exports,
    requests,
    answers,
    inbounds,
    /** What a handle passed on to `bots.inbound` or `remote.inbox.send` held: `{ url, bytes }`. */
    handed: (/** @type {string} */ handle) => used.get(handle),
    channelStatuses,
    wsSockets,
    wsSent,
    listening,
    questions,
    providers: addedProviders,
    agents: addedAgents,
    /**
     * Sends a request to one of the plugin's listeners and gives the whole answer, with the parts
     * written after it.
     * @param {string} name
     * @param {import('./testing.d.ts').FakeListenerRequest} [request]
     */
    async request(name, request = {}) {
      if (!listening.has(name)) throw new Error(`The plugin does not listen as "${name}"`)
      const { pathname, search, searchParams } = new URL(request.path ?? '/', 'http://127.0.0.1')
      /** @type {Buffer[]} */
      const written = []
      /** @type {(value: null) => void} */
      let end = () => {}
      const ended = new Promise((resolve) => {
        end = resolve
      })
      const id = hold({ close: () => end(null) })
      const answer = await plugin.hook('network.request', {
        id,
        listener: name,
        method: request.method ?? 'GET',
        path: pathname,
        search,
        query: Object.fromEntries(searchParams),
        headers: lowerCased(request.headers),
        body: bytesOf(request.body).toString('utf8'),
        encoding: 'text',
        bodyHandle: null,
        from: '127.0.0.1',
      })
      if (typeof answer !== 'object') throw new Error('No listener answered the request')
      const { body } = answer
      if (typeof body === 'string') written.push(Buffer.from(body))
      else if (body?.base64 !== undefined) written.push(Buffer.from(body.base64, 'base64'))
      else if (body?.handle !== undefined) {
        written.push(
          downloads.get(body.handle)?.bytes ?? Buffer.concat(held(body.handle).parts ?? []),
        )
      }
      if (answer.more) {
        const own = held(id)
        own.write = (bytes) => void written.push(bytes)
        own.finish = () => {
          handles.delete(id)
          end(null)
          return null
        }
        await ended
      }
      handles.delete(id)
      return {
        status: answer.status ?? 200,
        headers: lowerCased(answer.headers),
        body: Buffer.concat(written).toString('utf8'),
      }
    },
    remoteSent,
    projectAdditions,
    files: computer.files,
    commands: computer.commands,
    programs: computer.programs,
    native: computer.native,
    gitCalls: computer.gitCalls,
    refreshes,
    posted,
    sessionActions,
    logs,
    statuses,
    quotaInvalidations,
    /** What `ui.toast` showed, `ui.setBadge` left on each page, and the script opened. */
    toasts,
    badges,
    items,
    opened,
    storage,
    clock,
    setSetting: (/** @type {string} */ key, /** @type {any} */ value) => {
      settings[key] = value
      computer.settingChanged(key)
    },
    setSecret: (/** @type {string} */ key, /** @type {string | null} */ value) =>
      void (secrets[key] = value),
    setCredentials: (
      /** @type {string} */ connection,
      /** @type {Record<string, string>} */ values,
    ) => void (credentials[connection] = values),
    /** The listeners' answers for an event, in the order they were added. */
    async emit(/** @type {string} */ event, /** @type {any} */ payload) {
      const out = []
      const given = lendFiles(event, payload)
      const click = { until: clock.now + CLICK_MS }
      if (CLICK_EVENTS.includes(event)) clicks.add(click)
      try {
        for (const listener of [...(listeners.get(event) ?? [])]) {
          out.push(json(await listener(json(given.payload))))
        }
      } finally {
        for (const handle of given.handles) outbound.delete(handle)
        click.until = Math.min(click.until, clock.now + AFTER_ANSWER_MS)
      }
      return out
    },
    /** The first non-nullish listener's answer, as a hook is answered. */
    async hook(/** @type {string} */ event, /** @type {any} */ payload) {
      const eventAnswers = await plugin.emit(event, payload)
      const first = eventAnswers.find((answer) => answer !== null && answer !== undefined)
      if (event === 'botChannel.test' && !older && first?.roles) {
        const roles = checkRoles(first.roles)
        if (payload?.connection) connectionRoles.set(payload.connection.id, roles)
      }
      return first
    },
    toolCalls: tools.calls,
    extensions: tools.added,
    /** Calls an exported tool declared in `extensions["sh.kettu"].tools`, for a session or none. */
    async tool(
      /** @type {string} */ toolName,
      /** @type {any} */ args,
      /** @type {{ session?: string }} */ { session } = {},
    ) {
      const declaredTool = entry.tools?.find((/** @type {any} */ t) => t.name === toolName)
      if (!declaredTool) throw new Error(`The manifest declares no tool "${toolName}"`)
      const context = { session: session ?? null }
      return tools.during(context.session, async () =>
        json(await module.exports[toolName](json(args), json(context))),
      )
    },
    /** Calls a function the manifest names under `provides`, as the plugin `from` would. */
    async callAs(
      /** @type {{ publisher: string | null, name: string, plugin: string }} */ from,
      /** @type {string} */ fn,
      /** @type {any} */ args = null,
    ) {
      if (!entry.provides?.some((/** @type {any} */ item) => item.name === fn)) {
        throw new Error(`The manifest offers no function "${fn}"`)
      }
      return json(await module.exports[fn](json(args), { from: json(from) }))
    },
    notices: background.notices,
    shortcuts: background.shortcuts,
    clipboard: background.clipboard,
    clickNotice: background.clickNotice,
    pressShortcut: background.pressShortcut,
    /** Advances the fake clock, running due wakes, timers and their micro/macrotasks in order. */
    async advance(/** @type {number} */ ms) {
      const target = clock.now + ms
      for (;;) {
        await macrotask()
        const wake = background.next()
        if (wake <= Math.min(target, ...clock.timers.map((timer) => timer.at))) {
          clock.now = Math.max(clock.now, wake)
          await background.wake()
          continue
        }
        const due = clock.timers
          .filter((timer) => timer.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (!due) break
        clock.timers = clock.timers.filter((timer) => timer !== due)
        clock.now = Math.max(clock.now, due.at)
        due.callback()
      }
      clock.now = target
      await macrotask()
    },
    pendingTimers: () => clock.timers.length,
  }
  return plugin
}

/**
 * Loads `<pluginDir>/plugin.json` and its declared `extensions["sh.kettu"].script` into an
 * isolated sandbox harness.
 *
 * @param {string} pluginDir Absolute or relative path to the plugin folder containing `plugin.json`.
 * @param {import('./testing.d.ts').PluginHarnessOptions} [options]
 * @returns {import('./testing.d.ts').PluginTestHarness}
 */
export function loadPlugin(pluginDir, options = {}) {
  const dir = path.resolve(pluginDir)
  const manifest = JSON.parse(readFileSync(path.join(dir, 'plugin.json'), 'utf8'))
  const entry = manifest?.extensions?.['sh.kettu']
  if (!entry || typeof entry.script !== 'string') {
    throw new Error(
      `Manifest at ${path.join(dir, 'plugin.json')} has no extensions["sh.kettu"].script`,
    )
  }
  const scriptPath = path.resolve(dir, entry.script)
  const source = readFileSync(scriptPath, 'utf8')
  return loadPluginFromSource(
    {
      manifest,
      source,
      filename: `${manifest.name ?? path.basename(dir)}/${entry.script}`,
    },
    options,
  )
}
