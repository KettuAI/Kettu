// Resolves Windows NVM for Windows 2.0 command proxies (`<nvmRoot>\.nodejs\<cmd>.exe` and
// `<nvmRoot>\.shim\<cmd>.exe`) back to the delegated command/shim target inside the active
// Node.js installation (e.g. `<installRoot>\v24.22.2\opencode.cmd` -> `node_modules\@opencode\cli\...`),
// so install-source detection recognizes npm/yarn global installs behind NVM 2.0 proxies.

import { execFile } from 'node:child_process'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { getEnv, type Env } from './find-command'
import { shimTarget as cmdShimTarget } from './installed-cli'
import type { NodeProbe } from './shell-env'
import { compareVersions, normalizeVersion } from './versions'

const SHIM_LIMIT = 64 * 1024
const MAX_SHIM_DEPTH = 3
const MAX_ALIAS_DEPTH = 4
const REG_QUERY_TIMEOUT_MS = 2_000

const NVM_POLICY_REG_KEY = 'HKLM\\Software\\Policies\\Author Software\\nvm'
const NVM_PREF_REG_KEY = 'HKCU\\Software\\Author Software\\Preferences\\nvm'
const PROXY_TARGET_EXTS = ['.exe', '.cmd', '.bat'] as const
const INTERNAL_NVM_COMMANDS = new Set(['node', 'proxy', 'nvm', 'reshim'])
const PARTIAL_VERSION_RE = /^\d+(?:\.\d+)?$/

/** Filesystem interface for Windows NVM 2.0 proxy resolution, injectable for cross-platform tests. */
export interface WindowsNvmProxyFs {
  isDir(dir: string): Promise<boolean>
  isFile(file: string): Promise<boolean>
  readDir(dir: string): Promise<string[]>
  readText(file: string, limit?: number): Promise<string | null>
  realpath(file: string): Promise<string>
}

export const DEFAULT_WINDOWS_NVM_PROXY_FS: WindowsNvmProxyFs = {
  isDir: async (dir) => {
    try {
      return (await stat(dir)).isDirectory()
    } catch {
      return false
    }
  },
  isFile: async (file) => {
    try {
      return (await stat(file)).isFile()
    } catch {
      return false
    }
  },
  readDir: async (dir) => {
    try {
      return await readdir(dir)
    } catch {
      return []
    }
  },
  readText: async (file, limit = SHIM_LIMIT) => {
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size > limit) return null
      return await readFile(file, 'utf8')
    } catch {
      return null
    }
  },
  realpath: async (file) => {
    try {
      return await realpath(file)
    } catch {
      return file
    }
  },
}

/** Parsed NVM for Windows 2.0 registry configuration (`InstallRoot`, `ActiveVersion`, `Aliases`). */
export interface WindowsNvmRegistryConfig {
  installRoot: string | null
  activeVersion: string | null
  aliases?: readonly string[]
}

export interface ResolveWindowsNvmProxyOptions {
  /** Original path found before `realpath` (e.g. `...\nvm\.nodejs\opencode.exe`). */
  found?: string
  /** Environment variables used for `%LOCALAPPDATA%`, `%NVM_HOME%`, and `%VAR%` expansion. */
  env: Env
  /** Probed Node.js runtime; its version is trusted when `nodePath` belongs to the same NVM root. */
  node?: Pick<NodeProbe, 'nodePath' | 'nodeVersion'> | null
  /** Filesystem adapter (defaults to Node `fs/promises`). */
  fs?: WindowsNvmProxyFs
  /** Registry reader override (defaults to `reg.exe` on Windows hosts and `null` elsewhere). */
  readRegistry?: () => Promise<WindowsNvmRegistryConfig | null>
}

export interface ParsedWindowsNvmProxyPath {
  nvmRoot: string
  proxyDir: string
  command: string
}

function stripExtendedDrivePrefix(file: string): string {
  return file.replace(/^\\\\\?\\([A-Za-z]:[\\/])/, '$1')
}

function normalizeWinPath(file: string): string {
  return path.win32.normalize(stripExtendedDrivePrefix(file.trim()))
}

function pathKey(file: string): string {
  const normalized = normalizeWinPath(file).toLowerCase()
  return /^[a-z]:\\$/.test(normalized) ? normalized : normalized.replace(/\\+$/, '')
}

