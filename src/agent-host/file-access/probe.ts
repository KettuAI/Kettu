// Read-only macOS Full Disk Access probe executed in a freshly spawned child process.
// Spawning a fresh child avoids stale TCC grants cached in the long-lived host/main process and
// only touches locations governed exclusively by Full Disk Access (never ~/Library/Containers,
// which triggers a system permission prompt).

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { FileAccessStatus } from '@shared/file-access'

const execFileAsync = promisify(execFile)

/** Primary system TCC database: readable on macOS 14–27.2 only with Full Disk Access, never prompts. */
export const PRIMARY_FDA_PROBE_PATH = '/Library/Application Support/com.apple.TCC/TCC.db'

const PROBE_TIMEOUT_MS = 2_500

export type ProbeExecFile = (
  file: string,
  args: readonly string[],
  options: { timeout: number; encoding: 'utf8' },
) => Promise<{ stdout: string; stderr: string }>

export interface ProbeFullDiskAccessDeps {
  platform?: NodeJS.Platform
  homeDir?: string
  execFile?: ProbeExecFile
  timeoutMs?: number
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { timeout: number; encoding: 'utf8' },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], options)
}

function classifyProbeError(error: unknown): 'denied' | 'missing' | 'unknown' {
  const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string }
  const text = `${err.stderr ?? ''} ${err.message ?? ''}`
  if (/Operation not permitted|Permission denied|\bEPERM\b|\bEACCES\b/i.test(text)) {
    return 'denied'
  }
  if (/No such file or directory|\bENOENT\b/i.test(text)) {
    return 'missing'
  }
  return 'unknown'
}

interface ProbeTarget {
  command: string
  args: string[]
}

function buildProbeTargets(homeDir: string): ProbeTarget[] {
  const targets: ProbeTarget[] = [
    { command: '/usr/bin/head', args: ['-c', '1', PRIMARY_FDA_PROBE_PATH] },
  ]
  if (homeDir) {
    // Fallback FDA-only locations if the primary TCC.db path is absent; none of these trigger a prompt.
    targets.push(
      { command: '/bin/ls', args: ['-A', path.join(homeDir, 'Library', 'Mail')] },
      {
        command: '/usr/bin/head',
        args: ['-c', '1', path.join(homeDir, 'Library', 'Safari', 'Bookmarks.plist')],
      },
    )
  }
  return targets
}

/**
 * Probes whether Kettu currently holds macOS Full Disk Access by spawning a fresh child process
 * that performs a read-only check on a Full-Disk-Access-only system location.
 */
export async function probeFullDiskAccess(
  deps: ProbeFullDiskAccessDeps = {},
): Promise<FileAccessStatus> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'darwin') return 'unknown'
  const exec = deps.execFile ?? defaultExecFile
  const timeout = deps.timeoutMs ?? PROBE_TIMEOUT_MS
  const home = deps.homeDir ?? homedir()

  for (const target of buildProbeTargets(home)) {
    try {
      await exec(target.command, target.args, { timeout, encoding: 'utf8' })
      return 'granted'
    } catch (error) {
      const kind = classifyProbeError(error)
      if (kind === 'denied') return 'denied'
      if (kind === 'missing') continue
      return 'unknown'
    }
  }
  return 'unknown'
}
