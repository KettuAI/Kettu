import type { McpInstallEntry } from '@shared/mcp-discovery'
// `market-keys.json`: what the user filled in for the inputs of the servers the Marketplace
// installed, API tokens among them, and each OAuth server's sign-in, by server id. Kept apart from
// the settings, encrypted by the system in the desktop app, and in a file only the user can read
// either way; the daemon, which has no such encryption, keeps them in that file alone. Both go to
// the agent host only: a client learns which inputs are set, never what they hold, and nothing of
// a sign-in.

import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { BOT_CHANNEL_CONNECTION_ID } from '@shared/plugin-bot-channels'
import { PLUGIN_ID } from '@shared/plugins'
import { PROVIDER_ID_RE, PROVIDER_MAX_COUNT } from '@shared/providers'
import {
  specInputs,
  type MarketKeyState,
  type MarketServer,
  type McpSpec,
} from '@shared/marketplace'
import { t, tEnglish } from './i18n'
import { quarantineFile, readJsonFile, writeFileAtomic } from './json-file'
import type { Logger } from './log'
import { noteUnread } from './unread-files'
import type { IdentityCipher } from './remote-identity'
import { MAX_MARKET_SERVERS } from './settings-schema'

/** The values of each server's inputs, by server id and input name, for the agent host alone. */
export type MarketKeyValues = Record<string, Record<string, string>>

/** The whole store as `host:market-keys` carries it: input values, and OAuth sign-ins by server id. */
export interface MarketKeysPush {
  values: MarketKeyValues
  oauth: Record<string, string>
  agentEnv: Record<string, Record<string, string>>
  /** The secrets the plugins declare, by plugin id then key; only that plugin's script reads one. */
  pluginSecrets: Record<string, Record<string, string>>
  /** The secrets of Bots' webhook entries, by entry id, left out with none; they check calls alone. */
  botWebhookSecrets?: Record<string, string>
  /** Each Bot channel connection's credentials, by connection id, left out with none. */
  botChannelSecrets?: Record<string, Record<string, string>>
  /** The key that seals the backups of agents' MCP files, once one was asked for. */
  backupKey?: string
  /** Model provider API keys by provider id, left out with none; agent host memory only. */
  providerKeys?: Record<string, string>
  /** The addresses each provider key was entered for; one without an entry predates them. */
  providerKeyAddresses?: Record<string, string[]>
  /** True when provider keys are stored in an unencrypted owner-only file (e.g. daemon). */
  providerKeysPlainText?: boolean
}

// Version 1 held only the input values.
const VERSION = 3
const FILE_MODE = 0o600
/** The most a value may hold, in UTF-8 bytes. */
export const MAX_KEY_BYTES = 8192
const MAX_SERVER_ID = 200
const MAX_INPUT_NAME = 128
const MAX_INPUTS = 64
/** The most plugins that may keep secrets. */
const MAX_SECRET_PLUGINS = 1000
/** The most webhook entries whose secrets may be kept. */
const MAX_WEBHOOK_SECRETS = 2000
const WEBHOOK_ID = /^[A-Za-z0-9_-]{16,64}$/
/** The most Bot channel connections whose credentials may be kept. */
const MAX_CHANNEL_CONNECTIONS = 1000
/** The most credentials one connection keeps. */
const MAX_CHANNEL_FIELDS = 16
/** The most addresses one model provider key is kept for. */
const MAX_KEY_ADDRESSES = 64
const MAX_SEALED_CHARS = 64 * 1024 * 1024
/** The most a server's OAuth sign-in may hold, in UTF-8 bytes. */
export const MAX_OAUTH_BYTES = 64 * 1024

export function marketKeysFile(dataPath: string): string {
  return join(dataPath, 'market-keys.json')
}

/** A call refused, with the code a device is answered: bad input, or a store that cannot keep keys. */
export class MarketKeysError extends Error {
  constructor(
    readonly code: 'invalid_params' | 'unavailable',
    message: string,
  ) {
    super(message)
    this.name = 'MarketKeysError'
  }
}

const invalid = (message: string): MarketKeysError => new MarketKeysError('invalid_params', message)

type Keys = Map<string, Map<string, string>>

