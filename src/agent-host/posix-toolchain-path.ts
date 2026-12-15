// Discovers POSIX Node.js version-manager (`n`) and global npm bin directories that can be absent
// from non-interactive desktop or daemon `PATH` values, appending only existing directories at low
// priority so the user's explicit `PATH` precedence is always preserved.

import { execFile } from 'node:child_process'
import { open, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { findCommand, isExecutableFile, pathEntries, type Env } from './find-command'
import { compareVersions, normalizeVersion } from './versions'

const MAX_NPMRC_BYTES = 64 * 1024
const NPM_PREFIX_TIMEOUT_MS = 3_000

/** Filesystem probes for POSIX toolchain discovery, injectable for cross-platform unit tests. */
export interface PosixToolchainFs {
  isDir(dir: string): Promise<boolean>
  isExecutable(file: string): Promise<boolean>
  readDir(dir: string): Promise<string[]>
  readFile(file: string): Promise<string | null>
}

async function readSmallFile(file: string): Promise<string | null> {
  let handle
  try {
    handle = await open(file, 'r')
    const buffer = Buffer.alloc(MAX_NPMRC_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, MAX_NPMRC_BYTES, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export const DEFAULT_POSIX_TOOLCHAIN_FS: PosixToolchainFs = {
  isDir: async (dir) => {
    try {
      return (await stat(dir)).isDirectory()
    } catch {
      return false
    }
  },
  isExecutable: (file) => isExecutableFile(file, 'linux'),
  readDir: async (dir) => {
    try {
      return await readdir(dir)
    } catch {
      return []
    }
  },
  readFile: readSmallFile,
}

/** Queries `npm prefix -g` using a discovered `npm` binary and returns the prefix directory. */
export type NpmGlobalPrefixReader = (npmPath: string, env: Env) => Promise<string | null>

export function defaultReadNpmGlobalPrefix(npmPath: string, env: Env): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      npmPath,
      ['prefix', '-g'],
      {
        env: env as NodeJS.ProcessEnv,
        timeout: NPM_PREFIX_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        const firstLine = stdout.split(/\r?\n/, 1)[0]?.trim() ?? ''
        resolve(firstLine || null)
      },
    )
  })
}

export interface PosixToolchainOptions {
  fs?: PosixToolchainFs
  /**
   * Optional override for querying `npm prefix -g` once static paths are applied; pass `null` to
   * skip spawning `npm`.
   */
  readNpmGlobalPrefix?: NpmGlobalPrefixReader | null
}

/** Normalizes a POSIX directory key for deduplication by stripping trailing slashes except `/`. */
function pathKey(entry: string): string {
  const normalized = path.posix.normalize(entry)
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

function stripMatchingQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim()
    }
  }
  return trimmed
}

/**
 * Validates and normalizes an absolute POSIX directory path, rejecting control characters, PATH
 * separators (`:`), and relative paths so untrusted config cannot corrupt `PATH`.
 */
export function normalizePosixDir(
  raw: string | undefined | null,
  home: string | null,
): string | null {
  if (typeof raw !== 'string') return null
  let value = stripMatchingQuotes(raw)
  if (!value || /[\0\r\n:]/.test(value)) return null
  if (value === '~' || value.startsWith('~/')) {
    if (!home) return null
    value = value === '~' ? home : path.posix.join(home, value.slice(2))
  }
  if (!path.posix.isAbsolute(value)) return null
  const normalized = pathKey(value)
  return normalized && path.posix.isAbsolute(normalized) ? normalized : null
}

function homeDir(env: Env, fallbackHome: string | null): string | null {
  const raw = env.HOME ?? fallbackHome
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /[\0\r\n:]/.test(trimmed) || !path.posix.isAbsolute(trimmed)) return null
  return pathKey(trimmed)
}

function uniqueDirs(dirs: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of dirs) {
    if (!dir) continue
    const key = pathKey(dir)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

/**
 * Resolves a single `n` prefix (such as `$N_PREFIX`, `~/n`, `~/.n`, or `/usr/local`):
 * prefers `<prefix>/bin` when active, and falls back to the highest installed semver under
 * `<prefix>/n/versions/node/<ver>/bin` when `<prefix>/bin/node` is missing.
 */
async function resolveNPrefix(
  prefix: string,
  explicit: boolean,
  fs: PosixToolchainFs,
): Promise<string[]> {
  const activeBin = path.posix.join(prefix, 'bin')
  const versionsRoot = path.posix.join(prefix, 'n', 'versions', 'node')
  const [hasBinDir, hasActiveNode, hasActiveN, hasVersionsDir] = await Promise.all([
    fs.isDir(activeBin),
    fs.isExecutable(path.posix.join(activeBin, 'node')),
    fs.isExecutable(path.posix.join(activeBin, 'n')),
    fs.isDir(versionsRoot),
  ])

  const found: string[] = []
  if (hasBinDir && (explicit || hasActiveNode || hasActiveN || hasVersionsDir)) {
    found.push(activeBin)
  }

  if (!hasActiveNode && hasVersionsDir) {
    const versions = (await fs.readDir(versionsRoot))
      .filter((name) => normalizeVersion(name) !== null)
      .sort((a, b) => compareVersions(b, a))
    for (const version of versions) {
      const versionBin = path.posix.join(versionsRoot, version, 'bin')
      if (await fs.isExecutable(path.posix.join(versionBin, 'node'))) {
        found.push(versionBin)
        break
      }
    }
  }

  return found
}

/** Detects `n` (https://github.com/tj/n) active bin and cached version bin directories. */
async function detectNDirs(env: Env, home: string | null, fs: PosixToolchainFs): Promise<string[]> {
  const explicitPrefix = normalizePosixDir(env.N_PREFIX, home)
  const prefixes = uniqueDirs([
    explicitPrefix,
    home ? path.posix.join(home, 'n') : null,
    home ? path.posix.join(home, '.n') : null,
    home ? path.posix.join(home, '.local', 'n') : null,
    '/usr/local',
  ])
  const groups = await Promise.all(
    prefixes.map((prefix) => resolveNPrefix(prefix, prefix === explicitPrefix, fs)),
  )
  return uniqueDirs(groups.flat())
}

/** Parses a `prefix=...` entry from an npmrc file without executing shell syntax. */
export function parseNpmrcPrefix(content: string, home: string | null): string | null {
  let matched: string | null = null
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const pair = /^prefix\s*=\s*(.+)$/.exec(line)
    if (!pair) continue
    let value = stripMatchingQuotes(pair[1] ?? '')
    if (home) {
      value = value.replace(/\$\{HOME\}/g, home).replace(/\$HOME(?=\/|$)/g, home)
    }
    // Reject any unresolved environment references (e.g. `${CUSTOM_PREFIX}`).
    if (value.includes('$')) continue
    const normalized = normalizePosixDir(value, home)
    if (normalized) matched = normalized
  }
  return matched
}

