// The repositories of the user's projects and sessions, through the service the Git panel uses.

import { branchFormatProblem } from '@shared/branch-name'
import {
  GITHUB_PULL_REQUEST_URL,
  isValidStashOid,
  isValidStashRef,
  MAX_STASH_MESSAGE_LENGTH,
  MERGE_METHODS,
  type GitOperation,
  type GitStatus,
  type MergeBlocker,
  type PullRequest,
  type PushTarget,
} from '@shared/git'
import type { PluginHostParts } from '../../host/plugin-domains'
import { flag, oneOf, options, optionalText, text, whole, type Args } from '../args'
import type { PluginApiCall, PluginCallContext, PluginDomain } from '../call'
import type { GitServiceApi } from '../../git/api'
import {
  branchesShape,
  changeShape,
  commitShape,
  pullRequestShape,
  statusShape,
  withoutSignIns,
} from '../git-shapes'
import { insideGitFolder } from '../git-folder'
import { placeEngine, type PlaceEngine } from '../place-engine'
import { CONTENT_JSON_CHARS } from '../place-files'
import { PATH_CHARS, PLACE_KEYS, type Spot } from '../places'
import { PROTECTED_MESSAGE } from '../protected-paths'

const READ = 'git.read'
const WRITE = 'git.write'
const PATHS_MAX = 5_000
const LOG_CHARS = 20_000
const MESSAGE_CHARS = 100_000
const TITLE_CHARS = 1_000
const BODY_CHARS = 200_000
const PAGE_DEFAULT = 500
const PAGE_MAX = 2_000
const COMMITS_DEFAULT = 50
const COMMITS_MAX = 200

const NO_PUSH: Readonly<Record<Exclude<PushTarget['kind'], 'remote'>, string>> = {
  noRemote: 'The repository has no remote to push to',
  unknownRemote: 'The repository has several remotes: name the one to push to with remote',
  localUpstream: 'The branch follows another branch of this repository, not one on a remote',
  otherName: "The branch follows one of another name, which Git's settings do not push to",
}

const BLOCKED: Readonly<Record<MergeBlocker, string>> = {
  notOpen: 'it is not open',
  draft: 'it is a draft',
  conflicts: 'it has conflicts with its base',
  checksFailed: 'a required check failed',
  checksPending: 'a required check has not finished',
  checksUnknown: 'the state of its checks is not known',
  changesRequested: 'a reviewer asked for changes',
  reviewRequired: 'it needs a review',
  discussions: 'it has discussions that are not resolved',
  behind: 'its branch is behind its base',
  permission: 'the user may not merge it',
  queued: 'it is already in the merge queue',
  queue: 'the repository merges through a queue',
  methods: 'the repository allows no way to merge it',
  blocked: 'a rule of the repository stops it',
  unknown: 'the hosting service has not worked out whether it can be; try again shortly',
}

export type GitDomainParts = Pick<
  PluginHostParts,
  | 'platform'
  | 'homeDir'
  | 'userDataPath'
  | 'projects'
  | 'sessions'
  | 'agents'
  | 'env'
  | 'git'
  | 'pluginHost'
  | 'redact'
  | 'tell'
>

/** A repository a call works on. */
interface Repository {
  git: GitServiceApi
  o: Readonly<Args>
  folder: string
  spot: Spot
  title: string
}