/** What the store holds: input values, and the agent host's opaque OAuth sign-in per server. */
interface Contents {
  keys: Keys
  oauth: Map<string, string>
  agentEnv: Map<string, Map<string, string>>
  pluginSecrets: Keys
  botWebhookSecrets: Map<string, string>
  botChannelSecrets: Keys
  backupKey: string | null
  providerKeys: Map<string, string>
  providerKeyAddresses: Map<string, string[]>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type ValueProblem = 'empty' | 'tooLarge' | 'nul' | 'lineBreak'

/** A value an input may hold; a header's must stay on one line, which would else start another. */
function valueProblem(value: string, header: boolean): ValueProblem | null {
  if (value.length === 0) return 'empty'
  if (Buffer.byteLength(value, 'utf8') > MAX_KEY_BYTES) return 'tooLarge'
  if (value.includes('\0')) return 'nul'
  if (header && /[\r\n]/.test(value)) return 'lineBreak'
  return null
}

/** A value's problem as the error says it, for the input it was meant for. */
function valueProblemText(problem: ValueProblem, name: string): string {
  switch (problem) {
    case 'empty':
      return t('marketKeys.valueEmpty', { name })
    case 'tooLarge':
      return t('marketKeys.valueTooLarge', { name, bytes: MAX_KEY_BYTES })
    case 'nul':
      return t('marketKeys.valueNul', { name })
    case 'lineBreak':
      return t('marketKeys.valueLineBreak', { name })
  }
}

/** Why a keys file is read but never written this run. */
type ReadOnly = 'unreadable' | 'newer' | 'undecryptable'

function readOnlyText(reason: ReadOnly, say: typeof t = t): string {
  switch (reason) {
    case 'unreadable':
      return say('marketKeys.unreadable')
    case 'newer':
      return say('marketKeys.newer')
    case 'undecryptable':
      return say('marketKeys.undecryptable')
  }
}

/** The inputs of a spec by name, with whether each is a header. */
function inputsOf(spec: McpSpec): Map<string, boolean> {
  return new Map(specInputs(spec).map((input) => [input.name, spec.type === 'http']))
}

function parseValues(raw: unknown, limit = MAX_MARKET_SERVERS): Keys | null {
  if (!isRecord(raw)) return null
  const entries = Object.entries(raw)
  if (entries.length > limit) return null
  const keys: Keys = new Map()
  for (const [id, inputs] of entries) {
    if (id.length === 0 || id.length > MAX_SERVER_ID || !isRecord(inputs)) return null
    const values = Object.entries(inputs)
    if (values.length > MAX_INPUTS) return null
    const kept = new Map<string, string>()
    for (const [name, value] of values) {
      if (name.length === 0 || name.length > MAX_INPUT_NAME || typeof value !== 'string') {
        return null
      }
      if (value.length === 0 || Buffer.byteLength(value, 'utf8') > MAX_KEY_BYTES) return null
      kept.set(name, value)
    }
    if (kept.size > 0) keys.set(id, kept)
  }
  return keys
}

/** An OAuth sign-in as the agent host gives it: JSON text, and not too large. */
function isOAuthState(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (Buffer.byteLength(value, 'utf8') > MAX_OAUTH_BYTES) return false
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}

function parseWebhookSecrets(raw: unknown): Map<string, string> | null {
  if (!isRecord(raw)) return null
  const entries = Object.entries(raw)
  if (entries.length > MAX_WEBHOOK_SECRETS) return null
  const secrets = new Map<string, string>()
  for (const [id, secret] of entries) {
    if (!WEBHOOK_ID.test(id) || typeof secret !== 'string') return null
    if (secret.length === 0 || Buffer.byteLength(secret, 'utf8') > MAX_KEY_BYTES) return null
    secrets.set(id, secret)
  }
  return secrets
}

function parseProviderKeys(raw: unknown): Map<string, string> | null {
  if (!isRecord(raw)) return null
  const entries = Object.entries(raw)
  if (entries.length > PROVIDER_MAX_COUNT) return null
  const secrets = new Map<string, string>()
  for (const [id, secret] of entries) {
    if (!PROVIDER_ID_RE.test(id) || typeof secret !== 'string') return null
    if (secret.length === 0 || Buffer.byteLength(secret, 'utf8') > MAX_KEY_BYTES) return null
    if (/[\r\n\0]/.test(secret)) return null
    secrets.set(id, secret)
  }
  return secrets
}

/** A valid list of addresses, or an empty one, which leaves the key to be confirmed. */
function keyAddresses(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_KEY_ADDRESSES) return []
  const texts = raw.filter((each): each is string => typeof each === 'string' && each.length > 0)
  if (texts.length !== raw.length || texts.some((each) => each.length > MAX_KEY_BYTES)) return []
  return [...new Set(texts)].sort()
}

function parseKeyAddresses(
  raw: unknown,
  providerKeys: ReadonlyMap<string, string>,
): Map<string, string[]> {
  const addresses = new Map<string, string[]>()
  if (!isRecord(raw)) return addresses
  for (const [id, list] of Object.entries(raw)) {
    if (providerKeys.has(id)) addresses.set(id, keyAddresses(list))
  }
  return addresses
}

function parseChannelSecrets(raw: unknown): Keys | null {
  const secrets = parseValues(raw, MAX_CHANNEL_CONNECTIONS)
  if (!secrets) return null
  for (const [id, values] of secrets) {
    if (!BOT_CHANNEL_CONNECTION_ID.test(id) || values.size > MAX_CHANNEL_FIELDS) return null
  }
  return secrets
}

function parseOAuth(raw: unknown): Map<string, string> | null {
  if (!isRecord(raw)) return null
  const entries = Object.entries(raw)
  if (entries.length > MAX_MARKET_SERVERS) return null
  const oauth = new Map<string, string>()
  for (const [id, state] of entries) {
    if (id.length === 0 || id.length > MAX_SERVER_ID || !isOAuthState(state)) return null
    oauth.set(id, state)
  }
  return oauth
}

/** What a file of `version` holds: version 1 kept the input values alone. */
function parseContents(raw: unknown, version: 1 | 2 | 3): Contents | null {
  if (version === 1) {
    const keys = parseValues(raw)
    return (
      keys && {
        keys,
        oauth: new Map(),
        agentEnv: new Map(),
        pluginSecrets: new Map(),
        botWebhookSecrets: new Map(),
        botChannelSecrets: new Map(),
        backupKey: null,
        providerKeys: new Map(),
        providerKeyAddresses: new Map(),
      }
    )
  }
  if (!isRecord(raw)) return null
  const keys = parseValues(raw.values)
  const oauth = parseOAuth(raw.oauth)
  const agentEnv = version === 3 ? parseValues(raw.agentEnv) : new Map()
  // Added within version 3: a file without it holds none.
  const pluginSecrets =
    raw.pluginSecrets === undefined ? new Map() : parseValues(raw.pluginSecrets, MAX_SECRET_PLUGINS)
  const botWebhookSecrets =
    raw.botWebhookSecrets === undefined ? new Map() : parseWebhookSecrets(raw.botWebhookSecrets)
  const botChannelSecrets =
    raw.botChannelSecrets === undefined ? new Map() : parseChannelSecrets(raw.botChannelSecrets)
  // Added within version 3 as well: 32 bytes in base64.
  const backupKey = raw.backupKey === undefined ? null : raw.backupKey
  if (backupKey !== null && !isBackupKey(backupKey)) return null
  const providerKeys =
    raw.providerKeys === undefined ? new Map() : parseProviderKeys(raw.providerKeys)
  return (
    keys &&
    oauth &&
    agentEnv &&
    pluginSecrets &&
    botWebhookSecrets &&
    botChannelSecrets &&
    providerKeys && {
      keys,
      oauth,
      agentEnv,
      pluginSecrets,
      botWebhookSecrets,
      botChannelSecrets,
      backupKey,
      providerKeys,
      providerKeyAddresses: parseKeyAddresses(raw.providerKeyAddresses, providerKeys),
    }
  )
}

