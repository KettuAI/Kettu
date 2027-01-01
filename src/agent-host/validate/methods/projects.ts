import {
  none,
  fields,
  absolutePath,
  PATH_CHARS,
  relativePath,
  optionalString,
  ID_CHARS,
  flag,
  string,
  sessionId,
  count,
  URL_CHARS,
  optionalFlag,
  bytes,
  TEXT_CHARS,
  hostFsPath,
  relativePaths,
  relativeFolder,
  hostFsPaths,
} from '../fields'
import { invalidParams } from '../../errors'
import { PROJECT_NAME_MAX, MAX_PROJECT_FOLDERS } from '../../projects'
import { t } from '../../i18n'
import { isAbsolutePath } from '../../paths'
import { type ProjectIcon, validateProjectIcon } from '@shared/project-icon'
import { MAX_IGNORED_REPOSITORIES, normalizeRepositoryPath } from '../../project-repositories'
import { type ProjectScript, validateProjectScripts } from '@shared/project-scripts'
import {
  isValidProjectGroupId,
  validateProjectGroupName,
  MAX_PROJECT_GROUP_NAME,
  MAX_PROJECT_GROUPS,
} from '@shared/project-groups'
import { type ProjectFolderLink, fileReadLimit, FILE_READ_LIMIT } from '@shared/files'
import {
  MAX_PINNED_BOT_ORDER,
  MAX_PINNED_PROJECT_ORDER,
  PINNED_NO_PROJECT_KEY,
  type HostPinScope,
  type PinnedProjectSortMode,
  type PinnedSessionSortMode,
  isHostPinScope,
  isPinnedProjectSortMode,
  isPinnedSessionSortMode,
  isSessionSortMode,
  MAX_SESSION_ORDER,
} from '@shared/agent-host'
import { isProjectMoves } from '@shared/project-move'
import { imageSitesProblem, type RemoteImageAsk } from '@shared/remote-images'
import {
  worktreeSettings,
  worktreeSettingsChanges,
  inspection,
  baseRef,
  optionalTagNames,
  refName,
  objectId,
  commitActionTargets,
  fullObjectId,
  mergeMethod,
  mergeUrl,
  discussionThreadId,
  discussionReplyBody,
  referenceThreadUrl,
  referencePullParams,
  referenceCursor,
  referenceCommentBody,
  gitPaths,
  gitPath,
  gitChangeEntries,
  repositoryPaths,
  optionalStashOid,
  stashRef,
  branchName,
  tagName,
  optionalTagMessage,
  optionalResumableOperation,
  WATCHED_REFERENCES,
} from '../git'
import { isTextEncoding } from '@shared/text-encoding'
import { isCompletablePath } from '../../path-completion'
import {
  FOLDER_NAME_MAX_CHARS,
  validateFolderName,
  folderNameErrorMessage,
} from '@shared/folder-name'
import { MAX_BRANCH_LENGTH } from '@shared/branch-name'
import { switchBranchNameProblem } from '@shared/git-switch'
import {
  isRepositoryName,
  isValidGraphFilterValue,
  isValidGraphRef,
  GIT_COMMIT_AVATAR_MAX_EMAIL_CHARS,
  GIT_COMMIT_AVATAR_MAX_EMAILS_PER_ENTRY,
  GIT_COMMIT_AVATAR_MAX_ENTRIES,
  GIT_GRAPH_FILTER_MAX_ITEMS,
  GIT_GRAPH_FILTER_MAX_TIMESTAMP_MS,
  GIT_GRAPH_FILTER_MAX_VALUE_LENGTH,
  GIT_GRAPH_FILTER_MIN_TIMESTAMP_MS,
  GIT_GRAPH_MAX_LIMIT,
  GIT_GRAPH_MAX_SKIP,
  MAX_STASH_MESSAGE_LENGTH,
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  GITHUB_LOGIN,
  type BranchGraphFilter,
} from '@shared/git'
import { REFERENCE_NODE_ID } from '@shared/git-thread'
import { ATTACHMENT_BYTES } from '@shared/attachments'
import {
  isValidDiffChangeRef,
  PARTIAL_COMMIT_MAX_CHANGES_PER_FILE,
  PARTIAL_COMMIT_MAX_FILES,
  PARTIAL_COMMIT_MAX_TOTAL_CHANGES,
  SHA256_HEX_RE,
  UNDO_TOKEN_RE,
  type PartialFileCommit,
} from '@shared/diff-change'
import { thumbnail } from '../sessions'
import type { ValidatorsOf } from './types'
import { requestShapes } from './shapes'
import type { Platform } from '@shared/platform'

// Attachments the drafts name, checked once at launch.
const HELD_ATTACHMENTS = 100_000

/** Whether it is a folder on another host, as this computer names it. */
const isHostPath = (value: string): boolean =>
  value.length <= PATH_CHARS && /^kettu-host:[0-9a-f]{32}:[\s\S]+$/.test(value)

/** How far the host may go for a picture on the web, with the trusted sites when it needs them. */
function remoteImageAsk(o: Record<string, unknown>): RemoteImageAsk {
  const { how, sites } = fields(o.ask)
  if (how === 'saved' || how === 'click') return { how }
  if (how !== 'trusted') throw invalidParams('ask.how must be "saved", "trusted" or "click"')
  const problem = imageSitesProblem(sites, 'ask.sites')
  if (problem) throw invalidParams(problem)
  return { how, sites: [...(sites as string[])] }
}

const isPinnedProjectGroupKey = (value: string): boolean =>
  /^project-group:(?:[0-9a-f]{32}:)?[^\s\0]{1,128}$/.test(value)

function validatePinnedProjectOrder(raw: unknown, platform: Platform): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_PINNED_PROJECT_ORDER) {
    throw invalidParams(`order must be an array of at most ${MAX_PINNED_PROJECT_ORDER} entries`)
  }
  const seen = new Set<string>()
  const order: string[] = []
  for (const entry of raw) {
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > PATH_CHARS ||
      entry.includes('\0')
    ) {
      throw invalidParams('each order entry must be a valid pinned project key')
    }
    const valid =
      entry === PINNED_NO_PROJECT_KEY ||
      /^no-project:[0-9a-f]{32}$/.test(entry) ||
      isPinnedProjectGroupKey(entry) ||
      isHostPath(entry) ||
      isAbsolutePath(entry, platform)
    if (!valid) {
      throw invalidParams('each order entry must be an absolute path or pinned folder key')
    }
    if (!seen.has(entry)) {
      seen.add(entry)
      order.push(entry)
    }
  }
  return order
}

function validateGraphFilterList(raw: unknown, key: string): string[] {
  if (!Array.isArray(raw) || raw.length > GIT_GRAPH_FILTER_MAX_ITEMS) {
    throw invalidParams(
      `filter.${key} must be an array of at most ${GIT_GRAPH_FILTER_MAX_ITEMS} strings`,
    )
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !isValidGraphFilterValue(item)) {
      throw invalidParams(
        `filter.${key} items must be 1..${GIT_GRAPH_FILTER_MAX_VALUE_LENGTH} chars without control characters`,
      )
    }
    out.push(item.trim())
  }
  return out
}

function validateGraphFilterTimestamp(raw: unknown, key: string): number {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < GIT_GRAPH_FILTER_MIN_TIMESTAMP_MS ||
    raw > GIT_GRAPH_FILTER_MAX_TIMESTAMP_MS
  ) {
    throw invalidParams(`filter.${key} must be a valid Unix millisecond timestamp`)
  }
  return raw
}

