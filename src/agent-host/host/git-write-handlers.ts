// Git write and stash RPC handlers delegated by the agent host to the git service.

import type { HostContract } from '@shared/agent-host'
import type { GitServiceApi } from '../git'

type GitWriteMethod =
  | 'git.fetch'
  | 'git.pull'
  | 'git.push'
  | 'git.pushTags'
  | 'git.publish'
  | 'git.switchBranch'
  | 'git.publishBranch'
  | 'git.commitChanges'
  | 'git.amendCommit'
  | 'git.discardChanges'
  | 'git.stashes'
  | 'git.stashPush'
  | 'git.stashApply'
  | 'git.stashPop'
  | 'git.stashDrop'

export function gitWriteHandlers(
  gitProjectCall: <T>(
    projectPath: string,
    call: (git: GitServiceApi, canonical: string) => Promise<T>,
  ) => Promise<T>,
): {
  [M in GitWriteMethod]: (params: HostContract[M]['params']) => Promise<HostContract[M]['result']>
} {
  return {
    'git.fetch': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.fetch(p)),
    'git.pull': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.pull(p)),
    'git.push': ({ projectPath, remote, branch, tags }) =>
      gitProjectCall(projectPath, (g, p) => g.push(p, { remote, branch, tags })),
    'git.pushTags': ({ projectPath, remote, branch }) =>
      gitProjectCall(projectPath, (g, p) => g.pushTags(p, remote, branch)),
    'git.publish': ({ projectPath, name, visibility }) =>
      gitProjectCall(projectPath, (g, p) => g.publish(p, name, visibility)),
    'git.switchBranch': ({ projectPath, branch, create, ...options }) =>
      gitProjectCall(projectPath, (g, p) => g.switchBranch(p, branch, create, options)),
    'git.publishBranch': ({ projectPath, remote, tags }) =>
      gitProjectCall(projectPath, (g, p) => g.publishBranch(p, remote, tags)),
    'git.commitChanges': ({ projectPath, message, paths }) =>
      gitProjectCall(projectPath, (g, p) => g.commitChanges(p, message, paths)),
    'git.amendCommit': ({ projectPath, message, paths, expectedHead }) =>
      gitProjectCall(projectPath, (g, p) => g.amendCommit(p, message, paths, expectedHead)),
    'git.discardChanges': ({ projectPath, paths, entries }) =>
      gitProjectCall(projectPath, (g, p) => g.discardChanges(p, entries ?? paths ?? [])),
    'git.stashes': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.stashes(p)),
    'git.stashPush': ({ projectPath, message, includeUntracked }) =>
      gitProjectCall(projectPath, (g, p) => g.stashPush(p, { message, includeUntracked })),
    'git.stashApply': ({ projectPath, ref, oid }) =>
      gitProjectCall(projectPath, (g, p) => g.stashApply(p, ref, oid)),
    'git.stashPop': ({ projectPath, ref, oid }) =>
      gitProjectCall(projectPath, (g, p) => g.stashPop(p, ref, oid)),
    'git.stashDrop': ({ projectPath, ref, oid }) =>
      gitProjectCall(projectPath, (g, p) => g.stashDrop(p, ref, oid)),
  }
}
