// Checks the parameters of the git and worktree calls.

import { MAX_PINNED_MODELS, type SessionCreateWorktree } from '@shared/agent-host'
import {
  MAX_DISCUSSION_REPLY_BODY_CHARS,
  MAX_DISCUSSION_THREAD_ID_CHARS,
} from '@shared/git-discussions'
import {
  changeEntryKey,
  GIT_RESUMABLE_OPERATIONS,
  isChangeStatus,
  isProjectNewSessionWorkspace,
  isSetupMinutes,
  isValidBranchName,
  isValidStashOid,
  isValidStashRef,
  isValidTagName,
  MAX_BRANCH_NAME_LENGTH,
  MAX_COMMIT_ACTION_OIDS,
  MAX_PUSH_TAGS,
  MAX_TAG_MESSAGE_LENGTH,
  MAX_TAG_NAME_LENGTH,
  DEFAULT_WORKTREE_SETTINGS,
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  MERGE_METHODS,
  SETUP_MINUTES,
  type ChangeSelection,
  type GitResumableOperation,
  type MergeMethod,
  type ProjectWorktreeSettings,
  type WorktreeInspection,
  type WorktreeRepositoryInspection,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import type { TaskWorktreeChoice } from '@shared/workflow'
import { baseRefProblem, MAX_BASE_REF_LENGTH } from '@shared/branch-name'
import {
  MAX_REFERENCE_COMMENT_CHARS,
  MAX_REFERENCE_NUMBER,
  REFERENCE_CURSOR,
} from '@shared/git-thread'
import { invalidParams } from '../errors'
import { parseMergeRequestUrl } from '../git/gitlab'
import { t } from '../i18n'
import { MAX_WORKTREE_COPY_PATHS, MAX_WORKTREE_REPOSITORIES } from '../storage'
import { checkIncludeEntry } from '../worktrees/copy'
import { branchFromTemplate, checkWorktreeBranch } from '../worktrees/names'
import {
  type Fields,
  string,
  PATH_CHARS,
  TEXT_CHARS,
  URL_CHARS,
  isRecord,
  ID_CHARS,
  absolutePath,
  fields,
  flag,
  count,
  optionalFlag,
} from './fields'

/** A commit id, full or abbreviated. */
export function objectId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!/^[0-9a-f]{4,64}$/i.test(value)) throw invalidParams(`${key} must be a commit id`)
  return value
}

/** One commit id (`oid`) or a bounded list (`oids`) for cherry-pick / revert. */
export function commitActionTargets(o: Fields): { oid: string } | { oids: string[] } {
  const hasOid = o.oid !== undefined
  const hasOids = o.oids !== undefined
  if (hasOid && hasOids) throw invalidParams('pass either oid or oids, not both')
  if (hasOids) {
    const raw = o.oids
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_COMMIT_ACTION_OIDS) {
      throw invalidParams(`oids must be an array of 1 to ${MAX_COMMIT_ACTION_OIDS} commit ids`)
    }
    const oids = raw.map((item: unknown, index) => {
      const at = `oids[${index}]`
      return objectId({ [at]: item }, at)
    })
    return { oids }
  }
  return { oid: objectId(o, 'oid') }
}

/** A commit id in full, as the commit a merge is held to. */
export function fullObjectId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) {
    throw invalidParams(`${key} must be a full commit id`)
  }
  return value
}

/** A pull request on github.com, or a merge request on any GitLab server. */
export function mergeUrl(o: Fields, key: string): string {
  const value = string(o, key, URL_CHARS)
  if (!GITHUB_PULL_REQUEST_URL.test(value) && !parseMergeRequestUrl(value)) {
    throw invalidParams(`${key} is not a pull or merge request`)
  }
  return value
}

export function mergeMethod(o: Fields, key: string): MergeMethod {
  const value = MERGE_METHODS.find((method) => method === o[key])
  if (!value) throw invalidParams(`${key} must be one of ${MERGE_METHODS.join(', ')}`)
  return value
}