function isBackupKey(value: unknown): value is string {
  return (
    typeof value === 'string' && Buffer.from(value, 'base64').length === 32 && value.length === 44
  )
}

function contentsObject({
  keys,
  oauth,
  agentEnv,
  pluginSecrets,
  botWebhookSecrets,
  botChannelSecrets,
  backupKey,
  providerKeys,
  providerKeyAddresses,
}: Contents): MarketKeysPush {
  return {
    values: toObject(keys),
    oauth: Object.fromEntries(oauth),
    agentEnv: toObject(agentEnv),
    pluginSecrets: toObject(pluginSecrets),
    ...(botWebhookSecrets.size > 0
      ? { botWebhookSecrets: Object.fromEntries(botWebhookSecrets) }
      : {}),
    ...(botChannelSecrets.size > 0 ? { botChannelSecrets: toObject(botChannelSecrets) } : {}),
    ...(backupKey ? { backupKey } : {}),
    ...(providerKeys.size > 0 ? { providerKeys: Object.fromEntries(providerKeys) } : {}),
    ...(providerKeyAddresses.size > 0
      ? { providerKeyAddresses: Object.fromEntries(providerKeyAddresses) }
      : {}),
  }
}

/** Whether a server signs in with OAuth, so the store may keep a sign-in for it. */
function signsIn(server: MarketServer): boolean {
  return server.spec.type === 'http' && server.spec.oauth !== undefined
}

function toObject(keys: Keys): MarketKeyValues {
  return Object.fromEntries(
    [...keys].map(([id, inputs]) => [id, Object.fromEntries(inputs)] as const),
  )
}

/**
 * The contents without the keys of servers and inputs the settings no longer have, nor the sign-in
 * of a server that is gone or no longer signs in with OAuth.
 */
function pruned(
  {
    keys,
    oauth,
    agentEnv,
    pluginSecrets,
    botWebhookSecrets,
    botChannelSecrets,
    backupKey,
    providerKeys,
    providerKeyAddresses,
  }: Contents,
  servers: readonly MarketServer[],
): Contents {
  const next: Contents = {
    keys: new Map(),
    oauth: new Map(),
    agentEnv,
    pluginSecrets,
    botWebhookSecrets,
    botChannelSecrets,
    backupKey,
    providerKeys,
    providerKeyAddresses,
  }
  for (const server of servers) {
    const inputs = keys.get(server.id)
    if (inputs) {
      const declared = inputsOf(server.spec)
      const kept = new Map([...inputs].filter(([name]) => declared.has(name)))
      if (kept.size > 0) next.keys.set(server.id, kept)
    }
    const state = oauth.get(server.id)
    if (state !== undefined && signsIn(server)) next.oauth.set(server.id, state)
  }
  return next
}

function sameContents(a: Contents, b: Contents): boolean {
  return JSON.stringify(contentsObject(a)) === JSON.stringify(contentsObject(b))
}

/** A patch's shape, before it is checked against the server it names. */
function parsePatch(raw: unknown): { serverId: string; values: [string, string | null][] } {
  if (!isRecord(raw)) throw invalid('The keys must be an object')
  const extra = Object.keys(raw).find((key) => key !== 'serverId' && key !== 'values')
  if (extra) throw invalid(`Unknown field "${extra}"`)
  const { serverId, values } = raw
  if (typeof serverId !== 'string' || serverId.length === 0 || serverId.length > MAX_SERVER_ID) {
    throw invalid('"serverId" must name a server')
  }
  if (!isRecord(values)) throw invalid('"values" must be an object')
  const entries = Object.entries(values)
  if (entries.length > MAX_INPUTS) throw invalid(`"values" may set at most ${MAX_INPUTS} inputs`)
  for (const [name, value] of entries) {
    if (value !== null && typeof value !== 'string') {
      throw invalid(`"values.${name}" must be a string, or null to clear it`)
    }
  }
  return { serverId, values: entries as [string, string | null][] }
}

interface KeysFile {
  version: typeof VERSION
  encrypted: boolean
  /** The system's encryption of the contents' JSON in base64, or the contents themselves. */
  contents: string | MarketKeysPush
}

/**
 * How long the keys and sign-in of an uninstalled server are held, in memory only, so Undo of the
 * uninstall brings the server back as it was.
 */
export const UNINSTALL_HOLD_MS = 10 * 60_000

/** The keys and sign-in of an uninstalled server, held for Undo. */
interface HeldServer {
  /** The server's spec as it was, so only that same server takes them back. */
  spec: string
  keys: Map<string, string> | undefined
  oauth: string | undefined
  at: number
}

function specOf(server: MarketServer): string {
  return JSON.stringify(server.spec)
}

export interface MarketKeysOptions {
  file: string
  cipher: IdentityCipher
  /** Keeps keys in the file alone where the system cannot encrypt them: the daemon's way. */
  plainTextAllowed: boolean
  /** The servers the settings keep now; null while the settings could not be read. */
  servers(): readonly MarketServer[] | null
  /** The contents changed, for the agent host, which is sent them whole. */
  changed(contents: MarketKeysPush): void
  log: Logger
  now?: () => number
}

