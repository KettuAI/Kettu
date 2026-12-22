// Publishing from a public GitHub repository: one download, pinned to its commit, that the items
// are listed from, checked from and published from. Nothing here signs in to GitHub.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { PublishPlan } from '@shared/agent-host'
import type { GithubAccess, SourceFollow } from '@shared/market-publish'
import { HostError } from '../errors'
import { githubItem, type GithubItem } from './github-fields'
import {
  latestRelease,
  releaseAt,
  repositoryInfo,
  type RepositoryInfo,
  type RepositoryRelease,
} from './github-tree'
import {
  archiveUrl,
  discoverPublishItems,
  INSPECT_TAR_LIMITS,
  parseGithubInput,
  type ParsedGithubInput,
} from './inspect'
import type { PublishStaging } from './publish-staging'
import { downloadTarball, readTarball, type Tarball } from './tarball'

const ARCHIVE = 'repository.tar.gz'

/** What a download's items share: the archive, and what GitHub says of the repository. */
interface Snapshot {
  tarball: Tarball
  info: RepositoryInfo | null
  release: RepositoryRelease | null
}

export interface GithubPublishDeps {
  staging: PublishStaging
  appVersion: string
  check(folder: string, github: GithubItem): Promise<PublishPlan>
  /** What stands between the account and publishing a repository; without it, every one is a copy. */
  access?(repository: string): Promise<GithubAccess>
  fetcher?: typeof fetch
}

interface PlanRequest {
  url: string
  subpath?: string
  commit?: string
  follow?: SourceFollow
}

/** What a staged item is published as, beside its files. */
type Following = Pick<GithubItem, 'follow' | 'branch' | 'draft'>

export class GithubPublish {
  /** The last repository with several items, kept on disk until one of them is picked. */
  private held: (Omit<Snapshot, 'tarball'> & { key: string; dir: string }) | null = null

  constructor(private readonly deps: GithubPublishDeps) {}

  /**
   * Checks the item at an address, or lists those of a repository with several. `subpath` picks
   * one of them, and `commit` is the one they were listed at. Where the service can bring new
   * versions, the latest release is read unless the address or `follow` says otherwise.
   */
  async plan(request: PlanRequest, draft: GithubItem['draft'] = null): Promise<PublishPlan> {
    const parsed = parseGithubInput(request.url)
    if (!parsed) {
      throw new HostError('invalid_params', 'Enter a valid GitHub repository URL or owner/repo.')
    }
    let source = parsed
    let access: GithubAccess | null = null
    if (request.subpath === undefined && this.deps.access) {
      const found = await this.deps.access(`${parsed.owner}/${parsed.repo}`)
      if (found.state !== 'unsupported' && found.state !== 'unknown') access = found
      if (access && !parsed.ref && request.follow !== 'branch') {
        const latest = await latestRelease(parsed, this.deps.fetcher).catch(() => null)
        if (latest) source = { ...parsed, ref: latest.tag, tag: latest.tag }
      }
    }
    const follow = request.follow ?? (access ? (source.tag ? 'release' : 'branch') : null)
    const following: Following = {
      follow,
      branch: follow === 'branch' && !/^[0-9a-f]{40}$/.test(source.ref ?? '') ? source.ref : null,
      draft,
    }
    const { gz, ...snapshot } = await this.snapshot(source, request.commit ?? null)
    const { tarball } = snapshot
    const { owner, repo } = source
    const at = tarball.commit?.slice(0, 7) ?? source.ref
    const from = (subpath: string): Pick<PublishPlan, 'sourceLabel' | 'github'> => ({
      sourceLabel: `github.com/${owner}/${repo}${at ? `@${at}` : ''}`,
      github: {
        owner,
        repo,
        ref: source.ref,
        commit: tarball.commit,
        canonicalUrl: source.canonicalUrl,
        subpath,
        ...(source.tag ? { tag: source.tag } : {}),
        ...(access ? { access } : {}),
        ...(follow ? { follow } : {}),
      },
    })
    if (request.subpath !== undefined) {
      const subpath = request.subpath.replace(/^\/+|\/+$/g, '')
      const only =
        source.path === '' &&
        (await discoverPublishItems(tarball, source, this.deps.appVersion)).length === 1
      const plan = await this.staged(source, snapshot, subpath, only, following)
      return { ...plan, ...from(subpath) }
    }
    const items = await discoverPublishItems(tarball, source, this.deps.appVersion)
    // With something to choose about the listing, a single item waits in the list too.
    if (items.length > 1 || (access && items.length === 1)) {
      if (gz && tarball.commit) await this.hold(keyOf(source, tarball.commit), gz, snapshot)
      return {
        ask: null,
        problems: [],
        candidates: items.map((item) => ({
          kind: item.kind,
          name: item.name,
          slug: item.slug ?? null,
          version: item.version,
          description: item.description,
          subpath: item.subpath,
        })),
        ...from(source.path),
      }
    }
    const subpath = items[0]?.subpath ?? source.path
    // A folder's address says nothing of what else the repository holds.
    const only = source.path === ''
    return { ...(await this.staged(source, snapshot, subpath, only, following)), ...from(subpath) }
  }

