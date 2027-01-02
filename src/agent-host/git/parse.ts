// Pure parsers for the machine-readable output of git, gh, and glab.

import {
  gitlabFullPath,
  sameGithubRepository,
  sameGitlabProject,
  type BranchGraphRef,
  type BranchGraphRefKind,
  type ChangedFile,
  type ChangeStatus,
  type CommitCoAuthor,
  type GitLabRepository,
  type GitRemoteHost,
  type PushTarget,
} from '@shared/git'
import { LocalizedError } from '../localized-error'

export interface PorcelainStatus {
  /** Null on an unborn branch. */
  oid: string | null
  /** Null when detached. */
  branch: string | null
  detached: boolean
  upstream: string | null
  /** Null when git reports no counts: no upstream, or the upstream branch is gone. */
  ahead: number | null
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
}

/** Parses `git status --porcelain=v2 --branch -z`. */
export function parsePorcelainStatus(output: string): PorcelainStatus {
  const result: PorcelainStatus = {
    oid: null,
    branch: null,
    detached: false,
    upstream: null,
    ahead: null,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
  }
  const records = output.split('\0')
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (record === '') continue
    if (record.startsWith('# ')) {
      parseHeader(record, result)
      continue
    }
    switch (record[0]) {
      case '1':
      case '2':
        if (record[2] !== '.') result.staged++
        if (record[3] !== '.') result.unstaged++
        // A rename or copy entry is followed by its original path as one more record.
        if (record[0] === '2') i++
        break
      case 'u':
        result.conflicted++
        break
      case '?':
        result.untracked++
        break
    }
  }
  return result
}

function parseHeader(record: string, result: PorcelainStatus): void {
  const space = record.indexOf(' ', 2)
  if (space < 0) return
  const name = record.slice(2, space)
  const value = record.slice(space + 1)
  switch (name) {
    case 'branch.oid':
      result.oid = value === '(initial)' ? null : value
      break
    case 'branch.head':
      result.detached = value === '(detached)'
      result.branch = result.detached ? null : value
      break
    case 'branch.upstream':
      result.upstream = value
      break
    case 'branch.ab': {
      const match = /^\+(\d+) -(\d+)$/.exec(value)
      if (match) {
        result.ahead = Number(match[1])
        result.behind = Number(match[2])
      }
      break
    }
  }
}

/** Parses `git diff --shortstat`, whose output is empty when nothing differs. */
export function parseShortstat(output: string): { insertions: number; deletions: number } {
  const insertions = /(\d+) insertions?\(\+\)/.exec(output)
  const deletions = /(\d+) deletions?\(-\)/.exec(output)
  return { insertions: Number(insertions?.[1] ?? 0), deletions: Number(deletions?.[1] ?? 0) }
}

/** Parses `git rev-list --left-right --count A...B`: commits only in A, then only in B. */
export function parseLeftRightCount(output: string): { left: number; right: number } {
  const match = /^(\d+)\s+(\d+)\s*$/.exec(output)
  if (!match)
    throw new LocalizedError({
      key: 'git.unexpected.revList',
      params: { output: JSON.stringify(output) },
    })
  return { left: Number(match[1]), right: Number(match[2]) }
}

export interface LogLine {
  oid: string
  subject: string
  /** Seconds since the epoch. */
  time: number
}

/** Parses `git log --format=%H%x00%s%x00%at` (or `%ct`), one commit per line. */
export function parseLog(output: string): LogLine[] {
  const lines: LogLine[] = []
  for (const line of output.split('\n')) {
    const [oid, subject, time] = line.split('\0')
    if (!oid || subject === undefined || time === undefined) continue
    lines.push({ oid, subject: subject.replace(/\r$/, ''), time: Number(time) || 0 })
  }
  return lines
}

export function parseOidLines(output: string): string[] {
  return output.split('\n').filter((line) => /^[0-9a-f]{40,64}$/.test(line.trim()))
}

/** Parses `git config -z --get-regexp ...`: records of `key\nvalue` ended by NUL. */
export function parseConfigEntries(output: string): [key: string, value: string][] {
  const entries: [string, string][] = []
  for (const record of output.split('\0')) {
    if (record === '') continue
    const newline = record.indexOf('\n')
    if (newline < 0) entries.push([record, ''])
    else entries.push([record.slice(0, newline), record.slice(newline + 1)])
  }
  return entries
}

export interface RemoteInfo {
  name: string
  url: string
}

/**
 * Picks the upstream's remote, else `origin`, else the only remote, from the entries of
 * `remote.<name>.url` and `branch.<name>.remote`.
 */
export function pickRemote(
  entries: readonly [string, string][],
  branch: string | null,
): RemoteInfo | null {
  const urls = remoteUrls(entries)
  const branchRemote = branch === null ? undefined : lastValue(entries, `branch.${branch}.remote`)
  const only = urls.size === 1 ? [...urls.keys()][0] : undefined
  for (const name of [branchRemote, 'origin', only]) {
    const url = name === undefined ? undefined : urls.get(name)
    if (name !== undefined && url !== undefined) return { name, url }
  }
  return null
}

function remoteUrls(entries: readonly [string, string][]): Map<string, string> {
  const urls = new Map<string, string>()
  for (const [key, value] of entries) {
    const remote = /^remote\.(.+)\.url$/.exec(key)
    if (remote && !urls.has(remote[1]!)) urls.set(remote[1]!, value)
  }
  return urls
}

// A single-valued setting: the last entry wins, as in git.
export function lastValue(entries: readonly [string, string][], key: string): string | undefined {
  let value: string | undefined
  for (const [k, v] of entries) if (k === key) value = v
  return value
}

/** The remotes by name, those with only a `pushurl` too, since git can push to them. */
function remoteNames(entries: readonly [string, string][]): Set<string> {
  const names = new Set<string>()
  for (const [key] of entries) {
    const remote = /^remote\.(.+)\.(?:url|pushurl)$/.exec(key)
    if (remote) names.add(remote[1]!)
  }
  return names
}

