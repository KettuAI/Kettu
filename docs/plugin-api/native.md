# A program of your own

Bring a program that runs beside Kettu for as long as your plugin is on: a floating bar, a menu bar item, a driver for a device. It talks to your plugin's script and to nothing else of Kettu.

For a tool the user has already, or that ends by itself, use [`process.run`](./processes.md). Bring your own only for what a script and [Kettu's own views](./views.md) cannot do.

## Permission

| Permission | Risk | The user reads                                                                                                                                                                                                |
| ---------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native`   | high | Runs a program of its own on this computer, as you. It can do anything you can, including reading files that hold your sign-ins. The permissions here don’t hold it back, and Kettu doesn’t see what it does. |

That text is meant as it is written. Beside it the install card names the program for the user's computer, its size, the repository it comes from, and for one from the Marketplace the public build that made it.

The user agrees to a program, not to programs: an update with another file waits until they agree again, and the version they have goes on until then. The plugin's page says whether the program runs, and lists each time it was started. What it does by itself is on no list.

## How the two talk

The program reads its standard input and writes its standard output, one JSON value on a line. Kettu passes each line on between the program and the script, and gives the program no address, no token and no other way in. To show sessions or answer a request, the script asks Kettu with its own permissions and tells the program what to draw.

```js
// sh.kettu/main.js, with the permissions native and sessions.summary
async function show() {
  const { sessions } = await kettu.call('sessions.list', { limit: 200 })
  const working = sessions.filter(({ state }) => state === 'running')
  await kettu.call('native.send', { type: 'show', titles: working.map(({ title }) => title) })
}

kettu.on('native.message', async ({ message }) => {
  // The program says hello once it reads its input, so nothing is drawn before it can be.
  if (message.type === 'hello') await show()
})

// While the program does not run there is nothing to tell it.
kettu.on('session.activityChanged', () => show().catch(() => {}))
```

- **Send the whole state, not what changed.** A message the program missed is then no harm, and a program that starts again is right after one message.
- **Pass over what you do not know**, on both sides. The script and the program can then change one after the other.
- Write each line at once. Many languages hold standard output back when it is no terminal: flush after each line.
- What the program writes to standard error goes into the log on the plugin's page. A line on standard output that is not JSON goes there too, and the script never sees it.

[`sample-native`](../../packages/plugin-api/sample-native/) is a whole plugin with a menu bar item for macOS that shows the working sessions and answers a permission request.

## The manifest

```json
{
  "extensions": {
    "sh.kettu": {
      "format": 1,
      "api": 1,
      "script": "./sh.kettu/main.js",
      "permissions": ["native", "sessions.summary"],
      "events": ["session.activityChanged"],
      "native": {
        "source": "https://github.com/your-name/pulse",
        "start": "auto",
        "programs": [
          {
            "platform": "darwin",
            "arch": "universal",
            "url": "https://github.com/your-name/pulse/releases/download/v1.2.0/Pulse.zip",
            "sha256": "0f343b0931126a20f133d67c2b018a3b5f0c1b8e9b9e6a4c7d3f2a1908f7e6d5",
            "size": 4183040,
            "run": "Pulse.app"
          },
          {
            "platform": "linux",
            "arch": "x64",
            "url": "https://github.com/your-name/pulse/releases/download/v1.2.0/pulse-linux-x64",
            "sha256": "3a7bd3e2360a3d29eea436fcfb7e44c735d117c42d1c1835420b6b9942dd4f1b",
            "size": 2411724
          }
        ]
      }
    }
  }
}
```

The programs are no part of the package. The manifest names them, and Kettu downloads the one the user's computer needs when the plugin is installed.

| Field      | Meaning                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `source`   | The public repository the programs are built from: `https://github.com/<owner>/<repo>`, without `.git` and without a slash at the end.                                               |
| `start`    | `auto`: Kettu starts the program with the plugin, and again when it ended by itself. `demand`, when left out: the script calls `native.start`, so a plugin without one needs `auto`. |
| `headless` | `true` when the program is of use without a screen. When left out it does not start where Kettu runs without its desktop app.                                                        |
| `programs` | One entry for each pair of `platform` and `arch`.                                                                                                                                    |

| Field of a program | Rule                                                                                                                                                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform`         | `darwin`, `win32` or `linux`.                                                                                                                                                                                              |
| `arch`             | `arm64` or `x64`, and on macOS also `universal`, for one app that holds both.                                                                                                                                              |
| `url`              | A file of a release of `source`: `<source>/releases/download/<tag>/<file>`, in the same letter case as `source`, as a URL parser writes it, and without `?` or `#`. A slash in a tag is written `/` or `%2F`.              |
| `sha256`           | Of the file as it is downloaded: 64 hexadecimal digits in lower case.                                                                                                                                                      |
| `size`             | Of the same file in bytes, at most 209,715,200 (200 MB).                                                                                                                                                                   |
| `run`              | For a `.zip` or `.tar.gz`, what in it is started: a path with `/`, without `.`, `..`, a backslash or a colon, of at most 300 characters. For any other file, a `.tgz` too, leave it out: the file itself is the program.   |
| `path`             | In place of `url`, `sha256` and `size`: a file or, on macOS, an app in the plugin's folder. Only for [a plugin you are writing](#while-you-write-it); a package with it is not published and does not install from GitHub. |

The permission `native` and `native.programs` go together: a manifest with one and not the other is refused. A field Kettu does not know is ignored, with a note on the plugin's page.

**On macOS the program is an app**: an `.app` in an archive, and not one inside another app. macOS keeps screen recording, accessibility, the microphone and the like for each app, and takes a bare program for part of the app that started it. In an app of its own your program asks under its own name and icon, the user finds it under that name in System Settings, and it never uses what they allowed Kettu.

**A new version of the program is a new release.** Never replace a file of a release: its hash would no longer match, and nobody could install the plugin. Keep the repository where it is, too. After a rename or a move the old address is refused, though GitHub still answers it, until you publish a version with the new one.

## Calls

All need `native`.

### `native.start()`

Starts the program, and resolves once it runs. When it runs already, nothing happens. What is sent before the program reads its input waits for it.

It rejects when the plugin has no program for this computer, when the files are not what was checked and cannot be downloaded again, when the program did not start, and while Kettu [keeps it down](#when-it-ends-by-itself). On macOS it can take as long as the user takes to answer the system, up to five minutes.

### `native.stop()`

Ends the program with all it started, and resolves once it is gone. Kettu closes its input first, asks it to end a second later, and makes it end two seconds after that. With `start: "auto"` it stays stopped until the script starts it or the plugin is turned on again.

### `native.send(message)`

Writes one value as a line. It rejects when the program does not run, when the value is more than 1 MB as JSON, and while more than 4 MB wait for the program to read them.

```js
kettu.on('action.run', async ({ action }) => {
  if (action !== 'show') return
  await kettu.call('native.start')
  await kettu.call('native.send', { type: 'front' })
})
```

## Events

Sent to the script of the plugin, and not named under `events` in the manifest.

| Event            | Payload                         | When                                                         |
| ---------------- | ------------------------------- | ------------------------------------------------------------ |
| `native.message` | `{ message }`                   | The program wrote a line of JSON; `message` is what it says. |
| `native.exited`  | `{ exitCode, signal, outcome }` | The program ended, after its last message has reached you.   |

When the program ends while your script is not loaded, the script hears `native.exited` the next time it is loaded, unless the program was started again or the plugin was updated before that. Messages that had not reached the script by then are left out, which the plugin's log says. Once the program has ended, Kettu reads what it still wrote for at most five seconds.

`exitCode` and `signal` are null on macOS, where the system starts the app and tells nobody how it ended. Have the program say goodbye with a message when the reason matters.

| `outcome`    | Meaning                                                                       |
| ------------ | ----------------------------------------------------------------------------- |
| `stopped`    | The script, the user or Kettu stopped it.                                     |
| `ended`      | It ended by itself, and starts when the script calls `native.start`.          |
| `restarting` | It ended by itself, and Kettu starts it again in a second, because of `auto`. |
| `down`       | It ended by itself for the third time in a minute, and stays down.            |

```js
kettu.on('native.exited', async ({ outcome }) => {
  await kettu.call('status.set', outcome === 'down' ? 'The bar is not running' : null)
})
```

## When it starts and ends

Before every start Kettu compares each unpacked file with what it checked after the download. When anything differs, or a file is missing or new, it downloads the program again. So never write into the program's own folder: keep what you store in the folder the program starts in, or where your system keeps the data of an app.

- **Where it starts**: on Windows and Linux in a folder that is only this plugin's, and goes with it. On macOS the system opens the app and gives it no such folder: use `~/Library/Application Support/<your bundle identifier>`.
- **What it gets**: the environment the user's terminal has, without any variable that is or may be a key or a sign-in, and no arguments. A key it needs comes from the script, best from a setting of the type `secret`.
- **When it has to go**: its input ends. Leave then. A program that is still there a second later is asked to end, and two seconds after that it is made to. This happens when the plugin is turned off, updated, removed or recalled, when its script stops, and when Kettu quits. Whatever the program started ends with it.

A program that starts others and moves them away on purpose is not always followed: on Windows what it left running after it ended itself is not found, and on macOS neither is another app it opened. Do not leave anything behind.

### When it ends by itself

Any end that nobody asked for counts, with whatever exit code. After the third within a minute Kettu keeps the program down and says so on the plugin's page, where the user can start it again; turning the plugin off and on does that too. `native.start` is refused until then. A program that should close when the user closes its window asks the script to stop it:

```js
kettu.on('native.message', async ({ message }) => {
  if (message.type === 'close') await kettu.call('native.stop')
})
```

## The first start on macOS

macOS checks an app that was downloaded before it first opens, and Kettu leaves that to the system. The install card and the plugin's page say what the user is to expect:

| Your app                                                    | What the user sees                                                                                                                                        |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signed with a Developer ID, notarized by Apple, and stapled | macOS asks once whether to open it.                                                                                                                       |
| Anything else, an app you signed for your own computer too  | macOS blocks it. The user has to open System Settings › Privacy & Security, choose Open Anyway next to its name, and start it again on the plugin's page. |

Every new version of the program is asked about again. To build an app and have Apple check it:

```sh
codesign --force --options runtime --timestamp --sign "Developer ID Application: Your Name (TEAMID)" Pulse.app
ditto -c -k --keepParent Pulse.app Pulse.zip
xcrun notarytool submit Pulse.zip --keychain-profile notary --wait
xcrun stapler staple Pulse.app
ditto -c -k --keepParent Pulse.app Pulse.zip
```

Pack it again after stapling, as above, and take the hash and the size of that last file. `ditto` keeps the links and the run bits an app needs. An app without a window of its own sets `LSUIElement` in its `Info.plist`, so it does not show in the Dock.

Write something to standard output soon after the start, a `hello` as above: until then Kettu cannot tell an app that is starting from one macOS closed.

## While you write it

Add the plugin from its folder, and name what you build with `path`:

```json
{ "platform": "darwin", "arch": "arm64", "path": "./build/Pulse.app" }
```

Kettu copies it when the plugin is added, and again on **Reload** on the plugin's page. A copy you built is not marked as a download, so macOS asks nothing.

The log on the plugin's page has what the program wrote to standard error, each end nobody asked for, and why it did not start. In a test, `native` of [the harness](../../packages/plugin-api/README.md#local-sandbox-testing-kettuaiplugin-apitesting) stands in for the program:

```js
const plugin = loadPlugin('.', { nativeStart: (native) => native.say({ type: 'hello' }) })
await plugin.native.start()
assert.equal(plugin.native.sent.at(-1).type, 'show')
await plugin.native.exit({ outcome: 'down' })
```

## Publish it

Beside the rules above, the Marketplace takes a program only when GitHub says where it was built. Build it in a GitHub Actions workflow of `source`, and attest the very file you put into the release:

```yaml
name: Release
on:
  push:
    tags: ['v*']
permissions:
  contents: write
  id-token: write
  attestations: write
jobs:
  program:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v7
      - run: ./build.sh
      - uses: actions/attest@v4
        with:
          subject-path: build/Pulse.zip
      - run: gh release create "$GITHUB_REF_NAME" build/Pulse.zip
        env:
          GH_TOKEN: ${{ github.token }}
```

Then write the address, the hash and the size into the manifest, raise its version and publish. `shasum -a 256 Pulse.zip` gives the hash, and `gh attestation verify Pulse.zip --repo your-name/pulse` tells you beforehand whether the file will pass. Use GitHub's own runners: a build on a machine of yours is marked with a caution on the install card, since you could change what comes out of it.

Say in the version's notes what changed in the program.

## Limits

- One message is at most 1 MB as JSON, either way. A longer line of the program is left out, with a note in the log.
- A program that writes faster than the script listens is made to wait. Nothing is lost.
- Unpacked, a program is at most 1 GB and 50,000 files. An archive with a link or a path that leads out of it is refused.
- One program for each plugin runs at a time.
- A program works on the computer the plugin is installed on. With Kettu open in a browser or on a phone, its window is on that computer.

## Mistakes to avoid

- Expecting Kettu in the program: it has no token, and cannot ask for one. Everything goes through the script.
- Going on after the input ended. The program is then made to end, and may lose what it was writing.
- Ending with exit code 0 when there is nothing to do. It still counts as an end by itself: stay, or have the script stop it.
- Printing notes to standard output. Use standard error.
- Storing files beside the program. It is then no longer what was checked, and is downloaded again.
- Asking for screen recording or accessibility at the first start. Ask when the user does what needs it.
