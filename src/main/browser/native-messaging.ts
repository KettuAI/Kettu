// Cross-platform Native Messaging host binary sync and manifest registration for sh.kettu.browser.
// Uses only async fs/child_process APIs so the Electron main process is never blocked.

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  NATIVE_MESSAGING_HOST_NAME,
  OFFICIAL_BROWSER_EXTENSION_IDS,
  browserHostFile,
} from '@shared/browser-host'
import type { Platform } from '@shared/platform'

const execFileAsync = promisify(execFile)
const EXTENSION_ID_RE = /^[a-p]{32}$/
const WIN_LOCK_ERROR_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])
const WIN_RENAME_RETRIES = 3
const WIN_RENAME_BASE_DELAY_MS = 25
/** When a start writes again what an earlier one wrote, in case something has taken it away. */
export const REGISTER_AGAIN_MS = 60_000
const syncLocks = new Map<string, Promise<void>>()

export interface NativeHostFsDeps {
  chmod?: (path: string, mode: number) => Promise<void>
  copyFile?: (src: string, dest: string) => Promise<void>
  mkdir?: (
    path: string,
    options?: { recursive?: boolean; mode?: number },
  ) => Promise<string | undefined>
  readdir?: (path: string) => Promise<string[]>
  readFile?: (path: string) => Promise<Buffer>
  rename?: (oldPath: string, newPath: string) => Promise<void>
  rm?: (path: string, options?: { force?: boolean }) => Promise<void>
  stat?: (path: string) => Promise<{ isFile(): boolean }>
  sleep?: (ms: number) => Promise<void>
}

export interface NativeHostRegistrationDeps extends NativeHostFsDeps {
  execFile?: (file: string, args: readonly string[]) => Promise<unknown>
}

interface ResolvedNativeHostFsDeps {
  chmod: NonNullable<NativeHostFsDeps['chmod']>
  copyFile: NonNullable<NativeHostFsDeps['copyFile']>
  mkdir: NonNullable<NativeHostFsDeps['mkdir']>
  readdir: NonNullable<NativeHostFsDeps['readdir']>
  readFile: NonNullable<NativeHostFsDeps['readFile']>
  rename: NonNullable<NativeHostFsDeps['rename']>
  rm: NonNullable<NativeHostFsDeps['rm']>
  stat: NonNullable<NativeHostFsDeps['stat']>
  sleep: NonNullable<NativeHostFsDeps['sleep']>
}

function resolveNativeHostFsDeps(deps: NativeHostFsDeps = {}): ResolvedNativeHostFsDeps {
  return {
    chmod: deps.chmod ?? chmod,
    copyFile: deps.copyFile ?? copyFile,
    mkdir: deps.mkdir ?? mkdir,
    readdir: deps.readdir ?? ((dir) => readdir(dir)),
    readFile: deps.readFile ?? ((filePath) => readFile(filePath)),
    rename: deps.rename ?? rename,
    rm: deps.rm ?? rm,
    stat: deps.stat ?? stat,
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  }
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? ''
}

function isWinLockError(error: unknown): boolean {
  return WIN_LOCK_ERROR_CODES.has(errorCode(error))
}

async function withDestPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = syncLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  syncLocks.set(key, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (syncLocks.get(key) === tail) {
      syncLocks.delete(key)
    }
  }
}

function isStaleNativeHostArtifact(
  entryName: string,
  binaryFileName: string,
  platform: Platform,
): boolean {
  const name = platform === 'win32' ? entryName.toLowerCase() : entryName
  const bin = platform === 'win32' ? binaryFileName.toLowerCase() : binaryFileName
  return name === `${bin}.old` || name.startsWith(`${bin}.old-`) || name.startsWith(`${bin}.tmp-`)
}

async function cleanupStaleNativeHostArtifacts(
  destDir: string,
  binaryFileName: string,
  platform: Platform,
  fsDeps: ResolvedNativeHostFsDeps,
): Promise<void> {
  const entries = await fsDeps.readdir(destDir).catch(() => [] as string[])
  await Promise.all(
    entries.map(async (entry) => {
      if (!isStaleNativeHostArtifact(entry, binaryFileName, platform)) return
      await fsDeps.rm(join(destDir, entry), { force: true }).catch(() => {})
    }),
  )
}

async function fileExists(path: string, fsDeps: ResolvedNativeHostFsDeps): Promise<boolean> {
  try {
    return (await fsDeps.stat(path)).isFile()
  } catch {
    return false
  }
}

async function renameWithWinRetry(
  from: string,
  to: string,
  fsDeps: ResolvedNativeHostFsDeps,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fsDeps.rename(from, to)
      return
    } catch (error) {
      if (!isWinLockError(error) || attempt >= WIN_RENAME_RETRIES) throw error
      await fsDeps.sleep(WIN_RENAME_BASE_DELAY_MS * attempt)
    }
  }
}

