// Git RPC request handlers forwarded from the agent host to GitServiceApi.

import type { PartialFileCommit } from '@shared/diff-change'
import type { Platform } from '@shared/platform'
import { HostError } from '../errors'
import { t } from '../i18n'
import { folderName, pathKey, samePath } from '../paths'
import { isInRepository } from '../project-repositories'
import type { Projects } from '../projects'
import type { Handlers } from '../rpc'
import type { SessionManager } from '../sessions'
import type { EnvironmentService } from '../shell-env'
import type { EncodingChoice } from '../text-encoding/decode'
import type { WorktreeManager } from '../worktrees/manager'
import type { GitServiceApi } from './api'
import type { RepositoryTarget } from './repositories'
import type { GitRetains } from './retains'
import type { FileWriteLock } from './revert-change'

export type GitMethod = Extract<keyof Handlers, `git.${string}`>

export interface GitHandlerDeps {
  platform: Platform
  env: EnvironmentService
  hasPort: (portId: string) => boolean
  isUserPort: (portId: string) => boolean
  projects: Projects
  sessions: SessionManager
  worktrees: WorktreeManager
  gitRetains: GitRetains
  requireGit: () => GitServiceApi
  gitProject: (projectPath: string) => Promise<string>
  gitCall: <T>(run: (git: GitServiceApi) => Promise<T>) => Promise<T>
  gitProjectCall: <T>(
    projectPath: string,
    run: (git: GitServiceApi, canonical: string) => Promise<T>,
  ) => Promise<T>
  encodingChoice: (root: string, file: string) => Promise<EncodingChoice>
  fileWriter?: FileWriteLock
  notifyFilesChanged?: (root: string) => void
  commitMessage: (
    projectPath: string,
    paths: string[],
    partialFiles?: readonly PartialFileCommit[],
  ) => Promise<string>
  pullRequestDraft: (
    projectPath: string,
    base: string,
  ) => Promise<{ title: string; body: string; agent?: string; fallbackFrom?: string }>
}