function validateGraphFilter(raw: unknown): BranchGraphFilter {
  const o = fields(raw)
  const messages =
    o.messages === undefined ? undefined : validateGraphFilterList(o.messages, 'messages')
  const authors =
    o.authors === undefined ? undefined : validateGraphFilterList(o.authors, 'authors')
  const paths = o.paths === undefined ? undefined : validateGraphFilterList(o.paths, 'paths')
  let text: string | undefined
  if (o.text !== undefined) {
    if (typeof o.text !== 'string' || !isValidGraphFilterValue(o.text, { allowTab: true })) {
      throw invalidParams(
        `filter.text must be 1..${GIT_GRAPH_FILTER_MAX_VALUE_LENGTH} chars without newlines or NUL`,
      )
    }
    text = o.text
  }
  const since = o.since === undefined ? undefined : validateGraphFilterTimestamp(o.since, 'since')
  const until = o.until === undefined ? undefined : validateGraphFilterTimestamp(o.until, 'until')
  return {
    ...(messages === undefined ? {} : { messages }),
    ...(authors === undefined ? {} : { authors }),
    ...(paths === undefined ? {} : { paths }),
    ...(text === undefined ? {} : { text }),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
  }
}

function optionalPartialVersion(o: Record<string, unknown>, key: string): string | null {
  const value = o[key]
  if (value === null) return null
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    throw invalidParams(`${key} must be null or a 64-character lowercase hex SHA-256 digest`)
  }
  return value
}

function optionalPartialFiles(
  o: Record<string, unknown>,
  paths: readonly string[],
): PartialFileCommit[] | undefined {
  if (o.partialFiles === undefined) return undefined
  if (!Array.isArray(o.partialFiles)) {
    throw invalidParams('partialFiles must be an array')
  }
  if (o.partialFiles.length === 0) return undefined
  if (o.partialFiles.length > PARTIAL_COMMIT_MAX_FILES) {
    throw invalidParams(`partialFiles may contain at most ${PARTIAL_COMMIT_MAX_FILES} entries`)
  }
  const allowedPaths = new Set(paths)
  const seen = new Set<string>()
  const out: PartialFileCommit[] = []
  let totalChanges = 0
  for (const raw of o.partialFiles) {
    const entry = fields(raw)
    const path = gitPath(entry, 'path')
    if (!allowedPaths.has(path)) {
      throw invalidParams(`partialFiles path must also appear in paths: ${path}`)
    }
    if (seen.has(path)) {
      throw invalidParams(`duplicate partialFiles entry for ${path}`)
    }
    seen.add(path)
    const oldPath =
      entry.oldPath === null || entry.oldPath === undefined ? null : gitPath(entry, 'oldPath')
    const oldVersion = optionalPartialVersion(entry, 'oldVersion')
    const newVersion = optionalPartialVersion(entry, 'newVersion')
    if (oldVersion === null && newVersion === null) {
      throw invalidParams(
        'partialFiles entry must specify at least one of oldVersion or newVersion',
      )
    }
    if (!Array.isArray(entry.changes) || entry.changes.length === 0) {
      throw invalidParams('partialFiles entry must contain a non-empty changes array')
    }
    if (entry.changes.length > PARTIAL_COMMIT_MAX_CHANGES_PER_FILE) {
      throw invalidParams(
        `partialFiles entry may contain at most ${PARTIAL_COMMIT_MAX_CHANGES_PER_FILE} changes`,
      )
    }
    totalChanges += entry.changes.length
    if (totalChanges > PARTIAL_COMMIT_MAX_TOTAL_CHANGES) {
      throw invalidParams(
        `partialFiles may contain at most ${PARTIAL_COMMIT_MAX_TOTAL_CHANGES} changes in total`,
      )
    }
    const changes = entry.changes.map((rawChange) => {
      if (!isValidDiffChangeRef(rawChange)) {
        throw invalidParams('partialFiles changes must contain valid diff change locators')
      }
      return {
        oldStart: rawChange.oldStart,
        oldCount: rawChange.oldCount,
        newStart: rawChange.newStart,
        newCount: rawChange.newCount,
        contentHash: rawChange.contentHash,
      }
    })
    out.push({ path, oldPath, oldVersion, newVersion, changes })
  }
  return out
}
/** Checks the parameters of the `projects.*`, `paths.*`, `worktrees.*`, `links.*`, `git.*`, `media.*`, `attachments.*`, `files.*`, `fs.*`, `projectConfig.*`, `fileAccess.*` methods. */
export function projectsValidators(
  platform: Platform,
): ValidatorsOf<
  | 'projects'
  | 'paths'
  | 'worktrees'
  | 'links'
  | 'git'
  | 'media'
  | 'attachments'
  | 'files'
  | 'fs'
  | 'projectConfig'
  | 'fileAccess'