/** `url` after git's `url.<base>.insteadof` or `.pushinsteadof`: the longest prefix wins. */
function rewriteUrl(
  entries: readonly [string, string][],
  url: string,
  setting: 'insteadof' | 'pushinsteadof',
): string {
  let base = ''
  let prefix = ''
  for (const [key, value] of entries) {
    if (!key.startsWith('url.') || !key.endsWith(`.${setting}`)) continue
    if (value.length <= prefix.length || !url.startsWith(value)) continue
    prefix = value
    base = key.slice('url.'.length, -setting.length - 1)
  }
  return prefix === '' ? url : base + url.slice(prefix.length)
}

type RemoteRepository = Pick<Extract<PushTarget, { kind: 'remote' }>, 'github' | 'gitlab'>

/**
 * The repositories fetches from and pushes to `remote` reach. Git pushes to each `pushurl`, else
 * to what `pushinsteadof` makes of the `url`s, else to the `url`s. Of several push addresses the
 * fetched repository counts when it is one of them, else the first on a known host.
 */
function remoteRepositories(
  entries: readonly [string, string][],
  remote: string,
  gitlabOptions?: ParseGitlabRemoteOptions,
): { fetch: RemoteRepository; push: RemoteRepository } {
  const parse = (url: string): RemoteRepository => ({
    github: parseGithubRemote(url),
    gitlab: parseGitlabRemote(url, gitlabOptions),
  })
  // An address may be rewritten to a proxy or an SSH alias, which names no known host: then the
  // other spelling tells the repository.
  const firstKnown = (...urls: string[]): RemoteRepository =>
    urls.map(parse).find(isKnown) ?? { github: null, gitlab: null }
  const values = (key: string): string[] => {
    let list: string[] = []
    // An empty value clears those before it.
    for (const [k, v] of entries) if (k === key) list = v === '' ? [] : [...list, v]
    return list
  }

  const urls = values(`remote.${remote}.url`)
  const fetch = firstKnown(...urls.slice(0, 1))
  const path = fetch.github ? `${fetch.github.owner}/${fetch.github.repo}` : fetch.gitlab?.fullPath
  // `git@github-work:owner/repo` is how an SSH configuration picks a key for the same repository.
  const isAlias = (url: string): boolean => {
    const address = url.toLowerCase().replace(/(?:\.git)?\/?$/, '')
    return (
      path !== undefined && ['/', ':'].some((mark) => address.endsWith(mark + path.toLowerCase()))
    )
  }

  let pushes = values(`remote.${remote}.pushurl`).map((url) => {
    const known = firstKnown(rewriteUrl(entries, url, 'insteadof'), url)
    return !isKnown(known) && isAlias(url) ? fetch : known
  })
  if (pushes.length === 0) {
    pushes = urls.flatMap((url) => {
      const rewritten = rewriteUrl(entries, url, 'pushinsteadof')
      return rewritten === url ? [] : [firstKnown(rewritten, url)]
    })
  }
  if (pushes.length === 0) {
    // The same address as for a fetch, so it is read the same way first.
    pushes = urls.map((url) => firstKnown(url, rewriteUrl(entries, url, 'insteadof')))
  }
  const push = pushes.find((repository) => isSameRepository(repository, fetch)) ??
    pushes.find(isKnown) ?? { github: null, gitlab: null }
  return { fetch, push }
}

function isKnown({ github, gitlab }: RemoteRepository): boolean {
  return github !== null || !!gitlab
}

function isSameRepository(a: RemoteRepository, b: RemoteRepository): boolean {
  if (a.github && b.github) return sameGithubRepository(a.github, b.github)
  return !!a.gitlab && !!b.gitlab && sameGitlabProject(a.gitlab, b.gitlab)
}

/**
 * Where Push sends `branch`, from the entries of `remote.<name>.url` and `.pushurl`,
 * `url.<base>.insteadof` and `.pushinsteadof`, `branch.<name>.remote`, `.merge` and
 * `.pushremote`, `remote.pushdefault` and `push.default`, as `git push` would.
 * The one difference: with no upstream and no `origin`, an only remote is used.
 */
export function resolvePushTarget(
  entries: readonly [string, string][],
  branch: string,
  gitlabOptions?: ParseGitlabRemoteOptions,
  remoteBranchExists = false,
): PushTarget {
  const names = remoteNames(entries)
  const upstreamRemote = lastValue(entries, `branch.${branch}.remote`)
  const merge = lastValue(entries, `branch.${branch}.merge`)
  const remote =
    lastValue(entries, `branch.${branch}.pushremote`) ??
    lastValue(entries, 'remote.pushdefault') ??
    upstreamRemote ??
    (names.has('origin') ? 'origin' : names.size === 1 ? [...names][0] : undefined)
  if (remote === '.') return { kind: 'localUpstream' }
  if (names.size === 0) return { kind: 'noRemote' }
  if (remote === undefined || !names.has(remote)) return { kind: 'unknownRemote' }
  const { fetch, push } = remoteRepositories(entries, remote, gitlabOptions)
  const to = (name: string, setUpstream: boolean): PushTarget => ({
    kind: 'remote',
    remote,
    ...push,
    branch: name,
    setUpstream,
  })
  const upstreamBranch = merge?.startsWith('refs/heads/') ? merge.slice('refs/heads/'.length) : null
  if (upstreamRemote !== remote || upstreamBranch === null) {
    // A first push, or a push to another remote than the upstream's, goes to the same name.
    // When `refs/remotes/<remote>/<branch>` already exists locally, the branch is already on the
    // target remote even without local `branch.<name>.remote` tracking configuration.
    return to(branch, upstreamRemote === undefined && !remoteBranchExists)
  }
  const mode = lastValue(entries, 'push.default') ?? 'simple'
  if (mode === 'upstream' || mode === 'tracking') return to(upstreamBranch, false)
  if (upstreamBranch === branch || mode === 'current') return to(branch, false)
  const elsewhere = isKnown(push) && !isSameRepository(push, fetch)
  return {
    kind: 'otherName',
    upstream: `${remote}/${upstreamBranch}`,
    ...(elsewhere ? push : {}),
  }
}