function changedInputs(
  server: MarketServer,
  before: ReadonlyMap<string, string> | undefined,
  values: readonly [string, string | null][],
): Map<string, string> {
  const declared = inputsOf(server.spec)
  const inputs = new Map(before)
  for (const [name, value] of values) {
    const header = declared.get(name)
    if (header === undefined) throw invalid(`"${server.name}" has no input "${name}"`)
    if (value === null) {
      inputs.delete(name)
      continue
    }
    const problem = valueProblem(value, header)
    if (problem) throw invalid(valueProblemText(problem, name))
    if (!inputs.has(name) && inputs.size >= MAX_INPUTS) {
      throw invalid(`"values" may keep at most ${MAX_INPUTS} inputs`)
    }
    inputs.set(name, value)
  }
  return inputs
}

/** Owns `market-keys.json`. Every change runs in turn, so none is lost to another. */
export class MarketKeys {
  private queue: Promise<unknown> = Promise.resolve()
  /** The servers the settings kept at the last prune, by id, with their specs. */
  private known = new Map<string, string>()
  /** The keys and sign-in of servers uninstalled lately, by id. */
  private readonly held = new Map<string, HeldServer>()

  private constructor(
    private readonly options: MarketKeysOptions,
    private contents: Contents,
    /** Why the file is not written this run, as when this system cannot decrypt it now. */
    private readOnly: ReadOnly | null,
    private storedPlainText: boolean,
  ) {}

  static async load(options: MarketKeysOptions): Promise<MarketKeys> {
    const { file, cipher, log } = options
    const read = await readJsonFile(file)
    let contents: Contents = {
      keys: new Map(),
      oauth: new Map(),
      agentEnv: new Map(),
      pluginSecrets: new Map(),
      botWebhookSecrets: new Map(),
      botChannelSecrets: new Map(),
      backupKey: null,
      providerKeys: new Map(),
      providerKeyAddresses: new Map(),
    }
    const canEncrypt = await cipher.available()
    let storedPlainText = !canEncrypt
    let readOnly: ReadOnly | null = null
    let resave = false
    const quarantine = async (reason: string): Promise<void> => {
      log.warn(`${file} is invalid: ${reason}`)
      try {
        log.warn(`Moved the invalid file to ${await quarantineFile(file)}`)
      } catch (error) {
        log.error(`Could not move the invalid ${file} aside`, error)
        readOnly = 'unreadable'
      }
    }
    // The parser's message quotes the text, which holds keys.
    if (read.kind === 'unreadable') {
      await quarantine('not JSON')
    } else if (read.kind === 'failed') {
      log.error(`Could not read ${file}: ${read.reason}; it stays as it is, its keys not used`)
      readOnly = 'unreadable'
    } else if (read.kind === 'ok') {
      const raw = read.value
      const version = isRecord(raw) ? raw.version : undefined
      // Version 1 kept its contents under `values`.
      const stored = isRecord(raw) ? (version === 1 ? raw.values : raw.contents) : undefined
      if (typeof version === 'number' && version > VERSION) {
        log.warn(`${file} comes from a newer version of Kettu; its keys are not used`)
        readOnly = 'newer'
      } else if (
        !isRecord(raw) ||
        (version !== 1 && version !== 2 && version !== VERSION) ||
        typeof raw.encrypted !== 'boolean'
      ) {
        await quarantine('not a keys file')
      } else if (!raw.encrypted) {
        const parsed = parseContents(stored, version)
        if (parsed) {
          contents = parsed
          storedPlainText = true
        } else await quarantine('the values are not valid')
        // Encrypted from now on where the system can.
        resave = parsed !== null && (version !== VERSION || !options.plainTextAllowed)
      } else if (!(await cipher.available())) {
        log.warn(`${file} is encrypted, which this system cannot undo now; its keys are not used`)
        readOnly = 'undecryptable'
      } else {
        try {
          if (typeof stored !== 'string' || stored.length > MAX_SEALED_CHARS) {
            throw new Error('the values are not sealed')
          }
          const { result, shouldReEncrypt } = await cipher.decrypt(Buffer.from(stored, 'base64'))
          let decrypted: unknown
          try {
            decrypted = JSON.parse(result)
          } catch {
            throw new Error('the values do not decrypt to JSON')
          }
          const parsed = parseContents(decrypted, version)
          if (!parsed) throw new Error('the values are not valid')
          contents = parsed
          storedPlainText = false
          resave = shouldReEncrypt || version !== VERSION
        } catch (error) {
          await quarantine((error as Error)?.message ?? String(error))
        }
      }
    }
    const store = new MarketKeys(options, contents, readOnly, storedPlainText)
    if (resave && !readOnly) {
      void store
        .run(() => store.save(store.contents))
        .catch((error: unknown) => {
          log.error(`Could not write ${file}`, error)
        })
    }
    if (read.kind === 'failed') noteUnread(file, () => store.retry())
    store.prune()
    return store
  }

  /** Reads the file again after it could not be read, and uses its keys once it does. */
  private async retry(): Promise<boolean> {
    const read = await MarketKeys.load(this.options)
    if (read.readOnly === 'unreadable') return false
    await this.run(async () => {
      this.contents = read.contents
      this.readOnly = read.readOnly
      this.storedPlainText = read.storedPlainText
      this.options.changed(this.contentsForHost())
    })
    return true
  }

  /** Which inputs of each server have a value; never the values. */
  state(): MarketKeyState {
    return Object.fromEntries(
      [...this.contents.keys].map(([id, inputs]) => [id, [...inputs.keys()]]),
    )
  }

  /** The values themselves, for the agent host alone. */
  values(): MarketKeyValues {
    return toObject(this.contents.keys)
  }

  agentEnvState(): Record<string, string[]> {
    return Object.fromEntries(
      [...this.contents.agentEnv].map(([id, vars]) => [id, [...vars.keys()]]),
    )
  }

