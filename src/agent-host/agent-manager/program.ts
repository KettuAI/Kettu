// The program an agent runs from, and telling installs apart.

import { readFile, readlink, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AgentStatus, AgentUpdate } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { HostSettings } from '@shared/settings'
import { AUTO_AGENT_HARNESSES, type HarnessId } from '@shared/thread'
import {
  decodePnpmNativeShimTarget,
  pnpmNativeShimSidecars,
  shellShimTarget,
  type GlobalInstall,
} from '../binary-install'
import type { AgentDefinition } from '../catalog'
import type { TargetRelease } from '../harness-versions'
import { shimTarget as cmdShimTarget } from '../installed-cli'

/**
 * The harness's program as its page names it, which one picked in Settings replaces: a binary
 * harness's command, the user's CLI an SDK runs, an npm package's command, which is looked for on
 * PATH, or the package Kettu runs, which is not.
 */
export function programOf(def: AgentDefinition): AgentStatus['program'] {
  const { launch } = def
  if (def.cli) return { command: def.cli.command, onPath: true }
  switch (launch.kind) {
    case 'binary':
      return { command: launch.command, onPath: true }
    case 'package':
      return launch.command
        ? { command: launch.command, onPath: true }
        : { command: launch.package, onPath: false }
    case 'uvx':
      return { command: launch.package, onPath: false }
    case 'node-script':
      return null
  }
}

/** Whether `command` names the Node.js binary itself (bare name or full path). */
export function isNodeBinary(command: string, platform: Platform): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix
  const normalized = p.basename(command.trim()).toLowerCase()
  return normalized === 'node' || normalized === 'nodejs' || normalized === 'node.exe'
}

/** Whether two executable or script paths normalize to the same path on `platform`. */
export function sameCommandPath(a: string, b: string, platform: Platform): boolean {
  const trimmedA = a.trim()
  const trimmedB = b.trim()
  if (trimmedA === trimmedB) return true
  const p = platform === 'win32' ? path.win32 : path.posix
  const normA = p.isAbsolute(trimmedA) ? p.resolve(trimmedA) : p.normalize(trimmedA)
  const normB = p.isAbsolute(trimmedB) ? p.resolve(trimmedB) : p.normalize(trimmedB)
  return platform === 'win32' ? normA.toLowerCase() === normB.toLowerCase() : normA === normB
}

/** Whether `arg` is already a script path or inline eval flag passed to Node.js. */
export function isNodeScriptArg(arg: string, platform: Platform): boolean {
  const trimmed = arg.trim()
  if (trimmed === '-e' || trimmed === '--eval') return true
  const p = platform === 'win32' ? path.win32 : path.posix
  return p.isAbsolute(trimmed) && /\.[cm]?js$/i.test(trimmed)
}

// npm's and pnpm's text shims are small (a few KB even in pnpm 12); a larger file is not one.
const SHIM_LIMIT = 64 * 1024

/**
 * The package file a shim at `file` starts: a pnpm 12 native shim / hard-link sidecar, a POSIX
 * shell script off Windows, or a `.cmd` / `.bat` on Windows. Null for any other file.
 */
export async function shimTarget(file: string, platform: Platform): Promise<string | null> {
  // Check pnpm 12 native shim sidecars first: the executable itself is a pnpm binary (> SHIM_LIMIT)
  // or a hard-linked `.exe` on Windows paired with `.pnpm-exe-link-v1-<name>` and `<name>.cmd`.
  const sidecars = pnpmNativeShimSidecars(file, platform)
  if (sidecars) {
    const targetInfo = await stat(sidecars.targetSidecar).catch(() => null)
    if (targetInfo?.isFile() && targetInfo.size <= SHIM_LIMIT) {
      const bytes = await readFile(sidecars.targetSidecar).catch(() => null)
      if (bytes !== null) return decodePnpmNativeShimTarget(bytes, file, platform)
    }
    if (sidecars.exeLinkRecord && sidecars.cmdSibling) {
      const linkInfo = await stat(sidecars.exeLinkRecord).catch(() => null)
      if (linkInfo?.isFile()) {
        const cmdInfo = await stat(sidecars.cmdSibling).catch(() => null)
        if (cmdInfo?.isFile() && cmdInfo.size <= SHIM_LIMIT) {
          const text = await readFile(sidecars.cmdSibling, 'utf8').catch(() => null)
          if (text !== null) return cmdShimTarget(text, sidecars.cmdSibling)
        }
      }
    }
  }
  if (platform === 'win32' && !/\.(?:cmd|bat)$/i.test(file)) return null
  const info = await stat(file).catch(() => null)
  if (!info?.isFile() || info.size > SHIM_LIMIT) return null
  const text = await readFile(file, 'utf8').catch(() => null)
  if (text === null) return null
  return platform === 'win32' ? cmdShimTarget(text, file) : shellShimTarget(text, file)
}