async function replaceBinaryOnWindows(
  tmp: string,
  destPath: string,
  nonce: string,
  destExisted: boolean,
  fsDeps: ResolvedNativeHostFsDeps,
): Promise<boolean> {
  if (!destExisted) {
    await renameWithWinRetry(tmp, destPath, fsDeps)
    return true
  }

  try {
    await fsDeps.rename(tmp, destPath)
    return true
  } catch (directError) {
    if (!isWinLockError(directError)) throw directError
  }

  // NTFS refuses to overwrite a mapped running .exe, but permits renaming it to an unused name.
  const backup = `${destPath}.old-${nonce}`
  try {
    await renameWithWinRetry(destPath, backup, fsDeps)
  } catch (moveAsideError) {
    if (errorCode(moveAsideError) === 'ENOENT') {
      await renameWithWinRetry(tmp, destPath, fsDeps)
      return true
    }
    if (isWinLockError(moveAsideError) && (await fileExists(destPath, fsDeps))) {
      // Keep the intact installed binary when an exclusive lock blocks even rename-aside.
      return false
    }
    throw moveAsideError
  }

  try {
    await renameWithWinRetry(tmp, destPath, fsDeps)
  } catch (installError) {
    try {
      await renameWithWinRetry(backup, destPath, fsDeps)
    } catch {
      throw installError
    }
    if (isWinLockError(installError)) {
      return false
    }
    throw installError
  }

  // Best-effort cleanup: if a browser still runs the old image, a later sync removes this backup.
  await fsDeps.rm(backup, { force: true }).catch(() => {})
  return true
}

export interface NativeHostEnv {
  platform: Platform
  home: string
  localAppData: string | null
  xdgDataHome: string | null
  xdgConfigHome: string | null
}

export function currentNativeHostEnv(): NativeHostEnv {
  return {
    platform: process.platform as Platform,
    home: homedir(),
    localAppData: process.env.LOCALAPPDATA ?? process.env.APPDATA ?? null,
    xdgDataHome: process.env.XDG_DATA_HOME ?? null,
    xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
  }
}

/** Stable user-local directory where Kettu copies kettu-browser-host so updates never break manifests. */
export function stableNativeHostDir(env: NativeHostEnv): string {
  if (env.platform === 'darwin') {
    return join(env.home, 'Library', 'Application Support', 'Kettu', 'native-host')
  }
  if (env.platform === 'win32') {
    const base = env.localAppData ?? join(env.home, 'AppData', 'Local')
    return join(base, 'Kettu', 'native-host')
  }
  const data =
    env.xdgDataHome && env.xdgDataHome.startsWith('/')
      ? env.xdgDataHome
      : join(env.home, '.local', 'share')
  return join(data, 'kettu', 'native-host')
}

export function stableNativeHostBinaryPath(env: NativeHostEnv): string {
  return join(stableNativeHostDir(env), browserHostFile(env.platform))
}

export function connectDescriptorPath(env: NativeHostEnv): string {
  return join(stableNativeHostDir(env), 'browser-host.txt')
}

export function defaultUnixSocketPath(env: NativeHostEnv): string {
  return join(env.home, '.kettu', 'browser.sock')
}

export interface BrowserManifestTarget {
  browserId: string
  browserName: string
  /** Browser profile parent directory used to detect whether the browser is installed/used. */
  probeDir: string
  /** Target manifest JSON path on macOS/Linux, or stable manifest file on Windows. */
  manifestPath: string
  /** Windows HKCU registry key when platform === 'win32'. */
  registryKey?: string
}

