// @ts-check
// Between Kettu and the program in the menu bar: tells it which sessions work and what waits for
// an answer, and relays the answer the user gives there.

/** @type {{ id: string, text: string } | null} */
let request = null

/** What the program shows now, always the whole of it, so a message that is late is no harm. */
async function show() {
  const { sessions } = await kettu.call('sessions.list', { limit: 200 })
  const working = sessions
    .filter(({ state }) => state === 'running' || state === 'awaiting_permission')
    .map(({ id, title, state }) => ({ id, title: title ?? 'Session', state }))
  await kettu.call('native.send', { type: 'show', sessions: working, request })
}

/** Shows it when the program runs. It asks for it with `hello` once it is there. */
const showIfRunning = () => show().catch(() => undefined)

kettu.on('native.message', async ({ message }) => {
  const said = /** @type {{ type?: string, id?: string, allow?: boolean }} */ (message)
  if (said.type === 'hello') return showIfRunning()
  if (said.type !== 'answer' || !request || said.id !== request.id) return
  const answered = request.id
  request = null
  await kettu.call('requests.answer', {
    request: answered,
    decision: said.allow ? 'allow_once' : 'deny',
    from: 'the menu bar',
  })
  await showIfRunning()
})

kettu.on('native.exited', async ({ outcome }) => {
  await kettu.call('status.set', outcome === 'down' ? 'Not in the menu bar' : null)
})

kettu.on('session.activityChanged', showIfRunning)
kettu.on('session.turnEnded', showIfRunning)

kettu.on('channel.notice', async (notice) => {
  if (!notice.request) return
  const { id, tool, command } = notice.request
  request = { id, text: command ?? tool }
  await showIfRunning()
})
