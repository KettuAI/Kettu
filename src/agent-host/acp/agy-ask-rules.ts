// Since agy 1.6.2 an `ask` rule in its settings wins over a saved `allow` for the same target, and
// `strict` tool permission asks whatever is saved. The request agy then sends in its default mode
// is the one it sends for any other call, so Kettu reads the settings itself to keep an "always
// allow" of its own from answering it. A match errs towards asking: it covers more than agy's own
// matching does.
//
// `agy acp` merges the rules of three files under `~/.gemini`: the CLI's `settings.json`, the
// `config/config.json` shared by all Antigravity products, and the default project's file in
// `config/projects`. Deny wins over ask and ask over allow, whichever file each is in. An
// administrator's `admin_settings.json` holds no rules, but policies that make agy ask.

import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import type { Platform } from '@shared/platform'
import { readWindowsEnv } from '@shared/windows-shell'
import { compareVersions } from '../versions'
import {
  canonicalizePathSync,
  extractToolPaths,
  isInsideDir,
  normalizePath,
  parseAgyRule,
  WRITE_TOOLS,
  type AgyAskRule,
} from './agy-auto-policy'
import { agyMcpOrigin, type AgyMcpIdentity } from './agy-tools'

/** The first agy whose ask rules win over saved allows. */
export const AGY_ASK_WINS_VERSION = '1.6.2'

export function askRulesWin(version: string | null): boolean {
  return version !== null && compareVersions(version, AGY_ASK_WINS_VERSION) >= 0
}

/** What agy's settings say about asking. */
export interface AgyAskPolicy {
  /** `strict` tool permission, or settings that cannot be read: every request is the user's. */
  readonly strict: boolean
  readonly rules: readonly AgyAskRule[]
  /** agy refuses these itself, so a request one covers is never for a saved answer. */
  readonly deny: readonly AgyAskRule[]
}

const NO_POLICY: AgyAskPolicy = { strict: false, rules: [], deny: [] }
const UNREADABLE: AgyAskPolicy = { strict: true, rules: [], deny: [] }

const DEFAULT_PROJECT = 'default-cli-project'

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** A settings file whose content is not what agy writes there. */
class MalformedSettings extends Error {}

/** The object under the first of `keys` that is set, empty when none is. */
function section(parent: Record<string, unknown>, ...keys: string[]): Record<string, unknown> {
  const value = keys
    .map((key) => parent[key])
    .find((found) => found !== undefined && found !== null)
  if (value === undefined) return {}
  const found = record(value)
  if (!found) throw new MalformedSettings()
  return found
}

function ruleList(value: unknown): AgyAskRule[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new MalformedSettings()
  // agy skips a rule it cannot parse.
  return value.flatMap((raw) => (typeof raw === 'string' ? (parseAgyRule(raw) ?? []) : []))
}

function grants(permissions: Record<string, unknown>): AgyAskPolicy {
  return { strict: false, rules: ruleList(permissions.ask), deny: ruleList(permissions.deny) }
}

function parseObject(text: string): Record<string, unknown> {
  const settings = record(JSON.parse(text))
  if (!settings) throw new MalformedSettings()
  return settings
}

function cliPolicy(text: string): AgyAskPolicy {
  const settings = parseObject(text)
  return {
    ...grants(section(settings, 'permissions')),
    strict: settings.toolPermission === 'strict',
  }
}

// The shared and the project's file are protobuf JSON, which takes a field under either name.
function sharedPolicy(text: string): AgyAskPolicy {
  const user = section(parseObject(text), 'userSettings', 'user_settings')
  return grants(section(user, 'globalPermissionGrants', 'global_permission_grants'))
}

function projectPolicy(text: string): AgyAskPolicy {
  const own = section(parseObject(text), 'permissionGrants', 'permission_grants')
  return grants(section(own, 'permissionGrants', 'permission_grants'))
}

const REVIEW_COMMANDS = ['command(*)', 'unsandboxed(*)']
const BROWSER_SCRIPTS = ['chrome_devtools', 'chrome-devtools'].map(
  (server) => `mcp(${server}/evaluate_script)`,
)

/** The value of an administrator's policy, which agy takes only from a fixed list. */
function choice(value: unknown, known: readonly string[]): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !known.includes(value)) throw new MalformedSettings()
  return value
}

