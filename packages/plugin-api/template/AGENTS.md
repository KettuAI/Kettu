# AGENTS.md

This folder is a Kettu plugin: `plugin.json` says what it is and what it may do, and `sh.kettu/main.js` is its script, which Kettu runs in a sandbox.

## Read first

- <https://www.kettu.sh/docs/plugins/llms-full.txt>: the whole developer guide as one text. Every page of <https://www.kettu.sh/docs/plugins/> is also there as Markdown, with `.md` in place of the last `/`.
- `node_modules/@kettuai/plugin-api/index.d.ts`: every call and event with its types, for the version of Kettu that made this folder. `capabilities.json` beside it lists each permission with its calls and events.

Use only calls, events and manifest fields that are there. Do not guess names.

## Rules

- `permissions` in `plugin.json` lists what the script uses and nothing more. The user agrees to each one, and high-risk ones are reviewed by a person before the Marketplace lists the plugin.
- The script has `kettu` and the language itself: no Node.js, no DOM, no `import`, no `eval`. A library has to be bundled into `sh.kettu/main.js`, readable and not minified.
- Listeners are registered at the top level, and nothing slow runs before them.
- Text the user reads is short. Titles in the manifest take a language map such as `{ "en": "Open", "zh-CN": "打开" }`; the event's `locale` says the language of the app that asks, which may differ from one call to the next.
- Secrets are settings of type `secret`, never text in a file.

## Work in a loop

1. Change the manifest or the script.
2. `node --test` runs `test/` against a fake Kettu. `npm run check` checks the types.
3. In Kettu, load the folder once with `install_extension` (`kind: plugin`, `source`: this folder), then use `reload_plugin` after each change. When the change adds or edits a skill, command, role or workflow, or asks for more, the user agrees first: call `install_extension` again.
4. `check_plugin` gives the plugin's state and log, and with `view` or `action` what that answers. Fix what it reports and go on until each view and action does what it should.
5. To publish, when the user asks: raise `version`, then `marketplace_check` and `marketplace_publish` with this folder.
