# Changes to the plugin API

What a plugin's author may notice, by the version of Kettu that brings it.

## Kettu 0.1.103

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
