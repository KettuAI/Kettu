# Settings

Settings a manifest declares are drawn on the plugin's page in Kettu's own controls, checked before they are kept, listed for agents the user asks to change one, and read by the script. No permission is needed.

```json
{
  "extensions": {
    "sh.kettu": {
      "format": 1,
      "kettu": ">=0.2.0",
      "script": "./main.js",
      "api": 1,
      "settings": [
        { "type": "section", "title": "Checks" },
        {
          "key": "minutes",
          "type": "number",
          "title": { "en": "Check every", "zh-CN": "检查间隔" },
          "min": 1,
          "max": 60,
          "unit": { "en": "minutes", "zh-CN": "分钟" },
          "default": 15
        },
        { "key": "notify", "type": "boolean", "title": "Notify", "default": true },
        {
          "key": "kinds",
          "type": "multiselect",
          "title": "Notify about",
          "options": [
            { "value": "failed", "title": "Failed checks" },
            { "value": "merged", "title": "Merged pull requests" }
          ],
          "default": ["failed"],
          "showWhen": { "key": "notify", "is": true }
        }
      ]
    }
  }
}
```

## Fields

| Field         | Type                    | Meaning                                                                                                                                                                 |
| ------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`         | `string`                | What the script reads it by.                                                                                                                                            |
| `type`        | `string`                | One of the types below.                                                                                                                                                 |
| `title`       | `string` or by language | What the user reads. By language it is an object such as `{ "en": "…", "zh-CN": "…" }`; the English one stands in for others.                                           |
| `description` | `string` or by language | A line under the title.                                                                                                                                                 |
| `default`     | by type                 | What it holds until the user sets it. Not for `secret` and `model`.                                                                                                     |
| `required`    | `boolean`               | The plugin cannot work without it. While it shows and is empty, the page says that the plugin needs setup. Not for `boolean` and `select`, which always hold something. |
| `showWhen`    | `{ key, is }`           | Shows it only while another setting holds a value.                                                                                                                      |

## Types

| `type`        | Looks like                                | `settings.get` gives                                                                                                       | While empty | `default`  |
| ------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------- | ---------- |
| `boolean`     | A switch                                  | `boolean`                                                                                                                  | `false`     | `boolean`  |
| `string`      | A line of text                            | `string`, at most 2,048 characters                                                                                         | `''`        | `string`   |
| `text`        | Several lines                             | `string`, at most 50,000 characters                                                                                        | `''`        | `string`   |
| `url`         | A line of text                            | `string`: an `http(s)` or `ws(s)` address without a password                                                               | `''`        | `string`   |
| `secret`      | A field that never shows what it holds    | Nothing: read it with `settings.secret`                                                                                    | `null`      | none       |
| `number`      | A number with its unit                    | `number`                                                                                                                   | `null`      | `number`   |
| `select`      | A menu, one of the `options`              | `string`, the option's `value`                                                                                             | the first   | `string`   |
| `multiselect` | A list, any of the `options`              | `string[]`, the values in the order of the options                                                                         | `[]`        | `string[]` |
| `folder`      | A path and a button to choose one         | `string`, a whole path                                                                                                     | `''`        | `string`   |
| `file`        | A path and a button to choose one         | `string`, a whole path                                                                                                     | `''`        | `string`   |
| `model`       | The user's models, by where they are from | `{ provider, model }` or `{ agent, model }`                                                                                | `null`      | none       |
| `agent`       | A menu of the user's agents               | `string`, the agent's id, such as `claude-code`                                                                            | `''`        | `string`   |
| `color`       | A swatch and its value                    | `string`, such as `#3b82f6`                                                                                                | `''`        | `string`   |
| `shortcut`    | A button that records a combination       | `string`, such as `Mod+Shift+K`, as [`system.shortcuts.register`](./system.md#systemshortcutsregisteraccelerator) takes it | `''`        | `string`   |
| `date`        | A date                                    | `string`, such as `2026-12-31`                                                                                             | `''`        | `string`   |

More fields, for some of them:

| Field                | For                     | Meaning                                                                                   |
| -------------------- | ----------------------- | ----------------------------------------------------------------------------------------- |
| `options`            | `select`, `multiselect` | `{ value, title }[]`, 1 to 64 of them. `title` may be by language.                        |
| `min`, `max`, `step` | `number`                | The least and the most it takes, and the steps it goes in, counted from `min`, or from 0. |
| `unit`               | `number`                | What it counts, shown after it, at most 24 characters. May be by language.                |

### A folder or file the user chose

What the user chooses in a `folder` or `file` setting opens to [the file calls](./files.md#where-a-path-starts), without `files.anywhere`. Name it by the setting's key. Reading takes `files.read` and changing takes `files.write`; without either the setting is only a text. The Git and process calls do not take it.

```js
// A `folder` setting named "notes". Needs files.read.
async function noteNames() {
  const { entries } = await kettu.call('files.list', { setting: 'notes' })
  return entries.filter((entry) => entry.kind === 'file').map((entry) => entry.path)
}
```

- **Only what is in it now.** Each call looks at the setting. When the user chooses another folder or clears it, the one before is closed at once, and a watch in it ends.
- **Only what the user chose.** A `default` opens nothing until the user chooses it, and an agent cannot change a `folder` or `file`.
- **Nothing too wide.** The home folder, a folder around it, a whole disk and, on Windows, a network path can be chosen but open nothing.
- **What is closed stays closed**, whatever was chosen: [the list](./files.md#what-is-never-reachable) holds here too.
- **It is the folder that was there.** When the path is a link that leads elsewhere later, the calls fail until the user chooses it again.

The setting's row says what the plugin can do there, such as "The plugin can read and change what is in this folder.", or why it can do nothing, so its `description` only has to say what the folder is for.

The path is one of the computer Kettu runs on. From a phone or a browser the user chooses on that computer too. A folder or file has to exist when it is chosen; it may be gone later.

### A model or an agent may be gone

Both hold what the user picked, also after they removed the agent or the model provider; the page then shows the id. When what you do with it fails, say so in the status line, so the user picks another.

## Headings

`{ "type": "section", "title": …, "description": … }` between the settings puts a heading over the ones after it, up to the next heading. It has no `key` and holds nothing. While none of the settings under it show, neither does the heading.

## Showing one only when it matters

`"showWhen": { "key": "mode", "is": "custom" }` names a setting that stands before this one, and the value it has to hold, or a list of them. For a `multiselect` it is met when the value is among the chosen ones. It cannot name a `secret` or a `model`.

A setting that does not show keeps what it held, and `settings.get` still gives it: look at the other setting too. A required one that does not show is not asked for. One whose own `showWhen` names a setting that does not show does not show either.

## Reading them

```js
// The settings of the manifest above. Needs system.notify.
async function report(kind, text) {
  if (!(await kettu.call('settings.get', 'notify'))) return
  const kinds = await kettu.call('settings.get', 'kinds')
  if (kinds.includes(kind)) await kettu.call('system.notify', { title: text })
}

kettu.on('settings.changed', async ({ key, value }) => {
  if (key === 'minutes') console.log(`Checks every ${value ?? 15} minutes now`)
})
```

- `settings.get(key)` gives what it holds now, its default while nothing is set. It fails for a key the manifest does not declare.
- `settings.secret(key)` gives a secret, or null.
- `settings.changed` comes with `{ key, secret, value }` when the user or an agent changed one while the script is loaded, and when a `folder` or `file` opens only now, since the user chose again what it held. A secret's `value` is always null.

A script cannot change a setting: they are the user's. What the plugin finds out itself goes in `storage.*`.

### With types

Name your settings once in a `.d.ts` of the plugin, and `settings.get` gives each its own type:

```ts
import type { PluginModelChoice } from '@kettuai/plugin-api'

declare module '@kettuai/plugin-api' {
  interface KettuSettings {
    minutes: number | null
    notify: boolean
    kinds: string[]
    model: PluginModelChoice | null
  }
}
```

## Older versions and other devices

- **A Kettu that does not know a type refuses to install the plugin**, since it cannot check the setting. `boolean`, `string`, `select`, `secret` and `url` work in every version. With any other type, say in `kettu` from which version the plugin works.
- **A phone or a browser with an older client** shows a `folder`, `file`, `color` and `date` as a line of text, and leaves the other new types out. What they hold stays as it is and works; the user changes it on the computer.
- **Synced settings.** With cloud sync on, what the settings hold goes to the user's other computers, except for `secret`, `folder`, `file`, `model`, `agent` and `shortcut`, which belong to one computer.

## Limits

- At most 64 settings and headings together.
- A setting an update no longer declares, or whose value no longer fits, holds its default again.

## Mistakes to avoid

- **Asking for a secret as `string`.** It would be readable on the page and in a backup. Use `secret`.
- **A `select` with on and off.** Use `boolean`.
- **Asking for `files.anywhere` to work in one folder.** Let the user choose it in a `folder` setting, and read it by the setting's key.
- **Using a number without looking for null.** Without a `default` it is null until the user types one.
- **`required` for what has a good default.** It keeps the plugin at "Needs setup" for nothing. Give the default.
