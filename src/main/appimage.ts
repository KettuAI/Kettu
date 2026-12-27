// Keeps an AppImage's updates from piling up: each release runs from a FUSE mount of its own, which
// stays for as long as any process holds a file in it or the pipe its runtime watches. Free of
// Electron, so that it can be tested against a made-up /proc.

import { execFile, spawn } from 'node:child_process'
import { readdir, readFile, readlink, rmdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Logger } from './log'

// The runtime names a mount after the first six characters of the AppImage's name and six random ones.
const MOUNT_NAME = /^\.mount_Kettu-[A-Za-z0-9]{6}$/
const MOUNT_ENTRY = /\/\.mount_Kettu-[A-Za-z0-9]{6}(?:\/|$)/
const MOUNT_SOURCE = /^Kettu-.*\.AppImage$/
const CRASH_HANDLER = 'chrome_crashpad_handler'
// What the runtime and AppRun set for the release that runs, which the next one sets for itself.
const RUNTIME_VARIABLES = ['APPDIR', 'OWD', 'ARGV0']
const PATH_LISTS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']
// An AppImage that is starting has its mount before any process uses it, so a mount counts as left
// behind only when two looks this far apart find it unused.
const SECOND_LOOK_MS = 10_000
const HANDLER_EXIT_TRIES = 15
const HANDLER_EXIT_POLL_MS = 200
const UNMOUNT_TIMEOUT_MS = 5_000

/**
 * Starts the new AppImage once the old one is gone. Its arguments are the AppImage, the old mount,
 * the old main process and its crash handlers, each process as `pid:start time` so that a reused
 * PID is never taken for it. It runs in bash, which AppRun needs too, and always ends by starting
 * the AppImage, whatever could not be cleared.
 */
export const RELAUNCH_SCRIPT = `
for fd in /proc/self/fd/*; do
  fd=\${fd##*/}
  case $fd in
    [0-2] | *[!0-9]*) ;;
    *) exec {fd}>&- ;;
  esac
done
target=$1 mount=$2 main=$3
shift 3
running() {
  local line fields
  { read -r line < "/proc/\${1%%:*}/stat"; } 2>/dev/null || return 1
  read -ra fields <<< "\${line##*) }"
  [[ \${fields[19]} == "\${1##*:}" && \${fields[0]} != [ZX] ]]
}
mounted() {
  local point
  while read -r _ _ _ _ point _; do
    [[ $point == "$mount" ]] && return 0
  done < /proc/self/mountinfo
  return 1
}
cleared() {
  local helper
  for helper in "$@"; do
    running "$helper" && return 1
  done
  ! mounted
}
for ((i = 0; i < 300; i++)); do
  running "$main" || break
  sleep 0.2
done
if ! running "$main"; then
  for ((i = 0; i < 15; i++)); do
    cleared "$@" && break
    sleep 0.2
  done
  if ! cleared "$@"; then
    for helper in "$@"; do
      running "$helper" && kill "\${helper%%:*}"
    done
    for ((i = 0; i < 10; i++)); do
      cleared "$@" && break
      sleep 0.2
    done
    if mounted; then
      fusermount3 -u "$mount" || fusermount -u "$mount"
    fi
  fi
fi 2>/dev/null
exec "$target"
`

interface Mount {
  id: string
  dir: string
}

interface ProcessUse {
  pid: number
  /** Whether it runs as the user asked about; another user's links cannot be read. */
  own: boolean
  exe: string | null
  /** Its working and root folders and open files. */
  links: string[]
  commandLine: string
  /** Start time from `/proc/<pid>/stat` (field 22), used to detect PID reuse. */
  startTime: string | null
}

export interface HandlerProcess {
  pid: number
  startTime: string | null
}

function within(dir: string, path: string): boolean {
  return path === dir || path.startsWith(`${dir}/`)
}

function parseStatIdentity(line: string): { state: string; startTime: string } | null {
  const close = line.lastIndexOf(') ')
  if (close < 0) return null
  const fields = line.slice(close + 2).split(' ')
  const state = fields[0] ?? ''
  const startTime = fields[19] ?? ''
  if (!state || !/^\d+$/.test(startTime)) return null
  return { state, startTime }
}

/** When a process started, from its /proc `stat`; the name in it may hold spaces and brackets. */
export function parseStartTime(line: string): string | null {
  return parseStatIdentity(line)?.startTime ?? null
}