function uniquePaths(paths: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of paths) {
    if (!item) continue
    const normalized = normalizeWinPath(item)
    if (!normalized) continue
    const key = pathKey(normalized)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out
}

function envDir(env: Env, name: string): string | null {
  const raw = getEnv(env, name, 'win32')
  if (!raw) return null
  const trimmed = raw
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim()
  if (!trimmed || !path.win32.isAbsolute(trimmed)) return null
  return normalizeWinPath(trimmed)
}

/** Expands Windows `%VAR%` tokens case-insensitively against `env`. */
export function expandWindowsEnvVars(value: string, env: Env): string {
  return value.replace(/%([^%]+)%/g, (match, name: string) => {
    const resolved = getEnv(env, name, 'win32')
    return resolved ?? match
  })
}

function resolveAbsoluteConfigDir(raw: string | null | undefined, env: Env): string | null {
  if (!raw) return null
  const expanded = expandWindowsEnvVars(
    raw
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim(),
    env,
  ).trim()
  if (!expanded || !path.win32.isAbsolute(expanded)) return null
  return normalizeWinPath(expanded)
}

/**
 * Parses a Windows NVM for Windows 2.0 command proxy path (`<nvmRoot>\.nodejs\<cmd>.exe` or
 * `<nvmRoot>\.shim\<cmd>.exe`). Returns null for non-`.exe` files, internal NVM executables
 * (`node.exe`, `proxy.exe`, `nvm.exe`, `reshim.exe`), or paths outside `.nodejs`/`.shim`.
 */
export function parseWindowsNvmProxyPath(file: string): ParsedWindowsNvmProxyPath | null {
  const trimmed = file.trim()
  if (!trimmed) return null
  const normalized = normalizeWinPath(trimmed)
  const ext = path.win32.extname(normalized)
  if (ext.toLowerCase() !== '.exe') return null
  const command = path.win32.basename(normalized, ext)
  if (!command || INTERNAL_NVM_COMMANDS.has(command.toLowerCase())) return null
  const proxyDir = path.win32.dirname(normalized)
  const proxyDirName = path.win32.basename(proxyDir).toLowerCase()
  if (proxyDirName !== '.nodejs' && proxyDirName !== '.shim') return null
  const nvmRoot = path.win32.dirname(proxyDir)
  if (!nvmRoot || pathKey(nvmRoot) === pathKey(proxyDir)) return null
  if (pathKey(path.win32.dirname(nvmRoot)) === pathKey(nvmRoot)) return null
  return { nvmRoot, proxyDir, command }
}

/** Parses `reg.exe query` output for NVM for Windows 2.0 `InstallRoot`, `ActiveVersion`, and `Aliases`. */
export function parseWindowsNvmRegQueryOutput(output: string): WindowsNvmRegistryConfig {
  let installRoot: string | null = null
  let activeVersion: string | null = null
  let aliases: string[] | undefined

  for (const line of output.split(/\r?\n/)) {
    const rootMatch = /^\s*InstallRoot\s+REG_(?:EXPAND_)?SZ(?:\s+(.*))?$/i.exec(line)
    if (rootMatch) {
      const value = (rootMatch[1] ?? '')
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .trim()
      installRoot = value || null
      continue
    }
    const versionMatch = /^\s*ActiveVersion\s+REG_(?:EXPAND_)?SZ(?:\s+(.*))?$/i.exec(line)
    if (versionMatch) {
      const value = (versionMatch[1] ?? '')
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .trim()
      activeVersion = value || null
      continue
    }
    const aliasesMatch = /^\s*Aliases\s+REG_MULTI_SZ(?:\s+(.*))?$/i.exec(line)
    if (aliasesMatch) {
      const parsed = (aliasesMatch[1] ?? '')
        .trim()
        .split('\\0')
        .map((entry) => entry.trim())
        .filter(Boolean)
      if (parsed.length > 0) aliases = parsed
    }
  }

  return {
    installRoot,
    activeVersion,
    ...(aliases ? { aliases } : {}),
  }
}

/** Parses `root: <path>` from a legacy/migrated `settings.txt` file. */
export function parseWindowsNvmSettingsRoot(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*root\s*:\s*(.+)$/i.exec(line)
    if (!match) continue
    const value = match[1]!
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim()
    if (value) return value
  }
  return null
}

