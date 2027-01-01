// Both kinds of repository go through the same bounded archive and published-package checks.
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { GitPluginSource } from '@shared/plugin-git'
import type { MarketListing } from '@shared/market-publish'
import type { PluginSource } from '@shared/plugins'
import { HostError, notFound } from '../errors'
import { execBaseEnv, type Exec } from '../git/exec'
import { appendGitConfig } from '../git/safe-config'
import { t } from '../i18n'
import { LocalizedError } from '../localized-error'
import {
  downloadTarball,
  folderFiles,
  githubSource,
  readTarball,
  tarballUrl,
} from '../marketplace/tarball'
import { modeOf } from '../marketplace/community'
import { readLocalPackage, readPublished } from './local-package'
import type { PluginsDeps } from './service'
import { MANIFEST_FILE, PACKAGE_LIMITS, type PluginPackage } from './package'

/** A source's package as fetched: nothing of it is written or has run. */
export interface Fetched {
  pkg: PluginPackage
  revision: string | null
  origin: string | null
  /** Where it came from, when that is not what was asked for: the archive a copy was made of. */
  source?: PluginSource
  /** Its programs as the listing gives them, with the build each came from. */
  listed?: MarketListing['native']
}

const TAR_LIMITS = {
  downloadBytes: 64 * 1024 * 1024,
  unpackedBytes: 256 * 1024 * 1024,
  timeoutMs: 120_000,
}

export async function fetchPackage(source: PluginSource, deps: PluginsDeps): Promise<Fetched> {
  if (source.kind === 'local') {
    const read = await readLocalPackage(source, deps.appVersion, deps.unpacked)
    return { ...read, revision: null, origin: null }
  }
  if (source.kind === 'kettu') {
    const { listing, files } = await deps.kettu(source.id)
    const copied = files.map((file) => ({ ...file, mode: modeOf(file.data) }))
    return {
      pkg: readPublished(copied, deps.appVersion),
      revision: listing.version,
      origin: `@${listing.handle}/${listing.slug}`,
      listed: listing.native,
    }
  }
  return source.kind === 'git'
    ? (await readGit(source, deps))!
    : githubPackage(source.url, deps.appVersion, deps.fetch)
}

async function githubPackage(url: string, appVersion: string, fetch?: typeof globalThis.fetch) {
  const github = githubSource(url)
  if (!github) throw new HostError('invalid_params', t('marketSkills.needsGithub'))
  try {
    const gz = await downloadTarball(tarballUrl(github), TAR_LIMITS, fetch)
    const tarball = await readTarball(gz, TAR_LIMITS)
    const prefix = github.path === '' ? '' : `${github.path}/`
    if (!tarball.files.some((file) => file.path === `${prefix}${MANIFEST_FILE}`)) {
      throw notFound(t('plugins.noPlugin', { url }))
    }
    const files = folderFiles(tarball, github.path, PACKAGE_LIMITS)
    return {
      pkg: readPublished(files, appVersion),
      revision: tarball.commit ?? createHash('sha256').update(gz).digest('hex').slice(0, 40),
      origin: null,
    }
  } catch (error) {
    if (error instanceof HostError) throw error
    throw new HostError('unavailable', (error as Error).message)
  }
}

// Keep user-level credentials and rewrites, but never discover the host's repository.
function repositoryEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_CONFIG: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    GIT_INDEX_FILE: undefined,
  }
}