  async setAgentEnv(agentId: string, variable: string, value: string | null): Promise<void> {
    if (
      typeof agentId !== 'string' ||
      !agentId ||
      agentId.length > MAX_SERVER_ID ||
      typeof variable !== 'string' ||
      !variable ||
      variable.length > MAX_INPUT_NAME
    ) {
      throw invalid('The agent and environment variable must be named')
    }
    if (value !== null && typeof value !== 'string') {
      throw invalid('An environment variable value is a text')
    }
    await this.run(async () => {
      if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
      const vars = new Map(this.contents.agentEnv.get(agentId))
      if (value === null) vars.delete(variable)
      else {
        const problem = valueProblem(value, false)
        if (problem) throw invalid(valueProblemText(problem, variable))
        if (!vars.has(variable) && vars.size >= MAX_INPUTS) {
          throw invalid(`An agent may keep at most ${MAX_INPUTS} environment variables`)
        }
        vars.set(variable, value)
      }
      const agentEnv = new Map(this.contents.agentEnv)
      if (vars.size > 0) {
        if (!agentEnv.has(agentId) && agentEnv.size >= MAX_MARKET_SERVERS) {
          throw invalid(`At most ${MAX_MARKET_SERVERS} agents may keep environment variables`)
        }
        agentEnv.set(agentId, vars)
      } else agentEnv.delete(agentId)
      await this.commit({ ...this.contents, agentEnv }, true)
    })
  }

  /**
   * Keeps or, with a null value, clears a secret a plugin declares; with a null key, clears every
   * secret of the plugin, as when it is removed. Settles once the file holds the change. Which keys
   * a plugin declares is the agent host's to check, since the store knows no plugins.
   */
  async setPluginSecret(pluginId: unknown, key: unknown, value: unknown): Promise<void> {
    if (typeof pluginId !== 'string' || !PLUGIN_ID.test(pluginId)) throw invalid('Not a plugin')
    if (
      key !== null &&
      (typeof key !== 'string' || key.length === 0 || key.length > MAX_INPUT_NAME)
    ) {
      throw invalid('Not a secret of a plugin')
    }
    if (value !== null && typeof value !== 'string') throw invalid('A secret is a text')
    await this.run(async () => {
      if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
      const secrets = new Map(this.contents.pluginSecrets.get(pluginId))
      if (key === null) secrets.clear()
      else if (value === null) secrets.delete(key)
      else {
        const problem = valueProblem(value, false)
        if (problem) throw invalid(valueProblemText(problem, key))
        if (!secrets.has(key) && secrets.size >= MAX_INPUTS) {
          throw invalid(`A plugin may keep at most ${MAX_INPUTS} secrets`)
        }
        secrets.set(key, value)
      }
      const pluginSecrets = new Map(this.contents.pluginSecrets)
      if (secrets.size > 0) {
        if (!pluginSecrets.has(pluginId) && pluginSecrets.size >= MAX_SECRET_PLUGINS) {
          throw invalid('Too many plugins keep secrets')
        }
        pluginSecrets.set(pluginId, secrets)
      } else pluginSecrets.delete(pluginId)
      // A clearing is used at once, as a removal is; a secret only once it is written.
      await this.commit({ ...this.contents, pluginSecrets }, value !== null && key !== null)
    })
  }

  /**
   * Keeps or, with a null value, clears the secret of a Bot's webhook entry. Settles once the file
   * holds the change; a clearing is used at once.
   */
  async setBotWebhookSecret(entryId: unknown, value: unknown): Promise<void> {
    if (typeof entryId !== 'string' || !WEBHOOK_ID.test(entryId)) {
      throw invalid('Not a webhook entry')
    }
    if (value !== null && typeof value !== 'string') throw invalid('A secret is a text')
    await this.run(async () => {
      if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
      const botWebhookSecrets = new Map(this.contents.botWebhookSecrets)
      if (value === null) {
        if (!botWebhookSecrets.delete(entryId)) return
      } else {
        const problem = valueProblem(value, false)
        if (problem) throw invalid(valueProblemText(problem, entryId))
        if (!botWebhookSecrets.has(entryId) && botWebhookSecrets.size >= MAX_WEBHOOK_SECRETS) {
          throw invalid('Too many webhook entries keep secrets')
        }
        botWebhookSecrets.set(entryId, value)
      }
      await this.commit({ ...this.contents, botWebhookSecrets }, value !== null)
    })
  }

  /**
   * Keeps a Bot channel connection's credentials, replacing those before, or clears them with null.
   * Settles once the file holds the change; a clearing is used at once.
   */
  async setBotChannelSecrets(connectionId: unknown, values: unknown): Promise<void> {
    if (typeof connectionId !== 'string' || !BOT_CHANNEL_CONNECTION_ID.test(connectionId)) {
      throw invalid('Not a Bot channel connection')
    }
    let kept: Map<string, string> | null = null
    if (values !== null) {
      if (!isRecord(values)) throw invalid('Credentials are texts by name')
      const entries = Object.entries(values)
      if (entries.length > MAX_CHANNEL_FIELDS) throw invalid('Too many credentials')
      kept = new Map()
      for (const [name, value] of entries) {
        if (name.length === 0 || name.length > MAX_INPUT_NAME || typeof value !== 'string') {
          throw invalid('Credentials are texts by name')
        }
        if (value === '') continue
        const problem = valueProblem(value, false)
        if (problem) throw invalid(valueProblemText(problem, name))
        kept.set(name, value)
      }
    }
    await this.run(async () => {
      if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
      const botChannelSecrets = new Map(this.contents.botChannelSecrets)
      if (kept === null || kept.size === 0) {
        if (!botChannelSecrets.delete(connectionId)) return
      } else {
        if (
          !botChannelSecrets.has(connectionId) &&
          botChannelSecrets.size >= MAX_CHANNEL_CONNECTIONS
        ) {
          throw invalid('Too many Bot channel connections keep credentials')
        }
        botChannelSecrets.set(connectionId, kept)
      }
      await this.commit({ ...this.contents, botChannelSecrets }, kept !== null && kept.size > 0)
    })
  }