export function gitDomain(parts: () => GitDomainParts): PluginDomain {
  let made: PlaceEngine | null = null
  const engine = (): PlaceEngine => (made ??= placeEngine(parts))

  /** Finds the repository a call names, and runs it with the errors a plugin may see. */
  const call = (
    permission: string,
    keys: readonly string[],
    run: (repository: Repository, context: PluginCallContext) => Promise<unknown>,
  ): PluginApiCall => ({
    permission,
    run: async (context, args) => {
      const o = options(args[0], [...PLACE_KEYS, 'in', ...keys])
      const { git } = parts()
      if (!git) throw new Error('Git is not available on this computer')
      // `path` names a file in several calls, so the repository below a project goes by `in`.
      const place = { project: o.project, session: o.session, path: o.in }
      if (o.project === undefined && o.session === undefined) {
        throw new Error('Name a project or a session')
      }
      const spot = await engine().places.spot(place, [], { whole: true })
      const folder = await engine().paths.existing(spot)
      // Its settings, which name programs Git runs, may have come with the project's files.
      if (await insideGitFolder(folder, parts().platform)) {
        throw new Error("This is a repository's own folder: name one that has its files")
      }
      const title = spot.path === '' ? spot.place!.title : `${spot.place!.title}/${spot.path}`
      try {
        return await run({ git, o, folder, spot, title }, context)
      } catch (error) {
        // Without its cause, whose text was not cleaned.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(clean(error instanceof Error ? error.message : String(error)))
      }
    },
  })
  const clean = (value: string): string => parts().redact(withoutSignIns(value)).slice(0, LOG_CHARS)

  const statusOf = async ({ git, folder }: Repository): Promise<GitStatus> => {
    const status = await git.status(folder)
    if (!status.repo) throw new Error('This folder is not in a Git repository')
    return status
  }
  const shape = (status: GitStatus, folder: string) => statusShape(status, folder, parts().platform)

  /** The current branch's pull request; without a sign-in nobody knows whether there is one. */
  const pullRequestOf = async (
    { git, folder }: Repository,
    status: GitStatus,
  ): Promise<PullRequest | null> => {
    const pr = await git.currentPullRequest(folder)
    if (pr || !(status.remote?.github || status.remote?.gitlab)) return pr
    const { gh, glab } = await git.tools()
    const [site, state] = status.remote.github ? ['GitHub', gh.state] : ['GitLab', glab?.state]
    if (state === 'ready') return null
    throw new Error(
      `The user is not signed in to ${site} in Kettu, so its pull requests are not known`,
    )
  }

  /** Notes a change the plugin made, and answers with the state after it. */
  const changed = (
    { folder, title }: Repository,
    context: PluginCallContext,
    what: string,
    { status, log }: GitOperation,
  ) => {
    context.record?.({ kind: 'git', target: `${title}: ${what}` })
    return { status: shape(status, folder), log: clean(log.slice(-LOG_CHARS)) }
  }

  const calls: Record<string, PluginApiCall> = {
    'git.status': call(READ, [], async ({ git, folder, title }, context) => {
      const status = shape(await git.status(folder), folder)
      if (status) context.record?.({ kind: 'file-read', target: title })
      return status
    }),
    'git.branches': call(READ, [], async (repository, context) => {
      await statusOf(repository)
      const { git, folder, title } = repository
      context.record?.({ kind: 'file-read', target: title })
      return branchesShape(await git.branches(folder))
    }),
    'git.changes': call(READ, ['commit', 'limit', 'cursor'], async (repository, context) => {
      await statusOf(repository)
      const { git, folder, o, title } = repository
      const commit = commitOf(o, 'commit')
      const limit = whole(o, 'limit', 1, PAGE_MAX, PAGE_DEFAULT)
      const from = cursorOf(o)
      const all =
        commit === undefined ? await git.changes(folder) : (await git.commit(folder, commit)).files
      context.record?.({ kind: 'file-read', target: title })
      const files = all.slice(from, from + limit).map(changeShape)
      const next = from + files.length
      return { files, nextCursor: next < all.length ? String(next) : null }
    }),
    'git.diff': call(READ, ['path', 'oldPath', 'commit'], async (repository, context) => {
      const { repo } = await statusOf(repository)
      const { git, folder, o, title, spot } = repository
      const path = repositoryPath(text(o, 'path', PATH_CHARS), 'path')
      const oldPath = optionalText(o, 'oldPath', PATH_CHARS)
      // As closed as to the file calls: the home folder can be a repository too.
      const { paths } = engine()
      const look = await paths.closed.look()
      for (const file of [path, ...(oldPath === undefined ? [] : [oldPath])]) {
        if (await look.closes(paths.p.join(repo!.root, file), spot.place?.root ?? null)) {
          throw new Error(`${file} ${PROTECTED_MESSAGE}`)
        }
      }
      const commit = commitOf(o, 'commit')
      if (commit === undefined) {
        // Only what Git says has changed: not a file it ignores, nor one of its own.
        const change = (await git.changes(folder)).find((file) => file.path === path)
        if (!change) throw new Error(`${path} has not changed`)
      }
      const diff = await git.fileDiff(
        folder,
        path,
        oldPath === undefined ? null : repositoryPath(oldPath, 'oldPath'),
        commit ?? null,
      )
      context.record?.({ kind: 'file-read', target: `${title}/${path}` })
      const answer = {
        path,
        before: diff.oldText,
        after: diff.newText,
        patch: diff.patch ?? null,
        binary: diff.binary,
        tooLarge: diff.tooLarge,
      }
      // Both sides have to cross at once; a file this large is read in parts instead.
      return JSON.stringify(answer).length <= CONTENT_JSON_CHARS
        ? answer
        : { ...answer, before: null, after: null, patch: null, tooLarge: true }
    }),
    'git.log': call(READ, ['all', 'limit', 'cursor'], async (repository, context) => {
      await statusOf(repository)
      const { git, folder, o, title } = repository
      const page = await git.graph(folder, {
        limit: whole(o, 'limit', 1, COMMITS_MAX, COMMITS_DEFAULT),
        skip: cursorOf(o),
        head: !flag(o, 'all'),
      })
      context.record?.({ kind: 'file-read', target: title })
      return {
        commits: page.commits.map(commitShape),
        nextCursor: page.hasMore ? String(page.nextSkip) : null,
      }
    }),
    'git.pullRequest': call(READ, ['number'], async (repository, context) => {
      const status = await statusOf(repository)
      const { git, o, title } = repository
      context.record?.({ kind: 'file-read', target: title })
      if (o.number === undefined) {
        const pr = await pullRequestOf(repository, status)
        return pr && pullRequestShape(pr)
      }
      const number = whole(o, 'number', 1, 1_000_000_000, 1)
      const { github } = status.remote ?? {}
      if (!github) throw new Error('number is for a repository on github.com')
      const url = `https://github.com/${github.owner}/${github.repo}/pull/${number}`
      if (!GITHUB_PULL_REQUEST_URL.test(url)) throw new Error('There is no such pull request')
      return pullRequestShape(await git.pullRequest(url))
    }),

    'git.commit': call(WRITE, ['message', 'paths'], async (repository, context) => {
      const before = await statusOf(repository)
      const { git, folder, o } = repository
      const message = text(o, 'message', MESSAGE_CHARS)
      const paths = pathsOf(o) ?? [
        ...new Set(
          (await git.changes(folder))
            // A repository inside this one is not a change of its files.
            .filter(({ path, status }) => !(status === 'untracked' && path.endsWith('/')))
            .map(({ path }) => path),
        ),
      ]
      if (paths.length === 0) throw new Error('There is nothing to commit')
      const done = await git.commitChanges(folder, message, paths)
      const answer = changed(repository, context, `commit on ${before.head.branch ?? 'HEAD'}`, done)
      return { commit: done.status.head.oid, ...answer }
    }),
    'git.push': call(WRITE, ['remote'], async (repository, context) => {
      const { git, folder, o } = repository
      const { push } = await statusOf(repository)
      const remote = optionalText(o, 'remote', 200)
      if (!push) throw new Error('There is no branch with a commit to push')
      if (push.kind !== 'remote') {
        if (push.kind !== 'unknownRemote' || remote === undefined) {
          throw new Error(NO_PUSH[push.kind])
        }
        const { remotes } = await git.branches(folder)
        if (!remotes.some(({ name }) => name === remote)) {
          throw new Error(`There is no remote ${remote}`)
        }
        const done = await git.publishBranch(folder, remote)
        return changed(repository, context, `push to ${remote}`, done)
      }
      if (remote !== undefined && remote !== push.remote) {
        throw new Error(`The branch goes to ${push.remote}, not to ${remote}`)
      }
      const done = await git.push(folder, { remote: push.remote, branch: push.branch })
      return changed(repository, context, `push to ${push.remote}/${push.branch}`, done)
    }),
    'git.pull': call(WRITE, [], async (repository, context) => {
      await statusOf(repository)
      return changed(repository, context, 'pull', await repository.git.pull(repository.folder))
    }),
    'git.fetch': call(WRITE, [], async (repository, context) => {
      await statusOf(repository)
      return changed(repository, context, 'fetch', await repository.git.fetch(repository.folder))
    }),
    'git.switch': call(WRITE, ['branch'], async (repository, context) => {
      await statusOf(repository)
      const branch = branchOf(repository.o, 'branch')
      const done = await repository.git.switchBranch(repository.folder, branch, false)
      return changed(repository, context, `switch to ${branch}`, done)
    }),
    'git.createBranch': call(WRITE, ['branch'], async (repository, context) => {
      await statusOf(repository)
      const branch = branchOf(repository.o, 'branch')
      const done = await repository.git.switchBranch(repository.folder, branch, true)
      return changed(repository, context, `new branch ${branch}`, done)
    }),
    'git.discard': call(WRITE, ['paths'], async (repository, context) => {
      await statusOf(repository)
      const paths = pathsOf(repository.o)
      if (!paths) throw new Error('paths must name the changed files to put back')
      const done = await repository.git.discardChanges(repository.folder, paths)
      const what = paths.length === 1 ? paths[0]! : `${paths.length} files`
      return changed(repository, context, `discard ${what}`, done)
    }),
    'git.stash': call(
      WRITE,
      ['action', 'message', 'untracked', 'stash', 'commit'],
      async (repository, context) => {
        await statusOf(repository)
        const { git, folder, o } = repository
        const action = oneOf(o, 'action', ['save', 'list', 'apply', 'pop', 'drop'])
        if (!action) throw new Error('action must be one of save, list, apply, pop, drop')
        if (action === 'list') {
          return {
            stashes: (await git.stashes(folder)).map(
              ({ ref, oid, branch, message, createdAt }) => ({
                stash: ref,
                commit: oid,
                branch,
                message,
                createdAt,
              }),
            ),
          }
        }
        if (action === 'save') {
          const message = optionalText(o, 'message', MAX_STASH_MESSAGE_LENGTH)
          const done = await git.stashPush(folder, {
            includeUntracked: flag(o, 'untracked'),
            ...(message === undefined ? {} : { message }),
          })
          return changed(repository, context, 'stash', done)
        }
        const ref = text(o, 'stash', 100)
        if (!isValidStashRef(ref)) throw new Error('stash must be one that list gives: stash@{0}')
        const oid = optionalText(o, 'commit', 64)
        if (oid !== undefined && !isValidStashOid(oid)) {
          throw new Error('commit must be the full commit that list gives with the stash')
        }
        const run = { apply: git.stashApply, pop: git.stashPop, drop: git.stashDrop }[action]
        const done = await run.call(git, folder, ref, oid)
        return changed(repository, context, `${action} ${ref}`, done)
      },
    ),
    'git.createPullRequest': call(
      WRITE,
      ['title', 'body', 'base', 'draft'],
      async (repository, context) => {
        const status = await statusOf(repository)
        const { git, folder, o, title } = repository
        const body = o.body ?? ''
        if (typeof body !== 'string' || body.length > BODY_CHARS) {
          throw new Error(`body must be text of at most ${BODY_CHARS} characters`)
        }
        const base = o.base === undefined ? status.defaultBranch : branchOf(o, 'base')
        if (!base) throw new Error('The default branch is not known: name the base')
        const pr = await git.createPullRequest(folder, {
          title: text(o, 'title', TITLE_CHARS),
          body,
          base,
          draft: flag(o, 'draft'),
        })
        const existing = pr.existing === true
        if (!existing) {
          context.record?.({ kind: 'git', target: `${title}: pull request #${pr.number}` })
        }
        return { ...pullRequestShape(pr), existing }
      },
    ),
    'git.mergePullRequest': call(WRITE, ['method', 'commit'], async (repository, context) => {
      const status = await statusOf(repository)
      const { git, folder, o, title } = repository
      const asked = oneOf(o, 'method', MERGE_METHODS)
      const commit = commitOf(o, 'commit')
      const pr = await pullRequestOf(repository, status)
      if (!pr) throw new Error('The current branch has no pull request')
      const can = await git.mergeOptions(folder, pr.url)
      if (can.blocker) {
        throw new Error(`The pull request cannot be merged now: ${BLOCKED[can.blocker]}`)
      }
      const method = asked ?? can.defaultMethod
      if (!method || !can.methods.includes(method)) {
        throw new Error(`method must be one the repository allows: ${can.methods.join(', ')}`)
      }
      if (!can.headOid) throw new Error("The pull request's last commit is not known yet")
      if (commit !== undefined && commit.toLowerCase() !== can.headOid.toLowerCase()) {
        throw new Error(
          'The pull request has other commits than the one you named: look at it again',
        )
      }
      const merged = await git.mergePullRequest(folder, {
        url: can.url,
        headOid: can.headOid,
        base: can.base,
        method,
      })
      context.record?.({ kind: 'git', target: `${title}: merge of #${merged.number}` })
      return pullRequestShape(merged)
    }),
  }

  return {
    calls,
    gitChanged: async (status) => {
      const listeners = parts().pluginHost.holders(READ)
      if (listeners.length === 0) return
      const name = await engine().places.nameOf(status.projectPath)
      if (!name) return
      const { path, ...place } = name
      const payload = {
        ...place,
        ...(path === '' ? {} : { in: path }),
        status: shape(status, status.projectPath),
      }
      for (const id of listeners) parts().tell(id, 'git.changed', payload)
    },
  }
}

