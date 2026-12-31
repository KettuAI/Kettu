// The program an agent runs from, and telling installs apart.

import { readFile, readlink, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AgentCliManual, AgentStatus, AgentUpdate, ProgramMethod } from '@shared/agent-host'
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
import type { Harness } from './slot'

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

const readText = (file: string): Promise<string> => readFile(file, 'utf8')

/** Whether the `package.json` in `folder` lists `npmPackage`. */
async function listsPackage(
  folder: string,
  npmPackage: string,
  p: typeof path,
  read = readText,
): Promise<boolean> {
  const text = await read(p.join(folder, 'package.json')).catch(() => null)
  if (!text) return false
  try {
    const parsed = JSON.parse(text) as Partial<Record<string, Record<string, unknown>>> | null
    return ['dependencies', 'optionalDependencies', 'devDependencies'].some(
      (field) => parsed?.[field]?.[npmPackage] !== undefined,
    )
  } catch {
    return false
  }
}

/**
 * The route without its npm prefix when that folder is a project, where a global install would not
 * be the copy that runs: one whose `package.json` lists the program's package and that npm does
 * not name as its global folder (`ownPrefix`). A `package.json` alone tells nothing, since any
 * install run in the global folder leaves one.
 */
export async function outsideProject<T extends { global: GlobalInstall | null }>(
  route: T,
  npmPackage: string | undefined,
  platform: Platform,
  ownPrefix: () => Promise<string | null>,
  read = readText,
): Promise<T> {
  const { global } = route
  if (global?.manager !== 'npm' || !global.dir || !npmPackage) return route
  const p = platform === 'win32' ? path.win32 : path.posix
  const folder = platform === 'win32' ? global.dir : p.join(global.dir, 'lib')
  if (!(await listsPackage(folder, npmPackage, p, read))) return route
  const own = await ownPrefix().catch(() => null)
  if (own) {
    const [a, b] = await Promise.all(
      [own, global.dir].map((file) => realpath(file).catch(() => file)),
    )
    if (sameCommandPath(a!, b!, platform)) return route
  }
  return { ...route, global: { ...global, dir: null, project: folder } }
}

/** An npm copy with no prefix, with the folder whose `node_modules` it is in. */
export function withProject(global: GlobalInstall | null, file: string): GlobalInstall | null {
  if (global?.manager !== 'npm' || global.dir) return global
  const at = file.search(/[\\/]node_modules[\\/]/)
  return at > 0 ? { ...global, project: file.slice(0, at) } : global
}

/** How a program was installed, and where. */
export interface ProgramRoute {
  method: ProgramMethod | null
  /** The file that identified the installation, which may be behind a shim or proxy. */
  target?: string
  global: GlobalInstall | null
  brewCask: string | null
  externallyManaged: boolean
  otherManager?: string
}

/** Whether the user's program was found but does not run, so it is installed again, not updated. */
export function programBroken(h: Harness): boolean {
  return h.detection?.cli?.problem?.kind === 'failed'
}

/** Why no command updates the user's program, for one a newer version is out for. */
export function manualUpdate(h: Harness): AgentCliManual {
  if (h.detection?.cliCustomLauncher) return { reason: 'launcher' }
  if (h.cliExternallyManaged) return { reason: 'app' }
  if (h.cliOtherManager) return { reason: 'manager', manager: h.cliOtherManager }
  if ((h.cliMethod === 'npm' || h.cliMethod === 'pnpm') && !h.cliGlobal?.dir) {
    const folder = h.cliGlobal?.project
    return { reason: 'not-global', manager: h.cliMethod, ...(folder ? { folder } : {}) }
  }
  return { reason: h.cliMethod ? 'unsupported' : 'unknown' }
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
  return listsPackage(dir, npmPackage, p)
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

export function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export function sameStringRecord(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) if (a[key] !== b[key]) return false
  return true
}