export function gitHandlers(deps: GitHandlerDeps): Pick<Handlers, GitMethod> {
  const {
    platform,
    env,
    hasPort,
    isUserPort,
    projects,
    sessions,
    worktrees,
    gitRetains,
    requireGit,
    gitProject,
    gitCall,
    gitProjectCall,
    encodingChoice,
    fileWriter,
    notifyFilesChanged,
    commitMessage,
    pullRequestDraft,
  } = deps

  return {
    'git.status': async ({ projectPath, watcher }, { portId }) => {
      const git = requireGit()
      const canonical = await gitProject(projectPath)
      await env.ready()
      if (!hasPort(portId)) return gitCall((g) => g.status(canonical))
      const key = pathKey(canonical, platform)
      if (gitRetains.add(key, canonical, portId, watcher ?? '')) {
        git.retain(canonical, portId)
      }
      return gitCall((g) => g.status(canonical))
    },
    'git.repositories': ({ projectPath, repositories: named }) =>
      gitProjectCall(projectPath, async (g, canonical) => {
        await env.ready()
        const read = (targets: readonly RepositoryTarget[]) =>
          g.repositories(
            targets.filter(
              ({ root }) => !named || named.some((path) => samePath(path, root, platform)),
            ),
          )
        const taskFolder = sessions.worktreeByFolder(canonical)
        if (taskFolder?.worktree.repositories) {
          const owner =
            projects.find(taskFolder.record.projectOwner ?? taskFolder.record.projectPath) ?? null
          const projectRepos = owner ? await projects.repositoriesOf(owner) : []
          return read(
            taskFolder.worktree.repositories.map((entry) => {
              const matched = projectRepos.find((r) => samePath(r.path, entry.repo, platform))
              return {
                root: entry.path,
                name: matched?.name ?? folderName(entry.repo, platform),
                source: matched?.source ?? 'discovered',
              }
            }),
          )
        }
        const record = projects.find(canonical) ?? (await projects.matchRepository(canonical))
        if (record) {
          const repositories = await projects.repositoriesOf(record)
          return read(
            repositories
              .filter((repository) => repository.git && repository.missing !== true)
              .map(({ path, name, source }) => ({ root: path, name, source })),
          )
        }
        if (!(await isInRepository(canonical, platform))) return []
        return read([
          {
            root: canonical,
            name: folderName(canonical, platform),
            source: 'root',
          },
        ])
      }),
    'git.unwatch': async ({ projectPath, watcher }, { portId }) => {
      const git = requireGit()
      // The folder may be gone by now; the retained entry still knows its canonical path.
      const canonical = await projects.resolveDirectory(projectPath).catch(() => projectPath)
      const key = pathKey(canonical, platform)
      const path = gitRetains.remove(key, portId, watcher ?? '')
      if (path !== null) git.release(path, portId)
    },
    'git.fetch': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.fetch(p)),
    'git.pull': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.pull(p)),
    'git.push': ({ projectPath, remote, branch, tags }) =>
      gitProjectCall(projectPath, (g, p) => g.push(p, { remote, branch, tags })),
    'git.pushTags': ({ projectPath, remote, branch }) =>
      gitProjectCall(projectPath, (g, p) => g.pushTags(p, remote, branch)),
    'git.publish': ({ projectPath, name, visibility }) =>
      gitProjectCall(projectPath, (g, p) => g.publish(p, name, visibility)),
    'git.createPullRequest': ({ projectPath, title, body, base, draft }) =>
      gitProjectCall(projectPath, (g, p) => g.createPullRequest(p, { title, body, base, draft })),
    'git.mergeOptions': ({ projectPath, url }) =>
      gitProjectCall(projectPath, (g, p) => g.mergeOptions(p, url)),
    'git.mergePullRequest': ({ projectPath, ...request }, { portId }) => {
      if (!isUserPort(portId)) {
        throw new HostError('forbidden', t('git.merge.notUser'))
      }
      return gitProjectCall(projectPath, (g, p) => g.mergePullRequest(p, request))
    },
    'git.checkFailures': ({ projectPath, url }) =>
      gitProjectCall(projectPath, (g, p) => g.checkFailures(p, url)),
    'git.pullRequestFiles': ({ projectPath, url }) =>
      gitProjectCall(projectPath, (g, p) => g.pullRequestFiles(p, url)),
    'git.pullRequestDiscussions': ({ projectPath, url }) =>
      gitProjectCall(projectPath, (g, p) => {
        g.pullRequestOpened(url)
        return g.pullRequestDiscussions(p, url)
      }),
    'git.replyPullRequestDiscussion': ({ projectPath, ...request }, { portId }) => {
      if (!isUserPort(portId)) {
        throw new HostError('forbidden', t('git.discussions.notUser'))
      }
      return gitProjectCall(projectPath, (g, p) => g.replyPullRequestDiscussion(p, request))
    },
    'git.resolvePullRequestDiscussion': ({ projectPath, ...request }, { portId }) => {
      if (!isUserPort(portId)) {
        throw new HostError('forbidden', t('git.discussions.notUser'))
      }
      return gitProjectCall(projectPath, (g, p) => g.resolvePullRequestDiscussion(p, request))
    },
    'git.commit': ({ projectPath, oid }) => gitProjectCall(projectPath, (g, p) => g.commit(p, oid)),
    'git.changes': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.changes(p)),
    'git.commitMessage': ({ projectPath, paths, partialFiles }) =>
      commitMessage(projectPath, paths, partialFiles),
    'git.pullRequestDraft': ({ projectPath, base }) => pullRequestDraft(projectPath, base),
    'git.incoming': ({ projectPath, from }) =>
      gitProjectCall(projectPath, (g, p) => g.incoming(p, from)),
    'git.fileDiff': ({ projectPath, path, oldPath, ref, baseRef, toWorkingTree }) =>
      gitProjectCall(projectPath, (g, p) =>
        g.fileDiff(
          p,
          path,
          oldPath,
          ref,
          (file) => encodingChoice(p, file),
          baseRef,
          toWorkingTree,
        ),
      ),
    'git.diffImages': ({ projectPath, path, oldPath, ref, baseRef, toWorkingTree }) =>
      gitProjectCall(projectPath, (g, p) =>
        g.diffImages(p, path, oldPath, ref, baseRef, toWorkingTree),
      ),
    'git.branches': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.branches(p)),
    'git.graph': ({ projectPath, limit, skip, head, ref, stats, filter, requestId }, { portId }) =>
      gitProjectCall(projectPath, (g, p) =>
        g.graph(p, {
          limit,
          skip,
          head,
          ref,
          stats,
          filter,
          ...(requestId ? { requestId, ownerId: portId } : {}),
        }),
      ),
    'git.cancelGraph': ({ requestId }, { portId }) =>
      gitCall((g) => Promise.resolve({ cancelled: g.cancelGraph(portId, requestId) })),
    'git.switchBranch': ({ projectPath, branch, create, ...options }) =>
      gitProjectCall(projectPath, (g, p) => g.switchBranch(p, branch, create, options)),
    'git.createBranchWorktree': ({ projectPath, ...params }) =>
      gitProjectCall(projectPath, (g, p) =>
        g.createBranchWorktree(p, {
          ...params,
          createWorktree: (repoRoot, branch, base) =>
            worktrees.create(repoRoot, {
              branch,
              base,
              singleRepository: true,
              text: branch,
            }),
        }),
      ),
    'git.publishBranch': ({ projectPath, remote, tags }) =>
      gitProjectCall(projectPath, (g, p) => g.publishBranch(p, remote, tags)),
    'git.commitChanges': ({ projectPath, message, paths, partialFiles }) =>
      gitProjectCall(projectPath, (g, p) =>
        g.commitChanges(p, message, paths, {
          ...(partialFiles ? { partialFiles } : {}),
          choiceOf: (file) => encodingChoice(p, file),
        }),
      ),
    'git.amendCommit': ({ projectPath, expectedHead, message, paths, partialFiles }) =>
      gitProjectCall(projectPath, (g, p) =>
        g.amendCommit(p, message, paths, expectedHead, {
          ...(partialFiles ? { partialFiles } : {}),
          choiceOf: (file) => encodingChoice(p, file),
        }),
      ),
    'git.init': ({ projectPath }) =>
      gitProjectCall(projectPath, async (g, p) => {
        const done = await g.init(p)
        const record = projects.find(p)
        if (record) void projects.rescan(record).catch(() => {})
        return done
      }),
    'git.discardChanges': ({ projectPath, paths, entries }) =>
      gitProjectCall(projectPath, (g, p) => g.discardChanges(p, entries ?? paths ?? [])),
    'git.revertDiffChange': ({ projectPath, path, oldPath, oldVersion, newVersion, change }) =>
      gitProjectCall(projectPath, async (g, p) => {
        const outcome = await g.revertDiffChange(
          p,
          { path, oldPath, oldVersion, newVersion, change },
          {
            choiceOf: (file) => encodingChoice(p, file),
            ...(fileWriter ? { writer: fileWriter } : {}),
          },
        )
        notifyFilesChanged?.(p)
        return outcome
      }),
    'git.undoRevertDiffChange': ({
      projectPath,
      path,
      oldPath,
      oldVersion,
      currentVersion,
      undoToken,
    }) =>
      gitProjectCall(projectPath, async (g, p) => {
        const outcome = await g.undoRevertDiffChange(
          p,
          { path, oldPath, oldVersion, currentVersion, undoToken },
          {
            choiceOf: (file) => encodingChoice(p, file),
            ...(fileWriter ? { writer: fileWriter } : {}),
          },
        )
        notifyFilesChanged?.(p)
        return outcome
      }),
    'git.stashes': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.stashes(p)),
    'git.stashPush': ({ projectPath, message, includeUntracked, paths }) =>
      gitProjectCall(projectPath, (g, p) => g.stashPush(p, { message, includeUntracked, paths })),
    'git.stashApply': ({ projectPath, ref, oid }) =>
      gitProjectCall(projectPath, (g, p) => g.stashApply(p, ref, oid)),
    'git.stashPop': ({ projectPath, ref, oid }) =>
      gitProjectCall(projectPath, (g, p) => g.stashPop(p, ref, oid)),
    'git.stashDrop': ({ projectPath, ref, oid }) =>
      gitProjectCall(projectPath, (g, p) => g.stashDrop(p, ref, oid)),
    'git.createBranch': ({ projectPath, branch, from, checkout }) =>
      gitProjectCall(projectPath, (g, p) => g.createBranch(p, branch, from, checkout)),
    'git.createTag': ({ projectPath, name, oid, message }) =>
      gitProjectCall(projectPath, (g, p) => g.createTag(p, name, oid, message)),
    'git.cherryPick': ({ projectPath, oid, oids }) =>
      gitProjectCall(projectPath, (g, p) => g.cherryPick(p, oids ?? oid!)),
    'git.revert': ({ projectPath, oid, oids }) =>
      gitProjectCall(projectPath, (g, p) => g.revert(p, oids ?? oid!)),
    'git.continueOperation': ({ projectPath, kind }) =>
      gitProjectCall(projectPath, (g, p) => g.continueOperation(p, kind)),
    'git.abortOperation': ({ projectPath, kind }) =>
      gitProjectCall(projectPath, (g, p) => g.abortOperation(p, kind)),
    'git.compareWorkingTree': ({ projectPath, oid }) =>
      gitProjectCall(projectPath, (g, p) => g.compareWorkingTree(p, oid)),
    'git.compareCommits': ({ projectPath, base, head }) =>
      gitProjectCall(projectPath, (g, p) => g.compareCommits(p, base, head)),
    'git.pullRequest': ({ url, fresh }) =>
      gitCall((g) => {
        g.pullRequestOpened(url)
        return g.pullRequest(url, fresh)
      }),
    'git.issue': ({ url, fresh }) => gitCall((g) => g.issue(url, fresh)),
    'git.stack': ({ url, fresh }) => gitCall((g) => g.stack(url, fresh)),
    'git.referenceThread': ({ url, fresh }) => gitCall((g) => g.referenceThread(url, fresh)),
    'git.referenceThreadPage': ({ url, before }) =>
      gitCall((g) => g.referenceThreadPage(url, before)),
    'git.referencePullFiles': ({ url, fresh }) => gitCall((g) => g.referencePullFiles(url, fresh)),
    'git.referencePullThreads': ({ url, fresh }) =>
      gitCall((g) => g.referencePullThreads(url, fresh)),
    'git.referencePullChecks': ({ url, fresh }) =>
      gitCall((g) => g.referencePullChecks(url, fresh)),
    'git.commentOnReference': ({ url, body, account }, { portId }) => {
      if (!isUserPort(portId)) {
        throw new HostError('forbidden', t('git.thread.notUser'))
      }
      return gitCall((g) => g.commentOnReference(url, body, account))
    },
    'git.replyToReferenceThread': ({ url, threadId, body, account }, { portId }) => {
      if (!isUserPort(portId)) {
        throw new HostError('forbidden', t('git.thread.notUser'))
      }
      return gitCall((g) => g.replyToReferenceThread(url, threadId, body, account))
    },
    'git.searchReferences': ({ owner, repo, query }) =>
      gitCall((g) => g.searchReferences(owner, repo, query)),
    // Its first sweep probes gh, so it waits for the environment as every other git call does.
    'git.watchReferences': ({ urls, boardUrls, refresh }, { portId }) =>
      gitCall(async (g) => {
        if (hasPort(portId)) {
          g.watchReferences(portId, urls, boardUrls, refresh ? { refresh: true } : undefined)
        }
      }),
    'git.avatarUrl': ({ login }) => gitCall((g) => g.avatarUrl(login)),
    'git.commitAuthorAvatars': ({ projectPath, commits }) =>
      gitProjectCall(projectPath, (g, p) => g.commitAuthorAvatars(p, commits)),
    'git.currentPullRequest': ({ projectPath }) =>
      gitProjectCall(projectPath, async (g, p) => {
        const pr = await g.currentPullRequest(p)
        if (pr) g.pullRequestOpened(pr.url)
        return pr
      }),
    'git.tools': () => gitCall((g) => g.tools()),
  }
}
