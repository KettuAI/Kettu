// Thin RPC dispatch helpers forwarding git project methods from AgentHost to GitServiceApi.

import type { HostContract } from '@shared/agent-host'
import type { GitServiceApi } from './api'

type GitProjectCall = <T>(
  projectPath: string,
  run: (git: GitServiceApi, canonical: string) => Promise<T>,
) => Promise<T>

type GitRpcMethod =
  | 'git.fetch'
  | 'git.pull'
  | 'git.push'
  | 'git.pushTags'
  | 'git.publish'
  | 'git.createPullRequest'
  | 'git.mergeOptions'
  | 'git.checkFailures'
  | 'git.pullRequestFiles'
  | 'git.commit'
  | 'git.changes'
  | 'git.incoming'
  | 'git.fileDiff'
  | 'git.diffImages'
  | 'git.branches'
  | 'git.graph'
  | 'git.switchBranch'
  | 'git.publishBranch'
  | 'git.commitChanges'
  | 'git.discardChanges'
  | 'git.stashes'
  | 'git.stashPush'
  | 'git.stashApply'
  | 'git.stashPop'
  | 'git.stashDrop'

type GitRpcHandlers = {
  [K in GitRpcMethod]: (params: HostContract[K]['params']) => Promise<HostContract[K]['result']>
}

type EncodingChoiceOf = NonNullable<Parameters<GitServiceApi['fileDiff']>[4]>

export function createGitRpcHandlers(
  gitProjectCall: GitProjectCall,
  encodingChoice: (projectPath: string, file: string) => ReturnType<EncodingChoiceOf>,
): GitRpcHandlers {
  return {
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
    'git.checkFailures': ({ projectPath, url }) =>
      gitProjectCall(projectPath, (g, p) => g.checkFailures(p, url)),
    'git.pullRequestFiles': ({ projectPath, url }) =>
      gitProjectCall(projectPath, (g, p) => g.pullRequestFiles(p, url)),
    'git.commit': ({ projectPath, oid }) => gitProjectCall(projectPath, (g, p) => g.commit(p, oid)),
    'git.changes': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.changes(p)),
    'git.incoming': ({ projectPath, from }) =>
      gitProjectCall(projectPath, (g, p) => g.incoming(p, from)),
    'git.fileDiff': ({ projectPath, path, oldPath, ref, baseRef }) =>
      gitProjectCall(projectPath, (g, p) =>
        g.fileDiff(p, path, oldPath, ref, (file) => encodingChoice(p, file), baseRef),
      ),
    'git.diffImages': ({ projectPath, path, oldPath, ref, baseRef }) =>
      gitProjectCall(projectPath, (g, p) => g.diffImages(p, path, oldPath, ref, baseRef)),
    'git.branches': ({ projectPath }) => gitProjectCall(projectPath, (g, p) => g.branches(p)),
    'git.graph': ({ projectPath, limit, skip, head }) =>
      gitProjectCall(projectPath, (g, p) => g.graph(p, { limit, skip, head })),
    'git.switchBranch': ({ projectPath, branch, create, ...options }) =>
      gitProjectCall(projectPath, (g, p) => g.switchBranch(p, branch, create, options)),
    'git.publishBranch': ({ projectPath, remote, tags }) =>
      gitProjectCall(projectPath, (g, p) => g.publishBranch(p, remote, tags)),
    'git.commitChanges': ({ projectPath, message, paths }) =>
      gitProjectCall(projectPath, (g, p) => g.commitChanges(p, message, paths)),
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
