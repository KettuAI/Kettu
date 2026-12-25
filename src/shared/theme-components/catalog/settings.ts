// The parts of Settings, dialogs and menus a theme can redraw. Their words come as parts, so a
// template decides where they stand and never what they say.

import { flag, list, number, optional, text, type ComponentSpec } from '../schema'

export const SETTINGS_COMPONENTS = {
  'settings.frame': {
    about:
      'The window of Settings: its box, its size and where the sections and the open page stand. The element around it is in the middle of the app and has a size of its own until the style gives it another; on a phone it fills the window and has `data-phone-view`. Kettu adds the sections and the page where the template leaves them out, and closes Settings on Escape or a press beside it.',
    fields: {
      phone: flag(
        'Whether it fills the window, as on a phone, where one of the two shows at a time',
      ),
      view: text('`list`, `results` or `page`: what a phone shows now'),
    },
    actions: {
      close:
        "Closes Settings, for a button of the template in place of the part `close`; not on a phone, where the page's own bar has it",
    },
    parts: {
      nav: 'The sections, drawn by `settings.nav`',
      page: 'The open page, or what the search finds. It scrolls by itself',
      close: "Kettu's button that closes Settings",
    },
  },
  'settings.nav': {
    about:
      'The list of sections at the left of Settings, or its first page on a phone. The entry of the open section has `aria-current="page"`, and `layout` arranges the sections within their group; Appearance always stays. On a phone the element around it has `data-phone-view`, `list` or, while searching, `results`.',
    fields: {
      phone: flag('Whether it fills the window, as on a phone'),
      searching: flag('Whether something is typed into the search'),
      groups: list('The sections in their groups', {
        id: text('Its place, such as `0`'),
        scope: flag('Whether the choice of a computer belongs above it'),
        sections: list('Its sections', {
          id: text(
            'Section, such as `appearance`: the name of its icon as a part and of its action',
          ),
          title: text('Its name in the language of the interface'),
          current: flag('Whether it is open'),
          dim: flag('Whether the search finds nothing in it'),
          count: optional(number('How many settings the search finds in it')),
          badge: optional(number('What waits in it')),
          mark: optional(text('Why it has a dot or a badge, in words')),
          tone: optional(text('`info` or `attention`, for the dot or the badge')),
        }),
      }),
    },
    actions: {
      close: 'Closes Settings; only on a phone, elsewhere the page has the button',
    },
    parts: {
      title: 'The word Settings, which names the window for screen readers',
      search: 'The search field',
      scope: 'The choice of the computer the sections after it belong to',
    },
    layout: {
      items: [
        'general',
        'appearance',
        'layout',
        'conversation',
        'notifications',
        'shortcuts',
        'browser',
        'account',
        'hosts',
        'agents',
        'roles',
        'harnesses',
        'providers',
        'memory',
        'workflows',
        'devtools',
        'artifacts',
        'remote',
        'ssh-servers',
        'permissions',
        'storage',
        'advanced',
        'updates',
        'about',
      ],
    },
  },
  'settings.header': {
    about: 'The head of a page in Settings: of a section, or of one thing, such as an agent.',
    fields: {
      thing: flag('Whether it is about one thing, which has a mark and a way back'),
      described: flag('Whether there is a line under the title'),
    },
    actions: {
      back: 'Goes back to the list; only on the page of one thing',
    },
    parts: {
      title: 'The title',
      description: 'The line under it',
      back: 'The name of the list to go back to',
      mark: 'The mark of the thing',
      state: 'What state the thing is in',
      actions: 'Its buttons',
    },
  },
  'settings.group': {
    about: 'A group of settings: its heading, its rows and the note under them.',
    fields: {
      titled: flag('Whether it has a heading'),
      described: flag('Whether there is a line under the heading'),
      first: flag('Whether it comes first on its page'),
      card: flag('Whether its rows want a card; one that lays itself out does not'),
    },
    parts: {
      title: 'The heading, with its count',
      description: 'The line under it',
      actions: 'Its buttons',
      rows: 'The rows. The line between two of them is `--line`',
      note: 'The note under them',
    },
  },
  'settings.row': {
    about: 'One setting: its name, what it does, and its control.',
    fields: {
      described: flag('Whether there is a line under the name'),
      block: flag('Whether it is the first line of a larger block, which has a margin already'),
    },
    parts: {
      name: 'The name',
      description: 'The line under it',
      control: 'The switch, the menu or the buttons',
    },
  },
  'settings.item': {
    about: 'A row that stands for a thing, such as an agent, a computer or a model provider.',
    fields: {
      opens: flag('Whether it opens a page of its own, which a press anywhere on it does'),
    },
    parts: {
      lead: 'What stands before the mark, such as a handle to move the row',
      mark: 'Its mark',
      name: 'Its name, with what belongs to it',
      lines: 'The lines under the name',
      end: 'Its state, or its control',
    },
  },
  'dialog.frame': {
    about:
      'The frame of every dialog. A dialog with a layout of its own (`own`) comes whole in `body`, its title and buttons too. What the template leaves out, Kettu adds.',
    trust: true,
    fields: {
      kind: text('`dialog`, or `alert` for a question that has to be answered'),
      size: text('`confirm`, `form`, `wide` or `viewer`, narrowest first'),
      danger: flag('Whether its main button deletes or ends something'),
      own: flag('Whether it lays itself out, with its own margin'),
      empty: flag('Whether there is nothing between its words and its buttons'),
      titled: flag('Whether it has a title'),
      described: flag('Whether it has a line under the title'),
      closable: flag('Whether it has a button that closes it'),
      actions: flag('Whether it has buttons at its end'),
      trust: optional(
        text(
          'What it asks to be trusted with, such as `permission`, `install`, `sign-in` or `confirm`; missing in any other dialog. Words of the template do not show in one that has it',
        ),
      ),
    },
    actions: {
      close: 'Closes the dialog, for a button of the template in place of the part `close`',
    },
    parts: {
      title: 'The title, which names the dialog for screen readers',
      description: 'The line under it',
      tools: 'Small buttons beside the title',
      body: 'What is in it',
      footer: 'Its buttons',
      close: "Kettu's button that closes it",
    },
  },
  'menu.frame': {
    about:
      'A menu: from a button, on right click, a submenu, a choice of values or a list to search. Set `--k-highlight` for the color of the highlight that moves between its entries, `transparent` for none.',
    fields: {
      kind: text('`menu`, `context`, `submenu`, `select` or `search`'),
    },
    parts: {
      items: 'The entries, each a `menu.item`, with their headings and separators',
    },
  },
  'menu.item': {
    about:
      'An entry of a menu. The element around it has `data-highlighted` under the pointer or the keyboard, `data-checked` or `data-selected` when it is chosen, `data-disabled`, and `data-popup-open` while its submenu is open.',
    fields: {
      kind: text('`action`, `check`, `radio`, `submenu` or `option`'),
      danger: flag('Whether it deletes or ends something'),
      disabled: flag('Whether it cannot be chosen now'),
      inset: flag('Whether it lines up with entries that have an icon'),
      choice: flag('Whether it can be chosen and stay so, as `check`, `radio` and `option`'),
    },
    parts: {
      icon: 'Its icon',
      label: 'What it says',
      shortcut: 'Its keys, or a short word at its end',
      check: 'A check mark, there while it is chosen',
    },
  },
  'menu.account': {
    about:
      "The menu of the account at the sidebar's foot: who is signed in, what the account uses of its plan, help, and signing in or out.",
    fields: {
      name: text('Name of the account, or what stands in its place'),
      line: text('Its email address, or what is going on'),
      state: text(
        '`signed-in`, `signing-in`, `signed-out`, `self-hosted` without an account, or `host` where the web client shows a computer',
      ),
      plan: optional(text('No longer given: Kettu does not name the plan of an account')),
      paid: flag('No longer used, always off'),
      groups: list('Its entries in their groups', {
        id: text('Its place, such as `0`'),
        note: optional(text('A line over its entries')),
        entries: list('Its entries', {
          id: text(
            'Entry, such as `devices`, `storage`, `points` or `sign-out`: the name of its icon as a part and of its action',
          ),
          label: text('What it says'),
          look: optional(text('`primary` for the one thing to do, `soft` for a calm button')),
          detail: optional(text('A word at its end, such as the version')),
          shortcut: optional(text('Its shortcut')),
          used: optional(text('How much of it is used, or how many there are')),
          limit: optional(text('How much of it the plan gives')),
          level: optional(text('`high` or `full` when little or nothing is left')),
          unread: flag('Whether it shows a number that is not known yet'),
        }),
      }),
    },
    actions: {
      profile: 'Opens the account on the web; only when signed in',
    },
    parts: { picture: 'Picture of the account, its initials or a mark' },
  },
  'popover.frame': {
    about:
      'The frame of what opens over the page: a popover from a button, or a card on hover. The element around it has `data-side`.',
    fields: {
      kind: text('`popover` or `card`'),
    },
    parts: {
      content: 'What is in it, with its own margin',
    },
  },
  'tooltip.frame': {
    about: 'A tooltip. The element around it has `data-side`.',
    fields: {},
    parts: {
      content: 'What it says, with its own margin',
      arrow: 'Its arrow, colored by `--k-arrow` and `--k-arrow-line`',
    },
  },
} as const satisfies Record<string, ComponentSpec>
