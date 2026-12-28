// OpenSSH known_hosts parsing, host pattern matching (plain, [host]:port, wildcards, negations,
// and |1| HMAC-SHA1 hashed entries), trust evaluation, and atomic 0600 writes to Kettu's own
// known_hosts file. Kettu never writes to the user's ~/.ssh/known_hosts.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import type { SshHostKeyTrustSource } from '@shared/ssh-vault'
import { writeFileAtomic } from './json-file'
import { formatHostKeyFingerprint } from './ssh-secrets'

const FILE_MODE = 0o600
const DIR_MODE = 0o700
const SAFE_HOST_PATTERN_RE = /^[^\s\0\r\n#]+$/
const SAFE_ALGO_RE = /^[A-Za-z0-9._@+-]{1,128}$/
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const BRACKETED_HOST_PORT_RE = /^\[([^\s\]]+)\]:(\d+)$/

/** Kettu-owned OpenSSH known_hosts file inside app data (0600). */
export function sshKnownHostsFile(dataPath: string): string {
  return path.join(dataPath, 'ssh-known-hosts')
}

/** Default user known_hosts files when `ssh -G` yields none. */
export function defaultUserKnownHostsFiles(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const join = platform === 'win32' ? path.win32 : path.posix
  return [join.join(home, '.ssh', 'known_hosts'), join.join(home, '.ssh', 'known_hosts2')]
}

/**
 * Formats a host and port into OpenSSH's known_hosts host token:
 * `hostKeyAlias` verbatim (lowercased) when set, `hostname` for port 22, or `[hostname]:port`.
 */
export function formatKnownHostsHostPattern(
  hostname: string,
  port: number,
  hostKeyAlias?: string,
): string {
  if (hostKeyAlias?.trim()) return hostKeyAlias.trim().toLowerCase()
  const cleanHost = hostname.trim().toLowerCase()
  const bareHost =
    cleanHost.startsWith('[') && cleanHost.endsWith(']') ? cleanHost.slice(1, -1) : cleanHost
  return port === 22 ? bareHost : `[${bareHost}]:${port}`
}

/**
 * Returns OpenSSH's portless fallback host token (`hostname` without `[...]:port`) for non-22
 * ports when `hostKeyAlias` is unset, or `undefined` when no fallback applies.
 */
export function fallbackKnownHostsHostPattern(
  hostname: string,
  port: number,
  hostKeyAlias?: string,
): string | undefined {
  if (hostKeyAlias?.trim() || port === 0 || port === 22) return undefined
  const cleanHost = hostname.trim().toLowerCase()
  const bareHost =
    cleanHost.startsWith('[') && cleanHost.endsWith(']') ? cleanHost.slice(1, -1) : cleanHost
  return bareHost || undefined
}

function defaultFallbackHostPattern(hostPattern: string): string | undefined {
  const match = BRACKETED_HOST_PORT_RE.exec(hostPattern.trim().toLowerCase())
  if (!match) return undefined
  const bareHost = match[1]!
  const port = Number(match[2]!)
  return port === 0 || port === 22 ? undefined : bareHost
}

function resolveFallbackHostPattern(
  hostPattern: string,
  fallbackHostPattern?: string | null,
): string | undefined {
  if (fallbackHostPattern === null) return undefined
  const candidate =
    fallbackHostPattern !== undefined
      ? fallbackHostPattern.trim().toLowerCase()
      : defaultFallbackHostPattern(hostPattern)
  if (!candidate || candidate === hostPattern.trim().toLowerCase()) return undefined
  return candidate
}

/** Shortens a path under `home` to `~/...` for display in UI hints. */
export function shortenHomePath(filePath: string, home = homedir()): string {
  if (!home) return filePath
  if (filePath === home) return '~'
  if (filePath.startsWith(`${home}/`) || filePath.startsWith(`${home}\\`)) {
    return `~${filePath.slice(home.length)}`
  }
  return filePath
}

