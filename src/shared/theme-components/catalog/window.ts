// The parts of the window a theme can redraw: its bars and the side panel. Each is one button, row
// or tab, which keeps what it does, its tooltip and its menu.

import { flag, optional, text, type ComponentSpec } from '../schema'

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
      place: text('`left` by the window corner, `right` in the sidebar, or `page`'),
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
        'devices',
        'files',
        'git',
        'board',
        'swarm',
        'artifacts',
        'sideChat',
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
} as const satisfies Record<string, ComponentSpec>