/** Detects global npm bin directories configured via env vars, `~/.npmrc`, or `~/.npm-global`. */
async function detectNpmConfigBinDirs(
  env: Env,
  home: string | null,
  fs: PosixToolchainFs,
): Promise<string[]> {
  const envPrefix =
    normalizePosixDir(env.NPM_CONFIG_PREFIX, home) ?? normalizePosixDir(env.npm_config_prefix, home)

  const npmrcFiles = uniqueDirs([
    normalizePosixDir(env.NPM_CONFIG_USERCONFIG, home),
    home ? path.posix.join(home, '.npmrc') : null,
  ])
  const npmrcPrefixes: Array<string | null> = await Promise.all(
    npmrcFiles.map(async (file) => {
      const text = await fs.readFile(file)
      return text ? parseNpmrcPrefix(text, home) : null
    }),
  )

  const candidates = uniqueDirs([
    envPrefix ? path.posix.join(envPrefix, 'bin') : null,
    ...npmrcPrefixes.map((prefix) => (prefix ? path.posix.join(prefix, 'bin') : null)),
    home ? path.posix.join(home, '.npm-global', 'bin') : null,
  ])
  const checks = await Promise.all(candidates.map((dir) => fs.isDir(dir)))
  return candidates.filter((_, index) => checks[index])
}

function appendMissingPaths(env: Env, dirs: readonly string[]): Env {
  if (dirs.length === 0) return env
  const existing = pathEntries(env, 'linux')
  const known = new Set(existing.map(pathKey))
  const additions: string[] = []
  for (const dir of dirs) {
    const key = pathKey(dir)
    if (known.has(key)) continue
    known.add(key)
    additions.push(key)
  }
  if (additions.length === 0) return env
  return { ...env, PATH: [...existing, ...additions].join(':') }
}

/**
 * Discovers POSIX `n` and global npm bin directories in stable priority order. When `npm` is
 * found on the resulting `PATH` and `readNpmGlobalPrefix` is not disabled, also includes
 * `<npm prefix -g>/bin` if it exists and is not already covered.
 */
export async function discoverPosixToolchainPaths(
  env: Env,
  options: PosixToolchainOptions = {},
): Promise<string[]> {
  const fs = options.fs ?? DEFAULT_POSIX_TOOLCHAIN_FS
  const home = homeDir(env, options.fs ? null : os.homedir())
  const [nDirs, npmConfigDirs] = await Promise.all([
    detectNDirs(env, home, fs),
    detectNpmConfigBinDirs(env, home, fs),
  ])
  const discovered = uniqueDirs([...nDirs, ...npmConfigDirs])

  const reader =
    options.readNpmGlobalPrefix === undefined
      ? defaultReadNpmGlobalPrefix
      : options.readNpmGlobalPrefix
  if (reader) {
    const augmented = appendMissingPaths(env, discovered)
    const npmPath = await findCommand('npm', {
      platform: 'linux',
      env: augmented,
      isExecutable: fs.isExecutable,
    })
    if (npmPath) {
      const rawPrefix = await reader(npmPath, augmented).catch(() => null)
      const prefix = normalizePosixDir(rawPrefix, home)
      if (prefix) {
        const globalBin = path.posix.join(prefix, 'bin')
        if (await fs.isDir(globalBin)) {
          return uniqueDirs([...discovered, globalBin])
        }
      }
    }
  }

  return discovered
}

/**
 * Appends discovered POSIX `n` and global npm bin directories to the end of `env.PATH` without
 * reordering or shadowing existing `PATH` entries.
 */
export async function withPosixToolchainPaths(
  env: Env,
  options: PosixToolchainOptions = {},
): Promise<Env> {
  const discovered = await discoverPosixToolchainPaths(env, options)
  return appendMissingPaths(env, discovered)
}