function adminPolicy(text: string): AgyAskPolicy {
  if (text.trim() === '') return NO_POLICY
  const errors: ParseError[] = []
  const settings = record(parseJsonc(text, errors, { allowTrailingComma: true }))
  if (!settings || errors.length > 0) throw new MalformedSettings()
  const preset = choice(section(settings, 'agentControls').permissionPreset, [
    'default',
    'request_review',
    'auto',
    'turbo',
  ])
  const scripts = choice(section(settings, 'browserControls').javascriptExecutionPolicy, [
    'disabled',
    'request_review',
    'not_enforced',
  ])
  return {
    strict: false,
    rules: ruleList([
      // Whether agy reviews every command under `auto` depends on what Google's servers switch on.
      ...(preset !== null && preset !== 'turbo' ? REVIEW_COMMANDS : []),
      ...(scripts === 'request_review' ? BROWSER_SCRIPTS : []),
    ]),
    deny: ruleList(scripts === 'disabled' ? BROWSER_SCRIPTS : []),
  }
}

/** Where an administrator's policies for agy are on a computer. */
export function agyAdminSettingsFile(platform: Platform, env: NodeJS.ProcessEnv): string {
  if (platform === 'darwin') {
    return '/Library/Application Support/Antigravity/admin_settings.json'
  }
  if (platform === 'win32') {
    const data = readWindowsEnv(env, 'ProgramData') || 'C:\\ProgramData'
    return path.win32.join(data, 'Antigravity', 'admin_settings.json')
  }
  return '/etc/antigravity/admin_settings.json'
}

export interface AgyAskPoliciesOptions {
  readonly home?: string
  /** An administrator's file elsewhere than where the platform has it. */
  readonly adminFile?: string
  readonly platform?: Platform
  readonly env?: NodeJS.ProcessEnv
  readonly log?: (message: string) => void
}

/** Reads the asking part of agy's settings files, each again only once it has changed. */
export class AgyAskPolicies {
  private readonly cache = new Map<string, { stamp: string; value: unknown }>()
  /** The files last found unreadable, so that each is logged once and not for every request. */
  private readonly unreadable = new Set<string>()
  private readonly gemini: string
  private readonly adminFile: string

  constructor(private readonly options: AgyAskPoliciesOptions = {}) {
    this.gemini = path.join(options.home ?? os.homedir(), '.gemini')
    this.adminFile =
      options.adminFile ??
      agyAdminSettingsFile(
        options.platform ?? (process.platform as Platform),
        options.env ?? process.env,
      )
  }

  async read(): Promise<AgyAskPolicy> {
    const cli = path.join(this.gemini, 'antigravity-cli')
    const policies = await Promise.all([
      this.policy('user', path.join(cli, 'settings.json'), cliPolicy),
      this.policy('shared', path.join(this.gemini, 'config', 'config.json'), sharedPolicy),
      this.project(path.join(cli, 'cache', 'default_project_id.txt')),
      this.policy('administrator', this.adminFile, adminPolicy),
    ])
    return {
      strict: policies.some((policy) => policy.strict),
      rules: policies.flatMap((policy) => policy.rules),
      deny: policies.flatMap((policy) => policy.deny),
    }
  }

  /** The rules of the project `agy acp` runs its sessions in, whatever folder they are for. */
  private async project(idFile: string): Promise<AgyAskPolicy> {
    const id = await this.load('project id', idFile, (text) => text.trim() || DEFAULT_PROJECT)
    if (id === null) return UNREADABLE
    const name = id ?? DEFAULT_PROJECT
    // agy opens no project for an id that names another folder.
    if (/[\\/]/.test(name)) return NO_POLICY
    const file = path.join(this.gemini, 'config', 'projects', `${name}.json`)
    return this.policy('project', file, projectPolicy)
  }

  private async policy(
    label: string,
    file: string,
    parse: (text: string) => AgyAskPolicy,
  ): Promise<AgyAskPolicy> {
    const policy = await this.load(label, file, parse)
    return policy === undefined ? NO_POLICY : (policy ?? UNREADABLE)
  }

  /** What a file says: undefined when there is none, null when it cannot be read. */
  private async load<T>(
    label: string,
    file: string,
    parse: (text: string) => T,
  ): Promise<T | null | undefined> {
    try {
      const info = await stat(file)
      const stamp = `${info.mtimeMs}:${info.size}`
      const hit = this.cache.get(file)
      if (hit?.stamp === stamp) return hit.value as T
      const value = parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
      this.cache.set(file, { stamp, value })
      this.unreadable.delete(file)
      return value
    } catch (error) {
      this.cache.delete(file)
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        this.unreadable.delete(file)
        return undefined
      }
      if (!this.unreadable.has(file)) {
        this.unreadable.add(file)
        // A parser's own message quotes the file, and a system error's names its path.
        this.options.log?.(
          `Antigravity's ${label} settings cannot be read (${code ?? 'malformed'}), so saved answers are not used`,
        )
      }
      return null
    }
  }
}

export interface AgyAskContext {
  readonly cwd: string | null
  readonly platform: Platform
  readonly mcp?: AgyMcpIdentity | null
}

