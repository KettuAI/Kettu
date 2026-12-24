# Changes to the plugin API

What a plugin's author may notice, by the version of Kettu that brings it.

## Kettu 0.1.105

- **`locale` is the language of the app that asks.** One computer can be open in several apps at
  once, such as its own window and a browser in another language. `view.data`, `view.action`,
  `ui.message`, `action.run` and the `slot`, `mention` and `link` calls now carry the language of
  the one that asks, for that call only. They carried the computer's, which is still what a
  schedule, an event, an older app and `app.locale` give. Answer in the `locale` of the call, and
  do not keep an answer for another language.
- **A `cursor` of `null` is the first page**, in every call that pages: `files.list`,
  `files.search`, `git.changes`, `git.log`, `workspace.tasks`, `workspace.artifacts` and
  `usage.buckets.list`. A loop can start with `let cursor = null` and hand each `nextCursor` on.
  Older versions of Kettu refuse it; leave the option out for the first page to work there too.
- **`ui.setItem` replaces earlier answers to `slot.item` in every session.** Without `session`, it
  left a session that had an answer, also one of `null`, with that answer until Kettu restarted.
  What was set with a `session` of its own still stays there.

## Kettu 0.1.104

- **`files.read` says when `length` is too short.** Reading text with a `length` of 1 to 3 bytes
  could not take the next character when that is longer. Kettu then answered with no text and a
  `nextOffset` of null, as at the end of the file, and the test harness with the same offset again.
  Both now fail and say to pass 4 or more. `nextOffset` is null only at the end of the file.
- The harness also refuses an `offset` in the middle of a character with Kettu's own words.

## Kettu 0.1.103

- **A file preview says where its file is.** `subject.file.at` is `{ session, path }` or
  `{ project, path }`, as `files.read` and `files.write` take it, so a preview can read a large file
  in parts or save it back also when it is in a session's own worktree, where `path` alone named the
  project's copy. The other fields stay as they were and no permission is new. It is left out where
  the plugin has no name for the folder, and by older versions of Kettu.
- **The test harness refuses what Kettu refuses.** It let through options that the app does not
  take, so a plugin's tests passed and the call failed in Kettu. It now reads the options of
  `files.*`, `process.*`, `git.*`, `sessions.*`, `workspace.*` and `usage.buckets.list` with the
  app's own checks, and fails with the app's own words. **Your tests may start to fail**; the call
  they fail on already failed in Kettu, whose own checks did not get stricter. Two of these
  mistakes:
  - A `cursor` of `null`, as in a loop that starts with `let cursor = null`: "cursor must be
    non-blank text of at most 8192 characters". Leave the option out for the first page, such as
    with `...(cursor ? { cursor } : {})`.
  - A `projectKey` as the `project` of `sessions.start`: "app is not a project of the user's".
    `project` is the project's folder there, an absolute path, which `projects.paths` tells as
    `projectPath`.
- The harness has one more file, `checks.mjs`. A copy of it elsewhere needs that file too.