async function sshCommand(exec: Exec, cwd: string) {
  const env = execBaseEnv(exec) ?? process.env
  let command = env.GIT_SSH_COMMAND
  if (!command) {
    const config = await exec('git', ['config', '--get', 'core.sshCommand'], {
      cwd,
      env: repositoryEnv(cwd),
      timeoutMs: 15000,
    })
    if (config.code !== 0 && config.code !== 1)
      throw new HostError('unavailable', t('plugins.gitUnavailable'))
    command = config.stdout.trim() || 'ssh'
  }
  // OpenSSH takes the first value. Don't silently accept conflicting options from a wrapper.
  if (
    /(?:BatchMode|StrictHostKeyChecking)[\s"'=]+(?:no|off|false|ask|accept-new|0)\b/i.test(command)
  )
    throw new HostError('unavailable', t('plugins.gitUnavailable'))
  return `${command} -o BatchMode=yes -o StrictHostKeyChecking=yes`
}

// Include loose objects and temporary packs while Git writes them.
async function checkObjectSize(cwd: string): Promise<void> {
  const dir = path.join(cwd, 'objects')
  let bytes = 0
  try {
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      bytes += (await stat(path.join(entry.parentPath, entry.name))).size
      if (bytes > TAR_LIMITS.downloadBytes) throw new HostError('unavailable', t('plugins.gitSize'))
    }
  } catch (error) {
    // The directory appears during clone and Git renames the temporary pack on completion.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** A bare clone has no checked-out paths to follow. Resolve the folder as a tree, not a pathspec. */
export async function readGit(
  source: GitPluginSource,
  {
    appVersion,
    exec,
    log,
    removeDir,
  }: Pick<PluginsDeps, 'appVersion' | 'exec' | 'log' | 'removeDir'>,
  known?: string | null,
) {
  if (!exec) throw new HostError('unavailable', t('plugins.gitUnavailable'))
  let cwd: string | undefined
  try {
    cwd = await mkdtemp(path.join(tmpdir(), 'kettu-plugin-'))
    const env = repositoryEnv(cwd)
    const https = source.url.startsWith('https://')
    const command = https ? undefined : await sshCommand(exec, cwd)
    const git = async (args: string[], bytes = false, signal?: AbortSignal) => {
      const local = args[0] !== 'clone' && args[0] !== 'ls-remote'
      const archive = args[0] === 'archive'
      const result = await exec(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.askPass=',
          '-c',
          'credential.interactive=false',
          '-c',
          'http.sslVerify=true',
          '-c',
          'http.followRedirects=false',
          '-c',
          'fetch.unpackLimit=1',
          ...(args[0] === 'clone' ? ['-c', 'fetch.fsckObjects=true'] : []),
          ...(local ? ['--git-dir=.'] : []),
          ...(archive
            ? [
                '-c',
                'core.autocrlf=false',
                '-c',
                'core.attributesFile=/dev/null',
                '-c',
                'filter.lfs.process=',
                '-c',
                'filter.lfs.smudge=',
                '-c',
                'filter.lfs.required=false',
              ]
            : []),
          ...args,
        ],
        {
          cwd,
          signal,
          bytes,
          maxBuffer: TAR_LIMITS.downloadBytes,
          timeoutMs: args[0] === 'ls-remote' ? 15000 : TAR_LIMITS.timeoutMs,
          env: {
            ...env,
            GIT_ALLOW_PROTOCOL: local ? 'none' : https ? 'https' : 'https:ssh',
            GIT_TERMINAL_PROMPT: '0',
            // A URL-specific setting takes precedence over http.sslVerify. URLs may contain '='.
            ...(https && !local
              ? appendGitConfig({ GIT_CONFIG_COUNT: execBaseEnv(exec)?.GIT_CONFIG_COUNT }, [
                  [`http.${source.url}.sslVerify`, 'true'],
                ])
              : {}),
            // Only the transport needs user credentials. Archive must not run installed filters.
            ...(archive
              ? {
                  GIT_CONFIG_GLOBAL: '/dev/null',
                  GIT_CONFIG_NOSYSTEM: '1',
                  GIT_CONFIG_COUNT: '0',
                  GIT_CONFIG_PARAMETERS: undefined,
                  GIT_ATTR_NOSYSTEM: '1',
                  GIT_LFS_SKIP_SMUDGE: '1',
                }
              : {}),
            GIT_SSL_NO_VERIFY: undefined,
            GIT_ASKPASS: '',
            SSH_ASKPASS: '',
            SSH_ASKPASS_REQUIRE: 'never',
            ...(command ? { GIT_SSH_COMMAND: command } : {}),
          },
        },
      )
      // stderr can contain the private remote, including credentials from a Git rewrite.
      if (result.code !== 0) {
        if (args[0] === 'rev-parse' && args[2] !== 'HEAD^{commit}' && !result.failure)
          throw new HostError('unavailable', t('plugins.gitFolder'))
        if (/host key verification failed|host identification has changed/i.test(result.stderr))
          throw new HostError('unavailable', t('plugins.gitHostKey'))
        if (
          /authentication failed|permission denied \(publickey|could not read username/i.test(
            result.stderr,
          )
        )
          throw new HostError('unavailable', t('plugins.gitAuth'))
        if (
          (args[0] === 'ls-remote' && result.code === 2) ||
          /repository .*not found|remote branch .*not found/i.test(result.stderr)
        )
          throw new HostError('unavailable', t('plugins.gitNotFound'))
        throw new HostError('unavailable', t('plugins.gitUnavailable'))
      }
      return result
    }
    if (known) {
      const tag = `refs/tags/${source.ref}`
      const refs = source.ref ? [`refs/heads/${source.ref}`, `${tag}^{}`, tag] : ['HEAD']
      const { stdout } = await git(['ls-remote', '--exit-code', '--', source.url, ...refs])
      const lines = stdout.trim().split(/\r?\n/)
      const head = refs.map((ref) => lines.find((line) => line.endsWith(`\t${ref}`))).find(Boolean)
      if (head?.split('\t')[0] === known.split(':')[0]) return null
    }
    const branch = source.ref ? ['--branch', source.ref] : []
    const controller = new AbortController()
    const folder = cwd
    let checking: Promise<void> | undefined
    const timer = setInterval(() => {
      checking ??= checkObjectSize(folder)
        .catch((error: unknown) => controller.abort(error))
        .finally(() => {
          checking = undefined
        })
    }, 200)
    try {
      await git(
        [
          'clone',
          '--bare',
          '--template=',
          '--no-local',
          '--depth=1',
          ...branch,
          '--',
          source.url,
          '.',
        ],
        false,
        controller.signal,
      )
    } finally {
      clearInterval(timer)
      await checking
      controller.signal.throwIfAborted()
    }
    await checkObjectSize(cwd)
    const commit = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim()
    const tree = (await git(['rev-parse', '--verify', `${commit}:${source.path}`])).stdout.trim()
    if ((await git(['cat-file', '-t', tree])).stdout.trim() !== 'tree')
      throw new HostError('unavailable', t('plugins.gitFolder'))
    const archive = await git(['archive', '--format=tar.gz', '--prefix=plugin/', tree, '--'], true)
    const tarball = await readTarball(archive.stdoutBytes!, TAR_LIMITS)
    const files = folderFiles(tarball, '', PACKAGE_LIMITS)
    return { pkg: readPublished(files, appVersion), revision: `${commit}:${tree}`, origin: null }
  } catch (error) {
    if (error instanceof HostError) throw error
    if (error instanceof LocalizedError) throw new HostError('unavailable', error.message)
    throw new HostError('unavailable', t('plugins.gitUnavailable'))
  } finally {
    if (cwd) {
      try {
        if (removeDir) await removeDir(cwd)
        else await rm(cwd, { force: true, recursive: true, maxRetries: 4 })
      } catch {
        log('warn', 'Could not remove the temporary Git plugin directory')
      }
    }
  }
}
