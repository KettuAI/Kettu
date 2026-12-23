# Git

See where a repository stands and act on it, through the same service as Kettu's Git panel: what the panel shows and the plugin gets are one thing, and the panel follows what the plugin does.

## Permissions

| Permission  | Risk    | The user reads                                                                                |
| ----------- | ------- | --------------------------------------------------------------------------------------------- |
| `git.read`  | caution | See branches, the contents of changed files, history and pull requests of your projects.      |
| `git.write` | high    | Commit, push, pull, switch branches, discard changes, and open or merge pull requests as you. |

The user agrees once, when they install the plugin. Nothing asks again for each call, and the plugin's page lists each commit, push and merge it made. `git.write` does not include `git.read`. `git.read` shows what is in files too: the contents of changed files, and of the files any commit changed. What [the file calls never reach](./files.md#what-is-never-reachable) stays closed here as well. What they do not write can still come with a branch or a pull, since what the user's own repository holds is theirs. Git signs in, signs commits and runs the repository's hooks as it does for the user in Kettu; the plugin never gets a token. There is no way to force a push.

## Which repository

Every call takes `project` or `session`, named as for [the file calls](./files.md#where-a-path-starts), and optionally `in`: a folder below it that is a repository of its own, such as a submodule. A path anywhere else on the computer is not taken.

Paths in answers and options are relative to the repository's top folder, as Git gives them. When the project is a folder deeper in the repository, `status.folder` says which: `path` of `git.changes` minus `folder/` is the `path` for `files.*`.

Commits are named by their full id. Texts that Git writes itself, in `log` and in some errors, are in the user's language and change between versions: show them, never test for them.

## Reading

All need `git.read`.

### `git.status(options)`

Where the repository stands, or `null` when the folder is in none.

| Field           | Type                                                                        | Meaning                                                                             |
| --------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `branch`        | `string \| null`                                                            | Null when a commit is checked out itself, and before the first commit.              |
| `commit`        | `string \| null`                                                            | Null before the first one.                                                          |
| `detached`      | `boolean`                                                                   |                                                                                     |
| `folder`        | `string`                                                                    | From the repository's top folder to the one you named, `''` when they are the same. |
| `upstream`      | `{ name, ahead, behind } \| null`                                           | Null while the branch is not published. As of `fetchedAt`.                          |
| `base`          | `{ name, ahead, behind } \| null`                                           | Against the default branch.                                                         |
| `defaultBranch` | `string \| null`                                                            |                                                                                     |
| `changes`       | `{ files, staged, unstaged, untracked, conflicted, insertions, deletions }` | Numbers. `files` counts one that is staged and changed again once.                  |
| `operation`     | `'merge' \| 'rebase' \| 'cherry-pick' \| 'revert' \| null`                  | Under way, and waiting for the user.                                                |
| `remote`        | `{ name, url, owner, repo } \| null`                                        | `url` without a sign-in in it. `owner` and `repo` only for one on github.com.       |
| `push`          | `{ remote, branch, first } \| null`                                         | Where `git.push` would go; `first` when it publishes the branch.                    |
| `fetchedAt`     | `number \| null`                                                            | Milliseconds since the epoch.                                                       |

```js
async function standing(project) {
  const status = await kettu.call('git.status', { project })
  if (!status) return 'Not a repository'
  const { branch, changes, upstream } = status
  return `${branch ?? 'No branch'}, ${changes.files} changed, ${upstream?.ahead ?? 0} to push`
}
```

### `git.branches(options)`

`{ branches, remoteBranches, remotes }`. A local branch has `name`, `commit`, `committedAt`, `current` and `inWorktree`, which is true when it is checked out in another folder. A branch of a remote has `name`, `commit` and `committedAt`, as last fetched.

### `git.changes(options)`

The files changed and not committed, or with `commit` the ones that commit changed: `{ files, nextCursor }`. Also takes `limit`, 500 when left out and at most 2,000, and `cursor`.

| Field of a file           | Type             | Meaning                                                                                         |
| ------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `path`                    | `string`         |                                                                                                 |
| `oldPath`                 | `string \| null` | Before it was renamed or copied.                                                                |
| `status`                  | `string`         | `added`, `modified`, `deleted`, `renamed`, `copied`, `typechange`, `untracked` or `conflicted`. |
| `insertions`, `deletions` | `number \| null` | Null for a binary file and one Git does not follow yet.                                         |

### `git.diff(options)`

Both sides of one file: `{ path, before, after, patch, binary, tooLarge }`. Pass its `path`, a renamed file's `oldPath`, and `commit` for a change in the past. `before` is null for a new file and `after` for a deleted one; both are null when `binary` or `tooLarge` is true. `patch` is there when Kettu worked it out. A file that has not changed is an error.

```js
async function review(project) {
  const { files } = await kettu.call('git.changes', { project })
  for (const { path, oldPath } of files) {
    const diff = await kettu.call('git.diff', { project, path, ...(oldPath ? { oldPath } : {}) })
    if (diff.after?.includes('console.log(')) console.warn(`${path} still logs`)
  }
}
```

### `git.log(options)`

The commits of the current branch, newest first, or with `all: true` of every branch and tag: `{ commits, nextCursor }`. `limit` is 50 when left out and at most 200. A commit has `commit`, `parents`, `subject`, `author`, `authorEmail`, `authoredAt` and `refs`, the branches and tags at it.

### `git.pullRequest(options)`

The pull request of the current branch, or `null`. With `number`, that one of the repository on github.com. It asks GitHub or GitLab with the sign-in the user has for them in Kettu, and rejects when there is none. The fields: `url`, `owner`, `repo`, `number`, `title`, `state` (`open`, `draft`, `merged`, `closed`), `head`, `base`, `commit`, `author`, `checks`, `review`, `mergeable`, `additions`, `deletions`, `changedFiles`, `createdAt`, `updatedAt`, `mergedAt`, `closedAt`.

## Changing

All need `git.write`. Unless the table says otherwise a call gives `{ status, log }`: the repository after it, as `git.status` does, and what Git said. A call that Git refuses rejects with Git's reason.

| Call                    | Options                             | Notes                                                                                                                                                                            |
| ----------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git.commit`            | `message`, `paths?`                 | Commits the files at `paths`, or every change when left out. Gives `commit` too. What else is staged stays staged. A renamed file is one change: either of its paths takes both. |
| `git.push`              | `remote?`                           | The current branch, to where `status.push` says. Name a `remote` only when there are several and Git has no answer. Rejects when the remote has other work.                      |
| `git.pull`              |                                     | Rejects when both sides have commits the other has not: that is for the user to join.                                                                                            |
| `git.fetch`             |                                     | Also drops branches that are gone on the remote.                                                                                                                                 |
| `git.switch`            | `branch`                            | To a local branch.                                                                                                                                                               |
| `git.createBranch`      | `branch`                            | From the current commit, and switches to it.                                                                                                                                     |
| `git.discard`           | `paths`                             | Back to the last commit. A new file is deleted. Not to be undone.                                                                                                                |
| `git.stash`             | `action` and more, see below        |                                                                                                                                                                                  |
| `git.createPullRequest` | `title`, `body?`, `base?`, `draft?` | From the current branch, which must be pushed. Gives the pull request and `existing`, true when it was there before.                                                             |
| `git.mergePullRequest`  | `method?`, `commit?`                | The current branch's. `method` is `squash`, `merge` or `rebase`, or the repository's usual one. With `commit`, only while that is the last one. Gives the pull request.          |

`git.stash` takes an `action`:

| `action`                     | Options                  | Gives                                                                                   |
| ---------------------------- | ------------------------ | --------------------------------------------------------------------------------------- |
| `'save'`                     | `message?`, `untracked?` | `{ status, log }`. New files stay unless `untracked` is true.                           |
| `'list'`                     |                          | `{ stashes }`, each with `stash`, `commit`, `branch`, `message`, `createdAt`.           |
| `'apply'`, `'pop'`, `'drop'` | `stash`, `commit?`       | `{ status, log }`. With `commit`, it rejects when another stash has that number by now. |

```js
// Commits the version file alone, pushes, and opens a pull request for it.
async function release(project, version) {
  await kettu.call('git.createBranch', { project, branch: `release/${version}` })
  await kettu.call('files.write', { project, path: 'VERSION', text: `${version}\n` })
  const message = `Release ${version}`
  await kettu.call('git.commit', { project, message, paths: ['VERSION'] })
  await kettu.call('git.push', { project })
  const { url } = await kettu.call('git.createPullRequest', { project, title: message })
  return url
}
```

The example also needs `files.write`.

## Event: `git.changed`

Needs `git.read`. Sent to a script that is loaded, for a repository that is open in a window or on one of the user's devices: Kettu watches no others. It is not named under `events` in the manifest.

| Field                 | Type                        | Meaning                                                            |
| --------------------- | --------------------------- | ------------------------------------------------------------------ |
| `project` / `session` | `string`                    | The project, or the session whose own worktree it is.              |
| `in`                  | `string`, when there is one | The folder of the project the repository is in. Pass all three on. |
| `status`              | as `git.status`             | The repository now.                                                |

```js
kettu.on('git.changed', async ({ status }) => {
  const conflicts = status?.changes.conflicted ?? 0
  await kettu.call('status.set', conflicts > 0 ? `${conflicts} files in conflict` : null)
})
```

## Limits

- One answer holds at most 1 MB as JSON: `git.diff` gives `tooLarge` past that, and lists come in pages.
- The calls that change something, and `git.pullRequest`, are waited for up to 5 minutes, the others 30 seconds.
- A bare repository, one without files beside it, is not taken.

## Mistakes to avoid

- `git.commit` without `paths` when the plugin made the change. The user's own unfinished work goes into the commit.
- Merging what you looked at a while ago. Pass the pull request's `commit`, and it is refused when something was pushed since.
- Calling `git.status` on a timer. Use `git.changed`, and ask once when the script loads.
- Taking `upstream.behind` for the present. It is as old as `fetchedAt`; `git.fetch` brings it up to date.
