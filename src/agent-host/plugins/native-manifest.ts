// The programs a manifest declares under `extensions["sh.kettu"].native`. The rules are the ones a
// published version is held to, so that what loads from a folder publishes too, but for `path`,
// which only a folder has. `native` without `programs` is the form of Kettu's own plugins.

import {
  PROGRAM_ARCHS,
  PROGRAM_BYTES,
  PROGRAM_PLATFORMS,
  PROGRAM_RUN_CHARS,
  type PluginNative,
  type PluginProgram,
  type ProgramArch,
  type ProgramPlatform,
} from '@shared/plugin-native'
import { PLUGIN_NAMESPACE } from '@shared/plugins'
import { t } from '../i18n'
import { badField, isRecord, refusal } from './manifest-fields'

const NATIVE_FIELDS = new Set(['source', 'start', 'headless', 'programs'])
const PROGRAM_FIELDS = new Set(['platform', 'arch', 'url', 'sha256', 'size', 'run', 'path'])
const MAX_PROGRAMS = PROGRAM_PLATFORMS.length * PROGRAM_ARCHS.length
const SOURCE = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/([A-Za-z0-9._-]{1,100})$/
const SHA256 = /^[0-9a-f]{64}$/
const MAX_URL = 1_000

/** How a program's file is packed, by its name; null when the file is the program itself. */
export type ProgramArchive = 'zip' | 'tar.gz'

export function archiveOf(file: string): ProgramArchive | null {
  if (/\.zip$/i.test(file)) return 'zip'
  return /\.tar\.gz$/i.test(file) ? 'tar.gz' : null
}

/** The file a release address names, as it is read by the archive rules. */
export function releaseFile(url: string): string {
  const name = url.slice(url.lastIndexOf('/') + 1)
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}

/** Parts with `/` between them, none of which leads out or holds what no plain name does. */
function plainPath(value: string): boolean {
  return (
    !/[\\:\p{Cc}\p{Cf}]/u.test(value) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  )
}

/** A path inside an archive or a folder. */
function innerPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= PROGRAM_RUN_CHARS && plainPath(value)
}

function isSource(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const repo = SOURCE.exec(value)?.[1]
  return repo !== undefined && repo !== '.' && repo !== '..' && !/\.git$/i.test(repo)
}

