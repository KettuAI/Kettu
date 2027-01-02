# Custom views

A page of the plugin's own HTML, CSS and JavaScript, for what [views](./views.md) cannot draw: a board to drag cards on, a map, a graph of services. It runs in a frame of its own that has no network and reaches nothing of Kettu. All it can do is send JSON to the plugin's script and hear JSON back.

Try a view of the kind [`page`](./views.md#page) first. Kettu draws it, so it looks right in every theme, works on every client and needs no code in a window. A custom view needs such a view beside it anyway, for the clients that do not show it.

## Permission

None. A page can do nothing by itself, and what it asks of the script is held to the script's permissions. Above the page Kettu writes whose it is, "Page by the plugin Release desk", which the page can neither cover nor change.

## Declaring one

```json
{
  "extensions": {
    "sh.kettu": {
      "format": 1,
      "script": "./sh.kettu/main.js",
      "api": 1,
      "views": [
        {
          "id": "board",
          "kind": "custom",
          "title": { "en": "Release board", "zh-CN": "发布看板" },
          "entry": "./sh.kettu/ui/index.html",
          "fallback": "releases"
        },
        { "id": "releases", "kind": "list", "title": { "en": "Releases", "zh-CN": "发布" } }
      ],
      "slots": [
        {
          "slot": "sidebar.page",
          "id": "board",
          "title": { "en": "Release board", "zh-CN": "发布看板" },
          "icon": "flag",
          "view": "board"
        }
      ]
    }
  }
}
```

| Field      | Meaning                                                                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `entry`    | An HTML file in `./sh.kettu/ui/`.                                                                                                               |
| `fallback` | Required: the `id` of a view of another kind, which is shown where the page is not. Without it, or without the file, Kettu refuses the package. |

The other fields are those of [every view](./views.md#declaring-a-view). A custom view is shown where a large view is: as a page of the sidebar, in the side panel with `pane`, and on the plugin's own page with `page`. There it is as high as its content, from 80 to 1,200 pixels; elsewhere it has the whole space and scrolls by itself.

It can also fill a [slot that shows a view](./slots.md#views-in-slots): a card, a code block, a call of a tool or a file. A file gives it the whole space; the others are as high as the page up to the slot's limit, past which the page scrolls by itself.

`sh.kettu/ui/` holds the page and everything it uses. Refer to the files by relative paths, as on any page: stylesheets, scripts, ES modules and what they import, pictures, fonts. Kettu puts them into the page when it opens, so a file is found only when a tag, a stylesheet or an `import` names it, not when code makes up its path. Bundle packages from npm; an `import` of a package's name finds nothing.

## The page

```html
<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="./style.css" />
  </head>
  <body>
    <h1>Releases</h1>
    <ul id="list"></ul>
    <button id="add">Add</button>
    <script type="module" src="./app.js"></script>
  </body>
</html>
```

```js
// sh.kettu/ui/app.js
const list = document.getElementById('list')

kettu.onMessage(({ releases }) => {
  list.replaceChildren(
    ...releases.map((name) => Object.assign(document.createElement('li'), { textContent: name })),
  )
})
document.getElementById('add').onclick = () => kettu.postMessage({ type: 'add' })
kettu.postMessage({ type: 'open' })
```

```js
// sh.kettu/main.js
async function releases() {
  return (await kettu.call('storage.get', 'releases')) ?? []
}

kettu.on('ui.message', async ({ view, message }) => {
  if (view !== 'board') return
  if (message.type === 'add') {
    const all = await releases()
    await kettu.call('storage.set', 'releases', [...all, `Release ${all.length + 1}`])
  }
  await kettu.call('ui.postMessage', { releases: await releases() }, { view: 'board' })
})

kettu.on('view.data', async ({ view }) => {
  if (view !== 'releases') return
  return { rows: (await releases()).map((name) => ({ id: name, title: name })) }
})
```

The page's `kettu` is not the script's: it has no `kettu.call`.

| In the page                                    | Meaning                                                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `kettu.view`, `kettu.params`                   | The view it is, and what it was opened with.                                                                     |
| `kettu.composer`, `kettu.onComposer(listener)` | This window's `modelLine`, `indicators`, `tokenUnit`, `limits` and `thread` display preferences.                 |
| `kettu.locale`, `kettu.onLocale(listener)`     | The language of the app the page is in, and each change of it. It is also the `lang` of the page.                |
| `kettu.theme`, `kettu.onTheme(listener)`       | `mode` (`light` or `dark`) and `tokens`, and each change of them.                                                |
| `kettu.postMessage(message)`                   | Tells the script something, as `ui.message`.                                                                     |
| `kettu.onMessage(listener)`                    | Hears what the script says with `ui.postMessage`. What came before the first listener is kept for it, up to 100. |

When a display preference changes, Kettu replaces `kettu.composer` with a new snapshot and passes it to each `onComposer` listener. Earlier snapshots stay unchanged.

`kettu.composer.limits` selects the percentage used (`used`) or remaining (`left`). `kettu.composer.thread` gives only the expansion defaults. `thoughtExpand` is `collapsed` or `expanded`. `autoExpandTools` is `none`, `failed` or `all`. `autoExpandDepth` opens the step list (`groups`), each matching card (`details`) or its full content (`full`). A change to these preferences can reset disclosure state. Keep manual choices through ordinary progress updates.

Each `on…` returns a function that takes the listener back. For types, write this in the page's code:

```ts
declare const kettu: import('@kettuai/plugin-api').KettuPage
```

A page starts over whenever it is opened, and Kettu may close one that is not on screen. Keep what should last in the script's [`storage`](../plugins.md).

## `ui.message`

What a page said. It needs no permission and no entry under `events`, and it wakes the script like the opening of a view.

| Field     | Type                     | Meaning                                                                                                       |
| --------- | ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `view`    | `string`                 | The view the page is of. Kettu says so, not the page.                                                         |
| `message` | JSON                     | What the page said.                                                                                           |
| `frame`   | `string`                 | This one page, for an answer to it alone. It lasts as long as the page is open.                               |
| `params`  | `Record<string, string>` | What it was opened with.                                                                                      |
| `locale`  | `string`                 | [The language of the app that asks](./views.md#the-language-of-the-app-that-asks), when the page said it.     |
| `subject` | `object`                 | In a [slot](./slots.md#views-in-slots): the card, file, code block or call of a tool the page is shown for.   |
| `context` | `object`                 | Only with `sessions.summary`: [the session and project](./views.md#what-a-view-is-shown-beside) it is beside. |

The messages of a page come in the order it sent them, and a listener does not wait for the one before. What a listener returns is ignored; answer with `ui.postMessage`. When it throws, or when nothing listens, its message is shown in a line above the page. It has 115 seconds.

`subject` comes with every message of the page, a whole file included, so keep a page about a large file from sending one for each move of the mouse. It does not change while the page is open: when the file is saved or the call ends, the page starts over.

A message sent while the user is clicking or typing in the page is [the answer to a click](./interface.md#the-answer-to-a-click), so `ui.focusSession`, `ui.openArtifact`, `ui.compose` and `ui.openView` work from its listener.

## `ui.postMessage`

`const pages = await kettu.call('ui.postMessage', message, to?)`

| Argument   | Type     | Meaning                                                 |
| ---------- | -------- | ------------------------------------------------------- |
| `message`  | JSON     | At most 1 MB.                                           |
| `to.view`  | `string` | Only the open pages of this custom view.                |
| `to.frame` | `string` | Only the page a `ui.message` came from, by its `frame`. |

It answers how many pages it was sent to: `0` when none is open, which is no error. It reaches this plugin's pages only, in every window and browser that shows one. It fails for a view that is not a custom one, for a larger message, and once more than 8 MB were said in a moment.

`views.refresh` does nothing to a page that is shown; tell it what changed. It does read the `fallback` again where that one is shown.

## Looks

Kettu's stylesheet is not in the page. The theme's values are, as custom properties on its root element, and change with the theme while the page is open:

| For         | Tokens                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Backgrounds | `--bg-app`, `--bg-surface`, `--bg-subtle`, `--bg-raised`, `--bg-hover`, `--bg-code-block`                                            |
| Borders     | `--border-subtle`, `--border-default`, `--border-strong`                                                                             |
| Text        | `--text-primary`, `--text-secondary`, `--text-tertiary`, `--text-placeholder`                                                        |
| Accent      | `--primary-from`, `--primary-hover-from`, `--primary-foreground`, `--focus`                                                          |
| States      | `--success`, `--warning`, `--danger`, each with a `-tint` behind it, `--danger-border`, `--attention`, `--attention-dot`, `--merged` |
| Agents      | `--agent-teal`                                                                                                                       |
| Type        | `--font-sans`, `--font-mono`, `--ui-scale`                                                                                           |
| Corners     | `--radius-sm`, `--radius-md`, `--radius-lg`                                                                                          |

A page starts with the background, text color and font of Kettu and without a margin; any rule of its own wins. Colors from the tokens follow light and dark by themselves, and `:root[data-theme='dark']` is there for the rest. Write sizes of text in `rem` or `em`, or times `var(--ui-scale)`, so that they follow the user's text size.

```css
button {
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: var(--bg-raised);
  padding: 6px 12px;
}
button:focus-visible {
  outline: 2px solid var(--focus);
}
```

## What a page cannot do

| It cannot                                         | Instead                                                                                                                                      |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Load anything from a network, or send to it       | Ask the script, whose `network.fetch` is held to the hosts the user agreed to. A host permission is the script's and does not open the page. |
| Go to another address, reload, open a window      | A link to an address does nothing. The script can open a view, a session or an artifact.                                                     |
| Keep anything: cookies, `localStorage`, IndexedDB | The script's `storage`                                                                                                                       |
| Use the clipboard, camera, location, downloads    | —                                                                                                                                            |
| `alert`, `confirm`, `prompt`, `print`             | A dialog of its own: `<dialog>` works                                                                                                        |
| Hold frames, workers or plugins                   | Nothing: `<iframe>`, `<frame>`, `<object>` and `<embed>` are not there, however they are made                                                |
| Run text as code: `eval`, `new Function`          | A build of a library that does without                                                                                                       |
| Have its form sent                                | A `submit` listener works as usual; send the values with `kettu.postMessage`                                                                 |

From Kettu 0.1.99 a page has no frame at all, not even an empty one. Such a tag in its HTML is shown as text, and `document.createElement('iframe')`, `innerHTML` with such a tag and a class that extends such an element throw an error. Put what you would show in a frame into an element or a shadow root. A library that makes a hidden frame, to measure a size for one, needs another way: `ResizeObserver` works.

`innerHTML` and the like work, except for text with such a tag or the word `srcdoc` in it. What was blocked, and every error the page does not catch, is in the plugin's log, on its page in the Marketplace.

## Keyboard

The page has the keyboard once the user clicks in it or goes there with Tab. It cannot take it by itself: `focus()` works only as the answer to a click, so a field cannot have the focus when the page opens. A page that keeps taking the keyboard from where the user types is closed.

In the desktop app Kettu's shortcuts work while the page has the keyboard, and the page does not see them. In a browser the page gets every key and Kettu's shortcuts work again after a click outside it.

## Where it is shown

| Client                                                              | What it shows                            |
| ------------------------------------------------------------------- | ---------------------------------------- |
| The desktop app, also for a plugin on another computer              | The page                                 |
| Kettu in a browser                                                  | The page                                 |
| A browser without Trusted Types, such as an older Safari or Firefox | The `fallback`, with a line that says so |
| Kettu in a browser, served by an older relay of your own            | The `fallback`, with a line that says so |
| An older version of the app, a phone app                            | The `fallback`                           |

Where the `fallback` is shown the script gets `view.data` and `view.action` with the fallback's id, as if the user had opened that view.

In a browser a page can read the address Kettu is open at. It cannot connect to it.

## Limits

| What                                     | At most                              |
| ---------------------------------------- | ------------------------------------ |
| The files in `sh.kettu/ui/` together     | 5 MB; a larger package is refused    |
| A page with everything it uses put in it | 8 MB, with a file counted each time  |
| One message, either way                  | 1 MB of JSON                         |
| Messages of a page                       | 50 in a second, after 200 at once    |
| Messages of a page that are not answered | 100                                  |
| Said to a plugin's pages, or by one page | 4 MB in a second, after 8 MB at once |

From Kettu 0.1.99 the 8 MB count while the page is put together, and it stops there: a file that is named a hundred times is in the page a hundred times. The same goes for modules or stylesheets that import each other so many times that the page takes too much work. Such a page is not shown, and the view and the plugin's log say why. Bundle the scripts of a large page into one.

Kettu closes a page that sends more than that, that does not answer for about 20 seconds because a loop of its own is running, or that goes to another address, and says why where it was, with a button that opens it again. Nothing else of the plugin stops.

## Testing

`openPages` is how many pages the script finds open, and `posted` what it said to them:

```js
import { loadPlugin } from '@kettuai/plugin-api/testing'

const plugin = loadPlugin('./my-plugin')
await plugin.emit('ui.message', { view: 'board', message: { type: 'add' } })
plugin.posted // [{ message: { releases: ['Release 1'] }, view: 'board' }]
```

The page itself runs in any browser: give it a `kettu` of your own in a script before it, and serve the folder. The last check is in Kettu, in light and dark and in a narrow side panel.

## Mistakes to avoid

- **Trusting a message.** Check it in the script like any input. The page shows what the script gives it, which may have come from anywhere.
- **Text from outside in `innerHTML`.** It becomes part of your page, with your messages. Use `textContent`.
- **A page that waits for the script to speak first.** The script does not know that a page opened. Send a message when it starts.
- **A fallback that says "open this on the desktop".** Show what the page shows, as a list or a page of figures.
- **Colors written out.** They are wrong in the other mode and in every theme but one.
