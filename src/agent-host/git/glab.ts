// Runs read-only GitLab CLI (glab) commands and discovers configured self-hosted GitLab hosts.
// Nothing here ever writes to GitLab or exposes credentials.

import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { GitLabRepository, GitTools, PullRequest } from '@shared/git'
import { t, tEnglish } from '../i18n'
import { logText } from '../localized-error'
import { describeFailure, failureText, GH_TIMEOUT_MS, type Exec, type ExecResult } from './exec'
import {
  classifyGlabFailure,
  envKnownGitlabHosts,
  gitlabEnvForRemote,
  hasMergeRequestPipelineField,
  isMatchingMergeRequestPayload,
  listBranchMergeRequestsArgs,
  mapMergeRequest,
  mergeMergeRequestPayloads,
  parseGlabConfigHosts,
  pickBranchMergeRequestEntry,
  viewMergeRequestArgs,
  type BranchMergeRequestEntry,
  type GlabFailureReason,
} from './gitlab'
import { parseGlabVersion, type KnownGitlabHost } from './parse'

export const GLAB_TIMEOUT_MS = GH_TIMEOUT_MS

/** A failure has `message` for the user's language and `log` in English. */
export type GlabOutcome<T> =
  { ok: true; value: T } | { ok: false; reason: GlabFailureReason; message: string; log: string }

function failure(result: ExecResult): GlabOutcome<never> {
  return {
    ok: false,
    reason: classifyGlabFailure(result),
    message: failureText(result),
    log: describeFailure(result),
  }
}

function parseJson(text: string): GlabOutcome<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return {
      ok: false,
      reason: 'failed',
      message: t('git.failure.glabNotJson'),
      log: tEnglish('git.failure.glabNotJson'),
    }
  }
}

/**
 * Looks up the merge request associated with `branch` on `remote` via read-only `glab mr list`,
 * then fetches full single-MR details via `glab mr view <iid> --output=json` so fields omitted by
 * `BasicMergeRequest` (such as `head_pipeline`, `pipeline`, and `changes_count`) are populated.
 * Falls back safely to the list entry with unknown CI status if `glab mr view` fails or returns an
 * incomplete payload. Returns `{ ok: true, value: null }` when no merge request matches the branch.
 */
export async function viewCurrentMergeRequest(
  exec: Exec,
  cwd: string,
  remote: GitLabRepository,
  branch: string,
  baseEnv?: NodeJS.ProcessEnv,
  crossProject: boolean | null = null,
): Promise<GlabOutcome<PullRequest | null>> {
  let args: string[]
  try {
    args = listBranchMergeRequestsArgs(remote, branch, baseEnv)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: 'failed', message, log: logText(error) }
  }

  const env = gitlabEnvForRemote(remote, baseEnv)
  const result = await exec('glab', args, {
    cwd,
    timeoutMs: GLAB_TIMEOUT_MS,
    env,
  })
  if (result.failure !== null || result.code !== 0) return failure(result)

  const trimmed = result.stdout.trim()
  if (trimmed === '') return { ok: true, value: null }

  const json = parseJson(trimmed)
  if (!json.ok) return json
  let picked: BranchMergeRequestEntry | null
  try {
    picked = pickBranchMergeRequestEntry(json.value, branch, remote, {
      pipelineConfirmed: false,
      crossProject,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: 'failed', message, log: logText(error) }
  }
  if (!picked) return { ok: true, value: null }

  let viewArgs: string[]
  try {
    viewArgs = viewMergeRequestArgs(remote, picked.mr.number, baseEnv)
  } catch {
    return { ok: true, value: picked.mr }
  }

  const viewResult = await exec('glab', viewArgs, {
    cwd,
    timeoutMs: GLAB_TIMEOUT_MS,
    env,
  })
  if (viewResult.failure !== null || viewResult.code !== 0) {
    return { ok: true, value: picked.mr }
  }

  const viewTrimmed = viewResult.stdout.trim()
  if (viewTrimmed === '') return { ok: true, value: picked.mr }

  const viewJson = parseJson(viewTrimmed)
  if (!viewJson.ok || !isMatchingMergeRequestPayload(viewJson.value, picked.mr.number)) {
    return { ok: true, value: picked.mr }
  }

  const merged = mergeMergeRequestPayloads(picked.raw, viewJson.value)
  try {
    return {
      ok: true,
      value: mapMergeRequest(merged, remote, {
        pipelineConfirmed: hasMergeRequestPipelineField(viewJson.value),
      }),
    }
  } catch {
    return { ok: true, value: picked.mr }
  }
}

