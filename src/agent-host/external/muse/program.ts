// The mused program an account at Muse runs on (MIT, https://github.com/yodeput/mused). Kettu
// downloads the one version it was checked with on first use, compares its hash, and shares it
// between the accounts. The signed harness manifest can hold that version back.

import path from 'node:path'
import type { Platform } from '@shared/platform'
import { installArchive, listArchiveInstalls, programPath } from '../../archive-install'
import type { Env } from '../../find-command'
import { ExternalError } from '../types'

// 0.3.0 turns on control of the user's desktop by itself; look at that before moving on.
export const MUSED_VERSION = '0.2.2'
/** The id the harness manifest knows it by. */
export const MUSED_MANIFEST_ID = 'mused'

const RELEASE = `https://github.com/yodeput/mused/releases/download/v${MUSED_VERSION}`

const BUILDS: Readonly<Record<string, { file: string; sha256: string }>> = {
  'darwin-arm64': {
    file: `mused-${MUSED_VERSION}-aarch64-apple-darwin.tar.gz`,
    sha256: 'e10d2e633cffecee644d9a26ffb3f65b13591c68a7d9fa0605228413b3653243',
  },
  'darwin-x64': {
    file: `mused-${MUSED_VERSION}-x86_64-apple-darwin.tar.gz`,
    sha256: '18ee583ae082c5ab613d76ed32213eb8ff57f72f564b23f3e33390f167c78c8b',
  },
  'linux-arm64': {
    file: `mused-${MUSED_VERSION}-aarch64-unknown-linux-musl.tar.gz`,
    sha256: '2879228d7382de3f2673e994bd443e751ac8d1ffec1e4b15a7e3ddb2b91be388',
  },
  'linux-x64': {
    file: `mused-${MUSED_VERSION}-x86_64-unknown-linux-musl.tar.gz`,
    sha256: '0f559c9764283dcb36196456ed5d6dfdaa975f5ab9f51597d533e1e9660e1b5f',
  },
  'win32-x64': {
    file: `mused-${MUSED_VERSION}-x86_64-pc-windows-msvc.zip`,
    sha256: '016295790a44ce27eec44bf512f055885d3a5b2f0c2a7c809d0e3fefc5cbc0e1',
  },
}

/** Whether mused has a program for this computer. */
export function musedRunsOn(platform: Platform, arch: string): boolean {
  return `${platform}-${arch}` in BUILDS
}

export interface MusedProgramOptions {
  /** The folder external accounts keep their programs in. */
  root: string
  platform: Platform
  arch: string
  env: Env
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
  /** Replaces archive installation in tests. */
  install?: typeof installArchive
}

// The installer names its folders by agent, and this program is none.
const FOLDER = 'mused' as never

export async function musedInstalled(options: MusedProgramOptions): Promise<string | null> {
  const installs = await listArchiveInstalls(options.root, FOLDER)
  const found = installs.find((install) => install.version === MUSED_VERSION)
  return found ? programPath(found.dir, found.cmd, options.platform) : null
}

interface SharedDownload {
  readonly abort: AbortController
  promise: Promise<string>
  waiters: number
}

const running = new Map<string, SharedDownload>()

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

async function downloadMused(options: MusedProgramOptions, signal: AbortSignal): Promise<string> {
  const there = await musedInstalled(options)
  if (there) return there
  signal.throwIfAborted()
  const build = BUILDS[`${options.platform}-${options.arch}`]
  if (!build) {
    throw new ExternalError(
      'refused',
      `mused has no program for ${options.platform}-${options.arch}`,
    )
  }
  const install = options.install ?? installArchive
  const installed = await install({
    root: options.root,
    agentId: FOLDER,
    version: MUSED_VERSION,
    url: `${RELEASE}/${build.file}`,
    sha256: build.sha256,
    cmd: options.platform === 'win32' ? 'mused.exe' : 'mused',
    platform: options.platform,
    env: options.env,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    signal,
    timeoutMs: 180_000,
  })
  return programPath(installed.dir, installed.cmd, options.platform)
}

function waitForMused(key: string, shared: SharedDownload, signal?: AbortSignal): Promise<string> {
  shared.waiters++
  if (!signal) return shared.promise
  return new Promise<string>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      shared.waiters--
      if (shared.waiters === 0) {
        // Detach before aborting so a caller arriving right after starts a fresh download.
        if (running.get(key) === shared) running.delete(key)
        shared.abort.abort()
      }
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    shared.promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

/** The program's path, downloaded first when it is not there; callers at once share one download. */
export function ensureMused(options: MusedProgramOptions): Promise<string> {
  if (options.signal?.aborted) return Promise.reject(abortReason(options.signal))
  const key = `${path.resolve(options.root)}\0${options.platform}\0${options.arch}`
  let shared = running.get(key)
  if (!shared) {
    const abort = new AbortController()
    const entry: SharedDownload = { abort, promise: Promise.resolve(''), waiters: 0 }
    entry.promise = downloadMused(options, abort.signal).finally(() => {
      if (running.get(key) === entry) running.delete(key)
    })
    void entry.promise.catch(() => {})
    running.set(key, entry)
    shared = entry
  }
  return waitForMused(key, shared, options.signal)
}

/** The variables that give an account a sign-in and files of its own. */
export function musedEnv(env: Env, folder: string): Env {
  return {
    ...env,
    MUSED_CONFIG_DIR: path.join(folder, 'config'),
    MUSED_DATA_DIR: path.join(folder, 'data'),
    MUSED_DOWNLOAD_DIR: path.join(folder, 'files'),
  }
}

/** The file `mused login` keeps the sign-in of an account in. */
export function musedSignIn(folder: string): string {
  return path.join(folder, 'config', 'accounts', 'default', 'auth.json')
}