function execRegQuery(regExe: string, key: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      regExe,
      ['query', key],
      { timeout: REG_QUERY_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error || !stdout) resolve(null)
        else resolve(stdout)
      },
    )
  })
}

/**
 * Queries NVM for Windows 2.0 registry preferences (`HKCU\Software\Author Software\Preferences\nvm`)
 * and optional machine policies (`HKLM\Software\Policies\Author Software\nvm`) on Windows hosts.
 * Returns null on non-Windows hosts or when the keys are absent.
 */
export async function readWindowsNvmRegistry(env: Env): Promise<WindowsNvmRegistryConfig | null> {
  if (process.platform !== 'win32') return null
  const systemRoot = envDir(env, 'SystemRoot')
  const regExe = systemRoot ? path.win32.join(systemRoot, 'System32', 'reg.exe') : 'reg.exe'
  const [policyOut, prefOut] = await Promise.all([
    execRegQuery(regExe, NVM_POLICY_REG_KEY),
    execRegQuery(regExe, NVM_PREF_REG_KEY),
  ])
  if (!policyOut && !prefOut) return null
  const policy = policyOut ? parseWindowsNvmRegQueryOutput(policyOut) : null
  const pref = prefOut ? parseWindowsNvmRegQueryOutput(prefOut) : null
  const aliases = [...(policy?.aliases ?? []), ...(pref?.aliases ?? [])]
  return {
    installRoot: policy?.installRoot ?? pref?.installRoot ?? null,
    activeVersion: pref?.activeVersion ?? policy?.activeVersion ?? null,
    ...(aliases.length > 0 ? { aliases } : {}),
  }
}

async function isWindowsNvmRoot(
  nvmRoot: string,
  proxyDirs: readonly string[],
  env: Env,
  fs: WindowsNvmProxyFs,
): Promise<boolean> {
  const rootKey = pathKey(nvmRoot)
  const nvmHome = envDir(env, 'NVM_HOME')
  if (nvmHome && pathKey(nvmHome) === rootKey) return true
  const localAppData = envDir(env, 'LOCALAPPDATA')
  if (
    localAppData &&
    pathKey(path.win32.join(localAppData, 'Author Software', 'nvm')) === rootKey
  ) {
    return true
  }

  const relevantProxyDirs = proxyDirs.filter((dir) => pathKey(path.win32.dirname(dir)) === rootKey)
  const checks = await Promise.all([
    fs.isFile(path.win32.join(nvmRoot, 'proxy.exe')),
    fs.isFile(path.win32.join(nvmRoot, 'utils', 'proxy.exe')),
    fs.isFile(path.win32.join(nvmRoot, 'nvm.exe')),
    fs.isFile(path.win32.join(nvmRoot, '.shim', 'node.exe')),
    fs.isFile(path.win32.join(nvmRoot, 'settings.txt')),
    fs.isDir(path.win32.join(nvmRoot, 'installs')),
    ...relevantProxyDirs.map((dir) => fs.isFile(path.win32.join(dir, 'node.exe'))),
  ])
  return checks.some(Boolean)
}

function resolveAlias(spec: string, aliases: readonly string[] | undefined): string {
  if (!aliases?.length) return spec.trim()
  const map = new Map<string, string>()
  for (const pair of aliases) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim().toLowerCase()
    const target = pair.slice(eq + 1).trim()
    if (name && target && !map.has(name)) map.set(name, target)
  }
  let current = spec.trim()
  const seen = new Set<string>()
  for (let depth = 0; depth < MAX_ALIAS_DEPTH; depth++) {
    const key = current.toLowerCase()
    if (seen.has(key)) break
    seen.add(key)
    const next = map.get(key)
    if (!next) break
    current = next
  }
  return current
}

async function resolveVersionSpecDir(
  rawSpec: string,
  installRoots: readonly string[],
  fs: WindowsNvmProxyFs,
): Promise<string | null> {
  const trimmed = rawSpec.trim().replace(/^[vV]/, '')
  if (!trimmed) return null

  const exact = normalizeVersion(trimmed)
  if (exact) {
    for (const root of installRoots) {
      for (const name of [`v${exact}`, exact]) {
        const candidate = path.win32.join(root, name)
        if (await fs.isDir(candidate)) return candidate
      }
    }
    return null
  }

  if (!PARTIAL_VERSION_RE.test(trimmed)) return null
  const prefix = `${trimmed}.`
  for (const root of installRoots) {
    const entries = (await fs.readDir(root))
      .filter((name) => {
        const normalized = normalizeVersion(name)
        return normalized !== null && (normalized === trimmed || normalized.startsWith(prefix))
      })
      .sort((a, b) => compareVersions(b, a))
    for (const entry of entries) {
      const candidate = path.win32.join(root, entry)
      if (await fs.isDir(candidate)) return candidate
    }
  }
  return null
}