/** Matches one OpenSSH wildcard pattern (`*` and `?`) against `value`, case-insensitively. */
function wildcardMatch(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase()
  const v = value.toLowerCase()
  let pi = 0
  let vi = 0
  let starIdx = -1
  let matchIdx = 0
  while (vi < v.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === v[vi])) {
      pi++
      vi++
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi++
      matchIdx = vi
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      vi = ++matchIdx
    } else {
      return false
    }
  }
  while (pi < p.length && p[pi] === '*') pi++
  return pi === p.length
}

/** Matches an OpenSSH `|1|<base64-salt>|<base64-hmac-sha1>` hashed hostname entry. */
function matchHashedHost(entry: string, hostToken: string): boolean {
  if (!entry.startsWith('|1|')) return false
  const parts = entry.split('|')
  if (parts.length !== 4) return false
  const saltB64 = parts[2]!
  const hashB64 = parts[3]!
  if (!saltB64 || !hashB64) return false
  try {
    const salt = Buffer.from(saltB64, 'base64')
    const expected = Buffer.from(hashB64, 'base64')
    if (expected.length !== 20) return false
    const actual = createHmac('sha1', salt).update(hostToken.toLowerCase(), 'utf8').digest()
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

/**
 * Evaluates an OpenSSH known_hosts comma-separated host pattern list against `hostToken`.
 * Negated patterns (`!pattern`) reject the line if matched; hashed `|1|...` entries use HMAC-SHA1.
 */
export function matchKnownHostsPattern(patternList: string, hostToken: string): boolean {
  const target = hostToken.trim().toLowerCase()
  if (!target) return false
  let matched = false
  for (const raw of patternList.split(',')) {
    const pattern = raw.trim()
    if (!pattern) continue
    if (pattern.startsWith('!')) {
      const inner = pattern.slice(1)
      if (inner && wildcardMatch(inner, target)) return false
      continue
    }
    if (pattern.startsWith('|1|')) {
      if (matchHashedHost(pattern, target)) matched = true
      continue
    }
    if (wildcardMatch(pattern, target)) matched = true
  }
  return matched
}

export interface KnownHostEntry {
  marker?: '@cert-authority' | '@revoked'
  hostPatterns: string
  algorithm: string
  publicKeyBase64: string
  fingerprint: string
  sourceFile: string
  lineNumber: number
  rawLine: string
}

/** Parses OpenSSH `known_hosts` text into structured entries, skipping comments and malformed lines. */
export function parseKnownHostsText(text: string, sourceFile: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = []
  const lines = text.replace(/\r/g, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const tokens = trimmed.split(/[ \t]+/)
    let idx = 0
    let marker: KnownHostEntry['marker']
    if (tokens[0] === '@cert-authority' || tokens[0] === '@revoked') {
      marker = tokens[0]
      idx = 1
    }
    const hostPatterns = tokens[idx]
    const algorithm = tokens[idx + 1]
    const publicKeyBase64 = tokens[idx + 2]
    if (!hostPatterns || !algorithm || !publicKeyBase64) continue
    if (!SAFE_ALGO_RE.test(algorithm) || !BASE64_RE.test(publicKeyBase64)) continue
    const buf = Buffer.from(publicKeyBase64, 'base64')
    if (buf.length < 8) continue
    entries.push({
      ...(marker ? { marker } : {}),
      hostPatterns,
      algorithm,
      publicKeyBase64,
      fingerprint: formatHostKeyFingerprint(buf),
      sourceFile,
      lineNumber: i + 1,
      rawLine,
    })
  }
  return entries
}

async function readKnownHostsFileSafe(filePath: string): Promise<KnownHostEntry[]> {
  try {
    const text = await readFile(filePath, 'utf8')
    return parseKnownHostsText(text, filePath)
  } catch {
    return []
  }
}

export type KnownHostsDecision =
  | {
      status: 'trusted'
      trustSource: Extract<SshHostKeyTrustSource, 'user_known_hosts' | 'kettu_known_hosts'>
      trustedFile: string
      algorithm: string
      fingerprint: string
      publicKeyBase64: string
    }
  | {
      status: 'changed'
      expectedAlgorithm: string
      expectedFingerprint: string
      expectedFile: string
      expectedInUserFile: boolean
    }
  | {
      status: 'revoked'
      expectedFile: string
    }
  | {
      status: 'unknown'
    }

export interface KnownHostsSummary {
  userMatches: KnownHostEntry[]
  kettuMatches: KnownHostEntry[]
  revokedMatches: KnownHostEntry[]
}

/** Collects all known_hosts entries matching `hostPattern` across user, global, and Kettu files. */
export async function findKnownHostEntries(options: {
  hostPattern: string
  userFiles: readonly string[]
  globalFiles?: readonly string[]
  kettuFile: string
}): Promise<KnownHostsSummary> {
  const userMatches: KnownHostEntry[] = []
  const kettuMatches: KnownHostEntry[] = []
  const revokedMatches: KnownHostEntry[] = []
  const seenFiles = new Set<string>()

  const scan = async (filePath: string, target: KnownHostEntry[]): Promise<void> => {
    const key = path.resolve(filePath)
    if (seenFiles.has(key)) return
    seenFiles.add(key)
    const entries = await readKnownHostsFileSafe(filePath)
    for (const entry of entries) {
      if (entry.marker === '@cert-authority') continue
      if (!matchKnownHostsPattern(entry.hostPatterns, options.hostPattern)) continue
      if (entry.marker === '@revoked') {
        revokedMatches.push(entry)
      } else {
        target.push(entry)
      }
    }
  }

  for (const file of options.userFiles) await scan(file, userMatches)
  for (const file of options.globalFiles ?? []) await scan(file, userMatches)
  await scan(options.kettuFile, kettuMatches)

  return { userMatches, kettuMatches, revokedMatches }
}

function evaluateKnownHostsSummary(
  summary: KnownHostsSummary,
  received?: { algorithm: string; fingerprint: string; publicKeyBase64?: string },
  extraRevokedFingerprints?: ReadonlySet<string>,
): KnownHostsDecision {
  const { userMatches, kettuMatches, revokedMatches } = summary

  if (received) {
    const revoked = revokedMatches.find((e) => e.fingerprint === received.fingerprint)
    if (revoked) return { status: 'revoked', expectedFile: revoked.sourceFile }

    const userHit = userMatches.find((e) => e.fingerprint === received.fingerprint)
    if (userHit) {
      return {
        status: 'trusted',
        trustSource: 'user_known_hosts',
        trustedFile: userHit.sourceFile,
        algorithm: userHit.algorithm,
        fingerprint: userHit.fingerprint,
        publicKeyBase64: userHit.publicKeyBase64,
      }
    }
    const kettuHit = kettuMatches.find((e) => e.fingerprint === received.fingerprint)
    if (kettuHit) {
      return {
        status: 'trusted',
        trustSource: 'kettu_known_hosts',
        trustedFile: kettuHit.sourceFile,
        algorithm: kettuHit.algorithm,
        fingerprint: kettuHit.fingerprint,
        publicKeyBase64: kettuHit.publicKeyBase64,
      }
    }

    // Prefer same-algorithm mismatch when reporting expected key, then any existing key for host.
    const allExisting = [...kettuMatches, ...userMatches]
    const conflict = allExisting.find((e) => e.algorithm === received.algorithm) ?? allExisting[0]
    if (conflict) {
      const inUser = userMatches.includes(conflict)
      return {
        status: 'changed',
        expectedAlgorithm: conflict.algorithm,
        expectedFingerprint: conflict.fingerprint,
        expectedFile: conflict.sourceFile,
        expectedInUserFile: inUser,
      }
    }
    return { status: 'unknown' }
  }

  const revokedFps = new Set([
    ...revokedMatches.map((e) => e.fingerprint),
    ...(extraRevokedFingerprints ?? []),
  ])
  const validUser = userMatches.filter((e) => !revokedFps.has(e.fingerprint))
  const validKettu = kettuMatches.filter((e) => !revokedFps.has(e.fingerprint))

  // No received key: report Kettu's override if it supersedes a conflicting user entry,
  // otherwise prefer user's known_hosts so UI displays ~/.ssh/known_hosts when user trusted it.
  if (validKettu.length > 0 && validUser.length > 0) {
    const kettuFps = new Set(validKettu.map((e) => e.fingerprint))
    const userSharesKey = validUser.some((e) => kettuFps.has(e.fingerprint))
    if (!userSharesKey) {
      const first = validKettu[0]!
      return {
        status: 'trusted',
        trustSource: 'kettu_known_hosts',
        trustedFile: first.sourceFile,
        algorithm: first.algorithm,
        fingerprint: first.fingerprint,
        publicKeyBase64: first.publicKeyBase64,
      }
    }
  }
  if (validUser.length > 0) {
    const first = validUser[0]!
    return {
      status: 'trusted',
      trustSource: 'user_known_hosts',
      trustedFile: first.sourceFile,
      algorithm: first.algorithm,
      fingerprint: first.fingerprint,
      publicKeyBase64: first.publicKeyBase64,
    }
  }
  if (validKettu.length > 0) {
    const first = validKettu[0]!
    return {
      status: 'trusted',
      trustSource: 'kettu_known_hosts',
      trustedFile: first.sourceFile,
      algorithm: first.algorithm,
      fingerprint: first.fingerprint,
      publicKeyBase64: first.publicKeyBase64,
    }
  }
  return { status: 'unknown' }
}

/**
 * Evaluates trust for `hostPattern` across user known_hosts files and Kettu's own file.
 * When `receivedKey` is given, verifies whether it matches, conflicts with, or is absent from
 * known_hosts. Without `receivedKey`, reports the primary existing trusted entry if any.
 * Matches OpenSSH's non-22-port fallback: when `[hostname]:port` has no entry and fallback is not
 * disabled (i.e. `HostKeyAlias` is unset), checks bare `hostname`.
 */
export async function evaluateKnownHostsTrust(options: {
  hostPattern: string
  fallbackHostPattern?: string | null
  userFiles: readonly string[]
  globalFiles?: readonly string[]
  kettuFile: string
  receivedKey?: { algorithm: string; fingerprint: string; publicKeyBase64?: string }
}): Promise<KnownHostsDecision> {
  const primary = await findKnownHostEntries(options)
  const primaryDecision = evaluateKnownHostsSummary(primary, options.receivedKey)
  if (primaryDecision.status !== 'unknown') return primaryDecision

  const fallbackHost = resolveFallbackHostPattern(options.hostPattern, options.fallbackHostPattern)
  if (!fallbackHost) return primaryDecision

  const fallback = await findKnownHostEntries({ ...options, hostPattern: fallbackHost })
  const primaryRevokedFps = new Set(primary.revokedMatches.map((e) => e.fingerprint))
  const fallbackDecision = evaluateKnownHostsSummary(
    fallback,
    options.receivedKey,
    primaryRevokedFps,
  )
  // Match OpenSSH check_host_key (ROQUIET): a mismatching bare-host key on a non-22 port does not
  // flag the port as changed; only an exact match trusts it (and a matching @revoked still rejects).
  if (options.receivedKey && fallbackDecision.status === 'changed') {
    return { status: 'unknown' }
  }
  return fallbackDecision
}

/**
 * Adds or replaces an entry in Kettu's own `ssh-known-hosts` file (0600, atomic write).
 * Never modifies the user's `~/.ssh/known_hosts`.
 */
export async function upsertKettuKnownHost(
  kettuFile: string,
  entry: {
    hostPattern: string
    algorithm: string
    publicKeyBase64: string
    replace?: boolean
  },
): Promise<{ algorithm: string; fingerprint: string }> {
  const hostPattern = entry.hostPattern.trim().toLowerCase()
  const algorithm = entry.algorithm.trim()
  const publicKeyBase64 = entry.publicKeyBase64.trim()
  if (!SAFE_HOST_PATTERN_RE.test(hostPattern)) {
    throw new Error(`Invalid SSH host pattern "${entry.hostPattern}".`)
  }
  if (!SAFE_ALGO_RE.test(algorithm)) {
    throw new Error(`Invalid SSH host key algorithm "${entry.algorithm}".`)
  }
  if (!BASE64_RE.test(publicKeyBase64)) {
    throw new Error('Invalid SSH host public key payload.')
  }
  const keyBuf = Buffer.from(publicKeyBase64, 'base64')
  if (keyBuf.length < 8) {
    throw new Error('Invalid SSH host public key payload.')
  }
  const fingerprint = formatHostKeyFingerprint(keyBuf)

  let existingText: string
  try {
    existingText = await readFile(kettuFile, 'utf8')
  } catch {
    existingText = ''
  }

  const kept: string[] = []
  for (const rawLine of existingText.replace(/\r/g, '').split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('#')) {
      kept.push(rawLine)
      continue
    }
    const parsed = parseKnownHostsText(rawLine, kettuFile)[0]
    if (!parsed) {
      kept.push(rawLine)
      continue
    }
    if (matchKnownHostsPattern(parsed.hostPatterns, hostPattern)) {
      if (entry.replace || parsed.algorithm === algorithm || parsed.fingerprint === fingerprint) {
        continue
      }
    }
    kept.push(rawLine)
  }

  kept.push(`${hostPattern} ${algorithm} ${publicKeyBase64}`)
  await writeFileAtomic(kettuFile, `${kept.join('\n')}\n`, FILE_MODE)
  return { algorithm, fingerprint }
}

/** Formats a list of file paths for OpenSSH's `-o UserKnownHostsFile=...`, quoting paths safely. */
export function formatUserKnownHostsOption(files: readonly string[]): string {
  const cleaned = files.map((f) => f.trim().replace(/[\0\r\n"]/g, '')).filter((f) => f.length > 0)
  if (cleaned.length === 0) return 'none'
  return cleaned.map((f) => (/\s/.test(f) ? `"${f}"` : f)).join(' ')
}

/**
 * Returns the `UserKnownHostsFile` list to pass to `ssh` for `hostPattern`.
 * Normally this is `[...userFiles, kettuFile]`. If the user explicitly clicked "Trust new key"
 * for a host whose old key still lives in the user's own `~/.ssh/known_hosts` (which Kettu never
 * edits), we write a 0600 filtered view into `runtimeDir` that excludes only that host's stale
 * line from the user's file while keeping all other hosts (including ProxyJump hops) intact.
 */
export async function buildEffectiveKnownHostsFiles(options: {
  hostPattern: string
  userFiles: readonly string[]
  globalFiles?: readonly string[]
  kettuFile: string
  runtimeDir: string
}): Promise<{
  userKnownHostsFiles: string[]
  overriddenUserConflict: boolean
  cleanup?: () => Promise<void>
}> {
  const { userMatches, kettuMatches } = await findKnownHostEntries(options)
  const kettuFingerprints = new Set(kettuMatches.map((e) => e.fingerprint))
  const hasUserConflictWithKettu =
    kettuMatches.length > 0 && userMatches.some((u) => !kettuFingerprints.has(u.fingerprint))

  if (!hasUserConflictWithKettu) {
    return {
      userKnownHostsFiles: [...options.userFiles, options.kettuFile],
      overriddenUserConflict: false,
    }
  }

  // Build an ephemeral 0600 known_hosts view that drops only the conflicting user lines for
  // this hostPattern so OpenSSH validates this host against Kettu's newer trusted entry while
  // keeping all other user known_hosts entries (e.g. ProxyJump bastions) strictly enforced.
  const filteredLines: string[] = []
  for (const file of options.userFiles) {
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    for (const rawLine of text.replace(/\r/g, '').split('\n')) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const parsed = parseKnownHostsText(rawLine, file)[0]
      if (
        parsed &&
        !parsed.marker &&
        matchKnownHostsPattern(parsed.hostPatterns, options.hostPattern) &&
        !kettuFingerprints.has(parsed.fingerprint)
      ) {
        continue
      }
      filteredLines.push(rawLine)
    }
  }

  await mkdir(options.runtimeDir, { recursive: true, mode: DIR_MODE })
  const viewFile = path.join(options.runtimeDir, `kh-${randomBytes(6).toString('hex')}`)
  await writeFileAtomic(
    viewFile,
    filteredLines.length > 0 ? `${filteredLines.join('\n')}\n` : '',
    FILE_MODE,
  )

  return {
    userKnownHostsFiles: [viewFile, options.kettuFile],
    overriddenUserConflict: true,
    cleanup: async () => {
      await rm(viewFile, { force: true }).catch(() => {})
    },
  }
}
