// `paths.places`: where a folder picker on another device starts from besides the folder it shows,
// the home folder and the host's mounted data disks. The disks come from the system's own mount
// table, so listing them never waits on one: a stat of a network disk that is gone holds a thread
// for minutes. System partitions and virtual file systems are left out.

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { PathPlaces, PathVolume } from '@shared/remote/host-admin'
import { DRIVE_WAIT_MS, isFolder as isFolderOnDisk, listDrives, within } from './path-completion'

/** The most disks one answer lists. */
export const MAX_VOLUMES = 64

const DISK_TYPES: ReadonlySet<string> = new Set([
  'apfs',
  'bcachefs',
  'btrfs',
  'exfat',
  'ext2',
  'ext3',
  'ext4',
  'f2fs',
  'fuseblk',
  'gfs2',
  'hfs',
  'hfsplus',
  'iso9660',
  'jfs',
  'msdos',
  'nilfs2',
  'ntfs',
  'ntfs3',
  'ocfs2',
  'reiserfs',
  'udf',
  'ufs',
  'vfat',
  'xfs',
  'zfs',
])

/** File systems of another computer or of the virtual machine's owner. */
const SHARED_TYPES: ReadonlySet<string> = new Set([
  '9p',
  'afs',
  'beegfs',
  'ceph',
  'cifs',
  'glusterfs',
  'lustre',
  'nfs',
  'nfs4',
  'smb3',
  'smbfs',
  'vboxsf',
  'virtiofs',
])

/** FUSE file systems that hold no files of the user's own; the others are disks, as `fuse.sshfs`. */
const VIRTUAL_FUSE: ReadonlySet<string> = new Set([
  'fuse.gvfsd-fuse',
  'fuse.lxcfs',
  'fuse.portal',
  'fuse.snapfuse',
])

/** Mount points of the system, with all that is mounted under them. */
const SYSTEM_TREES = [
  '/bin',
  '/boot',
  '/dev',
  '/efi',
  '/etc',
  '/lib',
  '/lib64',
  '/nix',
  '/proc',
  '/run',
  '/sbin',
  '/snap',
  '/sys',
  '/tmp',
  '/usr',
  '/var/cache',
  '/var/lib',
  '/var/log',
  '/var/snap',
  '/var/tmp',
]

/** Partitions an installer splits the system into; a disk mounted under one is still the user's. */
const SYSTEM_PARTITIONS: ReadonlySet<string> = new Set(['/', '/home', '/opt', '/root', '/var'])

/** Where a Linux desktop mounts the disks that are plugged in, inside a tree of the system. */
const PLUGGED_IN = '/run/media/'

interface Mounted {
  path: string
  shared: boolean
}

function isSystemPoint(point: string): boolean {
  if (SYSTEM_PARTITIONS.has(point)) return true
  if (point.startsWith(PLUGGED_IN)) return false
  return SYSTEM_TREES.some((tree) => point === tree || point.startsWith(`${tree}/`))
}

/** The kernel writes a space, a tab, a newline and a backslash of a path as octal. */
function unescaped(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  )
}

/** The data disks in the text of Linux's `/proc/self/mountinfo`, in the order they were mounted. */
export function linuxMounts(table: string): Mounted[] {
  const byPoint = new Map<string, Mounted & { content: string }>()
  for (const line of table.split('\n')) {
    // The optional fields before the hyphen vary in number.
    const [left, right] = line.split(' - ', 2)
    const [, , device, root, mountPoint] = left?.split(' ') ?? []
    const type = right?.split(' ')[0]
    if (!device || !root || !mountPoint?.startsWith('/') || !type) continue
    const point = unescaped(mountPoint)
    // A later mount covers the one before it at the same place.
    byPoint.delete(point)
    const shared = SHARED_TYPES.has(type) || (type.startsWith('fuse.') && !VIRTUAL_FUSE.has(type))
    if ((!shared && !DISK_TYPES.has(type)) || isSystemPoint(point)) continue
    byPoint.set(point, { path: point, shared, content: `${device} ${root}` })
  }
  // One disk mounted twice shows once, where it was mounted first.
  const seen = new Set<string>()
  const found: Mounted[] = []
  for (const { path: point, shared, content } of byPoint.values()) {
    if (seen.has(content)) continue
    seen.add(content)
    found.push({ path: point, shared })
  }
  return found
}

/** The disks under `/Volumes` in what macOS's `mount` prints, without those Finder hides. */
export function macMounts(table: string): string[] {
  const found: string[] = []
  for (const line of table.split('\n')) {
    const match = /^.*? on (\/Volumes\/.+) \(([^()]*)\)$/.exec(line)
    if (!match) continue
    const [, point, flags] = match
    if (flags!.split(', ').includes('nobrowse')) continue
    if (point!.includes('/.')) continue
    found.push(point!)
  }
  return found
}

export interface PlacesDeps {
  /** Linux's mount table. */
  readMountInfo?: () => Promise<string>
  /** What macOS's `mount` prints. */
  readMacMounts?: () => Promise<string>
  isFolder?: (target: string) => Promise<boolean>
  /** Whether the host's user can get to what a folder holds. */
  canEnter?: (folder: string) => Promise<boolean>
  drives?: () => Promise<string[]>
}

function printMacMounts(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('/sbin/mount', { timeout: DRIVE_WAIT_MS }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    )
  })
}

const canEnterOnDisk = (folder: string): Promise<boolean> =>
  access(folder, constants.X_OK).then(
    () => true,
    () => false,
  )

/** Names the disks by their last part, or by the whole path where two would read the same. */
function named(points: readonly string[]): PathVolume[] {
  const names = points.map((point) => path.posix.basename(point))
  return points.map((point, i) => ({
    name: names.filter((name) => name === names[i]).length > 1 ? point : names[i]!,
    path: point,
  }))
}

async function volumesOf(
  platform: Platform,
  home: string,
  deps: PlacesDeps,
): Promise<PathVolume[]> {
  if (platform === 'win32') {
    const drives = await (deps.drives ?? (() => listDrives(platform)))()
    return drives.map((root) => ({ name: root.slice(0, 2), path: root }))
  }
  if (platform === 'darwin') {
    const table = await within((deps.readMacMounts ?? printMacMounts)(), DRIVE_WAIT_MS, '')
    return named(macMounts(table).slice(0, MAX_VOLUMES))
  }
  const readTable = deps.readMountInfo ?? (() => readFile('/proc/self/mountinfo', 'utf8'))
  const isFolder = deps.isFolder ?? isFolderOnDisk
  const canEnter = deps.canEnter ?? canEnterOnDisk
  const table = await within(readTable(), DRIVE_WAIT_MS, '')
  const mounts = linuxMounts(table)
    .filter((mount) => mount.path !== home)
    .slice(0, MAX_VOLUMES)
  // Only what the host's user could browse to is named, as the table lists every user's mounts. A
  // container's bind mounts may be single files. A shared disk is not touched, only its parent.
  const reachable = await Promise.all(
    mounts.map((mount) =>
      within(
        mount.shared ? canEnter(path.posix.dirname(mount.path)) : isFolder(mount.path),
        DRIVE_WAIT_MS,
        false,
      ),
    ),
  )
  return named(mounts.filter((_, i) => reachable[i]).map((mount) => mount.path))
}

/** The home folder and the data disks of the host; no disks where they cannot be read. */
export async function listPlaces(
  platform: Platform,
  home: string,
  deps: PlacesDeps = {},
): Promise<PathPlaces> {
  return { home, volumes: await volumesOf(platform, home, deps).catch(() => []) }
}