/** A GitHub GraphQL review thread id or GitLab discussion id; never a CLI flag or traversal. */
export function discussionThreadId(o: Fields, key: string): string {
  const value = string(o, key, MAX_DISCUSSION_THREAD_ID_CHARS)
  if (
    value === '' ||
    value.startsWith('-') ||
    value.includes('..') ||
    !/^[A-Za-z0-9_+/=-]+$/.test(value)
  ) {
    throw invalidParams(`${key} is not a valid discussion id`)
  }
  return value
}

/** A non-blank reply body for a PR/MR review discussion, without NUL bytes. */
export function discussionReplyBody(o: Fields, key: string): string {
  const value = string(o, key, MAX_DISCUSSION_REPLY_BODY_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value.trim() === '') throw invalidParams(`${key} must not be blank`)
  return value
}

/**
 * A github.com issue's or pull request's address as `githubReferenceOf` reads it, whose number
 * GraphQL can take.
 */
export function referenceThreadUrl(o: Fields, key: string): string {
  const value = string(o, key, URL_CHARS)
  const ref = githubReferenceOf(value)
  if (!ref || ref.kind === 'stack' || ref.number > MAX_REFERENCE_NUMBER) {
    throw invalidParams(`${key} is not a GitHub issue or pull request`)
  }
  return value
}

/** The `{ url, fresh? }` of a read of a github.com pull request's files or checks. */
export function referencePullParams(params: unknown): { url: string; fresh?: boolean } {
  const o = fields(params)
  const url = referenceThreadUrl(o, 'url')
  if (githubReferenceOf(url)?.kind !== 'pull') throw invalidParams('url is not a pull request')
  if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
    throw invalidParams('fresh must be a boolean')
  }
  return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
}

/** A cursor GitHub gave for the comments ahead of a page. */
export function referenceCursor(o: Fields, key: string): string {
  const value = string(o, key, 200)
  if (!REFERENCE_CURSOR.test(value)) throw invalidParams(`${key} is not a cursor`)
  return value
}

/** A comment's text: not blank, without NUL, no longer than GitHub takes. */
export function referenceCommentBody(o: Fields, key: string): string {
  const value = string(o, key, MAX_REFERENCE_COMMENT_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value.trim() === '') throw invalidParams(`${key} must not be blank`)
  return value
}

/** A path as git prints it: relative to the repository root, with forward slashes. */
export function gitPath(o: Fields, key: string): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split(/[\\/]/).includes('..')) {
    throw invalidParams(`${key} must be a path inside the repository`)
  }
  return value
}

// The pull requests and issues one window shows, at most as many as a request should carry.
export const WATCHED_REFERENCES = 100

// An agent's pinned models, each a value its model option takes, in their order.
export function modelValues(o: Fields, key: string): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length > MAX_PINNED_MODELS) {
    throw invalidParams(`${key} must be an array of at most ${MAX_PINNED_MODELS} models`)
  }
  const models = value.map((model: unknown, index) => {
    const at = `${key}[${index}]`
    return string({ [at]: model }, at, TEXT_CHARS)
  })
  if (new Set(models).size !== models.length) throw invalidParams(`${key} names a model twice`)
  return models
}

// The files of one commit or discard, at most as many as a request should carry.
const GIT_PATHS = 1_000

export function gitPaths(o: Fields, key: string): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > GIT_PATHS) {
    throw invalidParams(`${key} must be an array of 1 to ${GIT_PATHS} paths`)
  }
  const paths = value.map((path: unknown, index) => {
    const at = `${key}[${index}]`
    return gitPath({ [at]: path }, at)
  })
  if (new Set(paths).size !== paths.length) throw invalidParams(`${key} names a path twice`)
  return paths
}

