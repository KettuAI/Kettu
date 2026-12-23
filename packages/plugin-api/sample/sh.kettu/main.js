// @ts-check
/// <reference path="../../index.d.ts" />

/** The sessions that work or wait, by state. */
exports.digest = async () => {
  const { sessions } = await kettu.call('sessions.list', { limit: 100 })
  /** @type {Record<string, number>} */
  const byState = {}
  for (const session of sessions) byState[session.state] = (byState[session.state] ?? 0) + 1
  return byState
}

/** @type {number | null} */
let postedAt = null

/**
 * Posts the digest, or something else, to a webhook on the one domain the manifest names.
 * @param {unknown} [what]
 */
exports.post = async (what) => {
  const body = JSON.stringify(what ?? (await exports.digest()))
  const { status } = await kettu.call('network.fetch', 'https://hooks.example.com/digest', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })
  postedAt = Date.now()
  // The user can turn this kind off in Settings; the call then answers `shown: false`.
  if (status >= 400 && (await kettu.call('system.available')).notify) {
    await kettu.call('system.notify', {
      kind: 'post-failed',
      id: 'post',
      title: `The webhook answered ${status}`,
    })
  }
  // The page says when it was last posted, so where it is open it is read again.
  await kettu.call('views.refresh', { view: 'digest' })
  return status
}

kettu.on('app.locale', ({ locale }) => console.log(`The interface is now in ${locale}`))

// Hooks: each returns what it adds to a message or why it denies a request, within 500 ms.
kettu.on('session.beforeSend', async () => ({
  attach: [{ title: 'Working sessions', text: JSON.stringify(await exports.digest()) }],
}))

kettu.on('session.permissionRequested', ({ request }) => {
  if (request.command?.includes('rm -rf'))
    return { deny: 'A recursive delete is not allowed here.' }
})

// Views: `view.data` answers with what a view shows, in the shape of the kind the manifest gives it.
kettu.on('view.data', async ({ view, params }) => {
  const byState = await exports.digest()
  if (view === 'digest') {
    const rows = Object.entries(byState)
    return {
      blocks: [
        {
          type: 'stats',
          items: [
            { label: 'Sessions', value: rows.reduce((sum, [, count]) => sum + count, 0) },
            postedAt === null
              ? { label: 'Last posted', value: 'Never' }
              : { label: 'Last posted', value: postedAt, format: 'ago' },
          ],
        },
        {
          type: 'table',
          columns: [
            { key: 'state', label: 'State', sortable: true },
            { key: 'count', label: 'Sessions', sortable: true },
          ],
          rows: rows.map(([state, count]) => ({
            id: state,
            cells: { state, count },
            actions: [{ id: 'open', label: 'Details', open: { view: 'state', params: { state } } }],
          })),
          empty: { title: 'No sessions yet' },
        },
        {
          type: 'buttons',
          actions: [{ id: 'post', label: 'Post now', icon: 'play', primary: true }],
        },
      ],
    }
  }
  if (view === 'states') {
    return {
      rows: Object.entries(byState).map(([state, count]) => ({
        id: state,
        title: state,
        end: String(count),
        actions: [{ id: 'open', label: 'Details', open: { view: 'state', params: { state } } }],
      })),
      empty: { title: 'No sessions yet' },
    }
  }
  if (view === 'state') {
    return {
      title: params.state,
      fields: [{ label: 'Sessions', value: String(byState[params.state ?? ''] ?? 0) }],
      body: `Sessions that are **${params.state}** now.`,
    }
  }
  if (view === 'label') {
    return {
      fields: [{ type: 'text', key: 'label', label: 'Label', value: 'digest', required: true }],
      submit: { id: 'save', label: 'Save', primary: true },
    }
  }
  return {
    text: 'Send the digest to the webhook.',
    actions: [{ id: 'post', label: 'Post now', primary: true }],
  }
})

// An action's answer is a notice to show, or an error that refuses it.
kettu.on('view.action', async ({ action }) => {
  if (action === 'post') return { notice: `Posted, the webhook answered ${await exports.post()}` }
  if (action === 'save') return { notice: 'Saved' }
  return { error: `No action ${action}` }
})