  /**
   * Keeps or, with a null value, clears a model provider's API key and the addresses it was entered
   * for. Settles once the file holds the change; a clearing takes effect immediately.
   */
  async setProviderKey(providerId: unknown, value: unknown, addresses?: unknown): Promise<void> {
    if (typeof providerId !== 'string' || !PROVIDER_ID_RE.test(providerId)) {
      throw invalid('Not a model provider')
    }
    if (value !== null && typeof value !== 'string') throw invalid('An API key is a text')
    await this.run(async () => {
      if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
      const providerKeys = new Map(this.contents.providerKeys)
      const providerKeyAddresses = new Map(this.contents.providerKeyAddresses)
      if (value === null) {
        if (!providerKeys.delete(providerId)) return
        providerKeyAddresses.delete(providerId)
      } else {
        const trimmed = value.trim()
        const problem = valueProblem(trimmed, true)
        if (problem) throw invalid(valueProblemText(problem, providerId))
        if (!providerKeys.has(providerId) && providerKeys.size >= PROVIDER_MAX_COUNT) {
          throw invalid('Too many model providers keep keys')
        }
        providerKeys.set(providerId, trimmed)
        providerKeyAddresses.set(providerId, keyAddresses(addresses))
      }
      await this.commit({ ...this.contents, providerKeys, providerKeyAddresses }, value !== null)
    })
  }

  /** Everything the agent host is sent: the values, and every OAuth sign-in. */
  contentsForHost(): MarketKeysPush {
    const out = contentsObject(this.contents)
    if (this.contents.providerKeys.size > 0 && this.storedPlainText) {
      out.providerKeysPlainText = true
    }
    return out
  }

  /**
   * Fills or clears inputs of a server the settings keep, from an untrusted patch; each name must
   * be one the server's spec declares. Settles once the file holds the change.
   */
  async set(raw: unknown): Promise<MarketKeyState> {
    const patch = parsePatch(raw)
    return this.run(async () => {
      if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
      const servers = this.options.servers()
      const server = servers?.find((each) => each.id === patch.serverId)
      if (!servers || !server) throw invalid(t('marketKeys.noServer'))
      const inputs = changedInputs(server, this.contents.keys.get(server.id), patch.values)
      const keys: Keys = new Map(this.contents.keys)
      if (inputs.size > 0) keys.set(server.id, inputs)
      else keys.delete(server.id)
      const next = { ...this.contents, keys }
      await this.commit(pruned(next, servers), true)
      return this.state()
    })
  }

  /**
   * Write keys before publishing the library records. After a crash, startup pruning removes
   * keys for records that were never published.
   */
  async install(entries: readonly McpInstallEntry[], publish: () => void): Promise<void> {
    await this.run(async () => {
      const keys: Keys = new Map(this.contents.keys)
      let addedKeys = false
      for (const { server, secrets } of entries) {
        if (Object.keys(secrets).length === 0) continue
        if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
        const patch = parsePatch({ serverId: server.id, values: secrets })
        const inputs = changedInputs(server, undefined, patch.values)
        keys.set(server.id, inputs)
        addedKeys = true
      }
      const next = { ...this.contents, keys }
      if (addedKeys) await this.save(next)
      try {
        publish()
      } catch (error) {
        if (addedKeys) await this.save(this.contents)
        throw error
      }
      if (addedKeys) {
        this.contents = next
        this.options.changed(this.contentsForHost())
      }
    })
  }

  /**
   * Keeps or, with null, clears a server's OAuth sign-in, as the agent host asks after connecting,
   * renewing or disconnecting it: only for a server the settings keep that signs in with OAuth. A
   * sign-in is used once written, a clearing at once. Either way the agent host is sent what the
   * store then holds, so it learns when a sign-in was refused; false then.
   */
  async setOAuth(serverId: unknown, state: unknown): Promise<boolean> {
    const { log } = this.options
    return this.run(async () => {
      const refused = (reason: string): boolean => {
        log.warn(`Did not keep an OAuth sign-in: ${reason}`)
        this.options.changed(this.contentsForHost())
        return false
      }
      if (typeof serverId !== 'string' || (state !== null && !isOAuthState(state))) {
        return refused('the message is not one')
      }
      const server = this.options.servers()?.find((each) => each.id === serverId)
      if (!server || !signsIn(server)) {
        return refused(`"${serverId}" is no server that signs in with OAuth`)
      }
      if (state !== null && this.readOnly) return refused(readOnlyText(this.readOnly, tEnglish))
      const oauth = new Map(this.contents.oauth)
      if (state === null) oauth.delete(serverId)
      else oauth.set(serverId, state)
      const next = { ...this.contents, oauth }
      if (sameContents(next, this.contents)) {
        this.options.changed(this.contentsForHost())
        return true
      }
      try {
        await this.commit(next, state !== null)
      } catch (error) {
        log.error(`Could not write ${this.options.file}`, error)
        // A clearing is in use already; a sign-in that could not be written is not.
        return state === null || refused('it could not be written')
      }
      return true
    })
  }

  /**
   * Makes the key that seals the backups of agents' MCP files, if there is none; kept like every
   * key here, and never cleared, since the backups it sealed would be lost with it.
   */
  async ensureBackupKey(): Promise<void> {
    await this.run(async () => {
      if (this.contents.backupKey) return
      if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
      await this.commit({ ...this.contents, backupKey: randomBytes(32).toString('base64') }, true)
    })
  }

  /** True when the store could not be decrypted or loaded writable; sync must skip deletions. */
  isReadOnly(): boolean {
    return this.readOnly !== null
  }