export interface GithubRepo {
  owner: string
  repo: string
}

/**
 * The repository gh works with in this folder when it is not told: the one `gh repo set-default`
 * or a fork's clone recorded, else its first remote on GitHub, `upstream` before `github` before
 * `origin`. For a clone of a fork this is the repository it was forked from.
 */
export function resolveGhBaseRepository(entries: readonly [string, string][]): GithubRepo | null {
  const rank = (name: string): number => {
    const index = ['upstream', 'github', 'origin'].indexOf(name.toLowerCase())
    return index === -1 ? 3 : index
  }
  const remotes = [...remoteUrls(entries)]
    .flatMap(([name, url]) => {
      const github = parseGithubRemote(url)
      return github ? [{ name, github }] : []
    })
    .sort((a, b) => rank(a.name) - rank(b.name))
  for (const { name, github } of remotes) {
    const resolved = lastValue(entries, `remote.${name}.gh-resolved`)
    if (resolved === 'base') return github
    const named = /^(?:github\.com\/)?([\w.-]+)\/([\w.-]+)$/i.exec(resolved ?? '')
    if (named) return { owner: named[1]!, repo: named[2]! }
  }
  return remotes[0]?.github ?? null
}

const GITHUB_PATH = /^\/?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com', 'ssh.github.com'])

/** Reads owner and repository from a github.com remote URL; other hosts give null. */
export function parseGithubRemote(url: string): GithubRepo | null {
  const trimmed = url.trim()
  let host: string
  let path: string
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/i.exec(trimmed)
  if (scheme) {
    host = scheme[2]!.replace(/^[^@]*@/, '').replace(/:\d*$/, '')
    path = scheme[3] ?? ''
  } else {
    // scp-like form: [user@]host:owner/repo
    const scp = /^(?:[^@/\\:]+@)?([^/\\:]+):(?!\/\/)(.+)$/.exec(trimmed)
    if (!scp) return null
    host = scp[1]!
    path = scp[2]!
  }
  if (!GITHUB_HOSTS.has(host.toLowerCase())) return null
  const match = GITHUB_PATH.exec(path)
  return match ? { owner: match[1]!, repo: match[2]! } : null
}

/** A known GitLab host entry from `GITLAB_HOST`, `GITLAB_URI`, or `glab` config. */
export interface KnownGitlabHost {
  /** Normalized lowercase hostname without scheme or port (e.g. "git.corp.internal"). */
  host: string
  /** Optional lowercase `host:port` key when a custom web port was configured. */
  hostPort?: string
  /** Optional web origin override for SSH remotes (e.g. "http://git.corp.internal:8080"). */
  webOrigin?: string
  /** Optional `GITLAB_HOST` value override for SSH remotes. */
  glabHost?: string
}

export interface ParseGitlabRemoteOptions {
  /** Additional hostnames known to be GitLab instances (custom domains without "gitlab"). */
  knownHosts?: Iterable<string | KnownGitlabHost>
}

const EXCLUDED_NON_GITLAB_EXACT_HOSTS = new Set([
  'github.com',
  'bitbucket.org',
  'dev.azure.com',
  'ssh.dev.azure.com',
  'gitee.com',
  'codeberg.org',
  'sr.ht',
  'sourceforge.net',
  'source.developers.google.com',
  'launchpad.net',
  'git.launchpad.net',
])

const EXCLUDED_NON_GITLAB_SUFFIXES = [
  '.github.com',
  '.bitbucket.org',
  '.visualstudio.com',
  '.gitee.com',
  '.sr.ht',
  '.sourceforge.net',
  '.sf.net',
  '.amazonaws.com',
]

const GITLAB_HOST_LABEL_RE = /(?:^|[.-])gitlab(?:[.-]|$)/i
const GITLAB_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/
const VALID_HOSTNAME_RE =
  /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)$/i
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/
const MAX_GITLAB_PATH_SEGMENTS = 21

function isExcludedNonGitlabHost(host: string): boolean {
  const lower = host.toLowerCase()
  if (EXCLUDED_NON_GITLAB_EXACT_HOSTS.has(lower)) return true
  return EXCLUDED_NON_GITLAB_SUFFIXES.some((suffix) => lower.endsWith(suffix))
}

function isDefaultGitlabHost(host: string): boolean {
  return GITLAB_HOST_LABEL_RE.test(host)
}

function isValidPort(port: string): boolean {
  if (!/^\d+$/.test(port)) return false
  const n = Number(port)
  return Number.isInteger(n) && n >= 1 && n <= 65535
}

function canonicalGitlabHost(host: string): string {
  const lower = host.toLowerCase()
  if (lower === 'www.gitlab.com' || lower === 'altssh.gitlab.com') return 'gitlab.com'
  return lower
}

/**
 * Parses a host specification from `GITLAB_HOST`, `GITLAB_URI`, or `glab` config
 * (e.g. `git.corp.internal`, `git.corp.internal:8443`, `http://git.corp.internal:8080`).
 */
export function parseKnownGitlabHost(raw: string): KnownGitlabHost | null {
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed)) return null
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  if (hasScheme && !/^https?:\/\//i.test(trimmed)) return null
  const parsed = URL.parse(hasScheme ? trimmed : `https://${trimmed}`)
  if (!parsed || !parsed.hostname) return null
  if (parsed.port !== '' && !isValidPort(parsed.port)) return null
  const host = canonicalGitlabHost(parsed.hostname)
  if (!VALID_HOSTNAME_RE.test(host) || host.length <= 1 || isExcludedNonGitlabHost(host)) {
    return null
  }
  const scheme = hasScheme && parsed.protocol === 'http:' ? 'http' : 'https'
  const port = parsed.port
  const hostPort = port ? `${host}:${port}` : undefined
  const webOrigin = `${scheme}://${hostPort ?? host}`
  const glabHost = scheme === 'https' && !port ? host : webOrigin
  return {
    host,
    ...(hostPort ? { hostPort } : {}),
    ...(hasScheme || port ? { webOrigin, glabHost } : {}),
  }
}