/** A `*` pattern as a test of the whole text. */
function glob(pattern: string): RegExp {
  const parts = pattern.split('*').map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'))
  return new RegExp(`^${parts.join('.*')}$`, 'is')
}

/** A `regex:` target against any part of the text; one JavaScript cannot read matches. */
function regexMatches(target: string, text: string): boolean {
  try {
    return new RegExp(target.slice('regex:'.length), 'i').test(text)
  } catch {
    return true
  }
}

/**
 * Whether the words of `target` appear in the command in order, each alone or as a program's file
 * name. That finds `git push` in `FOO=1 git push`, `cd a && git push` and `/usr/bin/git -C a push`.
 */
function commandMatches(target: string, command: string): boolean {
  if (target.startsWith('regex:')) return regexMatches(target, command)
  const words = command
    .replace(/["'\\]/g, (quote) => (quote === '\\' ? '/' : ''))
    .split(/[\s;&|()<>`$]+/)
    .filter((word) => word !== '')
  let next = 0
  for (const wanted of target.replace(/["']/g, '').split(/\s+/)) {
    if (wanted === '' || wanted === '*') continue
    const pattern = glob(wanted)
    const found = words.findIndex((word, index) => {
      if (index < next) return false
      const name = word.slice(word.lastIndexOf('/') + 1).replace(/\.(exe|cmd|bat|ps1)$/i, '')
      return pattern.test(word) || pattern.test(name)
    })
    if (found < 0) return false
    next = found + 1
  }
  return true
}

/** Whether a file is under the target, up to its first wildcard. */
function pathMatches(target: string, file: string, ctx: AgyAskContext, home: string): boolean {
  if (target.startsWith('regex:')) return true
  const wild = target.search(/[*?[{]/)
  const base = wild < 0 ? target : target.slice(0, target.lastIndexOf('/', wild) + 1)
  if (base === '') return true
  const resolved = [normalizePath, canonicalizePathSync].map((resolve) => ({
    file: resolve(file, ctx.cwd, ctx.platform, home),
    base: resolve(base, ctx.cwd, ctx.platform, home),
  }))
  return resolved.some(
    (at) => at.file === null || at.base === null || isInsideDir(at.file, at.base, ctx.platform),
  )
}

function urlMatches(target: string, url: string): boolean {
  if (target.startsWith('regex:')) return regexMatches(target, url)
  try {
    const { hostname } = new URL(url)
    return glob(target).test(hostname) || glob(`*.${target}`).test(hostname)
  } catch {
    return true
  }
}

function mcpMatches(target: string, names: readonly string[]): boolean {
  if (target.startsWith('regex:')) return names.some((name) => regexMatches(target, name))
  const pattern = glob(target)
  return names.some(
    (name) =>
      pattern.test(name) ||
      // A bare server name, and `server/tool` or `server/*` against a flat tool name.
      name.startsWith(`${target}/`) ||
      glob(target.replace('/', '_')).test(name),
  )
}

/**
 * Whether a request is one agy's settings want asked, so that nothing saved may answer it.
 * `rule` says that an ask rule names it, which the card can give as its reason.
 */
export function mustAsk(
  toolCall: acp.ToolCallUpdate,
  policy: AgyAskPolicy,
  ctx: AgyAskContext,
): { ask: boolean; rule: boolean } {
  const home = os.homedir()
  const input = record(toolCall.rawInput)
  const name = (toolCall as { name?: unknown }).name
  const tool = typeof name === 'string' ? name : ''
  const command = [input?.CommandLine, input?.command].find((text) => typeof text === 'string')
  const url = [input?.Url, input?.url].find((text) => typeof text === 'string')
  const origin = agyMcpOrigin(toolCall) ?? ctx.mcp ?? null
  const mcpNames = [
    ...(origin ? [`${origin.server}/${origin.tool}`] : []),
    ...(tool.startsWith('mcp_') ? [tool.slice('mcp_'.length)] : []),
  ]
  const writes =
    WRITE_TOOLS.has(tool) || ['edit', 'delete', 'move'].includes(toolCall.kind ?? 'other')
  const covers = ({ action, target }: AgyAskRule): boolean => {
    switch (action) {
      case 'command':
      case 'unsandboxed':
        return command !== undefined && commandMatches(target, command as string)
      case 'write_file':
      case 'read_file':
        return (
          (action === 'write_file') === writes &&
          extractToolPaths(toolCall).some((file) => pathMatches(target, file, ctx, home))
        )
      case 'read_url':
      case 'execute_url':
        return url !== undefined && urlMatches(target, url as string)
      case 'mcp':
        return mcpNames.length > 0 && mcpMatches(target, mcpNames)
      default:
        return false
    }
  }
  const rule = policy.rules.some(covers)
  return { ask: rule || policy.strict || policy.deny.some(covers), rule }
}