> {
  const { project, watching, folder, session, mediaFile } = requestShapes(platform)
  const folderChange = (params: unknown): { path: string; to: string } => {
    const o = fields(params)
    return { path: absolutePath(o, 'path', platform), to: absolutePath(o, 'to', platform) }
  }
  return {
    'projects.list': none,
    'projects.refreshMissing': (params) => {
      if (params === undefined) return undefined
      const o = fields(params)
      if (o.path === undefined) return {}
      return { path: absolutePath(o, 'path', platform) }
    },
    'projects.add': (params) => {
      const asNew = optionalFlag(fields(params), 'asNew')
      return { ...folder(params), ...(asNew !== undefined ? { asNew } : {}) }
    },
    'projects.update': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      let name: string | null | undefined
      if (o.name !== undefined) {
        if (o.name === null) {
          name = null
        } else if (typeof o.name === 'string') {
          if (o.name.includes('\0')) throw invalidParams('name contains a NUL character')
          if (o.name.trim().length > PROJECT_NAME_MAX) {
            throw invalidParams(t('project.nameTooLong', { max: PROJECT_NAME_MAX }))
          }
          name = o.name
        } else {
          throw invalidParams('name must be a string or null')
        }
      }
      let folders: string[] | undefined
      if (o.folders !== undefined) {
        if (!Array.isArray(o.folders)) throw invalidParams('folders must be a list')
        if (o.folders.length === 0) throw invalidParams(t('project.atLeastOneFolder'))
        if (o.folders.length > MAX_PROJECT_FOLDERS) {
          throw invalidParams(`folders holds more than ${MAX_PROJECT_FOLDERS}`)
        }
        folders = o.folders.map((item, index) => {
          if (typeof item !== 'string' || item.length === 0) {
            throw invalidParams(`folders[${index}] must be a non-empty string`)
          }
          if (item.length > PATH_CHARS) {
            throw invalidParams(
              t('validate.tooLong', { key: `folders[${index}]`, max: PATH_CHARS }),
            )
          }
          if (item.includes('\0')) throw invalidParams(`folders[${index}] contains a NUL character`)
          if (!isAbsolutePath(item, platform)) {
            throw invalidParams(`folders[${index}] must be an absolute path`)
          }
          return item
        })
      }
      let icon: ProjectIcon | null | undefined
      if (o.icon !== undefined) {
        if (o.icon === null) {
          icon = null
        } else {
          const checked = validateProjectIcon(o.icon)
          if (!checked.ok) throw invalidParams(checked.reason)
          icon = checked.icon
        }
      }
      let ignoreRepositories: string[] | undefined
      if (o.ignoreRepositories !== undefined) {
        if (!Array.isArray(o.ignoreRepositories)) {
          throw invalidParams('ignoreRepositories must be a list')
        }
        if (o.ignoreRepositories.length > MAX_IGNORED_REPOSITORIES) {
          throw invalidParams(`ignoreRepositories holds more than ${MAX_IGNORED_REPOSITORIES}`)
        }
        ignoreRepositories = o.ignoreRepositories.map((item, index) => {
          if (typeof item !== 'string' || item.length === 0) {
            throw invalidParams(`ignoreRepositories[${index}] must be a non-empty string`)
          }
          if (item.length > PATH_CHARS) {
            throw invalidParams(
              t('validate.tooLong', { key: `ignoreRepositories[${index}]`, max: PATH_CHARS }),
            )
          }
          const normalized = normalizeRepositoryPath(item)
          if (normalized === null) {
            throw invalidParams(
              `ignoreRepositories[${index}] must be a relative path inside the project`,
            )
          }
          return normalized
        })
      }
      let scripts: ProjectScript[] | undefined
      if (o.scripts !== undefined) {
        const checked = validateProjectScripts(o.scripts)
        if (!checked.ok) throw invalidParams(checked.reason)
        scripts = checked.scripts
      }
      let groupId: string | null | undefined
      if (o.groupId !== undefined) {
        if (o.groupId === null) {
          groupId = null
        } else if (isValidProjectGroupId(o.groupId)) {
          groupId = o.groupId
        } else {
          throw invalidParams('groupId must be a valid project group id or null')
        }
      }
      let folderLink: ProjectFolderLink | undefined
      if (o.folderLink !== undefined) {
        const link = fields(o.folderLink)
        folderLink = {
          projectPath: absolutePath(link, 'projectPath', platform),
          path: relativePath(link, 'path', platform),
          target: absolutePath(link, 'target', platform),
        }
      }
      return {
        path,
        ...(name !== undefined ? { name } : {}),
        ...(folders !== undefined ? { folders } : {}),
        ...(icon !== undefined ? { icon } : {}),
        ...(ignoreRepositories !== undefined ? { ignoreRepositories } : {}),
        ...(scripts !== undefined ? { scripts } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
        ...(folderLink !== undefined ? { folderLink } : {}),
      }
    },
    'projects.rescan': folder,
    'projects.detectIcons': folder,
    'projects.deepScan': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      const scanId = optionalString(o, 'scanId', ID_CHARS)
      return {
        path,
        ...(scanId !== undefined ? { scanId } : {}),
      }
    },
    'projects.cancelDeepScan': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      const scanId = optionalString(o, 'scanId', ID_CHARS)
      return {
        path,
        ...(scanId !== undefined ? { scanId } : {}),
      }
    },
    'projects.addRepository': (params) => {
      const o = fields(params)
      return {
        path: absolutePath(o, 'path', platform),
        repositoryPath: absolutePath(o, 'repositoryPath', platform),
      }
    },
    'projects.checkOpen': folder,
    'projects.checkFolder': folderChange,
    'projects.changeFolder': folderChange,
    'projects.folderChange': none,
    'projects.cancelFolderChange': none,
    'projects.remove': folder,
    'projects.archive': folder,
    'projects.unarchive': folder,
    'projects.touch': folder,
    'projects.pin': (params) => {
      const o = fields(params)
      let scope: HostPinScope | undefined
      if (o.scope !== undefined) {
        if (!isHostPinScope(o.scope)) {
          throw invalidParams('scope must be global or sidebar')
        }
        scope = o.scope
      }
      return {
        path: o.path === null ? null : absolutePath(o, 'path', platform),
        pinned: flag(o, 'pinned'),
        ...(scope !== undefined ? { scope } : {}),
      }
    },
    'projects.pinGroup': (params) => {
      const o = fields(params)
      if (!isValidProjectGroupId(o.id)) {
        throw invalidParams('id must be a valid project group id')
      }
      let pinnedAt: number | undefined
      if (o.pinnedAt !== undefined) {
        if (typeof o.pinnedAt !== 'number' || !Number.isFinite(o.pinnedAt) || o.pinnedAt < 0) {
          throw invalidParams('pinnedAt must be a non-negative finite number')
        }
        pinnedAt = o.pinnedAt
      }
      return {
        id: o.id,
        pinned: flag(o, 'pinned'),
        ...(pinnedAt !== undefined ? { pinnedAt } : {}),
      }
    },
    'projects.move': (params) => {
      const o = fields(params)
      let groupId: string | null | undefined
      if (o.groupId !== undefined) {
        if (o.groupId === null) {
          groupId = null
        } else if (isValidProjectGroupId(o.groupId)) {
          groupId = o.groupId
        } else {
          throw invalidParams('groupId must be a valid project group id or null')
        }
      }
      return {
        path: absolutePath(o, 'path', platform),
        before: o.before === null ? null : absolutePath(o, 'before', platform),
        ...(groupId !== undefined ? { groupId } : {}),
      }
    },
    'projects.groups': none,
    'projects.createGroup': (params) => {
      const o = fields(params)
      const checked = validateProjectGroupName(o.name)
      if (!checked.ok) {
        if (checked.reason === 'too_long') {
          throw invalidParams(t('project.groupNameTooLong', { max: MAX_PROJECT_GROUP_NAME }))
        }
        throw invalidParams(t('project.groupNameEmpty'))
      }
      return { name: checked.name }
    },
    'projects.renameGroup': (params) => {
      const o = fields(params)
      if (!isValidProjectGroupId(o.id)) {
        throw invalidParams('id must be a valid project group id')
      }
      const checked = validateProjectGroupName(o.name)
      if (!checked.ok) {
        if (checked.reason === 'too_long') {
          throw invalidParams(t('project.groupNameTooLong', { max: MAX_PROJECT_GROUP_NAME }))
        }
        throw invalidParams(t('project.groupNameEmpty'))
      }
      return { id: o.id, name: checked.name }
    },
    'projects.deleteGroup': (params) => {
      const o = fields(params)
      if (!isValidProjectGroupId(o.id)) {
        throw invalidParams('id must be a valid project group id')
      }
      return { id: o.id }
    },
    'projects.reorderGroups': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.ids) || o.ids.length > MAX_PROJECT_GROUPS) {
        throw invalidParams(`ids must be an array of at most ${MAX_PROJECT_GROUPS} group ids`)
      }
      const seen = new Set<string>()
      const ids: string[] = []
      for (const entry of o.ids) {
        if (!isValidProjectGroupId(entry)) {
          throw invalidParams('each ids entry must be a valid project group id')
        }
        if (!seen.has(entry)) {
          seen.add(entry)
          ids.push(entry)
        }
      }
      return { ids }
    },
    'projects.setPinnedOrder': (params) => {
      const o = fields(params)
      return { order: validatePinnedProjectOrder(o.order, platform) }
    },
    'projects.setPinnedProjectSort': (params) => {
      const o = fields(params)
      if (!isPinnedProjectSortMode(o.sort)) {
        throw invalidParams('sort must be one of custom, activity, name')
      }
      const sort: PinnedProjectSortMode = o.sort
      const order =
        o.order !== undefined ? validatePinnedProjectOrder(o.order, platform) : undefined
      return { sort, ...(order !== undefined ? { order } : {}) }
    },
    'projects.setPinnedBotOrder': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.order) || o.order.length > MAX_PINNED_BOT_ORDER) {
        throw invalidParams(`order must be an array of at most ${MAX_PINNED_BOT_ORDER} entries`)
      }
      const seen = new Set<string>()
      const order: string[] = []
      for (const entry of o.order) {
        if (
          typeof entry !== 'string' ||
          entry.length === 0 ||
          entry.length > 256 ||
          entry.includes('\0')
        ) {
          throw invalidParams('each order entry must be a non-empty string up to 256 chars')
        }
        if (!seen.has(entry)) {
          seen.add(entry)
          order.push(entry)
        }
      }
      return { order }
    },
    'projects.followMoves': (params) => {
      const { moves } = fields(params)
      if (!isProjectMoves(moves)) throw invalidParams('moves must be a list of moves')
      for (const { id, from, to } of moves) {
        if (id.length > ID_CHARS || !isHostPath(from) || !isHostPath(to)) {
          throw invalidParams("a move must name folders of another host's")
        }
      }
      return { moves: moves.map(({ id, from, to, at }) => ({ id, from, to, at })) }
    },
    'projects.setSessionSort': (params) => {
      const o = fields(params)
      const pinned = o.pinned === undefined ? undefined : flag(o, 'pinned')
      const rawSort = o.sort
      let sort: PinnedSessionSortMode
      let path: string | null | undefined
      if (pinned === true) {
        if (o.path !== undefined) throw invalidParams('path must be omitted when pinned is true')
        if (!isPinnedSessionSortMode(rawSort)) {
          throw invalidParams('sort must be one of pin, activity, created, name, custom')
        }
        sort = rawSort
      } else {
        if (!isSessionSortMode(rawSort)) {
          throw invalidParams('sort must be one of activity, created, name, custom')
        }
        sort = rawSort
        path = o.path === null ? null : absolutePath(o, 'path', platform)
      }
      let order: string[] | undefined
      if (o.order !== undefined) {
        if (!Array.isArray(o.order) || o.order.length > MAX_SESSION_ORDER) {
          throw invalidParams(`order must be an array of at most ${MAX_SESSION_ORDER} ids`)
        }
        const seen = new Set<string>()
        order = []
        for (const entry of o.order) {
          if (typeof entry !== 'string' || entry.length === 0 || entry.length > 200) {
            throw invalidParams('each order entry must be a non-empty string up to 200 chars')
          }
          if (!seen.has(entry)) {
            seen.add(entry)
            order.push(entry)
          }
        }
      }
      return {
        ...(path !== undefined ? { path } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        sort,
        ...(order !== undefined ? { order } : {}),
      }
    },
    'projects.noProject': none,
    'projects.worktreeSettings': folder,
    'projects.setWorktreeSettings': (params) => {
      const o = fields(params)
      return {
        path: absolutePath(o, 'path', platform),
        settings: worktreeSettings(o.settings, platform),
      }
    },
    'projects.updateWorktreeSettings': (params) => {
      const o = fields(params)
      return {
        path: absolutePath(o, 'path', platform),
        changes: worktreeSettingsChanges(o.changes, platform),
      }
    },
    'projects.mcp': folder,
    'projects.skills': folder,
    'paths.complete': (params) => {
      const value = string(fields(params), 'path', PATH_CHARS)
      if (value.includes('\0')) throw invalidParams('path contains a NUL character')
      if (!isCompletablePath(value, platform)) {
        throw invalidParams('path must be an absolute path or start with ~')
      }
      return { path: value }
    },
    'paths.drives': none,
    'paths.places': none,
    'paths.mkdir': (params) => {
      const o = fields(params)
      const parent = string(o, 'parent', PATH_CHARS)
      if (parent.includes('\0')) throw invalidParams('parent contains a NUL character')
      if (!isCompletablePath(parent, platform)) {
        throw invalidParams('parent must be an absolute path or start with ~')
      }
      const name = string(o, 'name', FOLDER_NAME_MAX_CHARS)
      const problem = validateFolderName(name, platform)
      if (problem !== null) throw invalidParams(folderNameErrorMessage(problem, platform))
      return { parent, name }
    },
    'worktrees.inspect': session,
    'worktrees.remove': (params) => {
      const o = fields(params)
      if (o.branch !== 'keep' && o.branch !== 'delete') {
        throw invalidParams('branch must be "keep" or "delete"')
      }
      return {
        sessionId: sessionId(o),
        branch: o.branch,
        expected: inspection(o.expected, platform),
      }
    },
    'worktrees.retrySetup': session,
    'worktrees.skipSetup': session,
    'worktrees.setupLog': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        ...(o.from === undefined ? {} : { from: count(o, 'from') }),
      }
    },
    'worktrees.addRepository': (params) => {
      const o = fields(params)
      const base = o.base === undefined ? undefined : baseRef(o, 'base')
      return {
        sessionId: sessionId(o),
        repositoryPath: absolutePath(o, 'repositoryPath', platform),
        ...(base === undefined ? {} : { base }),
      }
    },
    'links.preview': (params) => ({
      url: string(fields(params), 'url', URL_CHARS),
    }),
    'links.image': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), url: string(o, 'url', URL_CHARS), ask: remoteImageAsk(o) }
    },
    'links.cancelImage': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), url: string(o, 'url', URL_CHARS) }
    },
    'git.status': watching,
    'git.repositories': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(o.repositories === undefined
          ? {}
          : { repositories: repositoryPaths(o, 'repositories', platform, false) }),
      }
    },
    'git.unwatch': watching,
    'git.fetch': project,
    'git.pull': project,
    'git.push': (params) => {
      const o = fields(params)
      const tags = optionalTagNames(o, 'tags')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        branch: refName(o, 'branch'),
        ...(tags === undefined ? {} : { tags }),
      }
    },
    'git.pushTags': (params) => {
      const o = fields(params)
      const branch = o.branch === undefined ? undefined : refName(o, 'branch')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        ...(branch === undefined ? {} : { branch }),
      }
    },
    'git.publish': (params) => {
      const o = fields(params)
      const name = string(o, 'name', 100)
      if (!isRepositoryName(name)) {
        throw invalidParams('name is not a repository name')
      }
      if (o.visibility !== 'private' && o.visibility !== 'public') {
        throw invalidParams('visibility must be private or public')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        name,
        visibility: o.visibility,
      }
    },
    'git.createPullRequest': (params) => {
      const o = fields(params)
      const title = string(o, 'title', 256)
      if (title.trim() === '') throw invalidParams('title must not be blank')
      const body = o.body === '' ? '' : string(o, 'body', 65_536)
      const base = refName(o, 'base')
      if (typeof o.draft !== 'boolean') throw invalidParams('draft must be a boolean')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        title,
        body,
        base,
        draft: o.draft,
      }
    },
    'git.mergeOptions': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), url: mergeUrl(o, 'url') }
    },
    'git.mergePullRequest': (params) => {
      const o = fields(params)
      if (o.deleteBranch !== undefined && typeof o.deleteBranch !== 'boolean') {
        throw invalidParams('deleteBranch must be a boolean')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        url: mergeUrl(o, 'url'),
        headOid: fullObjectId(o, 'headOid'),
        base: refName(o, 'base'),
        method: mergeMethod(o, 'method'),
        ...(o.deleteBranch !== undefined ? { deleteBranch: o.deleteBranch } : {}),
      }
    },
    'git.checkFailures': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), url: mergeUrl(o, 'url') }
    },
    'git.pullRequestFiles': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), url: mergeUrl(o, 'url') }
    },
    'git.pullRequestDiscussions': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), url: mergeUrl(o, 'url') }
    },
    'git.replyPullRequestDiscussion': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        url: mergeUrl(o, 'url'),
        threadId: discussionThreadId(o, 'threadId'),
        body: discussionReplyBody(o, 'body'),
      }
    },
    'git.resolvePullRequestDiscussion': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        url: mergeUrl(o, 'url'),
        threadId: discussionThreadId(o, 'threadId'),
        resolved: flag(o, 'resolved'),
      }
    },
    'git.commit': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), oid: objectId(o, 'oid') }
    },
    'git.changes': project,
    'git.commitMessage': (params) => {
      const o = fields(params)
      const paths = gitPaths(o, 'paths')
      const partialFiles = optionalPartialFiles(o, paths)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths,
        ...(partialFiles !== undefined ? { partialFiles } : {}),
      }
    },
    'git.pullRequestDraft': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), base: refName(o, 'base') }
    },
    'git.incoming': (params) => {
      const o = fields(params)
      if (o.from !== 'upstream' && o.from !== 'base')
        throw invalidParams('from must be upstream or base')
      return { projectPath: absolutePath(o, 'projectPath', platform), from: o.from }
    },
    'git.fileDiff': (params) => {
      const o = fields(params)
      const ref = o.ref === null || o.ref === undefined ? null : objectId(o, 'ref')
      const baseRef = o.baseRef === null || o.baseRef === undefined ? null : objectId(o, 'baseRef')
      const toWorkingTree = optionalFlag(o, 'toWorkingTree')
      if (baseRef !== null && ref === null) {
        throw invalidParams('baseRef requires ref')
      }
      if (toWorkingTree === true && ref === null) {
        throw invalidParams('toWorkingTree requires a commit ref')
      }
      if (toWorkingTree === true && baseRef !== null) {
        throw invalidParams('toWorkingTree cannot be combined with baseRef')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: gitPath(o, 'path'),
        oldPath: o.oldPath === null || o.oldPath === undefined ? null : gitPath(o, 'oldPath'),
        ref,
        ...(baseRef !== null ? { baseRef } : {}),
        ...(toWorkingTree === undefined ? {} : { toWorkingTree }),
      }
    },
    'git.diffImages': (params) => {
      const o = fields(params)
      const ref = o.ref === null || o.ref === undefined ? null : objectId(o, 'ref')
      const baseRef = o.baseRef === null || o.baseRef === undefined ? null : objectId(o, 'baseRef')
      const toWorkingTree = optionalFlag(o, 'toWorkingTree')
      if (baseRef !== null && ref === null) {
        throw invalidParams('baseRef requires ref')
      }
      if (toWorkingTree === true && ref === null) {
        throw invalidParams('toWorkingTree requires a commit ref')
      }
      if (toWorkingTree === true && baseRef !== null) {
        throw invalidParams('toWorkingTree cannot be combined with baseRef')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: gitPath(o, 'path'),
        oldPath: o.oldPath === null || o.oldPath === undefined ? null : gitPath(o, 'oldPath'),
        ref,
        ...(baseRef !== null ? { baseRef } : {}),
        ...(toWorkingTree === undefined ? {} : { toWorkingTree }),
      }
    },
    'git.branches': project,
    'git.graph': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      let limit: number | undefined
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > GIT_GRAPH_MAX_LIMIT
        ) {
          throw invalidParams(`limit must be an integer between 1 and ${GIT_GRAPH_MAX_LIMIT}`)
        }
        limit = o.limit
      }
      let skip: number | undefined
      if (o.skip !== undefined) {
        if (
          typeof o.skip !== 'number' ||
          !Number.isSafeInteger(o.skip) ||
          o.skip < 0 ||
          o.skip > GIT_GRAPH_MAX_SKIP
        ) {
          throw invalidParams(`skip must be an integer between 0 and ${GIT_GRAPH_MAX_SKIP}`)
        }
        skip = o.skip
      }
      let head: boolean | undefined
      if (o.head !== undefined) {
        if (typeof o.head !== 'boolean') {
          throw invalidParams('head must be a boolean')
        }
        head = o.head
      }
      let ref: string | undefined
      if (o.ref !== undefined) {
        if (typeof o.ref !== 'string' || !isValidGraphRef(o.ref)) {
          throw invalidParams(
            'ref must be a valid refs/heads/*, refs/remotes/*, or refs/tags/* ref',
          )
        }
        ref = o.ref
      }
      let stats: boolean | undefined
      if (o.stats !== undefined) {
        if (typeof o.stats !== 'boolean') {
          throw invalidParams('stats must be a boolean')
        }
        stats = o.stats
      }
      let filter: BranchGraphFilter | undefined
      if (o.filter !== undefined) {
        filter = validateGraphFilter(o.filter)
      }
      const requestId = optionalString(o, 'requestId', ID_CHARS)
      if (requestId !== undefined && (!requestId.trim() || requestId.includes('\0'))) {
        throw invalidParams('requestId must be a non-blank string without NUL')
      }
      return {
        projectPath,
        ...(limit === undefined ? {} : { limit }),
        ...(skip === undefined ? {} : { skip }),
        ...(head === undefined ? {} : { head }),
        ...(ref === undefined ? {} : { ref }),
        ...(stats === undefined ? {} : { stats }),
        ...(filter === undefined ? {} : { filter }),
        ...(requestId === undefined ? {} : { requestId }),
      }
    },
    'git.cancelGraph': (params) => {
      const o = fields(params)
      const requestId = string(o, 'requestId', ID_CHARS)
      if (!requestId.trim() || requestId.includes('\0')) {
        throw invalidParams('requestId must be a non-blank string without NUL')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        requestId,
      }
    },
    'git.switchBranch': (params) => {
      const o = fields(params)
      const create = flag(o, 'create')
      const remote = o.remote === undefined ? undefined : refName(o, 'remote')
      const remoteBranch = o.remoteBranch === undefined ? undefined : refName(o, 'remoteBranch')
      if (create && (remote !== undefined || remoteBranch !== undefined)) {
        throw invalidParams('create cannot be combined with remote or remoteBranch')
      }
      if (remoteBranch !== undefined && remote === undefined) {
        throw invalidParams('remoteBranch requires remote')
      }
      const stash = optionalFlag(o, 'stash')
      const includeUntracked = optionalFlag(o, 'includeUntracked')
      const bringChanges = optionalFlag(o, 'bringChanges')
      let stashMessage: string | undefined
      if (o.stashMessage !== undefined) {
        const raw = o.stashMessage === '' ? '' : string(o, 'stashMessage', MAX_STASH_MESSAGE_LENGTH)
        if (raw.includes('\0') || raw.includes('\r') || raw.includes('\n')) {
          throw invalidParams('stashMessage must not contain NUL or newline characters')
        }
        const trimmed = raw.trim()
        if (trimmed !== '') stashMessage = trimmed
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        branch: refName(o, 'branch'),
        create,
        ...(remote !== undefined ? { remote } : {}),
        ...(remoteBranch !== undefined ? { remoteBranch } : {}),
        ...(stash !== undefined ? { stash } : {}),
        ...(includeUntracked !== undefined ? { includeUntracked } : {}),
        ...(stashMessage !== undefined ? { stashMessage } : {}),
        ...(bringChanges !== undefined ? { bringChanges } : {}),
      }
    },
    'git.createBranchWorktree': (params) => {
      const o = fields(params)
      const branch = string(o, 'branch', MAX_BRANCH_LENGTH)
      if (switchBranchNameProblem(branch, MAX_BRANCH_LENGTH) !== null) {
        throw invalidParams('branch is not a valid worktree branch name')
      }
      const from = o.from === undefined ? undefined : objectId(o, 'from')
      const bringChanges = optionalFlag(o, 'bringChanges')
      let stashMessage: string | undefined
      if (o.stashMessage !== undefined) {
        const raw = o.stashMessage === '' ? '' : string(o, 'stashMessage', MAX_STASH_MESSAGE_LENGTH)
        if (raw.includes('\0') || raw.includes('\r') || raw.includes('\n')) {
          throw invalidParams('stashMessage must not contain NUL or newline characters')
        }
        const trimmed = raw.trim()
        if (trimmed !== '') stashMessage = trimmed
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        branch,
        ...(from !== undefined ? { from } : {}),
        ...(bringChanges !== undefined ? { bringChanges } : {}),
        ...(stashMessage !== undefined ? { stashMessage } : {}),
      }
    },
    'git.publishBranch': (params) => {
      const o = fields(params)
      const tags = optionalTagNames(o, 'tags')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        ...(tags === undefined ? {} : { tags }),
      }
    },
    'git.commitChanges': (params) => {
      const o = fields(params)
      const message = string(o, 'message', 65_536)
      if (message.trim() === '') throw invalidParams('message must not be blank')
      if (message.includes('\0')) throw invalidParams('message contains a NUL character')
      const paths = gitPaths(o, 'paths')
      const partialFiles = optionalPartialFiles(o, paths)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        message,
        paths,
        ...(partialFiles !== undefined ? { partialFiles } : {}),
      }
    },
    'git.amendCommit': (params) => {
      const o = fields(params)
      const message = string(o, 'message', 65_536)
      if (message.trim() === '') throw invalidParams('message must not be blank')
      if (message.includes('\0')) throw invalidParams('message contains a NUL character')
      const paths = gitPaths(o, 'paths')
      const partialFiles = optionalPartialFiles(o, paths)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        message,
        paths,
        expectedHead: fullObjectId(o, 'expectedHead'),
        ...(partialFiles !== undefined ? { partialFiles } : {}),
      }
    },
    'git.init': project,
    'git.discardChanges': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      const entries = o.entries !== undefined ? gitChangeEntries(o, 'entries') : undefined
      if (entries !== undefined) {
        const paths = o.paths !== undefined ? gitPaths(o, 'paths') : undefined
        if (paths !== undefined) {
          const entryPaths = new Set(entries.map((entry) => entry.path))
          if (paths.length !== entryPaths.size || paths.some((p) => !entryPaths.has(p))) {
            throw invalidParams('paths must match the unique paths in entries')
          }
        }
        return {
          projectPath,
          ...(paths !== undefined ? { paths } : {}),
          entries,
        }
      }
      return { projectPath, paths: gitPaths(o, 'paths') }
    },
    'git.revertDiffChange': (params) => {
      const o = fields(params)
      const oldVersion = string(o, 'oldVersion', 64)
      if (!SHA256_HEX_RE.test(oldVersion)) {
        throw invalidParams('oldVersion must be a 64-character lowercase hex SHA-256 digest')
      }
      const newVersion = string(o, 'newVersion', 64)
      if (!SHA256_HEX_RE.test(newVersion)) {
        throw invalidParams('newVersion must be a 64-character lowercase hex SHA-256 digest')
      }
      if (!isValidDiffChangeRef(o.change)) {
        throw invalidParams('change must be a valid diff change locator')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: gitPath(o, 'path'),
        oldPath: o.oldPath === null || o.oldPath === undefined ? null : gitPath(o, 'oldPath'),
        oldVersion,
        newVersion,
        change: {
          oldStart: o.change.oldStart,
          oldCount: o.change.oldCount,
          newStart: o.change.newStart,
          newCount: o.change.newCount,
          contentHash: o.change.contentHash,
        },
      }
    },
    'git.undoRevertDiffChange': (params) => {
      const o = fields(params)
      const oldVersion = string(o, 'oldVersion', 64)
      if (!SHA256_HEX_RE.test(oldVersion)) {
        throw invalidParams('oldVersion must be a 64-character lowercase hex SHA-256 digest')
      }
      const currentVersion = string(o, 'currentVersion', 64)
      if (!SHA256_HEX_RE.test(currentVersion)) {
        throw invalidParams('currentVersion must be a 64-character lowercase hex SHA-256 digest')
      }
      const undoToken = string(o, 'undoToken', 64)
      if (!UNDO_TOKEN_RE.test(undoToken)) {
        throw invalidParams('undoToken must be a valid revert undo token')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: gitPath(o, 'path'),
        oldPath: o.oldPath === null || o.oldPath === undefined ? null : gitPath(o, 'oldPath'),
        oldVersion,
        currentVersion,
        undoToken,
      }
    },
    'git.stashes': project,
    'git.stashPush': (params) => {
      const o = fields(params)
      let message: string | undefined
      if (o.message !== undefined) {
        const raw = o.message === '' ? '' : string(o, 'message', MAX_STASH_MESSAGE_LENGTH)
        if (raw.includes('\0') || raw.includes('\r') || raw.includes('\n')) {
          throw invalidParams('message must not contain NUL or newline characters')
        }
        const trimmed = raw.trim()
        if (trimmed !== '') message = trimmed
      }
      const includeUntracked = optionalFlag(o, 'includeUntracked')
      const paths = o.paths === undefined ? undefined : gitPaths(o, 'paths')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(message === undefined ? {} : { message }),
        ...(includeUntracked === undefined ? {} : { includeUntracked }),
        ...(paths === undefined ? {} : { paths }),
      }
    },
    'git.stashApply': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.stashPop': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.stashDrop': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.createBranch': (params) => {
      const o = fields(params)
      const checkout = optionalFlag(o, 'checkout')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        branch: branchName(o, 'branch'),
        from: objectId(o, 'from'),
        ...(checkout === undefined ? {} : { checkout }),
      }
    },
    'git.createTag': (params) => {
      const o = fields(params)
      const message = optionalTagMessage(o, 'message')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        name: tagName(o, 'name'),
        oid: objectId(o, 'oid'),
        ...(message === undefined ? {} : { message }),
      }
    },
    'git.cherryPick': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...commitActionTargets(o),
      }
    },
    'git.revert': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...commitActionTargets(o),
      }
    },
    'git.continueOperation': (params) => {
      const o = fields(params)
      const kind = optionalResumableOperation(o, 'kind')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(kind === undefined ? {} : { kind }),
      }
    },
    'git.abortOperation': (params) => {
      const o = fields(params)
      const kind = optionalResumableOperation(o, 'kind')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(kind === undefined ? {} : { kind }),
      }
    },
    'git.compareWorkingTree': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        oid: objectId(o, 'oid'),
      }
    },
    'git.compareCommits': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        base: objectId(o, 'base'),
        head: objectId(o, 'head'),
      }
    },
    'git.pullRequest': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (!GITHUB_PULL_REQUEST_URL.test(url))
        throw invalidParams('url is not a GitHub pull request')
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.issue': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (githubReferenceOf(url)?.kind !== 'issue') throw invalidParams('url is not a GitHub issue')
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.referenceThread': (params) => {
      const o = fields(params)
      const url = referenceThreadUrl(o, 'url')
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.referencePullFiles': (params) => referencePullParams(params),
    'git.referencePullThreads': (params) => referencePullParams(params),
    'git.referencePullChecks': (params) => referencePullParams(params),
    'git.referenceThreadPage': (params) => {
      const o = fields(params)
      return { url: referenceThreadUrl(o, 'url'), before: referenceCursor(o, 'before') }
    },
    'git.commentOnReference': (params) => {
      const o = fields(params)
      const url = referenceThreadUrl(o, 'url')
      const body = referenceCommentBody(o, 'body')
      if (typeof o.account !== 'string' || !GITHUB_LOGIN.test(o.account)) {
        throw invalidParams('account is not a GitHub login')
      }
      return { url, body, account: o.account }
    },
    'git.replyToReferenceThread': (params) => {
      const o = fields(params)
      const { url } = referencePullParams({ url: o.url })
      if (typeof o.threadId !== 'string' || !REFERENCE_NODE_ID.test(o.threadId)) {
        throw invalidParams('threadId is not a GitHub node id')
      }
      const body = referenceCommentBody(o, 'body')
      if (typeof o.account !== 'string' || !GITHUB_LOGIN.test(o.account)) {
        throw invalidParams('account is not a GitHub login')
      }
      return { url, threadId: o.threadId, body, account: o.account }
    },
    'git.stack': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (githubReferenceOf(url)?.kind !== 'stack') {
        throw invalidParams('url is not a GitHub pull request stack')
      }
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.searchReferences': (params) => {
      const o = fields(params)
      const owner = string(o, 'owner', 128)
      if (!GITHUB_LOGIN.test(owner)) throw invalidParams('owner is not a GitHub login')
      const repo = string(o, 'repo', 128)
      if (!isRepositoryName(repo)) throw invalidParams('repo is not a GitHub repository name')
      const query = o.query
      if (typeof query !== 'string') throw invalidParams('query must be a string')
      if (query.length > 120) throw invalidParams(t('validate.tooLong', { key: 'query', max: 120 }))
      if (query.includes('\0')) throw invalidParams('query contains a NUL character')
      return { owner, repo, query }
    },
    'git.watchReferences': (params) => {
      const o = fields(params)
      const parseUrlList = (raw: unknown, fieldName: string): string[] => {
        if (!Array.isArray(raw) || raw.length > WATCHED_REFERENCES) {
          throw invalidParams(
            `${fieldName} must be an array of at most ${WATCHED_REFERENCES} addresses`,
          )
        }
        return raw.map((url: unknown, index) => {
          const at = `${fieldName}[${index}]`
          const checked = string({ [at]: url }, at, URL_CHARS)
          if (!githubReferenceOf(checked)) throw invalidParams(`${at} is not a GitHub reference`)
          return checked
        })
      }
      const urls = parseUrlList(o.urls, 'urls')
      if (o.refresh !== undefined && typeof o.refresh !== 'boolean') {
        throw invalidParams('refresh must be a boolean')
      }
      return {
        urls,
        ...(o.boardUrls === undefined ? {} : { boardUrls: parseUrlList(o.boardUrls, 'boardUrls') }),
        ...(o.refresh === undefined ? {} : { refresh: o.refresh }),
      }
    },
    'git.avatarUrl': (params) => {
      const login = string(fields(params), 'login', 128)
      if (!GITHUB_LOGIN.test(login)) throw invalidParams('login is not a GitHub login')
      return { login }
    },
    'git.commitAuthorAvatars': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      if (!Array.isArray(o.commits) || o.commits.length > GIT_COMMIT_AVATAR_MAX_ENTRIES) {
        throw invalidParams(
          `commits must be an array of at most ${GIT_COMMIT_AVATAR_MAX_ENTRIES} entries`,
        )
      }
      const commits = o.commits.map((rawEntry: unknown, index: number) => {
        const entry = fields(rawEntry)
        const oid = objectId(entry, 'oid')
        if (
          !Array.isArray(entry.emails) ||
          entry.emails.length === 0 ||
          entry.emails.length > GIT_COMMIT_AVATAR_MAX_EMAILS_PER_ENTRY
        ) {
          throw invalidParams(
            `commits[${index}].emails must have 1 to ${GIT_COMMIT_AVATAR_MAX_EMAILS_PER_ENTRY} entries`,
          )
        }
        const emails = entry.emails.map((rawEmail: unknown, emailIndex: number) => {
          const at = `commits[${index}].emails[${emailIndex}]`
          const email = string({ [at]: rawEmail }, at, GIT_COMMIT_AVATAR_MAX_EMAIL_CHARS).trim()
          if (!email) throw invalidParams(`${at} must not be empty`)
          return email
        })
        return { oid, emails }
      })
      return { projectPath, commits }
    },
    'git.currentPullRequest': project,
    'git.tools': none,
    'media.open': (params) => {
      const o = fields(params)
      return { ...mediaFile(o), sessionId: sessionId(o) }
    },
    'media.authorize': (params) => {
      const o = fields(params)
      const grantSessionId = optionalString(o, 'grantSessionId', ID_CHARS)
      return {
        ...mediaFile(o),
        ...(o.sessionId === undefined ? {} : { sessionId: sessionId(o) }),
        ...(grantSessionId === undefined ? {} : { grantSessionId }),
      }
    },
    'attachments.add': (params) => {
      const o = fields(params)
      const source = fields(o.source)
      return {
        source:
          source.grantId !== undefined
            ? { grantId: string(source, 'grantId', ID_CHARS) }
            : source.projectPath !== undefined
              ? {
                  projectPath: absolutePath(source, 'projectPath', platform),
                  path: relativePath(source, 'path', platform),
                }
              : source.folderPath !== undefined
                ? { folderPath: absolutePath(source, 'folderPath', platform) }
                : source.filePath !== undefined
                  ? { filePath: absolutePath(source, 'filePath', platform) }
                  : {
                      bytes: bytes(source, 'bytes', ATTACHMENT_BYTES),
                      mimeType: string(source, 'mimeType', ID_CHARS),
                      name: string(source, 'name', TEXT_CHARS),
                    },
        thumb: thumbnail(o),
      }
    },
    'attachments.read': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'attachments.update': (params) => {
      const o = fields(params)
      let scaled = null
      if (o.scaled !== null) {
        const image = fields(o.scaled)
        scaled = {
          bytes: bytes(image, 'bytes', ATTACHMENT_BYTES),
          mimeType: string(image, 'mimeType', ID_CHARS),
        }
      }
      return { id: string(o, 'id', ID_CHARS), thumb: thumbnail(o), scaled }
    },
    'attachments.remove': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'attachments.held': (params) => {
      const ids = fields(params).ids
      if (!Array.isArray(ids) || ids.length > HELD_ATTACHMENTS) {
        throw invalidParams(`ids must be an array of at most ${HELD_ATTACHMENTS} attachment ids`)
      }
      return {
        ids: ids.map((id: unknown, index) => {
          if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) {
            throw invalidParams(`ids[${index}] must be an attachment id`)
          }
          return id
        }),
      }
    },
    'files.list': (params) => {
      const o = fields(params)
      const known = optionalString(o, 'known', ID_CHARS)
      const background = optionalFlag(o, 'background')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(known === undefined ? {} : { known }),
        ...(background === undefined ? {} : { background }),
      }
    },
    'files.watch': project,
    'files.unwatch': project,
    'files.listFolder': (params) => {
      const o = fields(params)
      const sid = optionalString(o, 'sessionId', ID_CHARS)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        ...(sid === undefined ? {} : { sessionId: sid }),
      }
    },
    'files.stat': (params) => {
      const o = fields(params)
      const sid = optionalString(o, 'sessionId', ID_CHARS)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        ...(sid === undefined ? {} : { sessionId: sid }),
      }
    },
    'files.statOutside': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: hostFsPath(o, 'path', platform),
      }
    },
    'files.linkTarget': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
      }
    },
    'files.read': (params) => {
      const o = fields(params)
      const asText = optionalFlag(o, 'asText')
      const sid = optionalString(o, 'sessionId', ID_CHARS)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        ...(asText === undefined ? {} : { asText }),
        ...(sid === undefined ? {} : { sessionId: sid }),
      }
    },
    'files.setEncoding': (params) => {
      const o = fields(params)
      const repository = optionalFlag(o, 'repository')
      const sid = optionalString(o, 'sessionId', ID_CHARS)
      if (o.encoding !== null && !isTextEncoding(o.encoding)) {
        throw invalidParams('encoding must be a known text encoding or null')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: gitPath(o, 'path'),
        encoding: o.encoding,
        ...(repository === undefined ? {} : { repository }),
        ...(sid === undefined ? {} : { sessionId: sid }),
      }
    },
    'files.search': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        query: string(o, 'query', TEXT_CHARS),
      }
    },
    'files.agentFolder': session,
    'files.readAgentFile': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), path: absolutePath(o, 'path', platform) }
    },
    'files.write': (params) => {
      const o = fields(params)
      // An empty file is text too, so `string` does not fit; the host checks the size in bytes.
      if (typeof o.text !== 'string') throw invalidParams('text must be a string')
      const path = relativePath(o, 'path', platform)
      const writeLimit = fileReadLimit(path)
      if (o.text.length > writeLimit) {
        throw invalidParams(
          writeLimit === FILE_READ_LIMIT
            ? t('validate.textTooLarge')
            : t('files.textTooLarge', { bytes: writeLimit }),
        )
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path,
        text: o.text,
        version: o.version === null ? null : string(o, 'version', ID_CHARS),
      }
    },
    'files.create': (params) => {
      const o = fields(params)
      if (o.kind !== 'file' && o.kind !== 'folder')
        throw invalidParams('kind must be file or folder')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        kind: o.kind,
      }
    },
    'files.rename': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        from: relativePath(o, 'from', platform),
        to: relativePath(o, 'to', platform),
      }
    },
    'files.move': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        folder: relativeFolder(o, 'folder', platform),
      }
    },
    'files.copy': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        folder: relativeFolder(o, 'folder', platform),
      }
    },
    'files.upload': (params) => {
      const o = fields(params)
      const source = fields(o.source)
      const replace = optionalFlag(o, 'replace')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        source:
          source.grantId !== undefined
            ? { grantId: string(source, 'grantId', ID_CHARS) }
            : { bytes: bytes(source, 'bytes', ATTACHMENT_BYTES, true) },
        ...(replace === undefined ? {} : { replace }),
      }
    },
    'files.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        ...(permanently === undefined ? {} : { permanently }),
      }
    },
    'files.preview': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), path: relativePath(o, 'path', platform) }
    },
    'fs.roots': none,
    'fs.listDir': (params) => {
      const o = fields(params)
      const includeHidden = optionalFlag(o, 'includeHidden')
      let limit: number | undefined
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > 5_000
        ) {
          throw invalidParams('limit must be an integer between 1 and 5000')
        }
        limit = o.limit
      }
      return {
        path: hostFsPath(o, 'path', platform),
        ...(includeHidden === undefined ? {} : { includeHidden }),
        ...(limit === undefined ? {} : { limit }),
      }
    },
    'fs.stat': (params) => {
      const o = fields(params)
      return { path: hostFsPath(o, 'path', platform) }
    },
    'fs.read': (params) => {
      const o = fields(params)
      const asText = optionalFlag(o, 'asText')
      return {
        path: hostFsPath(o, 'path', platform),
        ...(asText === undefined ? {} : { asText }),
      }
    },
    'fs.write': (params) => {
      const o = fields(params)
      if (typeof o.text !== 'string') throw invalidParams('text must be a string')
      const target = hostFsPath(o, 'path', platform)
      const writeLimit = fileReadLimit(target)
      if (o.text.length > writeLimit) {
        throw invalidParams(
          writeLimit === FILE_READ_LIMIT
            ? t('validate.textTooLarge')
            : t('files.textTooLarge', { bytes: writeLimit }),
        )
      }
      return {
        path: target,
        text: o.text,
        version: o.version === null ? null : string(o, 'version', ID_CHARS),
      }
    },
    'fs.mkdir': (params) => {
      const o = fields(params)
      return { path: hostFsPath(o, 'path', platform) }
    },
    'fs.rename': (params) => {
      const o = fields(params)
      return {
        from: hostFsPath(o, 'from', platform),
        to: hostFsPath(o, 'to', platform),
      }
    },
    'fs.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return {
        paths: hostFsPaths(o, 'paths', platform),
        ...(permanently === undefined ? {} : { permanently }),
      }
    },
    'projectConfig.consents': none,
    'projectConfig.allow': (params) => ({
      folder: absolutePath(fields(params), 'folder', platform),
    }),
    'projectConfig.reset': (params) => ({
      folder: absolutePath(fields(params), 'folder', platform),
    }),
    'fileAccess.decline': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.pickFile': (params) => {
      const o = fields(params)
      const pathValue = optionalString(o, 'path', 4_096)
      const runningSend = o.runningSend
      if (
        runningSend !== undefined &&
        runningSend !== 'queue' &&
        runningSend !== 'steer' &&
        runningSend !== 'quickReply'
      ) {
        throw invalidParams('runningSend must be "queue", "steer", or "quickReply"')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        ...(pathValue ? { path: pathValue } : {}),
        ...(runningSend ? { runningSend } : {}),
      }
    },
    'fileAccess.probe': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const sid = o.sessionId === undefined ? undefined : sessionId(o)
      const eid = optionalString(o, 'entryId', ID_CHARS)
      return {
        ...(sid !== undefined ? { sessionId: sid } : {}),
        ...(eid !== undefined ? { entryId: eid } : {}),
      }
    },
    'fileAccess.reopen': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.dismissFallback': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.completeFallback': (params) => {
      const o = fields(params)
      const runningSend = o.runningSend
      if (
        runningSend !== undefined &&
        runningSend !== 'queue' &&
        runningSend !== 'steer' &&
        runningSend !== 'quickReply'
      ) {
        throw invalidParams('runningSend must be "queue", "steer", or "quickReply"')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        ...(runningSend ? { runningSend } : {}),
      }
    },
  }
}