/**
 * Walks POSIX symlink hops from `found` looking for an intermediate pnpm/yarn/bun global store
 * path before `realpath` dereferences into a shared virtual store (such as pnpm's `store/v11/links`).
 */
export async function symlinkGlobalRoute<T extends { global: GlobalInstall | null }>(
  found: string,
  routeOf: (file: string) => T | null,
): Promise<T | null> {
  let current = found
  const visited = new Set<string>()
  for (let hop = 0; hop < 16; hop++) {
    if (visited.has(current)) return null
    visited.add(current)
    const link = await readlink(current).catch(() => null)
    if (!link) return null
    const next = path.posix.resolve(path.posix.dirname(current), link)
    const route = routeOf(next)
    if (
      route?.global &&
      (route.global.manager === 'pnpm' ||
        route.global.manager === 'yarn' ||
        route.global.manager === 'bun')
    ) {
      return route
    }
    current = next
  }
  return null
}

/**
 * The route without its npm prefix when that folder is a project, told by the `package.json` a
 * prefix never has beside its `node_modules`: a global install there would not be the copy that
 * runs.
 */
export async function outsideProject<T extends { global: GlobalInstall | null }>(
  route: T,
  platform: Platform,
): Promise<T> {
  const { global } = route
  if (global?.manager !== 'npm' || !global.dir) return route
  const p = platform === 'win32' ? path.win32 : path.posix
  const beside = p.join(global.dir, ...(platform === 'win32' ? [] : ['lib']), 'package.json')
  const project = (await stat(beside).catch(() => null))?.isFile() ?? false
  return project ? { ...route, global: { ...global, dir: null } } : route
}

/**
 * Whether `file` sits directly inside a legacy local npm wrapper folder (such as Claude Code's
 * `~/.claude/local/claude` alongside `package.json` or `node_modules/@anthropic-ai/claude-code`),
 * so version checks follow the npm channel instead of the standalone native binary channel.
 */
export async function isLocalNpmWrapper(
  file: string,
  npmPackage: string,
  platform: Platform,
): Promise<boolean> {
  const p = platform === 'win32' ? path.win32 : path.posix
  const dir = p.dirname(file)
  const pkgJsonPath = p.join(dir, 'node_modules', ...npmPackage.split('/'), 'package.json')
  const pkgStat = await stat(pkgJsonPath).catch(() => null)
  if (pkgStat?.isFile()) return true
  const parentPkg = await readFile(p.join(dir, 'package.json'), 'utf8').catch(() => null)
  if (!parentPkg) return false
  try {
    const parsed = JSON.parse(parentPkg) as {
      dependencies?: Record<string, unknown>
      optionalDependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
    }
    return Boolean(
      parsed.dependencies?.[npmPackage] ??
      parsed.optionalDependencies?.[npmPackage] ??
      parsed.devDependencies?.[npmPackage],
    )
  } catch {
    return false
  }
}

/** Whether `file` resides inside Claude Code's legacy `~/.claude/local` wrapper directory. */
export function isLegacyClaudeLocalPath(file: string, home: string, platform: Platform): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix
  const base = p.join(home, '.claude', 'local')
  const normFile = platform === 'win32' ? file.toLowerCase().replaceAll('\\', '/') : file
  const normBase = platform === 'win32' ? base.toLowerCase().replaceAll('\\', '/') : base
  return normFile.startsWith(normBase.endsWith('/') ? normBase : `${normBase}/`)
}

/** An archive the registry gives no SHA-256 for, which only the user's click installs. */
export function unhashed(target: TargetRelease): boolean {
  return target.kind === 'archive' && !target.entry.sha256
}

/** Whether two updates name the same adapter and CLI versions. */
export function sameUpdate(a: AgentUpdate | null, b: AgentUpdate | null): boolean {
  return !!a && !!b && a.adapterVersion === b.adapterVersion && a.cliVersion === b.cliVersion
}

/**
 * A default agent is registered when the user added it. The fake agent exists only in development
 * builds and is on unless it was removed.
 */
export function registeredByDefault(harnessId: HarnessId, agents: HostSettings['agents']): boolean {
  const enabled = agents[harnessId]?.enabled
  return enabled === true || (AUTO_AGENT_HARNESSES.includes(harnessId) && enabled !== false)
}
