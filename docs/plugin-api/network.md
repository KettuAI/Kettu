# Reaching the network

A script reaches a server with `network.fetch`, or in parts with `network.open` when the answer is large or keeps coming. Files go through `network.download` and `network.upload`, and `network.ws.*` holds a WebSocket. To be reached instead, see [Taking requests](./listening.md).

## What the user agrees to

| Permission                          | Risk   | Which addresses                                                                                                                                                                            |
| ----------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `network:<domain>`, `network:*.<d>` | normal | That host, or any host under it, over https on the default port                                                                                                                            |
| `network:*`                         | high   | Any public address: every host and port, http too                                                                                                                                          |
| `network.custom`                    | high   | An address the user typed into one of the plugin's `url` settings or Bot channel connections: http, any port, this computer and private networks included. The scheme, host and port count |

Ask for the hosts you use. `network:*` is for a plugin whose user decides at run time where it goes, such as a feed reader or a link checker, and it shows in red.

This computer, private networks, link-local addresses and the metadata addresses of cloud machines are closed to every plugin, `network:*` included, until the user typed that very address into a setting and the plugin has `network.custom`. The check is made on the address that is connected to, so a public name that leads to a private one is refused as well, and so is a redirect to one.

## `network.fetch`

Sends one request and gives its whole answer.

```js
async function addItem(title) {
  const { status, body } = await kettu.call('network.fetch', 'https://api.example.com/items', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  if (status !== 201) throw new Error(`The server answered ${status}`)
  return JSON.parse(body)
}
```

| Option      | What it is                                                                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `method`    | `GET` by default, or `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `MKCOL`, `PROPFIND`. With `network:*` any other one too, except `CONNECT`        |
| `headers`   | By name, at most 50. Kettu sets those of the connection itself, such as `Host` and `Content-Length`                                             |
| `body`      | A text, `{ base64 }` for bytes, or `{ handle }` for a file `network.download` kept. At most 256 KB, a kept file as large as it is               |
| `redirect`  | `follow` or `manual`. `follow` is the default with `network:*`, `manual` otherwise: the redirect is then the answer, with its `location` header |
| `timeoutMs` | 1,000 to 60,000; 20,000 by default                                                                                                              |

The answer is `{ status, headers, body }`, with header names in lowercase, and `url` once a redirect was followed. `body` is text of at most 256 KB: a larger answer fails the call and wants `network.open`.

A redirect is followed at most 10 times, and every address on the way has to pass the same check as the first. The headers `Authorization`, `Cookie`, `X-API-Key`, `X-Goog-API-Key` and `API-Key` do not go on to another origin.

## `network.open`: answers in parts

Gives the answer as soon as its headers are here, and a handle its body is read from.

```js
async function readAll(url, onText) {
  const answer = await kettu.call('network.open', url)
  if (answer.status !== 200) {
    await kettu.call('network.close', answer.handle)
    throw new Error(`The server answered ${answer.status}`)
  }
  for (;;) {
    const { data, done } = await kettu.call('network.read', answer.handle)
    if (data) onText(data)
    if (done) return
  }
}
```

It takes the options of `network.fetch`, with a `body` of about 1 MB and a `timeoutMs` that counts for the headers alone: 60,000 by default, 300,000 at most. The body may then take as long as it likes, and may be as large as it likes.

`network.read(handle, { encoding })` gives `{ data, done }`.

- `data` is up to 512 KB: text, or base64 with `encoding: 'base64'`. Text never ends in the middle of a character.
- It waits up to 25 seconds for something to come. An empty `data` without `done` means that nothing did, so call it again.
- After the part with `done` the handle is closed. Close it yourself with `network.close(handle)` when you stop before that; the connection stays open otherwise.

### Server-sent events

```js
async function follow(url, onEvent) {
  const events = await kettu.call('network.open', url, {
    headers: { accept: 'text/event-stream' },
  })
  let rest = ''
  for (;;) {
    const { data, done } = await kettu.call('network.read', events.handle)
    const blocks = (rest + data).split(/\r?\n\r?\n/)
    rest = blocks.pop()
    for (const block of blocks) {
      const text = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
      if (text) onEvent(JSON.parse(text))
    }
    if (done) return
  }
}
```

## `network.start`: request bodies in parts

For a body that is too large for one call, or is not known when the request starts.

```js
async function sendReport(pages) {
  const { handle } = await kettu.call('network.start', 'https://files.example.com/report.csv', {
    method: 'PUT',
    headers: { 'content-type': 'text/csv' },
  })
  for (const rows of pages) {
    await kettu.call('network.write', handle, rows.join('\n') + '\n')
  }
  const { status } = await kettu.call('network.finish', handle)
  await kettu.call('network.close', handle)
  return status
}
```

- `network.start(url, { method, headers, size })`: `POST` by default. Give `size` in bytes for a server that has to know it before; the body must then be exactly that long.
- `network.write(handle, data, { encoding })`: at most 512 KB each. It waits while the server is slow, and when it fails for that, send the same part again.
- `network.finish(handle, { timeoutMs })` ends the body and gives what `network.open` gives. Its handle is the same one, now for reading.

A redirect is not followed here, because the body is gone by then.

## `network.download` and `network.upload`

`network.download(url, { headers, timeoutMs, redirect })` gets a file of at most 10 MB and keeps it on the host. The script gets `{ status, headers, file: { handle, size }, body }` and passes the handle on: to `bots.inbound`, to `remote.inbox.send`, or as the `body` of another request. A handle works once and for 5 minutes, and a plugin holds at most 10 files or 64 MB of them.

```js
async function copyPhoto(from, to) {
  const { status, file } = await kettu.call('network.download', from)
  if (!file) throw new Error(`The server answered ${status}`)
  return kettu.call('network.fetch', to, {
    method: 'POST',
    headers: { 'content-type': 'image/jpeg' },
    body: { handle: file.handle },
  })
}
```

`network.upload` sends a file a Bot attached to its message, as it is or in a form. It does not follow redirects.

## `network.ws.*`

```js
let live = null

