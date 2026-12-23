// The parts of the menu bar panel a theme can redraw. The panel is a page of its own, which reads
// only these and `usage.limits`: see `TRAY_THEME_PARTS`.

import { flag, list, number, optional, text, type ComponentSpec } from '../schema'

export const TRAY_COMPONENTS = {
  'tray.widget': {
    about:
      'A widget of the menu bar panel, in each of its sizes (from 0.1.99). Kettu arranges the widgets, keeps each to its place and draws the handles to move, resize and remove them. A press on one does `open`, except on `pages`, `limits` and the large `usage`, which hold several things to press.',
    fields: {
      kind: text(
        '`new-session`, `open-kettu`, `pages`, `remote`, `island`, `sound`, `prevent-sleep`, `theme`, `usage`, `limits`, `routines` or `plugin`',
      ),
      size: text(
        'Columns by rows: `1x1`, `2x1` and `4x1` are one row, 50 pixels high, or 40 for a `4x1` of `new-session`, `routines` or a plugin; `2x2` is 108 high; `4x2` and `4x2-bars` are as high as what they show',
      ),
      state: text(
        '`on`, `off`, `busy`, `warning` or `failed` for a switch; `ready`, `busy`, `empty` or `failed` for `usage`, `limits` and a plugin; `ready`, `busy`, `waiting` or `failed` for `routines`; `ready` for the rest',
      ),
      title: text('Its name, or the line a plugin gives'),
      short: text('Its name or its state in a word or two, for the smallest size'),
      note: optional(text('How it stands, in words')),
      next: optional(text('When the next routine runs')),
      shortcut: optional(text('Its keys, such as `⌘N`')),
      settings: optional(text('What the button to its settings is called; only a switch has one')),
      value: optional(text('Its figure, such as the cost of the range or the value of a plugin')),
      unit: optional(text('What the figure of `usage` counts, in words')),
      detail: optional(text('What stands with the figure, such as the tokens')),
      saved: optional(text('What came from the prompt cache, or what that saved')),
      age: optional(text('How old what it shows is, once it is old')),
      refreshing: flag('Whether newer figures are being read'),
      progress: optional(number('How far something of a plugin is, 0 to 100')),
      tone: optional(text('Tone a plugin gives: `info`, `success`, `warning` or `danger`')),
      message: optional(text('What to say in place of the figures, when it is empty or failed')),
      hint: optional(text('A line under that')),
      button: optional(
        text('The words of the button under it: `retry` when reading failed, else `open`'),
      ),
      pages: list('The pages of `pages`', {
        id: text('Its name, which is its action and the part with its icon'),
        label: text('Its words'),
        mark: optional(text('What its routines want: `waiting`, `failed` or `unread`')),
      }),
      ranges: list('The ranges the large `usage` can show', {
        id: text('`today` or `7d`, which is the action that shows it'),
        label: text('Its words'),
        selected: flag('Whether it shows'),
      }),
      bars: list('The usage over time, oldest first', {
        label: text('Its day or hour'),
        value: text('Its cost or its tokens, in words'),
        detail: optional(text('The other of the two')),
        share: number('Its amount against the highest, 0 to 1'),
        peak: flag('Whether it is the highest'),
      }),
      agents: list('The agents in the usage of the range', {
        id: text('Its name for Kettu, which is the part with its mark'),
        name: text('Its name'),
        tokens: text('Its tokens, in words'),
        cost: text('Its cost, or that its price is not known'),
        share: number('Its amount against the largest of them, 0 to 1'),
        color: text('Its color in Kettu’s charts'),
      }),
    },
    actions: {
      open: 'Does what the widget is for: opens the page or the app, or turns the switch',
      settings: 'Opens the settings of the switch',
      retry: 'Reads the usage again',
    },
    parts: {
      icon: 'Its icon, or moving dots while it is `busy`',
      chart: 'The bars of the usage, with what each says when pointed at',
      accounts:
        'The plan limits of the accounts, as `limits` arranges them in this size; `usage.limits` draws each',
    },
  },
} as const satisfies Record<string, ComponentSpec>
