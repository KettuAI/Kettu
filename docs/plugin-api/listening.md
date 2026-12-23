# Taking requests

`network.listen` opens an HTTP address on the user's computer that the script answers: for a webhook a tunnel brings in, a tool on the same computer that wants to tell the plugin something, the way back from a sign-in in the browser, or an API of the plugin's own.

## What the user agrees to

`network.listen`, in red. The address is for this computer alone. On the plugin's page the user sees every address while it is open, and can open them to the local network with a switch that is off until they turn it on. A script cannot turn it on, or see whether it is.

## `network.listen`

```js
async function listen() {
  const { url } = await kettu.call('network.listen', { name: 'Build finished' })
  await kettu.call('status.set', 'Waiting for builds')
  return url // http://127.0.0.1:52113/6pXkq…
}

kettu.on('network.request', async ({ method, path, body }) => {
  if (method !== 'POST' || path !== '/build') return { status: 404 }
  const { project, ok } = JSON.parse(body)
  await kettu.call('storage.set', `build:${project}`, ok)
  return { status: 204 }
})
```

| Option    | What it is                                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------------- |
| `name`    | What the plugin's page calls it, at most 60 characters. The address is kept under this name                 |
| `port`    | 1024 to 65535. Left out, Kettu picks a free one                                                             |
| `origins` | Sites whose pages may send requests, each in full as `https://app.example.com`; at most 50. None by default |
| `hosts`   | Host names the listener is reached by from elsewhere, such as the public name of a tunnel; at most 50       |

The answer is `{ handle, name, url, port }`. Put your own path after `url`: `${url}/build` arrives as the path `/build`.

- **The address is a secret.** It starts with 32 characters nobody can guess, and a request without them gets a 404 the script never hears of. Give it only to who should call, and do not write it to a log.
- **It stays the same.** The name keeps its port and secret across restarts and updates of the plugin, so an address the user pasted somewhere still works. When another program has the port by then, a listener that did not ask for a `port` gets another; one that did fails with an error that says so.
- **It is open while the script runs.** Kettu does not start a script to open its listeners. Call `network.listen` whenever the script loads, and have something in the manifest load it, such as an event. The listener closes when the plugin is turned off, updated or removed, when the script crashes and when Kettu quits; `network.close(handle)` closes it before that.
- The same name again replaces the listener, for example to change its `origins`.

## `network.request`

Every request that passed the checks comes as this event. It needs no entry under `events` in the manifest.

| Field        | What it is                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------- |
| `id`         | Names the request for `network.write` and `network.finish`                                        |
| `listener`   | The `name` it came to                                                                             |
| `method`     | In capitals                                                                                       |
| `path`       | What follows the listener's address, `/` at least                                                 |
| `search`     | From the `?`, or empty; `query` has it by name                                                    |
| `headers`    | By name in lowercase                                                                              |
| `body`       | The body, or null when it comes in parts                                                          |
| `encoding`   | `text`, or `base64` for a body that is not UTF-8 text                                             |
| `bodyHandle` | For a body of more than about 900 KB, or one that is slow to come in: read it with `network.read` |
| `from`       | The caller's address                                                                              |

Return `{ status, headers, body }`. All three may be left out, and an empty object is a plain 200. `body` is a text, `{ base64 }`, or `{ handle }` for a file `network.download` kept or an answer `network.open` opened, which then goes on without passing through the script. An object is not turned into JSON for you:

```js
kettu.on('network.request', () => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ ok: true }),
}))
```

The answer has to be there within 30 seconds, or the caller gets a 504. A listener that throws gives a 500, and the error goes into the plugin's log, not to the caller. While 128 requests of a plugin wait for their answer, the next ones get a 503.

### Large bodies

Read what you need of a `bodyHandle` before you return: the answer ends the request.

```js
kettu.on('network.request', async ({ body, bodyHandle }) => {
  let lines = 0
  const count = (text) => (lines += text.split('\n').length - 1)
  if (bodyHandle === null) count(body)
  else {
    for (;;) {
      const { data, done } = await kettu.call('network.read', bodyHandle)
      count(data)
      if (done) break
    }
  }
  return { body: String(lines) }
})
```

### Answers that go on

With `more: true` the headers and what `body` holds are sent at once, and the answer stays open. This is also how to answer something that takes more than 30 seconds, and how to send events:

```js
const open = new Set()

kettu.on('network.request', ({ id, path }) => {
  if (path !== '/events') return { status: 404 }
  open.add(id)
  return { headers: { 'content-type': 'text/event-stream' }, more: true }
})

async function tell(event) {
  for (const id of open) {
    await kettu
      .call('network.write', id, `data: ${JSON.stringify(event)}\n\n`)
      .catch(() => open.delete(id)) // The caller has gone.
  }
}
```

`network.finish(id)` ends the answer. `network.write` waits until the listener has returned, so do not await one inside it.

## Web pages

Any page the user has open can send requests to their own computer. Three checks run before the script hears of a request:

1. The path starts with the listener's secret.
2. `Host` is `127.0.0.1` or `localhost` with the listener's port, one of the computer's own names on the local network while the user allows that, or a name of `hosts`. So a site cannot have its own name lead here.
3. The request comes from no web page, from a page of the listener itself, or from a site in `origins`. A link the user follows from another site to the listener is let through, which is how a sign-in comes back.

For a site in `origins` Kettu answers the browser's preflight requests and sets the headers that let the page read the answer. Headers starting with `access-control-` that the script sets are left out.

What the second and third check refuse is in the plugin's log, with the host or the site.

## Through a tunnel

`network.listen` does not make anything public. When the user runs a tunnel to the port, name its public host in `hosts`, since requests then carry that name:

```js
async function listenBehind(host) {
  return kettu.call('network.listen', { name: 'Webhook', port: 8787, hosts: [host] })
}
```

The secret is part of the address there as well. If the sender signs its requests, check the signature too, with `crypto.hmacSha256`.

## Mistakes to avoid

- **Expecting the listener to be there when Kettu starts.** It opens once the script has loaded and asked for it.
- **Showing the address in `status.set` or a log.** The plugin's page shows it, with a button that copies it.
- **Asking for a fixed `port` without need.** It can be taken. The port the name keeps is as good.
- **Putting `*` in `origins`.** Each site is named in full.
- **Returning before the `bodyHandle` is read.** The rest of the body is gone.