  /** Applies E2EE synced secrets (upserts & deletes) atomically without ever touching `backupKey`. */
  async applySyncSecrets(patch: {
    providerKeys?: Record<string, string | null>
    /** The addresses the synced keys were entered for, left out for one that came without them. */
    providerKeyAddresses?: Record<string, string[]>
    mcpValues?: Record<string, Record<string, string> | null>
    mcpOauth?: Record<string, string | null>
    agentEnv?: Record<string, Record<string, string> | null>
    pluginSecrets?: Record<string, Record<string, string> | null>
    /** Checked in the same queue as setPluginSecret, after any local edits ahead of this write. */
    acceptPluginSecret?: (id: string, current: Record<string, string> | null) => boolean
    botWebhookSecrets?: Record<string, string | null>
    botChannelSecrets?: Record<string, Record<string, string> | null>
  }): Promise<void> {
    await this.run(async () => {
      if (this.readOnly) throw new MarketKeysError('unavailable', readOnlyText(this.readOnly))
      const keys: Keys = new Map(Array.from(this.contents.keys, ([k, v]) => [k, new Map(v)]))
      const oauth = new Map(this.contents.oauth)
      const agentEnv: Keys = new Map(
        Array.from(this.contents.agentEnv, ([k, v]) => [k, new Map(v)]),
      )
      const pluginSecrets: Keys = new Map(
        Array.from(this.contents.pluginSecrets, ([k, v]) => [k, new Map(v)]),
      )
      const botWebhookSecrets = new Map(this.contents.botWebhookSecrets)
      const botChannelSecrets: Keys = new Map(
        Array.from(this.contents.botChannelSecrets, ([k, v]) => [k, new Map(v)]),
      )
      const providerKeys = new Map(this.contents.providerKeys)

      const applyFlat = (
        label: string,
        target: Map<string, string>,
        raw: Record<string, string | null> | undefined,
        isValidId: (id: string) => boolean,
        isValidValue: (value: string) => boolean,
        maxEntries: number,
        clearOnEmpty: boolean,
      ): void => {
        if (!raw) return
        const entries = Object.entries(raw)
        for (const [id, value] of entries) {
          if (!isValidId(id)) continue
          if (value === null || (clearOnEmpty && value === '')) target.delete(id)
        }
        let skipped = 0
        for (const [id, value] of entries) {
          if (!isValidId(id)) continue
          if (value === null || (clearOnEmpty && value === '')) continue
          if (typeof value !== 'string' || !isValidValue(value)) continue
          if (!target.has(id) && target.size >= maxEntries) {
            skipped += 1
            continue
          }
          target.set(id, value)
        }
        if (skipped > 0) {
          this.options.log.warn(
            `Skipped ${skipped} synced ${label} entries exceeding limit (${maxEntries})`,
          )
        }
      }

      const applyNested = (
        label: string,
        target: Keys,
        raw: Record<string, Record<string, string> | null> | undefined,
        isValidId: (id: string) => boolean,
        maxOuter: number,
        maxInner: number,
      ): void => {
        if (!raw) return
        const entries = Object.entries(raw)
        for (const [id, vals] of entries) {
          if (!isValidId(id)) continue
          if (vals === null || (isRecord(vals) && Object.keys(vals).length === 0)) {
            target.delete(id)
          }
        }
        let skippedOuter = 0
        let truncatedInner = 0
        for (const [id, vals] of entries) {
          if (!isValidId(id)) continue
          if (vals === null || !isRecord(vals) || Object.keys(vals).length === 0) continue
          const map = new Map<string, string>()
          for (const [k, v] of Object.entries(vals)) {
            if (
              k &&
              k.length <= MAX_INPUT_NAME &&
              typeof v === 'string' &&
              v.length > 0 &&
              Buffer.byteLength(v, 'utf8') <= MAX_KEY_BYTES
            ) {
              if (!map.has(k) && map.size >= maxInner) {
                truncatedInner += 1
                continue
              }
              map.set(k, v)
            }
          }
          if (map.size > 0) {
            if (!target.has(id) && target.size >= maxOuter) {
              skippedOuter += 1
              continue
            }
            target.set(id, map)
          } else {
            target.delete(id)
          }
        }
        if (skippedOuter > 0 || truncatedInner > 0) {
          this.options.log.warn(
            `Capped synced ${label} entries to store limits (outer=${maxOuter}, inner=${maxInner})`,
          )
        }
      }

      const providerKeyAddresses = new Map(this.contents.providerKeyAddresses)

      const isServerId = (id: string): boolean => id.length > 0 && id.length <= MAX_SERVER_ID
      applyFlat(
        'providerKeys',
        providerKeys,
        patch.providerKeys,
        (id) => PROVIDER_ID_RE.test(id),
        (value) =>
          value.length > 0 &&
          Buffer.byteLength(value, 'utf8') <= MAX_KEY_BYTES &&
          !/[\r\n\0]/.test(value),
        PROVIDER_MAX_COUNT,
        true,
      )
      for (const id of Object.keys(patch.providerKeys ?? {})) {
        const key = providerKeys.get(id)
        const synced = patch.providerKeyAddresses?.[id]
        if (key === undefined) {
          providerKeyAddresses.delete(id)
        } else if (key !== this.contents.providerKeys.get(id)) {
          providerKeyAddresses.set(id, keyAddresses(synced))
        } else if (synced && providerKeyAddresses.has(id)) {
          const both = new Set([...providerKeyAddresses.get(id)!, ...keyAddresses(synced)])
          providerKeyAddresses.set(id, [...both].sort().slice(0, MAX_KEY_ADDRESSES))
        }
      }
      applyNested('mcpValues', keys, patch.mcpValues, isServerId, MAX_MARKET_SERVERS, MAX_INPUTS)
      applyFlat(
        'mcpOauth',
        oauth,
        patch.mcpOauth,
        isServerId,
        (state) => isOAuthState(state),
        MAX_MARKET_SERVERS,
        false,
      )
      applyNested('agentEnv', agentEnv, patch.agentEnv, isServerId, MAX_MARKET_SERVERS, MAX_INPUTS)
      const { acceptPluginSecret } = patch
      const updates = Object.entries(patch.pluginSecrets ?? {}).filter(([id]) => {
        const current = pluginSecrets.get(id)
        return (
          !acceptPluginSecret ||
          acceptPluginSecret(id, current ? Object.fromEntries(current) : null)
        )
      })
      applyNested(
        'pluginSecrets',
        pluginSecrets,
        Object.fromEntries(updates),
        (id) => PLUGIN_ID.test(id),
        MAX_SECRET_PLUGINS,
        MAX_INPUTS,
      )
      applyFlat(
        'botWebhookSecrets',
        botWebhookSecrets,
        patch.botWebhookSecrets,
        (id) => WEBHOOK_ID.test(id),
        (value) => value.length > 0 && Buffer.byteLength(value, 'utf8') <= MAX_KEY_BYTES,
        MAX_WEBHOOK_SECRETS,
        true,
      )
      applyNested(
        'botChannelSecrets',
        botChannelSecrets,
        patch.botChannelSecrets,
        (id) => BOT_CHANNEL_CONNECTION_ID.test(id),
        MAX_CHANNEL_CONNECTIONS,
        MAX_CHANNEL_FIELDS,
      )

      const next: Contents = {
        keys,
        oauth,
        agentEnv,
        pluginSecrets,
        botWebhookSecrets,
        botChannelSecrets,
        backupKey: this.contents.backupKey,
        providerKeys,
        providerKeyAddresses,
      }
      if (!sameContents(next, this.contents)) {
        await this.commit(next, true)
      }
    })
  }