export function nativeMessagingTargets(env: NativeHostEnv): BrowserManifestTarget[] {
  const fileName = `${NATIVE_MESSAGING_HOST_NAME}.json`
  if (env.platform === 'darwin') {
    const appSupport = join(env.home, 'Library', 'Application Support')
    const specs: Array<[string, string, string]> = [
      ['chrome', 'Google Chrome', join(appSupport, 'Google', 'Chrome')],
      ['chrome-beta', 'Google Chrome Beta', join(appSupport, 'Google', 'Chrome Beta')],
      ['chrome-canary', 'Google Chrome Canary', join(appSupport, 'Google', 'Chrome Canary')],
      ['edge', 'Microsoft Edge', join(appSupport, 'Microsoft Edge')],
      ['brave', 'Brave', join(appSupport, 'BraveSoftware', 'Brave-Browser')],
      ['arc', 'Arc', join(appSupport, 'Arc', 'User Data')],
      ['dia', 'Dia', join(appSupport, 'Dia', 'User Data')],
      ['vivaldi', 'Vivaldi', join(appSupport, 'Vivaldi')],
      ['chromium', 'Chromium', join(appSupport, 'Chromium')],
    ]
    return specs.map(([browserId, browserName, base]) => ({
      browserId,
      browserName,
      probeDir: base,
      manifestPath: join(base, 'NativeMessagingHosts', fileName),
    }))
  }

  if (env.platform === 'linux') {
    const cfg =
      env.xdgConfigHome && env.xdgConfigHome.startsWith('/')
        ? env.xdgConfigHome
        : join(env.home, '.config')
    const specs: Array<[string, string, string]> = [
      ['chrome', 'Google Chrome', join(cfg, 'google-chrome')],
      ['chrome-beta', 'Google Chrome Beta', join(cfg, 'google-chrome-beta')],
      ['edge', 'Microsoft Edge', join(cfg, 'microsoft-edge')],
      ['brave', 'Brave', join(cfg, 'BraveSoftware', 'Brave-Browser')],
      ['vivaldi', 'Vivaldi', join(cfg, 'vivaldi')],
      ['chromium', 'Chromium', join(cfg, 'chromium')],
    ]
    return specs.map(([browserId, browserName, base]) => ({
      browserId,
      browserName,
      probeDir: base,
      manifestPath: join(base, 'NativeMessagingHosts', fileName),
    }))
  }

  // Windows: a single manifest file in the stable host dir referenced by per-browser HKCU keys.
  const local = env.localAppData ?? join(env.home, 'AppData', 'Local')
  const manifestPath = join(stableNativeHostDir(env), fileName)
  return [
    {
      browserId: 'chrome',
      browserName: 'Google Chrome',
      probeDir: join(local, 'Google', 'Chrome', 'User Data'),
      manifestPath,
      registryKey: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
    },
    {
      browserId: 'edge',
      browserName: 'Microsoft Edge',
      probeDir: join(local, 'Microsoft', 'Edge', 'User Data'),
      manifestPath,
      registryKey: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
    },
    {
      browserId: 'brave',
      browserName: 'Brave',
      probeDir: join(local, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      manifestPath,
      registryKey: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
    },
    {
      browserId: 'vivaldi',
      browserName: 'Vivaldi',
      probeDir: join(local, 'Vivaldi', 'User Data'),
      manifestPath,
      registryKey: `HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
    },
  ]
}

export function sanitizeExtensionIds(ids?: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of [...OFFICIAL_BROWSER_EXTENSION_IDS, ...(ids ?? [])]) {
    const clean = raw.trim().toLowerCase()
    if (EXTENSION_ID_RE.test(clean) && !seen.has(clean)) {
      seen.add(clean)
      result.push(clean)
    }
  }
  return result
}

export function buildNativeMessagingManifest(
  hostBinaryPath: string,
  extensionIds?: readonly string[],
): string {
  const ids = sanitizeExtensionIds(extensionIds)
  const manifest = {
    name: NATIVE_MESSAGING_HOST_NAME,
    description: 'Kettu desktop browser connector',
    path: hostBinaryPath,
    type: 'stdio',
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

async function fileSha256(path: string, fsDeps: ResolvedNativeHostFsDeps): Promise<string | null> {
  try {
    const data = await fsDeps.readFile(path)
    return createHash('sha256').update(data).digest('hex')
  } catch {
    return null
  }
}

async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Copies the packaged `kettu-browser-host` binary into the stable user directory when missing or
 * changed (verified by SHA-256). Returns the installed binary path, or `null` if source is absent.
 */
export async function syncNativeHostBinary(
  sourceBinaryPath: string,
  env: NativeHostEnv = currentNativeHostEnv(),
  deps?: NativeHostFsDeps,
): Promise<string | null> {
  const fsDeps = resolveNativeHostFsDeps(deps)
  const srcHash = await fileSha256(sourceBinaryPath, fsDeps)
  if (!srcHash) return null

  const destDir = stableNativeHostDir(env)
  const destPath = stableNativeHostBinaryPath(env)
  const lockKey = env.platform === 'win32' ? destPath.toLowerCase() : destPath

  return withDestPathLock(lockKey, async () => {
    await fsDeps.mkdir(destDir, { recursive: true, mode: 0o700 })
    await cleanupStaleNativeHostArtifacts(
      destDir,
      browserHostFile(env.platform),
      env.platform,
      fsDeps,
    )

    const dstHash = await fileSha256(destPath, fsDeps)
    if (dstHash !== srcHash) {
      const destExisted = dstHash !== null || (await fileExists(destPath, fsDeps))
      const nonce = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
      const tmp = `${destPath}.tmp-${nonce}`
      let tmpMoved = false
      try {
        await fsDeps.copyFile(sourceBinaryPath, tmp)
        if (env.platform !== 'win32') {
          await fsDeps.chmod(tmp, 0o755)
          await fsDeps.rename(tmp, destPath)
          tmpMoved = true
        } else {
          tmpMoved = await replaceBinaryOnWindows(tmp, destPath, nonce, destExisted, fsDeps)
        }
      } finally {
        if (!tmpMoved) {
          await fsDeps.rm(tmp, { force: true }).catch(() => {})
        }
      }
    } else if (env.platform !== 'win32') {
      await fsDeps.chmod(destPath, 0o755).catch(() => {})
    }
    return destPath
  })
}

/** The registry keys that hold `manifestPath`, as the last registration left them. */
async function registeredKeys(file: string, manifestPath: string): Promise<string[]> {
  try {
    const kept = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown> | null
    if (kept?.manifestPath !== manifestPath || !Array.isArray(kept.keys)) return []
    return kept.keys.filter((key): key is string => typeof key === 'string')
  } catch {
    return []
  }
}

export interface NativeHostRegistrationResult {
  hostPath: string | null
  registeredBrowsers: string[]
  error: string | null
}

/**
 * Syncs `kettu-browser-host` and registers the `sh.kettu.browser` Native Messaging host manifest
 * for installed Chromium browsers (always registering Google Chrome as baseline on macOS/Linux).
 */
export async function registerNativeMessagingHosts(options: {
  sourceBinaryPath: string
  extraExtensionIds?: readonly string[]
  env?: NativeHostEnv
  /** When true, register every browser target whose profile folder exists (plus Chrome). */
  registerAllIfMissing?: boolean
  /**
   * On Windows each key takes a process to write, which a start is better off without: with this,
   * the keys an earlier registration wrote stay as they are, and it is called a while later to
   * register once more.
   */
  again?: (() => void) | undefined
  deps?: NativeHostRegistrationDeps
}): Promise<NativeHostRegistrationResult> {
  const env = options.env ?? currentNativeHostEnv()
  const execFileFn = options.deps?.execFile ?? execFileAsync
  let hostPath: string | null
  try {
    hostPath = await syncNativeHostBinary(options.sourceBinaryPath, env, options.deps)
  } catch (error) {
    return {
      hostPath: null,
      registeredBrowsers: [],
      error: `Failed to sync native host helper binary: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!hostPath) {
    return {
      hostPath: null,
      registeredBrowsers: [],
      error: `Native host helper binary not found at ${options.sourceBinaryPath}`,
    }
  }

  const content = buildNativeMessagingManifest(hostPath, options.extraExtensionIds)
  const targets = nativeMessagingTargets(env)
  const registeredBrowsers: string[] = []

  if (env.platform === 'win32') {
    const manifestPath = targets[0]?.manifestPath
    if (manifestPath) {
      const keysFile = join(dirname(manifestPath), 'registry-keys.json')
      let known: string[] = []
      try {
        await mkdir(dirname(manifestPath), { recursive: true })
        const existing = await readFile(manifestPath, 'utf8').catch(() => null)
        if (existing !== content) {
          await writeFile(manifestPath, content, 'utf8')
        }
        if (existing !== null) known = await registeredKeys(keysFile, manifestPath)
      } catch (error) {
        return {
          hostPath,
          registeredBrowsers: [],
          error: `Failed to write native host manifest: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      const left = options.again ? known : []
      const keys: string[] = []
      for (const target of targets) {
        if (!target.registryKey) continue
        const installed =
          target.browserId === 'chrome' ||
          target.browserId === 'edge' ||
          (await dirExists(target.probeDir))
        if (!installed) continue
        try {
          if (!left.includes(target.registryKey)) {
            await execFileFn('reg', [
              'add',
              target.registryKey,
              '/ve',
              '/t',
              'REG_SZ',
              '/d',
              manifestPath,
              '/f',
            ])
          }
          keys.push(target.registryKey)
          registeredBrowsers.push(target.browserName)
        } catch {
          // Skip unavailable registry roots cleanly.
        }
      }
      if (keys.join() !== known.join()) {
        await writeFile(keysFile, JSON.stringify({ manifestPath, keys }), 'utf8').catch(() => {})
      }
      if (options.again && left.length > 0) setTimeout(options.again, REGISTER_AGAIN_MS).unref()
    }
    return { hostPath, registeredBrowsers, error: null }
  }

  for (const target of targets) {
    const present = await dirExists(target.probeDir)
    if (!present && !(options.registerAllIfMissing && target.browserId === 'chrome')) continue
    try {
      await mkdir(dirname(target.manifestPath), { recursive: true })
      const existing = await readFile(target.manifestPath, 'utf8').catch(() => null)
      if (existing !== content) {
        await writeFile(target.manifestPath, content, { encoding: 'utf8', mode: 0o644 })
      }
      registeredBrowsers.push(target.browserName)
    } catch {
      // Non-fatal: continue registering remaining browsers.
    }
  }

  return { hostPath, registeredBrowsers, error: null }
}