function indexKnownGitlabHosts(knownHosts: Iterable<string | KnownGitlabHost> | undefined): {
  byHost: Map<string, KnownGitlabHost>
  byHostPort: Map<string, KnownGitlabHost>
} {
  const byHost = new Map<string, KnownGitlabHost>()
  const byHostPort = new Map<string, KnownGitlabHost>()
  if (!knownHosts) return { byHost, byHostPort }
  for (const item of knownHosts) {
    const parsed = typeof item === 'string' ? parseKnownGitlabHost(item) : item
    if (!parsed) continue
    const host = canonicalGitlabHost(parsed.host)
    if (!host || isExcludedNonGitlabHost(host)) continue
    const normalized: KnownGitlabHost = { ...parsed, host }
    if (!byHost.has(host)) byHost.set(host, normalized)
    if (normalized.hostPort) {
      const key = normalized.hostPort.toLowerCase()
      if (!byHostPort.has(key)) byHostPort.set(key, normalized)
    }
  }
  return { byHost, byHostPort }
}

function parseGitlabPath(
  rawPath: string,
): { namespace: string; repo: string; fullPath: string } | null {
  if (!rawPath || rawPath.includes('?') || rawPath.includes('#')) return null
  const stripped = rawPath.replace(/^\//, '').replace(/\/$/, '')
  if (!stripped) return null
  const segments = stripped.split('/')
  if (segments.length < 2 || segments.length > MAX_GITLAB_PATH_SEGMENTS) return null

  const normalized: string[] = []
  for (let i = 0; i < segments.length; i++) {
    const isLast = i === segments.length - 1
    let segment = segments[i]!
    if (isLast) segment = segment.replace(/\.git$/i, '')
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      segment === '-' ||
      segment.endsWith('.') ||
      (!isLast && /\.git$/i.test(segment)) ||
      !GITLAB_SEGMENT_RE.test(segment)
    ) {
      return null
    }
    normalized.push(segment)
  }

  const repo = normalized[normalized.length - 1]!
  const namespace = normalized.slice(0, -1).join('/')
  return { namespace, repo, fullPath: `${namespace}/${repo}` }
}

/**
 * Parses a gitlab.com or self-hosted GitLab HTTPS, HTTP, or SSH remote URL, including custom
 * ports and multi-level nested subgroup paths (`org/sub1/sub2/repo`). Custom domains without
 * "gitlab" in the hostname are matched against `options.knownHosts`.
 */
export function parseGitlabRemote(
  url: string,
  options?: ParseGitlabRemoteOptions,
): GitLabRepository | null {
  const trimmed = url.trim()
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed)) return null

  let rawHost: string
  let rawPath: string
  let isSsh: boolean
  let schemeForWeb: 'http' | 'https' = 'https'
  let webPort = ''

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase()
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'ssh') return null
    const rest = trimmed.slice(schemeMatch[0].length)
    const pathStart = rest.search(/[/?#]/)
    if (pathStart < 0 || rest[pathStart] !== '/') return null
    const authority = rest.slice(0, pathStart)
    const rawAuthorityPath = rest.slice(pathStart)
    // Reject dot-segments, empty segments, and trailing empty ports before URL normalization.
    if (
      /:\s*$/.test(authority) ||
      rawAuthorityPath.includes('//') ||
      /(?:^|\/)\.\.?(?:\/|$)/.test(rawAuthorityPath)
    ) {
      return null
    }
    const parsed = URL.parse(trimmed)
    if (!parsed || !parsed.hostname || parsed.search !== '' || parsed.hash !== '') return null
    if (parsed.port !== '' && !isValidPort(parsed.port)) return null
    rawHost = parsed.hostname.toLowerCase()
    if (!VALID_HOSTNAME_RE.test(rawHost) || rawHost.length <= 1) return null
    isSsh = scheme === 'ssh'
    schemeForWeb = scheme === 'http' ? 'http' : 'https'
    webPort = isSsh ? '' : parsed.port
    rawPath = parsed.pathname
  } else {
    // Reject local/Windows paths and scp-like forms with backslashes or leading slashes.
    if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.includes('\\') || /^[/.:]/.test(trimmed)) {
      return null
    }
    const scp = /^(?:([^@/:]+)@)?(\[[^\]]+\]|[^@/:]+):(.+)$/.exec(trimmed)
    if (!scp) return null
    rawHost = scp[2]!.toLowerCase()
    if (!VALID_HOSTNAME_RE.test(rawHost) || rawHost.length <= 1) return null
    rawPath = scp[3]!
    if (rawPath.includes('//') || /(?:^|\/)\.\.?(?:\/|$)/.test(rawPath)) return null
    isSsh = true
  }

  const host = canonicalGitlabHost(rawHost)
  if (isExcludedNonGitlabHost(host)) return null

  const { byHost, byHostPort } = indexKnownGitlabHosts(options?.knownHosts)
  const matchedKnown =
    (webPort ? byHostPort.get(`${host}:${webPort}`) : undefined) ?? byHost.get(host)
  if (!isDefaultGitlabHost(host) && !matchedKnown) return null

  const path = parseGitlabPath(rawPath)
  if (!path) return null

  let webOrigin: string
  let glabHost: string
  if (!isSsh) {
    const hostWithPort = webPort ? `${host}:${webPort}` : host
    webOrigin = `${schemeForWeb}://${hostWithPort}`
    glabHost = schemeForWeb === 'https' && !webPort ? host : webOrigin
  } else {
    webOrigin = matchedKnown?.webOrigin ?? `https://${host}`
    glabHost = matchedKnown?.glabHost ?? host
  }

  return {
    host,
    webOrigin,
    glabHost,
    namespace: path.namespace,
    repo: path.repo,
    fullPath: path.fullPath,
    projectPath: path.fullPath,
  }
}