/** Whether an address is a file of a release of `source`, written as a URL parser writes it. */
function isReleaseUrl(value: unknown, source: string): value is string {
  if (typeof value !== 'string' || value.length > MAX_URL) return false
  const start = `${source}/releases/download/`
  if (!value.startsWith(start) || /[?#]/.test(value)) return false
  if (URL.parse(value)?.href !== value) return false
  try {
    const at = decodeURIComponent(value.slice(start.length))
    return at.includes('/') && plainPath(at)
  } catch {
    return false
  }
}

function programOf(raw: unknown, at: string, source: string, warnings: string[]): PluginProgram {
  if (!isRecord(raw)) throw badField(at)
  for (const key of Object.keys(raw)) {
    if (!PROGRAM_FIELDS.has(key)) {
      warnings.push(t('plugins.warn.nativeField', { field: key.slice(0, 100) }))
    }
  }
  const { platform, arch, run } = raw
  if (!(PROGRAM_PLATFORMS as readonly unknown[]).includes(platform)) {
    throw badField(`${at}.platform`)
  }
  if (
    !(PROGRAM_ARCHS as readonly unknown[]).includes(arch) ||
    (arch === 'universal' && platform !== 'darwin')
  ) {
    throw badField(`${at}.arch`)
  }
  const target = { platform: platform as ProgramPlatform, arch: arch as ProgramArch }
  let file: string
  let from: { path: string } | { url: string; sha256: string; size: number }
  if (raw.path !== undefined) {
    for (const key of ['url', 'sha256', 'size'] as const) {
      if (raw[key] !== undefined) throw refusal(t('plugins.nativePathAndUrl', { field: at }))
    }
    const inner = typeof raw.path === 'string' ? raw.path.replace(/^\.\//, '') : raw.path
    if (!innerPath(inner)) throw badField(`${at}.path`)
    from = { path: inner }
    file = inner
  } else {
    if (!isReleaseUrl(raw.url, source)) {
      throw refusal(t('plugins.nativeUrl', { field: `${at}.url`, source }))
    }
    if (typeof raw.sha256 !== 'string' || !SHA256.test(raw.sha256)) {
      throw badField(`${at}.sha256`)
    }
    if (typeof raw.size !== 'number' || !Number.isInteger(raw.size) || raw.size < 1) {
      throw badField(`${at}.size`)
    }
    if (raw.size > PROGRAM_BYTES) {
      throw refusal(t('plugins.nativeSize', { field: at, mb: PROGRAM_BYTES / (1024 * 1024) }))
    }
    from = { url: raw.url, sha256: raw.sha256, size: raw.size }
    file = releaseFile(raw.url)
  }
  const packed = archiveOf(file) !== null
  if (run !== undefined && !innerPath(run)) throw badField(`${at}.run`)
  if (packed !== (run !== undefined)) {
    throw refusal(t(packed ? 'plugins.nativeRunMissing' : 'plugins.nativeRunExtra', { field: at }))
  }
  // The system asks for its permissions in the name of an app, and checks no other bundle than
  // the one its author signed.
  if (platform === 'darwin') {
    const [app, ...around] = (run ?? file).split('/').reverse()
    if (!/.\.app$/i.test(app!) || around.some((part) => /\.app$/i.test(part))) {
      throw refusal(t('plugins.nativeApp', { field: at }))
    }
  }
  return { ...target, ...from, run: run ?? null }
}

/** The programs of `native`; null when it has none, as in one of Kettu's own plugins. */
export function parsePrograms(
  value: unknown,
  where: string,
  warnings: string[],
): PluginNative | null {
  if (!isRecord(value) || value.programs === undefined) return null
  for (const key of Object.keys(value)) {
    if (!NATIVE_FIELDS.has(key)) {
      warnings.push(t('plugins.warn.nativeField', { field: key.slice(0, 100) }))
    }
  }
  const { source, start = 'demand', headless = false, programs } = value
  if (!isSource(source)) throw refusal(t('plugins.nativeSource', { field: `${where}.source` }))
  if (start !== 'auto' && start !== 'demand') throw badField(`${where}.start`)
  if (typeof headless !== 'boolean') throw badField(`${where}.headless`)
  if (!Array.isArray(programs) || programs.length === 0 || programs.length > MAX_PROGRAMS) {
    throw badField(`${where}.programs`)
  }
  const seen = new Set<string>()
  const read = programs.map((raw: unknown, index) => {
    const at = `${where}.programs[${index}]`
    const program = programOf(raw, at, source, warnings)
    const pair = `${program.platform} ${program.arch}`
    if (seen.has(pair)) throw refusal(t('plugins.nativeTwice', { pair }))
    seen.add(pair)
    return program
  })
  return { source, start, headless, programs: read }
}

/** The paths of the programs a folder's manifest names, whatever else is wrong with it. */
export function folderPaths(manifest: string): string[] {
  try {
    const raw: unknown = JSON.parse(manifest.replace(/^\uFEFF/, ''))
    const extensions = isRecord(raw) ? raw.extensions : null
    const own = isRecord(extensions) ? extensions[PLUGIN_NAMESPACE] : null
    const native = isRecord(own) ? own.native : null
    const programs = isRecord(native) && Array.isArray(native.programs) ? native.programs : []
    return programs.flatMap((program: unknown) =>
      isRecord(program) && typeof program.path === 'string'
        ? [program.path.replace(/^\.\//, '')]
        : [],
    )
  } catch {
    return []
  }
}
