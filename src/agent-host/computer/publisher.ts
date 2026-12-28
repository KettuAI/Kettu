// Reads verified Windows Authenticode publisher identities for Computer use approval binding.
// Runs only on Windows hosts, passes target paths via environment variables (never interpolated),
// caches results by file stat signature, and fails closed to null when unsigned or unavailable.

import { execFile as nodeExecFile, type ExecFileOptions } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { normalizeComputerAppPublisher } from '@shared/computer-use'
import type { Platform } from '@shared/platform'
import { powerShellScriptArgs } from '@shared/windows-shell'
import { resolveWindowsPowerShellPath } from './user-input'

const SIGNATURE_PROBE_TIMEOUT_MS = 2_000
const MAX_BUFFER_BYTES = 64 * 1024
const PUBLISHER_CACHE_LIMIT = 128
const SIGNATURE_TARGET_ENV = 'KETTU_AUTHENTICODE_TARGET'

const WINDOWS_AUTHENTICODE_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  `$target = $env:${SIGNATURE_TARGET_ENV}`,
  'if (-not $target) { exit 0 }',
  '$sig = Get-AuthenticodeSignature -LiteralPath $target',
  "if ($sig -and $sig.Status -eq 'Valid' -and $sig.SignerCertificate -and $sig.SignerCertificate.Subject) {",
  '  [Console]::WriteLine($sig.SignerCertificate.Subject)',
  '}',
].join('\n')

export type PublisherExecFile = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>

export interface ReadPublisherOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  hostPlatform?: NodeJS.Platform
  execFile?: PublisherExecFile
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(error)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

/** Parses and normalizes the subject line returned by `Get-AuthenticodeSignature`. */
export function parseAuthenticodePublisher(stdout: string): string | null {
  const line = stdout
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  if (!line) return null
  const normalized = normalizeComputerAppPublisher(line)
  return normalized ? `authenticode:${normalized}` : null
}

/**
 * Reads a verified Windows Authenticode publisher identity for `launchPath`, or returns `null`
 * when the platform is not Windows, the binary is unsigned/invalid, or probing fails.
 */
export async function readWindowsAuthenticodePublisher(
  launchPath: string,
  platform: Platform = process.platform as Platform,
  options: ReadPublisherOptions = {},
): Promise<string | null> {
  const target = launchPath.trim()
  if (!target || platform !== 'win32') return null
  const hostPlatform = options.hostPlatform ?? process.platform
  if (!options.execFile && hostPlatform !== 'win32') return null

  const env = options.env ?? process.env
  const execFileFn = options.execFile ?? defaultExecFile
  const timeout = options.timeoutMs ?? SIGNATURE_PROBE_TIMEOUT_MS
  const execOptions: ExecFileOptions = {
    timeout,
    windowsHide: true,
    maxBuffer: MAX_BUFFER_BYTES,
    env: { ...env, [SIGNATURE_TARGET_ENV]: target },
  }
  try {
    const { stdout } = await execFileFn(
      resolveWindowsPowerShellPath(env),
      powerShellScriptArgs(WINDOWS_AUTHENTICODE_SCRIPT),
      execOptions,
    )
    return parseAuthenticodePublisher(stdout)
  } catch {
    return null
  }
}

/** Builds a bounded, stat-versioned cache around publisher signature probes. */
export function createPublisherCache(
  probe: (launchPath: string, platform: Platform) => Promise<string | null> = (p, platform) =>
    readWindowsAuthenticodePublisher(p, platform),
  statFile: (path: string) => Promise<{ mtimeMs: number; size: number }> = (p) => stat(p),
): (launchPath: string, platform: Platform) => Promise<string | null> {
  const cache = new Map<string, string | null>()
  const pending = new Map<string, Promise<string | null>>()

  return async (launchPath: string, platform: Platform): Promise<string | null> => {
    const trimmed = launchPath.trim()
    if (!trimmed || platform !== 'win32') return null
    let version = ''
    try {
      const info = await statFile(trimmed)
      version = `${Math.trunc(info.mtimeMs)}:${info.size}`
    } catch {
      // Fall back to path-only key when stat fails (for example in unit tests with virtual paths).
    }
    const key = `${trimmed.toLowerCase()}\0${version}`
    if (cache.has(key)) {
      const cached = cache.get(key) ?? null
      cache.delete(key)
      cache.set(key, cached)
      return cached
    }
    const inflight = pending.get(key)
    if (inflight) return inflight

    const request = probe(trimmed, platform)
      .then(
        (result) => {
          cache.set(key, result)
          if (cache.size > PUBLISHER_CACHE_LIMIT) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) cache.delete(oldest)
          }
          return result
        },
        () => null,
      )
      .finally(() => {
        pending.delete(key)
      })
    pending.set(key, request)
    return request
  }
}