/** Parses a Git remote URL into a normalized GitHub or GitLab hosting-provider descriptor. */
export function parseGitRemote(
  url: string,
  options?: ParseGitlabRemoteOptions,
): GitRemoteHost | null {
  const github = parseGithubRemote(url)
  if (github) {
    return {
      provider: 'github',
      host: 'github.com',
      owner: github.owner,
      repo: github.repo,
      webUrl: `https://github.com/${github.owner}/${github.repo}`,
    }
  }
  const gitlab = parseGitlabRemote(url, options)
  if (gitlab) {
    return {
      provider: 'gitlab',
      ...gitlab,
      webUrl: `${gitlab.webOrigin}/${gitlabFullPath(gitlab)}`,
    }
  }
  return null
}

/** `git version 2.51.2`, `git version 2.39.5 (Apple Git-154)`, `git version 2.43.0.windows.1`. */
export function parseGitVersion(output: string): string | null {
  return /git version (\S+)/.exec(output)?.[1] ?? null
}

/** `gh version 2.98.0 (2026-08-20)`. */
export function parseGhVersion(output: string): string | null {
  return /gh version (\S+)/.exec(output)?.[1] ?? null
}

/** `glab 1.53.0 (2025-02-12)` or `glab version 1.48.0 (2024-10-01)`. */
export function parseGlabVersion(output: string): string | null {
  return /\bglab(?:\s+version)?\s+v?(\d+\.\d+\.\d+\S*)/i.exec(output)?.[1] ?? null
}

/**
 * The signed-in account in `gh auth status` output, which spells it
 * `Logged in to github.com account NAME (...)`, or `as NAME` in older versions. With
 * several accounts, the one marked active wins.
 */
export function parseGhAccount(output: string): string | null {
  const accounts: { name: string; active: boolean }[] = []
  for (const line of output.split(/\r?\n/)) {
    const login = /Logged in to \S+ (?:account|as) (\S+)/.exec(line)
    if (login) accounts.push({ name: login[1]!, active: false })
    else if (/Active account: true/.test(line) && accounts.length > 0) {
      accounts[accounts.length - 1]!.active = true
    }
  }
  return (accounts.find((account) => account.active) ?? accounts[0])?.name ?? null
}

/** True when `gh pr view` failed only because the branch has no pull request. */
export function isNoPullRequestMessage(stderr: string): boolean {
  return /no pull requests? found/i.test(stderr)
}

function statusOfLetter(letter: string): ChangeStatus {
  switch (letter) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'typechange'
    case 'U':
      return 'conflicted'
    default:
      return 'modified'
  }
}

/** Parses `--name-status -z`: a status record (`M`, `R100`, ...), then one path, or two for a rename or copy. */
export function parseNameStatus(output: string): ChangedFile[] {
  const records = output.split('\0')
  const files: ChangedFile[] = []
  for (let i = 0; i < records.length; i++) {
    const code = records[i]!.trim()
    if (!/^[A-Z]\d*$/.test(code)) continue
    const status = statusOfLetter(code[0]!)
    if (status === 'renamed' || status === 'copied') {
      const oldPath = records[++i]
      const path = records[++i]
      if (oldPath && path) files.push({ path, oldPath, status, insertions: null, deletions: null })
    } else {
      const path = records[++i]
      if (path) files.push({ path, oldPath: null, status, insertions: null, deletions: null })
    }
  }
  return files
}

export interface NumstatEntry {
  path: string
  /** Null for a binary file. */
  insertions: number | null
  deletions: number | null
}

/** Parses `--numstat -z`; a rename's record has an empty path followed by the old and new paths. */
export function parseNumstat(output: string): NumstatEntry[] {
  const records = output.split('\0')
  const entries: NumstatEntry[] = []
  for (let i = 0; i < records.length; i++) {
    const match = /^\n?(-|\d+)\t(-|\d+)\t(.*)$/s.exec(records[i]!)
    if (!match) continue
    let path = match[3]!
    if (path === '') {
      i += 2
      path = records[i] ?? ''
    }
    if (!path) continue
    const binary = match[1] === '-'
    entries.push({
      path,
      insertions: binary ? null : Number(match[1]),
      deletions: binary ? null : Number(match[2]),
    })
  }
  return entries
}

/** Adds the line counts of `numstat` to the files they name. */
export function withLineCounts(files: ChangedFile[], numstat: NumstatEntry[]): ChangedFile[] {
  const counts = new Map(numstat.map((entry) => [entry.path, entry]))
  return files.map((file) => {
    if (file.status === 'untracked') return file
    const count = counts.get(file.path)
    return count ? { ...file, insertions: count.insertions, deletions: count.deletions } : file
  })
}

/** Normalizes a repository-relative path for case- and Unicode-normalization alias matching. */
export function foldGitPath(path: string): string {
  return path.normalize('NFD').toLowerCase()
}

export interface PorcelainFiles {
  /** In git's order. */
  files: ChangedFile[]
  /** The paths of `files` that are submodules, whatever their status. */
  submodules: Set<string>
  /**
   * Non-submodule paths that simultaneously have a staged deletion (`1 D.`) in the index and an
   * exact same-path untracked file (`?`) in the working tree (e.g. after `git rm --cached`).
   */
  stagedDeletedWithUntracked: Set<string>
  /**
   * Non-submodule staged deletions (`1 D.`) mapped to non-directory untracked paths (`?`) sharing
   * the same case/Unicode-folded path (exact matches and potential filesystem aliases). Callers
   * must verify non-exact aliases against disk before treating them as the same directory entry.
   */
  stagedDeletedUntrackedCandidates: Map<string, string[]>
}