async function resolveCommandInDir(
  dir: string,
  command: string,
  fs: WindowsNvmProxyFs,
): Promise<string | null> {
  for (const ext of PROXY_TARGET_EXTS) {
    const candidate = path.win32.join(dir, `${command}${ext}`)
    if (await fs.isFile(candidate)) return candidate
  }
  return null
}

/** Follow Windows command shims without running them, stopping at an unrecognized wrapper. */
export async function unwrapDelegatedCommand(
  cmdPath: string,
  fs: WindowsNvmProxyFs = DEFAULT_WINDOWS_NVM_PROXY_FS,
): Promise<string> {
  let current = cmdPath
  const visited = new Set<string>()
  for (let depth = 0; depth < MAX_SHIM_DEPTH; depth++) {
    if (!/\.(?:cmd|bat)$/i.test(current)) break
    const key = pathKey(current)
    if (visited.has(key)) break
    visited.add(key)
    const text = await fs.readText(current, SHIM_LIMIT)
    if (text === null) break
    const next = cmdShimTarget(text, current)
    if (!next) break
    current = next
  }
  return current
}

/**
 * Resolves a Windows NVM for Windows 2.0 proxy `.exe` (such as `<nvmRoot>\.nodejs\opencode.exe`
 * or its `.shim\opencode.exe` realpath) to the underlying delegated executable/package file
 * (unwrapping `.cmd`/`.bat` shims). Returns null when `file` is not an NVM 2.0 proxy or no
 * delegated command can be resolved.
 */