// Search actions: `action.run` answers like an action of a view. `open` names a pane the manifest
// marks, which opens in the side panel.
kettu.on('action.run', async ({ action }) => {
  if (action === 'show-states') return { open: { view: 'states' } }
  if (action === 'post-now')
    return { notice: `Posted, the webhook answered ${await exports.post()}` }
  return { error: `No action ${action}` }
})

// Slots: `slot.run` tells which entry was clicked and only what it was clicked on. The answer is one
// of an action of a view: a notice, an error, or a view to open; in the composer also a text.
kettu.on('slot.run', async ({ id, text, artifact, page }) => {
  if (id === 'insert-digest') {
    const rows = Object.entries(await exports.digest())
    return { insert: rows.map(([state, count]) => `${state}: ${count}`).join(', ') }
  }
  if (id === 'count-words') {
    const words = (text ?? '').split(/\s+/).filter(Boolean).length
    return { notice: words === 1 ? '1 word' : `${words} words` }
  }
  if (artifact || page) {
    return { notice: `Posted, the webhook answered ${await exports.post(artifact ?? page)}` }
  }
  return { error: `No action ${id}` }
})

/**
 * The line under the composer: how many sessions wait for the user, or nothing when none does.
 * @param {Record<string, number>} byState
 * @returns {import('../../index').SlotItem | null}
 */
const waitingLine = ({ awaiting_permission: waiting = 0 }) =>
  waiting === 0 ? null : { text: 'Waiting', value: String(waiting), tone: 'warning' }

// `slot.item` gives the line when it comes on screen and none was set.
kettu.on('slot.item', async () => waitingLine(await exports.digest()))

// The badge of the sidebar's page, and the line from now on. Both are gone when the script stops, so
// the script sets them whenever it counts.
kettu.on('session.needsUser', async () => {
  const byState = await exports.digest()
  await kettu.call('ui.setBadge', 'digest', byState.awaiting_permission ?? 0)
  await kettu.call('ui.setItem', 'waiting', waitingLine(byState))
})

// Search asks each source once the user pauses. A result opens its view, or is clicked: `slot.run`.
kettu.on('slot.search', async ({ query }) => {
  const wanted = query.trim().toLowerCase()
  return Object.entries(await exports.digest())
    .filter(([state]) => state.includes(wanted))
    .map(([state, count]) => ({
      id: state,
      title: state,
      subtitle: `${count} sessions`,
      open: { view: 'state', params: { state } },
    }))
})

// A long text comes in several parts, and what each gives is one piece of the file.
kettu.on('slot.export', ({ title, text }) => ({
  name: `${title}.md`,
  text: text
    .split('\n')
    .filter((line) => /^#{1,6} /.test(line))
    .map((line) => `${line}\n`)
    .join(''),
}))

// Mentions: `mention.search` lists what an `@` offers, and `mention.content` gives what the item
// the user chose adds to the message.
kettu.on('mention.search', async ({ query }) => {
  const byState = await exports.digest()
  const wanted = query.trim().toLowerCase()
  return {
    items: Object.entries(byState)
      .filter(([state]) => state.includes(wanted))
      .map(([state, count]) => ({
        id: state,
        title: state,
        subtitle: 'sessions',
        end: String(count),
      })),
  }
})

kettu.on('mention.content', async ({ item }) => {
  const byState = await exports.digest()
  return {
    title: `Sessions that are ${item}`,
    text: `${byState[item] ?? 0} sessions are ${item} now.`,
  }
})

// Links: `link.card` gives the card an address of a declared pattern shows in a reply.
kettu.on('link.card', async ({ match }) => {
  const byState = await exports.digest()
  const count = byState[match.state ?? ''] ?? 0
  return {
    template: 'summary',
    label: match.state,
    end: 'now',
    title: `Sessions that are ${match.state}`,
    badges: [{ text: String(count), tone: 'info' }],
    fields: [{ label: 'Count', value: String(count), mono: true }],
  }
})