/** Lists the changed files of `git status --porcelain=v2 -z`. */
export function parsePorcelainFiles(output: string): PorcelainFiles {
  const records = output.split('\0')
  const files: ChangedFile[] = []
  const submodules = new Set<string>()
  const stagedDeleted = new Set<string>()
  const untracked = new Set<string>()
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    // A 1, 2 or u record's <sub> field reads "S<c><m><u>" for a submodule, "N..." otherwise.
    const submodule = record[5] === 'S'
    switch (record[0]) {
      case '1': {
        // 1 XY sub mH mI mW hH hI path
        const path = fieldsAfter(record, 8)
        const xy = record.slice(2, 4)
        const status = xy.includes('A')
          ? 'added'
          : xy.includes('D')
            ? 'deleted'
            : xy.includes('T')
              ? 'typechange'
              : 'modified'
        if (path) {
          files.push({ path, oldPath: null, status, insertions: null, deletions: null })
          if (submodule) submodules.add(path)
          else if (xy === 'D.') stagedDeleted.add(path)
        }
        break
      }
      case '2': {
        // 2 XY sub mH mI mW hH hI Xscore path, then the original path as its own record
        const path = fieldsAfter(record, 9)
        const oldPath = records[++i] ?? null
        const status = record[2] === 'C' || record[3] === 'C' ? 'copied' : 'renamed'
        if (path) {
          files.push({ path, oldPath, status, insertions: null, deletions: null })
          if (submodule) submodules.add(path)
        }
        break
      }
      case 'u': {
        // u XY sub m1 m2 m3 mW h1 h2 h3 path
        const path = fieldsAfter(record, 10)
        if (path) {
          files.push({
            path,
            oldPath: null,
            status: 'conflicted',
            insertions: null,
            deletions: null,
          })
          if (submodule) submodules.add(path)
        }
        break
      }
      case '?':
        if (record.length > 2) {
          const path = record.slice(2)
          files.push({
            path,
            oldPath: null,
            status: 'untracked',
            insertions: null,
            deletions: null,
          })
          if (!path.endsWith('/')) untracked.add(path)
        }
        break
    }
  }
  const stagedDeletedWithUntracked = new Set<string>()
  const stagedDeletedUntrackedCandidates = new Map<string, string[]>()
  if (stagedDeleted.size > 0 && untracked.size > 0) {
    const untrackedByFolded = new Map<string, string[]>()
    for (const path of untracked) {
      const folded = foldGitPath(path)
      const bucket = untrackedByFolded.get(folded)
      if (bucket) bucket.push(path)
      else untrackedByFolded.set(folded, [path])
    }
    for (const path of stagedDeleted) {
      if (untracked.has(path)) stagedDeletedWithUntracked.add(path)
      const candidates = untrackedByFolded.get(foldGitPath(path))
      if (candidates) stagedDeletedUntrackedCandidates.set(path, [...candidates])
    }
  }
  return { files, submodules, stagedDeletedWithUntracked, stagedDeletedUntrackedCandidates }
}

export interface HeadFile {
  oid: string
  /** Six octal digits: `100644` and `100755` are files, `120000` is a symbolic link. */
  mode: string
}

/**
 * The file `path` is in `HEAD`, as `git status --porcelain=v2 -z --untracked-files=all` tells:
 * null when `HEAD` has no file there, undefined when the output does not say.
 */
export function headFileOf(output: string, path: string): HeadFile | null | undefined {
  const records = output.split('\0')
  let untracked = false
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (record === `? ${path}`) untracked = true
    // A file renamed in the index is still in `HEAD`, and a new one may have its old name.
    else if (record.startsWith('2 ') && records[++i] === path) return undefined
    // 1 XY sub mH mI mW hH hI path
    else if (record.startsWith('1 ') && fieldsAfter(record, 8) === path) {
      const fields = record.split(' ', 8)
      const mode = fields[3]!
      return mode.startsWith('1') && mode !== '160000' ? { oid: fields[6]!, mode } : null
    }
  }
  return untracked ? null : undefined
}

export interface PorcelainEntries {
  /** The git records of the changed tracked paths, each with the original path of a rename. */
  records: string[]
  /** The paths of those records, relative to the repository root. */
  paths: string[]
  /** The untracked files git lists, and the untracked folders it lists as one entry each. */
  untrackedPaths: string[]
  folders: string[]
}

/**
 * Splits `git status --porcelain=v2 -z` into what tells an edit from another: the records of
 * tracked changes, which carry the status, modes and blob ids, and the paths to look at.
 */
export function parsePorcelainEntries(output: string): PorcelainEntries {
  const records = output.split('\0')
  const result: PorcelainEntries = { records: [], paths: [], untrackedPaths: [], folders: [] }
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    switch (record[0]) {
      case '1':
      case 'u': {
        const path = fieldsAfter(record, record[0] === '1' ? 8 : 10)
        result.records.push(record)
        if (path) result.paths.push(path)
        break
      }
      case '2': {
        const path = fieldsAfter(record, 9)
        result.records.push(record, records[++i] ?? '')
        if (path) result.paths.push(path)
        break
      }
      case '?': {
        const path = record.slice(2)
        if (path.endsWith('/')) result.folders.push(path)
        else if (path) result.untrackedPaths.push(path)
        break
      }
    }
  }
  return result
}

// The rest of a record after `count` space-separated fields; a path may hold spaces.
function fieldsAfter(record: string, count: number): string | null {
  let at = 0
  for (let n = 0; n < count; n++) {
    at = record.indexOf(' ', at)
    if (at < 0) return null
    at++
  }
  return record.slice(at) || null
}

export interface CommitHeader {
  oid: string
  parents: string[]
  authorName: string
  authorEmail: string
  /** Co-authors parsed from trailing `Co-authored-by: Name <email>` trailers. */
  coAuthors: CommitCoAuthor[]
  /** Seconds since the epoch. */
  time: number
  subject: string
  body: string
}