export async function resolveWindowsNvmProxyTarget(
  file: string,
  options: ResolveWindowsNvmProxyOptions,
): Promise<string | null> {
  const fs = options.fs ?? DEFAULT_WINDOWS_NVM_PROXY_FS
  const realFile = await fs.realpath(file).catch(() => file)
  const parsedReal = parseWindowsNvmProxyPath(realFile)
  if (!parsedReal) return null

  const parsedFound = parseWindowsNvmProxyPath(options.found ?? file)
  const nvmRoots = uniquePaths([parsedReal.nvmRoot, parsedFound?.nvmRoot])
  const proxyDirs = uniquePaths([parsedReal.proxyDir, parsedFound?.proxyDir])
  const command = parsedReal.command
  const env = options.env

  const rootChecks = await Promise.all(
    nvmRoots.map((root) => isWindowsNvmRoot(root, proxyDirs, env, fs)),
  )
  const verifiedRoots = nvmRoots.filter((_, index) => rootChecks[index])
  if (verifiedRoots.length === 0) return null

  const readRegistry = options.readRegistry ?? (() => readWindowsNvmRegistry(env))
  const reg = await readRegistry().catch(() => null)

  const nvmHome = envDir(env, 'NVM_HOME')
  const localAppData = envDir(env, 'LOCALAPPDATA')

  const settingsDirs = uniquePaths([...verifiedRoots, nvmHome])
  const settingsRoots: string[] = []
  for (const dir of settingsDirs) {
    const text = await fs.readText(path.win32.join(dir, 'settings.txt'), SHIM_LIMIT)
    if (!text) continue
    const parsedRoot = resolveAbsoluteConfigDir(parseWindowsNvmSettingsRoot(text), env)
    if (parsedRoot) {
      settingsRoots.push(path.win32.join(parsedRoot, 'installs'), parsedRoot)
    }
  }

  const installRoots = uniquePaths([
    resolveAbsoluteConfigDir(reg?.installRoot, env),
    ...verifiedRoots.map((root) => path.win32.join(root, 'installs')),
    ...settingsRoots,
    localAppData ? path.win32.join(localAppData, 'Author Software', 'nvm', 'installs') : null,
    localAppData ? path.win32.join(localAppData, 'nvm', 'installs') : null,
    localAppData ? path.win32.join(localAppData, 'nvm') : null,
    nvmHome ? path.win32.join(nvmHome, 'installs') : null,
    nvmHome,
    ...verifiedRoots,
  ])

  const activeDirs: string[] = []
  const activeSeen = new Set<string>()
  const addActiveDir = (dir: string | null): void => {
    if (!dir) return
    const normalized = normalizeWinPath(dir)
    const key = pathKey(normalized)
    if (activeSeen.has(key)) return
    activeSeen.add(key)
    activeDirs.push(normalized)
  }

  // 1. Prefer the active Node version already observed by Kettu's nodeProbe when nodePath belongs
  // to the same NVM 2.0 root (or resolves directly into one of its installRoots).
  const nodePath = options.node?.nodePath?.trim()
  if (nodePath) {
    const normalizedNode = normalizeWinPath(nodePath)
    const realNode = normalizeWinPath(await fs.realpath(normalizedNode).catch(() => normalizedNode))
    const nodeDirKeys = new Set([
      pathKey(path.win32.dirname(normalizedNode)),
      pathKey(path.win32.dirname(realNode)),
    ])
    const knownNvmDirKeys = new Set([
      ...proxyDirs.map(pathKey),
      ...verifiedRoots.flatMap((root) => [
        pathKey(path.win32.join(root, '.nodejs')),
        pathKey(path.win32.join(root, '.shim')),
        pathKey(path.win32.join(root, '.link', 'nodejs')),
      ]),
    ])
    const installRootKeys = new Set(installRoots.map(pathKey))
    const realNodeDir = path.win32.dirname(realNode)
    const realNodeParentKey = pathKey(path.win32.dirname(realNodeDir))
    const nodeInInstallRoot =
      installRootKeys.has(realNodeParentKey) &&
      normalizeVersion(path.win32.basename(realNodeDir)) !== null

    if (nodeInInstallRoot && (await fs.isDir(realNodeDir))) {
      addActiveDir(realNodeDir)
    }
    const belongsToNvm =
      nodeInInstallRoot || [...nodeDirKeys].some((key) => knownNvmDirKeys.has(key))
    if (belongsToNvm && options.node?.nodeVersion) {
      addActiveDir(await resolveVersionSpecDir(options.node.nodeVersion, installRoots, fs))
    }
  }

  // 2. Next check NVM 2.0's configured ActiveVersion (with alias and partial-version resolution).
  if (reg?.activeVersion) {
    const effectiveSpec = resolveAlias(reg.activeVersion, reg.aliases)
    addActiveDir(await resolveVersionSpecDir(effectiveSpec, installRoots, fs))
  }

  // 3. Next check `<nvmRoot>\.link\nodejs` if it resolves to an active version directory.
  for (const root of verifiedRoots) {
    const linkNode = path.win32.join(root, '.link', 'nodejs')
    if (!(await fs.isDir(linkNode))) continue
    const linkReal = normalizeWinPath(await fs.realpath(linkNode).catch(() => linkNode))
    if (pathKey(linkReal) !== pathKey(linkNode) && (await fs.isDir(linkReal))) {
      addActiveDir(linkReal)
    }
  }

  const yarnBin = localAppData ? path.win32.join(localAppData, 'Yarn', 'bin') : null

  if (activeDirs.length > 0) {
    for (const dir of activeDirs) {
      const hit = await resolveCommandInDir(dir, command, fs)
      if (hit) return await unwrapDelegatedCommand(hit, fs)
    }
    if (yarnBin) {
      const yarnHit = await resolveCommandInDir(yarnBin, command, fs)
      if (yarnHit) return await unwrapDelegatedCommand(yarnHit, fs)
    }
    return null
  }

  // Fallback when no active Node version could be determined: inspect installed versions newest-first.
  for (const root of installRoots) {
    const entries = (await fs.readDir(root))
      .filter((name) => normalizeVersion(name) !== null)
      .sort((a, b) => compareVersions(b, a))
    for (const entry of entries) {
      const versionDir = path.win32.join(root, entry)
      if (!(await fs.isDir(versionDir))) continue
      const hit = await resolveCommandInDir(versionDir, command, fs)
      if (hit) return await unwrapDelegatedCommand(hit, fs)
    }
  }

  if (yarnBin) {
    const yarnHit = await resolveCommandInDir(yarnBin, command, fs)
    if (yarnHit) return await unwrapDelegatedCommand(yarnHit, fs)
  }

  return null
}