  /** The repository at `commit`, from the download it was listed from while that is kept. */
  private async snapshot(
    source: ParsedGithubInput,
    commit: string | null,
  ): Promise<Snapshot & { gz: Buffer | null }> {
    const { held } = this
    if (commit && held?.key === keyOf(source, commit)) {
      const gz = await readFile(path.join(held.dir, ARCHIVE)).catch(() => null)
      if (gz) {
        // The same commit may have been listed from the branch, or from another release.
        const release =
          held.release && held.release.tag === source.tag
            ? held.release
            : await this.release(source)
        const tarball = await readTarball(gz, INSPECT_TAR_LIMITS)
        return { tarball, info: held.info, release, gz: null }
      }
    }
    const url = archiveUrl(commit ? { ...source, ref: commit, tag: null } : source)
    const { fetcher } = this.deps
    const [gz, info, release] = await Promise.all([
      downloadTarball(url, INSPECT_TAR_LIMITS, fetcher),
      // Both only fill what the files leave out, and GitHub limits how often it is asked.
      repositoryInfo(source, fetcher).catch(() => null),
      this.release(source),
    ])
    const tarball = await readTarball(gz, INSPECT_TAR_LIMITS)
    if (commit && tarball.commit !== commit) {
      throw new HostError('conflict', 'GitHub sent another commit than the one asked for.')
    }
    return { tarball, info, release, gz }
  }

  private async release(source: ParsedGithubInput): Promise<RepositoryRelease | null> {
    if (!source.tag) return null
    return releaseAt(source, source.tag, this.deps.fetcher).catch(() => null)
  }

  private async hold(key: string, gz: Buffer, { info, release }: Snapshot): Promise<void> {
    const old = this.held
    const dir = await this.deps.staging.stageFiles([{ path: ARCHIVE, data: gz }])
    this.held = { key, dir, info, release }
    if (old) await this.deps.staging.discard(old.dir)
  }

  /** Stages one item of the download and checks it; a copy nothing can come of goes again. */
  private async staged(
    source: ParsedGithubInput,
    { tarball, info, release }: Snapshot,
    subpath: string,
    only: boolean,
    following: Following,
  ): Promise<PublishPlan> {
    const { staging } = this.deps
    const { dir, target } = await this.stage(tarball, subpath)
    try {
      const { owner, repo, tag } = source
      const item = githubItem(tarball, {
        repository: { owner, repo },
        tag,
        subpath,
        only,
        info,
        release,
        ...following,
      })
      staging.keepGithub(dir, item)
      const plan = await this.deps.check(target, item)
      if (plan.ask || plan.convertible) return { ...plan, stagedPath: target }
      await staging.discard(dir)
      return plan
    } catch (error) {
      await staging.discard(dir)
      throw error
    }
  }

  private async stage(tarball: Tarball, subpath: string): Promise<{ dir: string; target: string }> {
    const { staging } = this.deps
    const file = subpath === '' ? undefined : tarball.files.find((each) => each.path === subpath)
    if (!file) {
      const prefix = subpath === '' ? '' : `${subpath}/`
      const themeOnly = tarball.files.some((each) => each.path === `${prefix}theme.json`)
      const dir = await staging.stageTarballFolder(tarball, subpath, undefined, { themeOnly })
      return { dir, target: dir }
    }
    const lower = file.path.toLowerCase()
    if (lower.endsWith('.mcpb')) {
      const name = path.posix.basename(file.path)
      const dir = await staging.stageSingleFile(name, file.data)
      return { dir, target: path.join(dir, name) }
    }
    const name = /\.ya?ml$/.test(lower)
      ? 'workflow.yaml'
      : lower.endsWith('.json')
        ? 'theme.json'
        : null
    if (!name) {
      throw new HostError('invalid_params', `Unsupported file in repository: ${subpath}`)
    }
    const dir = await staging.stageSingleFile(name, file.data)
    return { dir, target: dir }
  }
}

const keyOf = ({ owner, repo }: ParsedGithubInput, commit: string): string =>
  `${owner}/${repo}@${commit}`.toLowerCase()
