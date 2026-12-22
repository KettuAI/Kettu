// The parts of the sidebar a theme can redraw. Each is one row: Kettu keeps what a press, a key, a
// drag and the right button do on it, its hover card and its menu, and the template draws it.

import { flag, optional, text, type ComponentSpec } from '../schema'

export const SIDEBAR_COMPONENTS = {
  'sidebar.pages': {
    about:
      'One row of the page list: New session, the pages, then More with the hidden ones. A press opens it, and its menu stays as it is. The activity bar has the same entries, drawn by `window.activity`, in the order `layout` gives here.',
    fields: {
      id: text('`newSession`, a page such as `overview`, or `more`'),
      label: text('Its name'),
      current: flag('Whether the page shows it'),
      detail: optional(text('What its mark says, in words')),
      draft: flag('Whether a message was begun and not sent, for `newSession`'),
      shortcut: optional(text('Its shortcut')),
    },
    parts: {
      icon: 'Its icon',
      end: "What Kettu puts at the row's end: a count, a mark, the shortcut or today's usage",
    },
    layout: {
      items: ['overview', 'artifacts', 'routines', 'marketplace', 'usage', 'remoteDesktop'],
    },
  },
} as const satisfies Record<string, ComponentSpec>