  /**
   * Drops the keys of servers and inputs the settings no longer have, as after an uninstall. Those
   * of a server that is gone are held for a while, and come back if the same server does.
   */
  prune(): void {
    void this.run(async () => {
      const servers = this.options.servers()
      if (!servers) return
      const next = pruned(this.withHeld(servers), servers)
      this.hold(servers)
      if (!sameContents(next, this.contents)) await this.commit(next, false)
    }).catch((error: unknown) => {
      this.options.log.error(`Could not write ${this.options.file}`, error)
    })
  }

  /** The contents with the held keys of the servers that came back as they were. */
  private withHeld(servers: readonly MarketServer[]): Contents {
    const now = (this.options.now ?? Date.now)()
    let keys: Keys | null = null
    let oauth: Map<string, string> | null = null
    for (const server of servers) {
      const held = this.held.get(server.id)
      if (!held) continue
      this.held.delete(server.id)
      if (now - held.at >= UNINSTALL_HOLD_MS || held.spec !== specOf(server)) continue
      if (held.keys && !this.contents.keys.has(server.id)) {
        keys ??= new Map(this.contents.keys)
        keys.set(server.id, held.keys)
      }
      if (held.oauth !== undefined && !this.contents.oauth.has(server.id)) {
        oauth ??= new Map(this.contents.oauth)
        oauth.set(server.id, held.oauth)
      }
    }
    if (!keys && !oauth) return this.contents
    return {
      ...this.contents,
      keys: keys ?? this.contents.keys,
      oauth: oauth ?? this.contents.oauth,
    }
  }

  /** Holds the keys and sign-in of the servers that left the settings since the last prune. */
  private hold(servers: readonly MarketServer[]): void {
    const now = (this.options.now ?? Date.now)()
    const ids = new Set(servers.map((server) => server.id))
    for (const [id, spec] of this.known) {
      if (ids.has(id)) continue
      const keys = this.contents.keys.get(id)
      const oauth = this.contents.oauth.get(id)
      if (keys === undefined && oauth === undefined) continue
      const entry: HeldServer = { spec, keys, oauth, at: now }
      this.held.set(id, entry)
      // Lets go of the values once Undo can no longer take them, prune or not.
      setTimeout(() => {
        if (this.held.get(id) === entry) this.held.delete(id)
      }, UNINSTALL_HOLD_MS).unref?.()
    }
    for (const [id, held] of this.held) {
      if (now - held.at >= UNINSTALL_HOLD_MS) this.held.delete(id)
    }
    this.known = new Map(servers.map((server) => [server.id, specOf(server)]))
  }

  /** Resolves once every change asked for so far is written. */
  async flush(): Promise<void> {
    await this.queue
  }

  /**
   * Takes `next`. A change the user made is kept only once written; a removal is used at once, so
   * the agent host never keeps the keys of a server that is gone.
   */
  private async commit(next: Contents, writeFirst: boolean): Promise<void> {
    if (writeFirst) await this.save(next)
    this.contents = next
    this.options.changed(this.contentsForHost())
    if (!writeFirst && !this.readOnly) await this.save(next)
  }

  private async save(contents: Contents): Promise<void> {
    const { file, cipher, plainTextAllowed } = this.options
    if (
      contents.keys.size === 0 &&
      contents.oauth.size === 0 &&
      contents.agentEnv.size === 0 &&
      contents.pluginSecrets.size === 0 &&
      contents.botWebhookSecrets.size === 0 &&
      contents.botChannelSecrets.size === 0 &&
      contents.backupKey === null &&
      contents.providerKeys.size === 0
    ) {
      await rm(file, { force: true })
      return
    }
    const encrypted = await cipher.available()
    if (!encrypted && !plainTextAllowed) {
      throw new MarketKeysError('unavailable', t('marketKeys.cannotEncrypt'))
    }
    this.storedPlainText = !encrypted
    const plain = contentsObject(contents)
    const stored: KeysFile = {
      version: VERSION,
      encrypted,
      contents: encrypted
        ? (await cipher.encrypt(JSON.stringify(plain))).toString('base64')
        : plain,
    }
    await writeFileAtomic(file, `${JSON.stringify(stored, null, 2)}\n`, FILE_MODE)
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.catch(() => {})
    return next
  }
}