const OID_RE = /^[0-9a-f]{40,64}$/
const CO_AUTHORED_BY_RE = /^co-authored-by\s*:\s*(.+)$/i
// Standard Git trailer lines: `Token: value`, `Token #123`, or `(cherry picked from commit ...)`.
const TRAILER_LINE_RE =
  /^(?:[A-Za-z][A-Za-z0-9-]*\s*:\s*\S.*|[A-Za-z][A-Za-z0-9-]*\s+#\d+.*|\(cherry picked from commit [0-9a-f]+\))$/i
const CO_AUTHOR_IDENTITY_RE = /^(.*?)<\s*([^<>\s@]+@[^<>\s@]+)\s*>\s*$/

function parseCoAuthorTrailer(line: string): CommitCoAuthor | null {
  const match = CO_AUTHORED_BY_RE.exec(line.trim())
  if (!match) return null
  const identity = CO_AUTHOR_IDENTITY_RE.exec(match[1]!.trim())
  if (!identity) return null
  const email = identity[2]!.trim()
  let name = identity[1]!.trim()
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1).trim()
  }
  if (!name || !email) return null
  return { name, email }
}

/**
 * Extracts `Co-authored-by: Name <email>` trailers from the commit message's trailing trailer
 * block in order, omitting the commit author's own e-mail and repeats (compared case-insensitively),
 * and returns the message body with those trailer lines removed.
 */
export function parseCommitCoAuthors(
  rawBody: string,
  authorEmail: string,
): { body: string; coAuthors: CommitCoAuthor[] } {
  const normalized = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')

  let paraEnd = lines.length - 1
  while (paraEnd >= 0 && lines[paraEnd]!.trim() === '') paraEnd--
  if (paraEnd < 0) return { body: '', coAuthors: [] }

  let paraStart = paraEnd
  while (paraStart > 0 && lines[paraStart - 1]!.trim() !== '') paraStart--

  let trailerStart = paraEnd + 1
  let idx = paraEnd
  while (idx >= paraStart) {
    let head = idx
    while (head > paraStart && /^[ \t]+\S/.test(lines[head]!)) head--
    const trimmed = lines[head]!.trim()
    if (CO_AUTHORED_BY_RE.test(trimmed) || TRAILER_LINE_RE.test(trimmed)) {
      trailerStart = head
      idx = head - 1
      continue
    }
    break
  }

  if (trailerStart > paraEnd) {
    return { body: normalized.trim(), coAuthors: [] }
  }

  const seenEmails = new Set<string>()
  const normalizedAuthor = authorEmail.trim().toLowerCase()
  if (normalizedAuthor) seenEmails.add(normalizedAuthor)

  const coAuthors: CommitCoAuthor[] = []
  const strippedIndices = new Set<number>()

  for (let i = trailerStart; i <= paraEnd; i++) {
    const parsed = parseCoAuthorTrailer(lines[i]!)
    if (!parsed) continue
    strippedIndices.add(i)
    const key = parsed.email.toLowerCase()
    if (seenEmails.has(key)) continue
    seenEmails.add(key)
    coAuthors.push(parsed)
  }

  if (strippedIndices.size === 0) {
    return { body: normalized.trim(), coAuthors: [] }
  }

  const kept = lines.filter((_, i) => !strippedIndices.has(i))
  return {
    body: kept.join('\n').trim(),
    coAuthors,
  }
}

/**
 * Extracts the commit OID for `expectedRef` from
 * `git for-each-ref --format=%(refname)%00%(objecttype)%00%(objectname)%00%(symref)`.
 * Requires an exact case-sensitive refname match (preventing prefix and case-folded collisions)
 * and ignores symbolic refs and non-commit objects.
 */
export function parseExactCommitRefOid(output: string, expectedRef: string): string | null {
  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line) continue
    const [refname = '', objectType = '', oid = '', symref = ''] = line.split('\0')
    if (refname === expectedRef && objectType === 'commit' && symref === '' && OID_RE.test(oid)) {
      return oid
    }
  }
  return null
}

function parseParentOids(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  return trimmed.split(/\s+/).filter((oid) => OID_RE.test(oid))
}

/** Parses `git show -s --format=%H%x00%P%x00%an%x00%ae%x00%at%x00%B`. */
export function parseCommitHeader(output: string): CommitHeader | null {
  const [oid, parentsRaw, authorName, authorEmail, time, ...rest] = output.split('\0')
  if (!oid || !OID_RE.test(oid.trim())) return null
  const message = rest.join('\0').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  const newline = message.indexOf('\n')
  const trimmedEmail = (authorEmail ?? '').trim()
  const rawBody = newline < 0 ? '' : message.slice(newline + 1)
  const { body, coAuthors } = parseCommitCoAuthors(rawBody, trimmedEmail)
  return {
    oid: oid.trim(),
    parents: parseParentOids(parentsRaw ?? ''),
    authorName: authorName ?? '',
    authorEmail: trimmedEmail,
    coAuthors,
    time: Number(time) || 0,
    subject: newline < 0 ? message : message.slice(0, newline).trim(),
    body,
  }
}

export interface GraphLogEntry {
  oid: string
  parents: string[]
  authorName: string
  authorEmail: string
  /** Co-authors parsed from trailing `Co-authored-by: Name <email>` trailers. */
  coAuthors: CommitCoAuthor[]
  /** Seconds since the epoch. */
  time: number
  subject: string
  /** Populated when the log format includes `--shortstat` after `\x1f`. */
  insertions?: number
  deletions?: number
}

/**
 * Parses `git log --format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%b%x1e` (or the 6-field form
 * without `%b`, or the `%x1e...%x1f` form followed by `--shortstat`).
 */
