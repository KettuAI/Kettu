// Both kinds of repository go through the same bounded archive and published-package checks.
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { GitPluginSource } from '@shared/plugin-git'
import type { MarketListing } from '@shared/market-publish'
import type { PluginSource } from '@shared/plugins'
import { HostError, notFound } from '../errors'
import { execBaseEnv, type Exec } from '../git/exec'
import { t } from '../i18n'
import {
  downloadTarball,
  folderFiles,
  githubSource,
  readTarball,
  tarballUrl,
} from '../marketplace/tarball'
import { readPublished } from './local-package'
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

export async function githubPackage(
  url: string,
  appVersion: string,
  fetch?: typeof globalThis.fetch,
) {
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

/** A bare clone has no checked-out paths to follow. Resolve the folder as a tree, not a pathspec. */
export async function gitPackage(source: GitPluginSource, appVersion: string, exec?: Exec) {
  return (await readGit(source, appVersion, exec))!
}

async function sshCommand(exec: Exec, cwd: string) {
  const env = execBaseEnv(exec) ?? process.env
  let command = env.GIT_SSH_COMMAND
  if (!command) {
    const config = await exec('git', ['config', '--get', 'core.sshCommand'], {
      cwd,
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

export async function readGit(
  source: GitPluginSource,
  appVersion: string,
  exec?: Exec,
  known?: string | null,
) {
  if (!exec) throw new HostError('unavailable', t('plugins.gitUnavailable'))
  let cwd: string | undefined
  try {
    cwd = await mkdtemp(path.join(tmpdir(), 'kettu-plugin-'))
    const https = source.url.startsWith('https://')
    const command = https ? undefined : await sshCommand(exec, cwd)
    const git = async (args: string[], bytes = false) => {
      const result = await exec(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.askPass=',
          '-c',
          'http.followRedirects=false',
          ...args,
        ],
        {
          cwd,
          bytes,
          maxBuffer: TAR_LIMITS.downloadBytes,
          timeoutMs: args[0] === 'ls-remote' ? 15000 : TAR_LIMITS.timeoutMs,
          env: {
            GIT_ALLOW_PROTOCOL: https ? 'https' : 'https:ssh',
            GIT_ASKPASS: '',
            SSH_ASKPASS: '',
            SSH_ASKPASS_REQUIRE: 'never',
            ...(command ? { GIT_SSH_COMMAND: command } : {}),
          },
        },
      )
      // stderr can contain the private remote, including credentials from a Git rewrite.
      if (result.code !== 0)
        throw new HostError(
          'unavailable',
          t(
            args[0] === 'rev-parse' && args[2] !== 'HEAD^{commit}' && !result.failure
              ? 'plugins.gitFolder'
              : 'plugins.gitUnavailable',
          ),
        )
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
    await git([
      'clone',
      '--bare',
      '--template=',
      '--no-local',
      '--depth=1',
      ...branch,
      '--',
      source.url,
      '.',
    ])
    const commit = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).stdout.trim()
    const tree = (await git(['rev-parse', '--verify', `${commit}:${source.path}`])).stdout.trim()
    const archive = await git(['archive', '--format=tar.gz', '--prefix=plugin/', tree, '--'], true)
    const tarball = await readTarball(archive.stdoutBytes!, TAR_LIMITS)
    const files = folderFiles(tarball, '', PACKAGE_LIMITS)
    return { pkg: readPublished(files, appVersion), revision: `${commit}:${tree}`, origin: null }
  } catch (error) {
    if (error instanceof HostError) throw error
    throw new HostError('unavailable', (error as Error).message)
  } finally {
    if (cwd) await rm(cwd, { force: true, recursive: true, maxRetries: 4 })
  }
}
