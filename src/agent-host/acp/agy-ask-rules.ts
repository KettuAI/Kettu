// Since agy 1.6.2 an `ask` rule in the user's settings wins over a saved `allow` for the same
// target, and `strict` tool permission asks whatever is saved. The request agy then sends in its
// default mode is the one it sends for any other call, so Kettu reads the settings itself to keep
// an "always allow" of its own from answering it. A match errs towards asking: it covers more than
// agy's own matching does.

import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import type { Platform } from '@shared/platform'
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

/** What the user's agy settings say about asking. */
export interface AgyAskPolicy {
  /** `strict` tool permission, or settings that cannot be read: every request is the user's. */
  readonly strict: boolean
  readonly rules: readonly AgyAskRule[]
}

const NO_POLICY: AgyAskPolicy = { strict: false, rules: [] }
const UNREADABLE: AgyAskPolicy = { strict: true, rules: [] }

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Reads the asking part of agy's `settings.json`, again only once the file has changed. */
export class AgyAskPolicies {
  private readonly cache = new Map<string, { stamp: string; policy: AgyAskPolicy }>()

  async read(home?: string): Promise<AgyAskPolicy> {
    const file = path.join(home ?? os.homedir(), '.gemini', 'antigravity-cli', 'settings.json')
    try {
      const info = await stat(file)
      const stamp = `${info.mtimeMs}:${info.size}`
      const hit = this.cache.get(file)
      if (hit?.stamp === stamp) return hit.policy
      const settings = record(JSON.parse(await readFile(file, 'utf8')))
      if (!settings) return UNREADABLE
      const ask = record(settings.permissions)?.ask
      const policy: AgyAskPolicy = {
        strict: settings.toolPermission === 'strict',
        rules: (Array.isArray(ask) ? ask : []).flatMap((raw) =>
          typeof raw === 'string' ? (parseAgyRule(raw) ?? []) : [],
        ),
      }
      this.cache.set(file, { stamp, policy })
      return policy
    } catch (error) {
      this.cache.delete(file)
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? NO_POLICY : UNREADABLE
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
 * Whether a request is one the user's settings want asked, so that nothing saved may answer it.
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
  const rule = policy.rules.some(({ action, target }) => {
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
  })
  return { ask: rule || policy.strict, rule }
}