async function connect() {
  const { id } = await kettu.call('network.ws.open', { url: 'wss://stream.example.com/live' })
  live = id
}
kettu.on('network.ws.open', ({ id }) =>
  kettu.call('network.ws.send', { id, data: JSON.stringify({ type: 'subscribe' }) }),
)
kettu.on('network.ws.message', ({ id, data }) => {
  if (id === live) console.log('news', JSON.parse(data).title)
})
kettu.on('network.ws.close', ({ id }) => {
  if (id === live) setTimeout(connect, 5000)
})
```

`ws:` works wherever `http:` does. There is no limit on how many are open. Kettu does not reconnect one that dropped: do it yourself, and wait longer after every failure.

## Limits

| What                            | Limit                                          |
| ------------------------------- | ---------------------------------------------- |
| Answer of `network.fetch`       | 256 KB of text                                 |
| One part, read or written       | 512 KB                                         |
| A kept file                     | 10 MB; 10 files or 64 MB at once; 5 minutes    |
| Redirects                       | 10                                             |
| Open connections and WebSockets | None                                           |
| How long a body may take        | As long as something reads it, or writes to it |

Every handle and WebSocket ends with the script: when the plugin is turned off, updated or removed, when its script crashes and when Kettu quits. The hosts a plugin reached, and how much it sent and received, show on its page.

## Mistakes to avoid

- **Asking for `network:*` to reach one server.** The user sees it in red, and `network:api.example.com` does.
- **Recognizing links with `network:*` alone.** The hosts of the manifest's `links` each need their own `network:<domain>` beside it.
- **Asking for `network.custom` alone.** It opens nothing until the plugin has a `url` setting or a Bot channel connection and the user filled it in.
- **Leaving a handle open.** A script that stops reading keeps the connection. Call `network.close`.
- **Taking an empty part for the end.** Only `done` is the end.
- **Building one large text from parts.** The script has 64 MB of memory. Work on each part, and keep what you need.
- **Counting on `body` for a failed request.** A status of 400 or more is an answer, not an error: check `status`.
