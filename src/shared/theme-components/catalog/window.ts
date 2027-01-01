// The parts of the window a theme can redraw: its bars and the side panel. Each is one button, row
// or tab, which keeps what it does, its tooltip and its menu.

import { flag, list, number, optional, text, texts, type ComponentSpec } from '../schema'

export const WINDOW_COMPONENTS = {
  'window.activity': {
    about:
      'One button of the activity bar: New session, the sessions, the pages, More, the account and Settings. Dragging, its tooltip and its menu stay as they are. `layout` of `sidebar.pages` arranges the pages here too.',
    fields: {
      id: text(
        '`newSession`, `sessions`, a page such as `overview`, `more`, `account` or `settings`',
      ),
      label: text('Its name'),
      detail: optional(text('What its mark says, in words')),
      current: flag('Whether the page shows it'),
      open: flag('Whether its menu is open'),
      count: optional(text('What waits for the user in it, short: `3` or `9+`')),
      tone: optional(
        text('Its mark without a count: `blue`, `fox`, `green`, `danger`, `quiet` or `ring`'),
      ),
    },
    parts: { icon: 'Its icon, or the picture of the account' },
  },
  'window.actions': {
    about:
      "One icon button of the title row: the sidebar's, Back and Forward, the user's own buttons, and the page's at its right end. Its tooltip and its menu stay as they are. `order` in `layout` also brings in buttons that are hidden at first.",
    fields: {
      id: text(
        '`sidebar`, `back`, `forward`, `more`, one of the entries of `layout`, or on the page `session`, `swarm`, `board`, `files`, `close` or `panel`',
      ),
      place: text('`left` by the window corner, `right` at the sidebar’s right edge, or `page`'),
      label: text('Its name'),
      pressed: flag('Whether what it switches is on'),
      disabled: flag('Whether it does nothing now'),
      mark: optional(text('What it points at: `needs` something, has `news`, or `running`')),
    },
    parts: { icon: 'Its icon' },
    layout: {
      items: [
        'history',
        'pin',
        'search',
        'activity',
        'new-session',
        'overview',
        'all-history',
        'terminal',
        'settings',
      ],
    },
  },
  'window.chip': {
    about:
      "One chip of a session's top bar: its plan, sub-agents, pull request, branches, who else has it open, its folders, its team of agents, and `+2` for those without room. What opens from it, its tooltip and its card stay as they are. Which ones fit is decided by Kettu from the size its own have.",
    fields: {
      id: text(
        '`plan`, `family`, `pr`, `branches`, `viewers`, `workspace`, `swarm`, or `more` for the rest',
      ),
      label: text('What it says in full'),
      text: optional(text('What Kettu writes out, such as the step of the plan')),
      count: optional(text('Its count, short: `3`, `2/5`, `#120` or `+2`')),
      tone: optional(
        text(
          '`running`, `waiting`, `error`, `background`, `needs`, `done`, `warning` or `locked`; the state of a pull request, such as `open`; or how the plan stands',
        ),
      ),
      pressed: flag('Whether what it opens shows'),
      room: text('How much room the bar has: `wide`, `mid`, `narrow` or `xs`'),
    },
    parts: {
      icon: 'Its icon, with the dot of what sub-agents do; the ring of its steps for `plan`; none for `more`',
    },
  },
  'board.card': {
    about:
      "One card of a session's board: Git, its agents, its commands, its status, its artifacts or the Routines bound to it. The rows in it are Kettu's and come as `body`, which folds and scrolls by itself; without `body` the card shows none. The card with the project above them stays Kettu's. The order in `layout` holds until the user moves a card.",
    fields: {
      id: text('`git`, `agents`, `terminals`, `status`, `artifacts` or `routines`'),
      title: text('Its name'),
      open: flag('Whether its rows show'),
      first: flag('Whether it is the first one'),
      place: text(
        '`thread` beside the thread, `over` when the window is so narrow that it lies over the thread, or `panel` for the side panel, where Kettu draws no cards but sections with a line between them',
      ),
      tone: optional(
        text(
          'What a folded card points at: `live`, `green` or `danger`; `summary` says it in words',
        ),
      ),
    },
    actions: { toggle: 'Folds or unfolds it' },
    parts: {
      body: 'Its rows',
      summary: 'What is in it, in a few words, for while it is folded',
      grip: 'The handle to move it by; none when it is the only one',
      buttons: 'Its own buttons, such as Fetch for Git',
    },
    layout: { items: ['git', 'agents', 'terminals', 'status', 'artifacts', 'routines'] },
  },
  'panel.launcher': {
    about:
      "One row of the side panel's list of what it can show: the kinds of tab, the session's artifacts and the panes of plugins. The keys that pick a row stay as they are.",
    fields: {
      id: text('Its kind, such as `terminal`, or the id of the artifact or the pane'),
      group: text('`kind`, `artifact` or `plugin`'),
      label: text('Its name'),
      key: optional(text('The key that picks it')),
      off: optional(text('Why it cannot be picked now')),
      open: optional(text('That a tab already shows it, in words')),
      live: optional(text('That an agent uses it now, in words')),
    },
    parts: { icon: 'Its icon' },
    layout: {
      items: [
        'terminal',
        'browser',
        'side',
        'devices',
        'files',
        'git',
        'board',
        'swarm',
        'artifacts',
        'requests',
        'computer',
      ],
      open: true,
    },
  },
  'panel.tab': {
    about:
      'One tab of the side panel. A press selects it and the middle button closes it; dragging, renaming a terminal and its menu stay as they are.',
    fields: {
      kind: text('`terminal`, `browser`, `devices`, `files`, `git`, `board`, `file` and so on'),
      name: text('Its name'),
      note: optional(text('What tells it from another tab of the same name')),
      selected: flag('Whether it shows'),
      preview: flag('Whether the next file opened in passing replaces it'),
      dim: flag('Whether its page was put to sleep'),
      dragging: flag('Whether it is being dragged'),
      control: optional(
        text('`agent` while the agent uses it, `asks` while it waits for the user'),
      ),
      code: optional(text('Exit code of a terminal that ended')),
      failed: flag('Whether that code is a failure'),
      needs: optional(text('How many sub-agents wait for the user')),
      tone: optional(text('Its mark: `fox`, `live`, `info`, `warning`, `neutral` or `danger`')),
      mark: optional(text('What the mark says, in words')),
      canClose: flag('Whether `close` does something now'),
      closeLabel: text('What `close` is called'),
    },
    actions: { close: 'Closes it' },
    parts: { icon: 'Its icon, or moving dots while an agent uses it' },
  },
  'search.result': {
    about:
      'One row of the search over everything. A press or Enter opens it, and the arrow keys move from row to row. The field, the scopes and the names of the groups are drawn by Kettu.',
    fields: {
      kind: text(
        '`session`, `conversation` found by what was said, `bot`, `task`, `workflow`, `project`, `artifact`, `routine`, `section` of Settings, `action`, `pluginAction`, or `more` for the row that shows all',
      ),
      title: text('Its name'),
      about: optional(text('More about it, such as its project')),
      snippet: optional(text('The passage what was typed was found in')),
      when: optional(text('When it last changed, or what it is set to')),
      keys: texts('The keys of its shortcut'),
      selected: flag('Whether Enter opens it'),
      disabled: flag('Whether it is still being searched again, and does nothing'),
    },
    parts: {
      icon: 'Its mark',
      title: 'Its name, with what was typed marked in it',
      about: 'The same of `about`',
      snippet: 'The same of `snippet`',
    },
  },
  'window.toast': {
    about:
      'A message that shows for a moment, such as what was archived. How several stand behind each other, swiping one away, its keys and its time stay as they are. Its buttons do what they do when `k-action` names their `id`. Over an approval or a sign-in Kettu draws it.',
    fields: {
      tone: text('`success`, `warning`, `error`, `info`, `loading` or `plain`'),
      title: text('What it says'),
      description: optional(text('More about it')),
      buttons: list('What it offers, such as Undo', {
        id: text('For `k-action`, and for the `name` of a `k-part` that places its icon'),
        label: text('Its name'),
      }),
      behind: flag('Whether it stands behind the newest one, when only its edge shows'),
      seconds: optional(number('How long it stays; missing while it stays until it is closed')),
      closeLabel: text('What `close` is called'),
    },
    actions: { close: 'Closes it' },
    parts: {
      icon: 'Its mark, such as a check, an archive box or a spinner',
      timer: 'A thin line that runs down with its time and stops with it',
    },
    layout: {
      at: ['top', 'top-left', 'top-right', 'bottom', 'bottom-left', 'bottom-right'],
    },
  },
} as const satisfies Record<string, ComponentSpec>
