# Calls between plugins

A plugin can offer functions to other plugins, and call the ones they offer. Each works with its own permissions: a plugin that may use the network can offer one narrow thing it does with it, and the caller gets that and nothing else.

A call lends neither side anything: the function works with the permissions, limits and widest permission mode of its own plugin, never with the caller's, and what a caller has no permission for, [Kettu's tools](./kettu-tools.md) included, it reaches only through what the other plugin chose to offer.

## Permission

| Permission     | Risk    | The user reads                          |
| -------------- | ------- | --------------------------------------- |
| `plugins.call` | caution | Call the functions other plugins offer. |

Only calling needs it. Offering functions needs no permission; what they do needs the ones it always did. The page of a plugin lists the functions it offers and the plugins it needs, and the activity of both plugins shows each call.

## What names a plugin

| The plugin is from | Its name                                                                   | Example                           |
| ------------------ | -------------------------------------------------------------------------- | --------------------------------- |
| The Marketplace    | `<publisher>/<name>`, as on its page                                       | `acme/translate`                  |
| GitHub             | `github:<owner>/<repo>`, and the folder after it when it is not at the top | `github:acme/tools/plugins/words` |
| A folder           | `local:<name>`, the `name` of its manifest                                 | `local:translate`                 |

Capitals make no difference. Only a Marketplace plugin has a publisher that somebody checked. The other two carry where they are from in their name, so none of them can pass for a Marketplace plugin: `acme/translate` never means a folder whose manifest says it is from acme.

A plugin that is developed in a folder and published later changes its name with that. While you work on both, call it by its `local:` name, or keep the name in one constant.

## Offering functions

Name them under `provides` and export each from the script:

```json
{
  "extensions": {
    "sh.kettu": {
      "format": 1,
      "script": "./main.js",
      "api": 1,
      "permissions": ["network:api.example.com"],
      "provides": [
        {
          "name": "translate",
          "description": "Translates a text into a language.",
          "inputSchema": {
            "type": "object",
            "properties": {
              "text": { "type": "string" },
              "to": { "type": "string", "enum": ["en", "zh-CN"] }
            },
            "required": ["text", "to"],
            "additionalProperties": false
          }
        }
      ]
    }
  }
}
```

| Field         | Type     | Meaning                                                                                                                                                                                |
| ------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | `string` | What it is exported under: a letter, then letters, digits and `_`, at most 64.                                                                                                         |
| `description` | `string` | For the plugin's page and the authors of other plugins.                                                                                                                                |
| `inputSchema` | `object` | What its argument must be, in the same small part of JSON Schema as a [tool's](../plugins.md#exporting-agent-tools-tools-permission). Left out, any JSON value goes, and you check it. |

```js
exports.translate = async ({ text, to }, { from }) => {
  console.log(`for ${from.plugin}`)
  const answer = await kettu.call('network.fetch', 'https://api.example.com/translate', {
    method: 'POST',
    body: JSON.stringify({ text, to }),
  })
  if (answer.status !== 200) throw new Error('The service does not answer')
  return JSON.parse(answer.body).text
}
```

The script is loaded for a call when it is not. The function gets two arguments: what the caller gave, or null, and `{ from }`, the caller:

| Field of `from` | Type             | Meaning                                                                     |
| --------------- | ---------------- | --------------------------------------------------------------------------- |
| `plugin`        | `string`         | Its name, as the table above writes it. Compare this one.                   |
| `publisher`     | `string \| null` | The Marketplace publisher. Null for a plugin from GitHub or a folder.       |
| `name`          | `string`         | The plugin's name. With `publisher` null it is only what its manifest says. |

Kettu fills it in, so a caller cannot say it is another plugin. A function that is not for everybody checks it:

```js
exports.forget = async (_, { from }) => {
  if (from.publisher !== 'acme') throw new Error('Only for the plugins of acme')
  await kettu.call('storage.delete', 'words')
  return null
}
```

Any other plugin the user has can call what you offer, so offer little, and nothing that hands out a secret, the user's files or a general way to the network.

## Calling a function

### `plugins.call(plugin, fn, args?)`

Needs `plugins.call`. Gives what the function returns, a JSON value of at most 1 MB.

| Argument | Type     | Meaning                                                                      |
| -------- | -------- | ---------------------------------------------------------------------------- |
| `plugin` | `string` | The plugin's name.                                                           |
| `fn`     | `string` | One it names under `provides`. Any other is refused, exported or not.        |
| `args`   | any JSON | One value, checked against the function's `inputSchema` before it is called. |

```js
// An action named "greet" in the manifest.
kettu.on('action.run', async ({ action }) => {
  if (action !== 'greet') return
  try {
    const text = await kettu.call('plugins.call', 'acme/translate', 'translate', {
      text: 'Good morning',
      to: 'zh-CN',
    })
    return { notice: text }
  } catch (error) {
    return { error: error.message }
  }
})
```

It fails, with an error that says which, when:

- the plugin is not installed or is turned off;
- it offers no such function, or the argument does not fit;
- the function throws (its message is in the error), or does not answer within 30 seconds;
- the plugin is itself waiting for an answer of yours, at once or through others: both would wait for each other;
- four plugins already wait for one another in a row.

## Needing a plugin

List the plugins yours cannot work without under `requires`, by name:

```json
{
  "permissions": ["plugins.call"],
  "requires": ["acme/translate"]
}
```

When someone installs yours, the dialog lists each with the permissions it asks for itself, and Install installs the missing ones too, those they need in turn included, at most 8. From Kettu 0.1.99 that covers what a plugin the user already has is missing. A `local:` plugin cannot be fetched, so the user has to add it first. One that cannot be found, or was recalled, is shown as unavailable; yours can still be installed, and its page shows what is missing.

- An update that adds something to `requires` does not install it by itself. The plugin's page shows it as missing, and the user adds it.
- Removing a plugin that others need says which ones need it.
- Turning one off does not turn off the others. Their calls fail and say so, so catch the error.
- An agent cannot install a plugin whose required ones are missing; the user has to see what they ask for.

`requires` gives no permission. A plugin that calls another needs `plugins.call` with it, and one that only works better with another leaves it out of `requires` and catches the error.

## Mistakes to avoid

- **Trusting `from.name`.** Anybody can write any name in a manifest. Compare `from.plugin`, or `from.publisher`.
- **Calling back.** A function that answers a call must not call its caller. Return what the caller needs, and let it ask again.
- **Passing on everything.** `fetch(url)` as an offered function gives every plugin your network permission. Offer `translate(text)`.
- **Changing what a function takes.** Others were written against it. Add a new one, or an optional argument.
