// Loads `node-pty` and surfaces the underlying native `dlopen` error when `node-pty`'s loader
// swallows it behind a trailing `MODULE_NOT_FOUND` from its fallback probe directories.

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { PtyProcess, PtySpawn } from './terminals'
import { disableWindowsConsoleListKill } from './windows-kill'

export interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
  ): PtyProcess
}

export interface LoadNodePtyDeps {
  importPty?: () => Promise<NodePtyModule>
  resolveNodePtyDir?: () => string | null
  exists?: (file: string) => boolean
  loadBinary?: (file: string) => unknown
  arch?: string
}

const moduleRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)

function unpackedAsar(file: string): string {
  return file.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
}

function defaultResolveNodePtyDir(): string | null {
  try {
    return unpackedAsar(path.dirname(moduleRequire.resolve('node-pty/package.json')))
  } catch {
    return null
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Candidate native `.node` addon paths in the same order `node-pty`'s `loadNativeModule` probes. */
export function nativePtyCandidates(
  nodePtyDir: string,
  platform: Platform,
  arch: string,
): string[] {
  const names = platform === 'win32' ? ['conpty', 'pty'] : ['pty']
  const dirs = ['build/Release', 'build/Debug', `prebuilds/${platform}-${arch}`]
  const candidates: string[] = []
  for (const name of names) {
    for (const dir of dirs) {
      candidates.push(path.join(nodePtyDir, dir, `${name}.node`))
    }
  }
  return candidates
}

/**
 * Probes any existing native `.node` addon inside `node-pty` so a real `dlopen` failure (such as
 * a missing `GLIBC_2.xx` symbol version) is surfaced instead of `node-pty`'s trailing
 * `Cannot find module './prebuilds/...'` error.
 */
export function diagnoseNativePtyError(
  originalError: unknown,
  platform: Platform,
  deps: Pick<LoadNodePtyDeps, 'resolveNodePtyDir' | 'exists' | 'loadBinary' | 'arch'> = {},
): Error {
  const original =
    originalError instanceof Error ? originalError : new Error(errorText(originalError))
  if (errorCode(originalError) === 'ERR_DLOPEN_FAILED') return original

  const dir = (deps.resolveNodePtyDir ?? defaultResolveNodePtyDir)()
  if (!dir) return original

  const exists = deps.exists ?? existsSync
  const loadBinary = deps.loadBinary ?? ((file: string) => moduleRequire(file))
  const arch = deps.arch ?? process.arch

  for (const candidate of nativePtyCandidates(dir, platform, arch)) {
    if (!exists(candidate)) continue
    try {
      loadBinary(candidate)
    } catch (nativeError) {
      if (errorCode(nativeError) === 'MODULE_NOT_FOUND') continue
      const message = errorText(nativeError)
      return new Error(
        message.includes(candidate)
          ? message
          : `Failed to load native module ${candidate}: ${message}`,
        { cause: nativeError },
      )
    }
  }

  return original
}

export async function loadNodePty(
  platform: Platform,
  deps: LoadNodePtyDeps = {},
): Promise<PtySpawn> {
  const importPty = deps.importPty ?? (() => import('node-pty') as Promise<NodePtyModule>)
  let pty: NodePtyModule
  try {
    pty = await importPty()
  } catch (error) {
    throw diagnoseNativePtyError(error, platform, deps)
  }
  return (file, args, options) => {
    const spawned = pty.spawn(file, args, options)
    return platform === 'win32' ? disableWindowsConsoleListKill(spawned) : spawned
  }
}