/** A path as Git gives it: from the repository's top folder, with `/`. */
function repositoryPath(value: string, key: string): string {
  if (
    /[\0]/.test(value) ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    value.split(/[\\/]/).some((part) => part === '..' || part.toLowerCase() === '.git')
  ) {
    throw new Error(
      `${key} must be a path from the repository's top folder, as git.changes gives it`,
    )
  }
  return value
}

function pathsOf(o: Readonly<Args>): string[] | null {
  const { paths } = o
  if (paths === undefined) return null
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > PATHS_MAX) {
    throw new Error(`paths must be a list of 1 to ${PATHS_MAX} paths, as git.changes gives them`)
  }
  return [
    ...new Set(
      paths.map((item, index) => {
        const key = `paths[${index}]`
        return repositoryPath(text({ [key]: item }, key, PATH_CHARS), key)
      }),
    ),
  ]
}

function commitOf(o: Readonly<Args>, key: string): string | undefined {
  const value = optionalText(o, key, 64)
  if (value !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) {
    throw new Error(`${key} must be a full commit id, as git.log gives it`)
  }
  return value
}

function branchOf(o: Readonly<Args>, key: string): string {
  const value = text(o, key, 250)
  if (branchFormatProblem(value) !== null) throw new Error(`${key} is not a name Git takes`)
  return value
}

function cursorOf(o: Readonly<Args>): number {
  const value = optionalText(o, 'cursor', 20)
  if (value === undefined) return 0
  if (!/^\d{1,9}$/.test(value)) {
    throw new Error('cursor must be the nextCursor of the answer before')
  }
  return Number(value)
}
