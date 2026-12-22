// The program the user picked in Settings, once it is no longer where it was. One inside a Windows
// app package moves to a new folder with every update of the app, so it is found again in the same
// package; any other is never swapped for something else on its own.

import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { deleteEnv, type Env } from './find-command'
import { resolveWindowsPowerShellPath } from './load/windows-network'

/** A program inside a Windows app package, as its path names it. */
export interface PackagedProgram {
  /** The package's name, such as `OpenAI.Codex`. */
  name: string
  architecture: string
  /** The name with the publisher's id: the same app whatever its version. */
  family: string
  /** Where the program is inside the package. */
  file: string
}

/** One version of an app package that is installed for the user. */
export interface InstalledPackage {
  family: string
  version: string
  architecture: string
  folder: string
}

/** Whether a file is there; `unknown` when the system does not say, as without permission. */
export type FileState = 'there' | 'gone' | 'unknown'

// <name>_<version>_<architecture>_<resource id, mostly empty>_<publisher id>
const PACKAGE_FOLDER =
  /^([A-Za-z0-9.-]{3,50})_\d+(?:\.\d+){3}_([A-Za-z0-9]+)_[A-Za-z0-9.-]*_([a-z0-9]{13})$/i

/**
 * The app package a path under `WindowsApps` lies in; null for any other path, such as an alias in
 * the user's own `WindowsApps` folder, which stays where it is through updates.
 */
export function packagedProgram(file: string): PackagedProgram | null {
  const parts = path.win32
    .normalize(file)
    .replace(/^\\\\\?\\/, '')
    .split('\\')
  const at = parts.findIndex((part) => part.toLowerCase() === 'windowsapps')
  if (at < 1 || !/^[a-z]:$/i.test(parts[0]!)) return null
  const match = PACKAGE_FOLDER.exec(parts[at + 1] ?? '')
  const inside = parts.slice(at + 2)
  if (!match || inside.length === 0 || inside.includes('..') || inside.at(-1) === '') return null
  const [, name = '', architecture = '', publisher = ''] = match
  return { name, architecture, family: `${name}_${publisher}`, file: inside.join('\\') }
}

function newerFirst(a: string, b: string): number {
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
  for (let i = 0; i < 4; i++) {
    const difference = (y[i] ?? 0) - (x[i] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Where the program would be in the installed versions of its own package, the newest first and at
 * one version the architecture it had. A package of another publisher is another app.
 */
export function packagedPaths(
  program: PackagedProgram,
  installed: readonly InstalledPackage[],
): string[] {
  const own = (pkg: InstalledPackage): number =>
    pkg.architecture.toLowerCase() === program.architecture.toLowerCase() ? 0 : 1
  return installed
    .filter(
      (pkg) =>
        pkg.family.toLowerCase() === program.family.toLowerCase() &&
        path.win32.isAbsolute(pkg.folder),
    )
    .sort((a, b) => newerFirst(a.version, b.version) || own(a) - own(b))
    .map((pkg) => path.win32.join(pkg.folder, program.file))
}

/** What the package query printed: an array, one object for one package, or nothing for none. */
export function parseInstalledPackages(output: string): InstalledPackage[] {
  const text = output.replace(/^\uFEFF/, '').trim()
  if (!text) return []
  const data: unknown = JSON.parse(text)
  return (Array.isArray(data) ? data : [data]).filter(
    (item): item is InstalledPackage =>
      typeof item === 'object' &&
      item !== null &&
      ['family', 'version', 'architecture', 'folder'].every(
        (key) => typeof (item as Record<string, unknown>)[key] === 'string',
      ),
  )
}

// The name comes in a variable, so nothing of the path is ever read as PowerShell. The calculated
// properties also run where a policy restricts PowerShell's language.
const PACKAGE_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Get-AppxPackage -Name $env:KETTU_PACKAGE_NAME |
  Select-Object @{ n = 'family'; e = { [string]$_.PackageFamilyName } },
    @{ n = 'version'; e = { [string]$_.Version } },
    @{ n = 'architecture'; e = { [string]$_.Architecture } },
    @{ n = 'folder'; e = { [string]$_.InstallLocation } } |
  ConvertTo-Json -Compress
`

const PACKAGE_QUERY_MS = 15_000

/**
 * The versions of a package installed for the user, from Windows itself: the `WindowsApps` folder
 * may not be listed by a user's own programs.
 */
export function installedPackages(name: string, env: Env): Promise<InstalledPackage[]> {
  const queryEnv: Env = { ...env, KETTU_PACKAGE_NAME: name }
  // Another PowerShell's module path would keep Windows PowerShell from loading its own modules.
  deleteEnv(queryEnv, 'PSModulePath', 'win32')
  const encoded = Buffer.from(PACKAGE_SCRIPT, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    execFile(
      resolveWindowsPowerShellPath(env),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { env: queryEnv as NodeJS.ProcessEnv, timeout: PACKAGE_QUERY_MS, windowsHide: true },
      (error, stdout) => {
        if (error) return reject(error)
        try {
          resolve(parseInstalledPackages(stdout))
        } catch (reason) {
          reject(reason as Error)
        }
      },
    )
  })
}

export async function fileState(file: string): Promise<FileState> {
  try {
    await stat(file)
    return 'there'
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unknown'
  }
}

export interface LocateContext {
  platform: Platform
  fileState(file: string): Promise<FileState>
  /** The installed versions of the package of that name; rejects when Windows cannot be asked. */
  packages(name: string): Promise<InstalledPackage[]>
}

/**
 * Where the picked program is now: where it was, or in the version of its app package installed
 * now. Null when it is gone. A file that cannot be looked at still counts as being there.
 */
export async function locateChosen(chosen: string, ctx: LocateContext): Promise<string | null> {
  const state = await ctx.fileState(chosen)
  if (state === 'there') return chosen
  const program = ctx.platform === 'win32' ? packagedProgram(chosen) : null
  const installed = program && (await ctx.packages(program.name).catch(() => null))
  if (program && installed) {
    for (const file of packagedPaths(program, installed)) {
      if ((await ctx.fileState(file)) !== 'gone') return file
    }
    return null
  }
  return state === 'gone' ? null : chosen
}

/** The command a program's file answers to on PATH. */
export function commandOf(file: string, platform: Platform): string {
  if (platform !== 'win32') return path.posix.basename(file)
  return path.win32.basename(file).replace(/\.(?:exe|cmd|bat|com)$/i, '')
}