export function gitChangeEntries(o: Fields, key: string): ChangeSelection[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > GIT_PATHS) {
    throw invalidParams(`${key} must be an array of 1 to ${GIT_PATHS} entries`)
  }
  const seen = new Set<string>()
  return value.map((item: unknown, index) => {
    const at = `${key}[${index}]`
    if (!isRecord(item)) throw invalidParams(`${at} must be an object`)
    const path = gitPath({ [`${at}.path`]: item.path }, `${at}.path`)
    const status = item.status
    if (!isChangeStatus(status)) {
      throw invalidParams(`${at}.status must be a valid change status`)
    }
    const dedupeKey = changeEntryKey({ path, status })
    if (seen.has(dedupeKey)) {
      throw invalidParams(`${key} names ${path} (${status}) twice`)
    }
    seen.add(dedupeKey)
    return { path, status }
  })
}

// A remote or branch name that cannot read as an option or carry a refspec's punctuation.
export function refName(o: Fields, key: string): string {
  const value = string(o, key, ID_CHARS)
  if (value === '' || value.startsWith('-') || /[\s~^:?*[\\\0]/.test(value)) {
    throw invalidParams(`${key} is not a branch or remote name`)
  }
  return value
}

export function stashRef(o: Fields, key: string): string {
  const value = string(o, key, 32)
  if (!isValidStashRef(value)) {
    throw invalidParams(`${key} must be a valid stash ref such as stash@{0}`)
  }
  return value
}

export function optionalStashOid(o: Fields, key: string): string | undefined {
  if (o[key] === undefined) return undefined
  const value = string(o, key, 64)
  if (!isValidStashOid(value)) {
    throw invalidParams(`${key} must be a full commit id`)
  }
  return value.toLowerCase()
}

export function optionalTagNames(o: Fields, key: string): string[] | undefined {
  if (o[key] === undefined) return undefined
  if (!Array.isArray(o[key])) throw invalidParams(`${key} must be an array`)
  if (o[key].length > MAX_PUSH_TAGS)
    throw invalidParams(`${key} has more than ${MAX_PUSH_TAGS} items`)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of o[key]) {
    if (typeof item !== 'string' || !isValidTagName(item)) {
      throw invalidParams(`${key} contains an invalid tag name`)
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

/** A new local branch name checked against git ref-format rules and leading dashes. */
export function branchName(o: Fields, key: string): string {
  const value = string(o, key, MAX_BRANCH_NAME_LENGTH)
  if (!isValidBranchName(value)) {
    throw invalidParams(`${key} is not a valid branch name`)
  }
  return value
}

/** A local tag name checked against git ref-format rules and leading dashes. */
export function tagName(o: Fields, key: string): string {
  const value = string(o, key, MAX_TAG_NAME_LENGTH)
  if (!isValidTagName(value)) {
    throw invalidParams(`${key} is not a valid tag name`)
  }
  return value
}

/** An optional annotation message for a local tag; blank text normalizes to lightweight. */
export function optionalTagMessage(o: Fields, key: string): string | undefined {
  if (o[key] === undefined) return undefined
  const raw = o[key] === '' ? '' : string(o, key, MAX_TAG_MESSAGE_LENGTH)
  if (raw.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  return raw.trim() === '' ? undefined : raw
}

/** An optional resumable git operation kind (`cherry-pick` or `revert`). */
export function optionalResumableOperation(
  o: Fields,
  key: string,
): GitResumableOperation | undefined {
  if (o[key] === undefined) return undefined
  const found = GIT_RESUMABLE_OPERATIONS.find((kind) => kind === o[key])
  if (!found) {
    throw invalidParams(`${key} must be one of ${GIT_RESUMABLE_OPERATIONS.join(', ')}`)
  }
  return found
}

const MAX_SETUP_COMMAND = 8192

const MAX_TEMPLATE = 200

/** A ref to cut a worktree from: never an option, a pathspec or anything with control chars. */
export function baseRef(o: Fields, key: string): string {
  const value = string(o, key, MAX_BASE_REF_LENGTH)
  if (baseRefProblem(value) !== null) {
    throw invalidParams(`${key} is not a branch or commit`)
  }
  return value
}

export function repositoryPaths(
  o: Fields,
  key: string,
  platform: Platform,
  allowEmpty: boolean,
): string[] {
  const value = o[key]
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    value.length > MAX_WORKTREE_REPOSITORIES
  ) {
    throw invalidParams(
      `${key} must be a list of ${allowEmpty ? 0 : 1} to ${MAX_WORKTREE_REPOSITORIES} repository paths`,
    )
  }
  const paths = value.map((item: unknown, index) => {
    const at = `${key}[${index}]`
    return absolutePath({ [at]: item }, at, platform)
  })
  return [...new Set(paths)]
}

/** `sessions.create`'s worktree request: a new worktree cut from `base`, or an existing one by `path`. */
export function worktreeRequest(value: unknown, platform: Platform): SessionCreateWorktree {
  const o = fields(value)
  if (o.path !== undefined) {
    if (o.base !== undefined || o.branch !== undefined || o.repositories !== undefined) {
      throw invalidParams('worktree.path cannot be combined with base, branch, or repositories')
    }
    const target = absolutePath(o, 'path', platform)
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(target)) {
      throw invalidParams('worktree.path must not contain ".." traversal segments')
    }
    return { path: target }
  }
  const branch = o.branch === undefined ? undefined : checkWorktreeBranch(string(o, 'branch', 100))
  const repositories =
    o.repositories === undefined ? undefined : repositoryPaths(o, 'repositories', platform, false)
  return {
    base: baseRef(o, 'base'),
    ...(branch === undefined ? {} : { branch }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

/** Task workspace choice: `false` runs in the project folder; an object creates a new worktree. */
export function taskWorktreeRequest(value: unknown, platform: Platform): TaskWorktreeChoice {
  if (value === false) return false
  const o = fields(value)
  const base = o.base === undefined ? undefined : baseRef(o, 'base')
  const branch = o.branch === undefined ? undefined : checkWorktreeBranch(string(o, 'branch', 100))
  const repositories =
    o.repositories === undefined ? undefined : repositoryPaths(o, 'repositories', platform, false)
  return {
    ...(base === undefined ? {} : { base }),
    ...(branch === undefined ? {} : { branch }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

/** What a client that shows commits off the branch says it showed; an older one leaves it out. */
function checkedOut(o: Fields): Pick<WorktreeInspection, 'checkout' | 'unsavedHead'> {
  return {
    ...(o.checkout === undefined ? {} : { checkout: fullObjectId(o, 'checkout') }),
    ...(optionalFlag(o, 'unsavedHead') === true ? { unsavedHead: true } : {}),
  }
}

/** The state the user was shown before removing a worktree. */
export function inspection(value: unknown, platform: Platform): WorktreeInspection {
  const o = fields(value)
  const head = o.head === null ? null : objectId(o, 'head')
  let repositories: WorktreeRepositoryInspection[] | undefined
  if (o.repositories !== undefined) {
    if (!Array.isArray(o.repositories) || o.repositories.length > MAX_WORKTREE_REPOSITORIES) {
      throw invalidParams(
        `expected.repositories must be a list of at most ${MAX_WORKTREE_REPOSITORIES} items`,
      )
    }
    repositories = o.repositories.map((item: unknown): WorktreeRepositoryInspection => {
      const r = fields(item)
      return {
        repo: absolutePath(r, 'repo', platform),
        path: absolutePath(r, 'path', platform),
        exists: flag(r, 'exists'),
        branchExists: flag(r, 'branchExists'),
        head: r.head === null ? null : objectId(r, 'head'),
        uncommitted: count(r, 'uncommitted'),
        unpushed: count(r, 'unpushed'),
        merged: flag(r, 'merged'),
        ...checkedOut(r),
      }
    })
  }
  return {
    exists: flag(o, 'exists'),
    branchExists: flag(o, 'branchExists'),
    head,
    uncommitted: count(o, 'uncommitted'),
    unpushed: count(o, 'unpushed'),
    merged: flag(o, 'merged'),
    ...checkedOut(o),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

/** A project's worktree settings, each checked as the host will use it. */
export function worktreeSettings(value: unknown, platform: Platform): ProjectWorktreeSettings {
  const o = fields(value)
  const template = o.branchTemplate
  if (typeof template !== 'string' || template.length > MAX_TEMPLATE) {
    throw invalidParams(t('validate.branchTemplate', { max: MAX_TEMPLATE }), { field: 'branch' })
  }
  // A template must give a usable name with and without an issue.
  for (const issue of ['', '1']) {
    checkWorktreeBranch(branchFromTemplate(template, { slug: 'slug', type: 'feat', issue }))
  }
  if (!Array.isArray(o.copy) || o.copy.length > MAX_WORKTREE_COPY_PATHS) {
    throw invalidParams(t('validate.copyCount', { max: MAX_WORKTREE_COPY_PATHS }), {
      field: 'copy',
    })
  }
  const copy = o.copy.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 1024) {
      throw invalidParams(t('validate.copyPaths'), { field: 'copy' })
    }
    const checked = checkIncludeEntry(entry, platform)
    if ('reason' in checked) {
      throw invalidParams(
        t('validate.copyEntry', { entry, reason: t(`worktree.includeProblem.${checked.problem}`) }),
        { field: 'copy' },
      )
    }
    return checked.path
  })
  const setup = o.setup
  if (
    setup !== null &&
    (typeof setup !== 'string' ||
      setup.trim() === '' ||
      setup.length > MAX_SETUP_COMMAND ||
      setup.includes('\0'))
  ) {
    throw invalidParams(t('validate.setupCommand', { max: MAX_SETUP_COMMAND }), { field: 'setup' })
  }
  let repositories: ProjectWorktreeSettings['repositories']
  if (o.repositories !== undefined) {
    if (o.repositories === 'all') {
      repositories = 'all'
    } else {
      repositories = repositoryPaths(o, 'repositories', platform, true)
    }
  }
  let defaultWorkspace: ProjectWorktreeSettings['defaultWorkspace']
  if (o.defaultWorkspace !== undefined) {
    if (!isProjectNewSessionWorkspace(o.defaultWorkspace)) {
      throw invalidParams(t('validate.defaultWorkspace'), { field: 'defaultWorkspace' })
    }
    defaultWorkspace = o.defaultWorkspace
  }
  const botsOnCurrentBranch = optionalFlag(o, 'botsOnCurrentBranch')
  const { setupMinutes } = o
  if (setupMinutes !== undefined && !isSetupMinutes(setupMinutes)) {
    throw invalidParams(t('validate.setupMinutes', { choices: SETUP_MINUTES.join(', ') }), {
      field: 'setup',
    })
  }
  return {
    branchTemplate: template,
    copy: [...new Set(copy)],
    setup,
    waitForSetup: flag(o, 'waitForSetup'),
    ...(repositories === undefined ? {} : { repositories }),
    ...(defaultWorkspace === undefined ? {} : { defaultWorkspace }),
    ...(botsOnCurrentBranch === undefined ? {} : { botsOnCurrentBranch }),
    ...(setupMinutes === undefined ? {} : { setupMinutes }),
  }
}

/** The worktree settings a client changes, checked as `worktreeSettings` does; at least one. */
export function worktreeSettingsChanges(
  value: unknown,
  platform: Platform,
): Partial<ProjectWorktreeSettings> {
  const o = fields(value)
  const checked = worktreeSettings({ ...DEFAULT_WORKTREE_SETTINGS, ...o }, platform)
  const changes = Object.fromEntries(
    Object.entries(checked).filter(([key]) => o[key] !== undefined),
  ) as Partial<ProjectWorktreeSettings>
  if (Object.keys(changes).length === 0) throw invalidParams('changes must name a setting')
  return changes
}
