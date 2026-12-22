// @ts-check
/// <reference types="@kettuai/plugin-api" />

// The script runs in a sandbox with one global, `kettu`: `kettu.call` asks Kettu for something and
// `kettu.on` listens. There is no Node.js, no DOM and no import. It loads when something the
// manifest declares needs it, so register every listener at the top level.

/** The sessions that work now. */
exports.working = async () => {
  const { sessions } = await kettu.call('sessions.list', { limit: 100 })
  return sessions.filter((session) => session.state === 'running')
}

// What each view of the manifest shows, in the shape of its kind.
kettu.on('view.data', async () => ({
  rows: (await exports.working()).map(({ id, title }) => ({ id, title: title ?? 'Untitled' })),
  empty: { title: 'Nothing works right now' },
}))

// What each action of the manifest does when the user picks it in Search.
kettu.on('action.run', () => ({ open: { view: 'sessions' } }))