export function parseBranchGraphLog(output: string): GraphLogEntry[] {
  const entries: GraphLogEntry[] = []
  for (const rawRecord of output.split('\x1e')) {
    const record = rawRecord.replace(/^\r?\n+|\r?\n+$/g, '')
    if (!record) continue
    const statSep = record.lastIndexOf('\x1f')
    const metaPart = statSep >= 0 ? record.slice(0, statSep) : record
    const statPart = statSep >= 0 ? record.slice(statSep + 1) : null
    const [oid, parentsRaw, authorName, authorEmail, time, subject = '', ...bodyRest] =
      metaPart.split('\0')
    if (!oid || !OID_RE.test(oid.trim()) || time === undefined) continue
    const trimmedEmail = (authorEmail ?? '').trim()
    const rawBody = bodyRest.length > 0 ? bodyRest.join('\0') : ''
    const { coAuthors } = rawBody ? parseCommitCoAuthors(rawBody, trimmedEmail) : { coAuthors: [] }
    const stats = statPart !== null ? parseShortstat(statPart) : null
    entries.push({
      oid: oid.trim(),
      parents: parseParentOids(parentsRaw ?? ''),
      authorName: authorName ?? '',
      authorEmail: trimmedEmail,
      coAuthors,
      time: Number(time) || 0,
      subject: subject.replace(/\r$/, ''),
      ...(stats !== null ? { insertions: stats.insertions, deletions: stats.deletions } : {}),
    })
  }
  return entries
}

const REF_KIND_ORDER: Record<BranchGraphRefKind, number> = {
  head: 0,
  local: 1,
  remote: 2,
  tag: 3,
}

function compareGraphRefs(a: BranchGraphRef, b: BranchGraphRef): number {
  if (a.current !== b.current) return a.current ? -1 : 1
  const kindDiff = REF_KIND_ORDER[a.kind] - REF_KIND_ORDER[b.kind]
  if (kindDiff !== 0) return kindDiff
  return a.name.localeCompare(b.name)
}

function matchRemoteName(remoteRefRest: string, sortedRemotes: readonly string[]): string {
  for (const remote of sortedRemotes) {
    if (remoteRefRest.startsWith(`${remote}/`)) return remote
  }
  const slash = remoteRefRest.indexOf('/')
  return slash > 0 ? remoteRefRest.slice(0, slash) : remoteRefRest
}

/**
 * Parses `git for-each-ref` output formatted with
 * `%(refname)%00%(objectname)%00%(*objectname)%00%(symref)%00` (optionally followed by
 * `%(upstream)%00%(upstream:trackshort)%00`) for `refs/heads`, `refs/remotes`, and `refs/tags`,
 * grouping refs by their target commit OID.
 */
export function parseBranchGraphRefs(
  output: string,
  currentBranch: string | null,
  detachedHeadOid: string | null,
  remotes: readonly string[] = [],
): Map<string, BranchGraphRef[]> {
  const byOid = new Map<string, BranchGraphRef[]>()
  const pushRef = (oid: string, ref: BranchGraphRef): void => {
    const list = byOid.get(oid)
    if (list) list.push(ref)
    else byOid.set(oid, [ref])
  }

  interface ParsedRemoteRef {
    fullRef: string
    name: string
    remote: string
    branch: string
    targetOid: string
  }

  const sortedRemotes = [...remotes].sort((a, b) => b.length - a.length)
  const localByName = new Map<string, string>()
  const coveredRemoteRefs = new Set<string>()
  const upstreamByLocal = new Map<string, { upstream: string; localOid: string }>()
  const parsedRemotes: ParsedRemoteRef[] = []

  for (const rawRecord of output.split(/\0\r?\n/)) {
    const record = rawRecord.replace(/^\r?\n+/, '')
    if (!record) continue
    const [refname = '', oid = '', peeledOid = '', symref = '', upstream = '', trackShort = ''] =
      record.split('\0')
    if (symref !== '') continue
    const targetOid = (peeledOid || oid).trim()
    if (!OID_RE.test(targetOid)) continue

    if (refname.startsWith('refs/heads/')) {
      const name = refname.slice('refs/heads/'.length)
      localByName.set(name, targetOid)
      pushRef(targetOid, { name, kind: 'local', current: name === currentBranch })
      if (upstream.startsWith('refs/remotes/')) {
        if (trackShort === '=' || trackShort === '>') {
          coveredRemoteRefs.add(upstream)
        } else {
          upstreamByLocal.set(upstream, { upstream, localOid: targetOid })
        }
      }
    } else if (refname.startsWith('refs/remotes/')) {
      const name = refname.slice('refs/remotes/'.length)
      const remote = matchRemoteName(name, sortedRemotes)
      const branch = name.startsWith(`${remote}/`) ? name.slice(remote.length + 1) : name
      parsedRemotes.push({ fullRef: refname, name, remote, branch, targetOid })
    } else if (refname.startsWith('refs/tags/')) {
      const name = refname.slice('refs/tags/'.length)
      pushRef(targetOid, { name, kind: 'tag', current: false })
    }
  }

  const remoteCount =
    remotes.length > 0 ? remotes.length : new Set(parsedRemotes.map((entry) => entry.remote)).size

  for (const entry of parsedRemotes) {
    const tracked = upstreamByLocal.get(entry.fullRef)
    const covered =
      coveredRemoteRefs.has(entry.fullRef) ||
      (tracked !== undefined && tracked.localOid === entry.targetOid) ||
      (remoteCount <= 1 && localByName.get(entry.branch) === entry.targetOid)
    pushRef(entry.targetOid, {
      name: entry.name,
      kind: 'remote',
      current: false,
      remote: entry.remote,
      ...(covered ? { coveredByLocal: true } : {}),
    })
  }

  if (detachedHeadOid && OID_RE.test(detachedHeadOid)) {
    pushRef(detachedHeadOid, { name: 'HEAD', kind: 'head', current: true })
  }

  for (const list of byOid.values()) list.sort(compareGraphRefs)
  return byOid
}

export interface AuthoredLogLine extends LogLine {
  author: string
}

/** Parses `git log --format=%H%x00%s%x00%at%x00%an`, one commit per line. */
export function parseAuthoredLog(output: string): AuthoredLogLine[] {
  const lines: AuthoredLogLine[] = []
  for (const line of output.split('\n')) {
    const [oid, subject, time, author] = line.split('\0')
    if (!oid || subject === undefined || time === undefined) continue
    lines.push({
      oid,
      subject: subject.replace(/\r$/, ''),
      time: Number(time) || 0,
      author: (author ?? '').replace(/\r$/, ''),
    })
  }
  return lines
}