/** The Kettu AppImage mounts of a user in a mountinfo table, under the given folders only. */
export function kettuMounts(mountinfo: string, uid: number, parents: readonly string[]): Mount[] {
  const mounts: Mount[] = []
  for (const line of mountinfo.split('\n')) {
    const [mount, filesystem] = line.split(' - ')
    if (!mount || !filesystem) continue
    const [id, , , , dir] = mount.split(' ')
    const [type, source, options] = filesystem.split(' ')
    if (!id || !dir || !type || !source || !options) continue
    if (!MOUNT_NAME.test(basename(dir)) || !parents.includes(dirname(dir))) continue
    if (type !== 'fuse' && !type.startsWith('fuse.')) continue
    if (!MOUNT_SOURCE.test(basename(source))) continue
    if (!options.split(',').includes(`user_id=${uid}`)) continue
    mounts.push({ id, dir })
  }
  return mounts
}

/** The environment for the next release, without what points into this one's mount. */
export function relaunchEnv(env: NodeJS.ProcessEnv, appDir: string): NodeJS.ProcessEnv {
  const next = { ...env }
  for (const name of RUNTIME_VARIABLES) delete next[name]
  for (const name of PATH_LISTS) {
    const value = next[name]
    if (value === undefined) continue
    const kept = value
      .split(':')
      .filter((entry) => entry && !within(appDir, entry) && !MOUNT_ENTRY.test(entry))
    if (kept.length > 0) next[name] = kept.join(':')
    else delete next[name]
  }
  return next
}

async function processes(proc: string, uid: number): Promise<ProcessUse[]> {
  const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name))
  const found: ProcessUse[] = []
  // One after another: a computer runs hundreds, and nothing waits for this.
  for (const pid of pids) {
    const dir = join(proc, pid)
    const link = (name: string): Promise<string | null> =>
      readlink(join(dir, name)).catch(() => null)
    const owner = await stat(dir).catch(() => null)
    if (!owner) continue
    const fds = await readdir(join(dir, 'fd')).catch(() => [])
    const links = await Promise.all([
      link('cwd'),
      link('root'),
      ...fds.map((fd) => link(join('fd', fd))),
    ])
    const [exe, commandLine, statLine] = await Promise.all([
      link('exe'),
      readFile(join(dir, 'cmdline'), 'utf8').catch(() => ''),
      readFile(join(dir, 'stat'), 'utf8').catch(() => ''),
    ])
    found.push({
      pid: Number(pid),
      own: owner.uid === uid,
      exe,
      links: links.filter((path) => path !== null),
      commandLine,
      startTime: parseStartTime(statLine),
    })
  }
  return found
}

/**
 * The crash handlers a mount's app left running, or null while anything else uses the mount. A
 * command line that names the mount counts as a use, as a process may hide its links.
 */
function leftHandlers(mount: string, running: readonly ProcessUse[]): HandlerProcess[] | null {
  const handlers: HandlerProcess[] = []
  for (const { pid, own, exe, links, commandLine, startTime } of running) {
    if (own && exe === join(mount, CRASH_HANDLER)) {
      handlers.push({ pid, startTime })
    } else if (
      (exe !== null && within(mount, exe)) ||
      links.some((path) => within(mount, path)) ||
      commandLine.includes(mount)
    ) {
      return null
    }
  }
  return handlers
}

/**
 * Re-reads `/proc/<pid>` right before signaling to confirm the process still belongs to `uid`,
 * is alive (not zombie/dead), has the exact start time recorded during the scan, and still points
 * its `exe` to `mount`'s crash handler, so a reused PID is never killed.
 */
export async function verifyCrashHandler(
  proc: string,
  uid: number,
  mount: string,
  handler: HandlerProcess,
): Promise<boolean> {
  if (!handler.startTime) return false
  const dir = join(proc, String(handler.pid))
  const [owner, statLine, exe] = await Promise.all([
    stat(dir).catch(() => null),
    readFile(join(dir, 'stat'), 'utf8').catch(() => ''),
    readlink(join(dir, 'exe')).catch(() => null),
  ])
  if (!owner || owner.uid !== uid) return false
  const identity = parseStatIdentity(statLine)
  if (!identity || identity.startTime !== handler.startTime) return false
  if (identity.state === 'Z' || identity.state === 'X') return false
  return exe === join(mount, CRASH_HANDLER)
}

/** The AppImage mount this process runs from, or null when it does not run from one. */
function ownAppDir(env: NodeJS.ProcessEnv, execPath: string): string | null {
  const appDir = env['APPDIR']
  return env['APPIMAGE'] && appDir?.startsWith('/') && within(appDir, execPath) ? appDir : null
}

export interface RelaunchOptions {
  env?: NodeJS.ProcessEnv
  execPath?: string
  pid?: number
  uid?: number
  proc?: string
}

/**
 * The script's arguments after the AppImage itself: this app's mount, main process and crash
 * handlers. Null when the app does not run from an AppImage.
 */