/** Fast offline binary check for `glab`; preserves per-host auth state observed on prior polls. */
export async function probeGlab(
  exec: Exec,
  cwd: string,
  previous?: GitTools['glab'] | null,
): Promise<NonNullable<GitTools['glab']>> {
  const versionResult = await exec('glab', ['--version'], { cwd, timeoutMs: GLAB_TIMEOUT_MS })
  if (versionResult.failure === 'not-found') {
    return { state: 'not-installed', version: null }
  }
  const version = versionResult.code === 0 ? parseGlabVersion(versionResult.stdout) : null
  const hosts =
    previous?.hosts && Object.keys(previous.hosts).length > 0 ? { ...previous.hosts } : undefined
  return {
    state: 'ready',
    version,
    ...(hosts ? { hosts } : {}),
  }
}

/** Candidate global `glab-cli/config.yml` paths in precedence order across platforms. */
export function glabConfigPaths(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string[] {
  const paths: string[] = []
  const add = (candidate: string | null | undefined): void => {
    if (!candidate) return
    if (!paths.includes(candidate)) paths.push(candidate)
  }

  if (env.GLAB_CONFIG_DIR) {
    add(join(env.GLAB_CONFIG_DIR, 'config.yml'))
  }
  add(join(home, '.config', 'glab-cli', 'config.yml'))
  if (env.XDG_CONFIG_HOME) {
    add(join(env.XDG_CONFIG_HOME, 'glab-cli', 'config.yml'))
  }
  if (platform === 'darwin') {
    add(join(home, 'Library', 'Application Support', 'glab-cli', 'config.yml'))
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? env.LocalAppData
    const appData = env.APPDATA ?? env.AppData
    if (localAppData) add(join(localAppData, 'glab-cli', 'config.yml'))
    if (appData) add(join(appData, 'glab-cli', 'config.yml'))
  }
  return paths
}

async function fileSignature(filePath: string): Promise<string> {
  try {
    const info = await stat(filePath)
    return `${info.mtimeMs}:${info.size}`
  } catch {
    return 'missing'
  }
}

function mergeKnownHosts(lists: readonly (readonly KnownGitlabHost[])[]): KnownGitlabHost[] {
  const merged: KnownGitlabHost[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    for (const entry of list) {
      const key = `${entry.host}\0${entry.hostPort ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(entry)
    }
  }
  return merged
}

/** Reads known self-hosted GitLab hosts from a single `config.yml` file (never throws). */
export async function readGlabConfigFileHosts(configPath: string): Promise<KnownGitlabHost[]> {
  try {
    const content = await readFile(configPath, 'utf8')
    return parseGlabConfigHosts(content)
  } catch {
    return []
  }
}

export interface KnownGitlabHostsReader {
  read(env: NodeJS.ProcessEnv): Promise<readonly KnownGitlabHost[]>
  invalidate(): void
}

/**
 * Stat-cached reader for configured GitLab hosts from `GITLAB_HOST` / `GITLAB_URI` and
 * `glab-cli/config.yml`. Re-reads only when env variables or config file signatures change.
 */
export function createKnownGitlabHostsReader(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): KnownGitlabHostsReader {
  let cached: { signature: string; hosts: readonly KnownGitlabHost[] } | null = null

  return {
    async read(env: NodeJS.ProcessEnv): Promise<readonly KnownGitlabHost[]> {
      const paths = glabConfigPaths(env, platform, home)
      const fileSigs = await Promise.all(paths.map(fileSignature))
      const signature = [
        env.GITLAB_HOST ?? '',
        env.GITLAB_URI ?? '',
        ...paths.map((p, i) => `${p}=${fileSigs[i]}`),
      ].join('\0')
      if (cached && cached.signature === signature) return cached.hosts

      const envHosts = envKnownGitlabHosts(env)
      const configHosts = await Promise.all(
        paths.map((p, i) => (fileSigs[i] === 'missing' ? [] : readGlabConfigFileHosts(p))),
      )
      const hosts = mergeKnownHosts([envHosts, ...configHosts])
      cached = { signature, hosts }
      return hosts
    },
    invalidate() {
      cached = null
    },
  }
}