export async function relaunchArguments(options: RelaunchOptions = {}): Promise<string[] | null> {
  const { env = process.env, execPath = process.execPath, pid = process.pid } = options
  const { uid = process.getuid?.() ?? -1, proc = '/proc' } = options
  const appDir = ownAppDir(env, execPath)
  if (!appDir) return null
  const identify = async (id: number): Promise<string | null> => {
    const line = await readFile(join(proc, String(id), 'stat'), 'utf8').catch(() => '')
    const started = parseStartTime(line)
    return started && `${id}:${started}`
  }
  const main = await identify(pid)
  if (!main) return null
  const handlers = (await processes(proc, uid)).filter(
    ({ own, exe }) => own && exe === join(appDir, CRASH_HANDLER),
  )
  const helpers = await Promise.all(handlers.map((handler) => identify(handler.pid)))
  return [appDir, main, ...helpers.filter((helper) => helper !== null)]
}

/** Starts the script that waits for this app to go; false when it could not be started. */
export function startRelaunch(
  appImage: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): boolean {
  const appDir = args[0]!
  try {
    const child = spawn('bash', ['-c', RELAUNCH_SCRIPT, 'kettu-relaunch', appImage, ...args], {
      env: relaunchEnv(env, appDir),
      cwd: within(appDir, process.cwd()) ? homedir() : undefined,
      detached: true,
      stdio: 'ignore',
    })
    // A missing bash also comes as an event, which would end the app without a listener.
    child.on('error', () => {})
    child.unref()
    return child.pid !== undefined
  } catch {
    return false
  }
}

/** Unmounts as the user and never by force, so the system refuses a mount still in use. */
async function unmount(dir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  for (const command of ['fusermount3', 'fusermount']) {
    const error = await new Promise<Error | null>((resolve) => {
      execFile(command, ['-u', dir], { env, timeout: UNMOUNT_TIMEOUT_MS }, resolve)
    })
    if (!error) return true
  }
  return false
}

export interface MountCleanupOptions extends RelaunchOptions {
  log: Pick<Logger, 'info' | 'warn'>
  unmount?: (dir: string) => Promise<boolean>
  kill?: (pid: number) => void
  wait?: (ms: number) => Promise<void>
}

/**
 * Unmounts what earlier releases left mounted, ending the crash handlers that kept it. Only the
 * user's own Kettu mounts that no other process uses are touched; anything unclear stays.
 */
export async function cleanStaleMounts(options: MountCleanupOptions): Promise<void> {
  const { env = process.env, execPath = process.execPath, proc = '/proc', log } = options
  const { uid = process.getuid?.() ?? 0, kill = (pid) => process.kill(pid, 'SIGTERM') } = options
  const { wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()) } = options
  const appDir = ownAppDir(env, execPath)
  if (!appDir || uid === 0) return
  const unmountDir = options.unmount ?? ((dir) => unmount(dir, relaunchEnv(env, appDir)))
  const others = async (): Promise<Mount[]> =>
    kettuMounts(await readFile(join(proc, 'self', 'mountinfo'), 'utf8'), uid, [
      '/tmp',
      dirname(appDir),
    ]).filter(({ dir }) => dir !== appDir)
  const unused = async (mounts: Mount[]): Promise<Mount[]> => {
    if (mounts.length === 0) return []
    const running = await processes(proc, uid)
    return mounts.filter(({ dir }) => leftHandlers(dir, running) !== null)
  }

  // A mount's runtime may hold files of the mount before it, so each round can free another one.
  while (await cleanOnce()) await wait(SECOND_LOOK_MS)

  async function cleanOnce(): Promise<boolean> {
    const first = await unused(await others())
    if (first.length === 0) return false
    await wait(SECOND_LOOK_MS)
    const still = (await others()).filter(({ id, dir }) =>
      first.some((mount) => mount.id === id && mount.dir === dir),
    )
    let cleaned = false
    for (const { dir } of still) {
      if (!(await endHandlers(dir))) continue
      if (await unmountDir(dir)) {
        cleaned = true
        // The runtime may have removed the empty folder already.
        await rmdir(dir).catch(() => {})
        log.info(`Unmounted ${dir}, left by an earlier version`)
      } else if ((await others()).some((mount) => mount.dir === dir)) {
        log.warn(`Could not unmount ${dir}, left by an earlier version`)
      }
    }
    return cleaned
  }

  /** Ends a mount's crash handlers; false when something else uses it or one does not end. */
  async function endHandlers(dir: string): Promise<boolean> {
    // Looked up again for each mount, right before anything is ended.
    let handlers = leftHandlers(dir, await processes(proc, uid))
    for (const handler of handlers ?? []) {
      if (!(await verifyCrashHandler(proc, uid, dir, handler))) continue
      try {
        kill(handler.pid)
      } catch {
        // It ended by itself.
      }
    }
    for (let i = 0; handlers && handlers.length > 0 && i < HANDLER_EXIT_TRIES; i++) {
      await wait(HANDLER_EXIT_POLL_MS)
      handlers = leftHandlers(dir, await processes(proc, uid))
    }
    return handlers?.length === 0
  }
}
