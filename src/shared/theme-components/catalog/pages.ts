// The parts of the pages a theme can redraw.

import { flag, list, number, optional, text, type ComponentSpec } from '../schema'

const TONE = '`ok`, `running`, `waiting`, `danger`, `new` or `muted`'

/** What a card or a row offers beside opening it; Kettu says what there is and in which words. */
const buttons = list('What it offers, in order; the `id` is the action of its button', {
  id: text('Its action'),
  label: text('Its words'),
  main: flag('Whether it is the one to press first'),
  danger: flag('Whether it stops, cancels or removes something'),
  off: flag('Whether it cannot be pressed now'),
})

export const PAGES_COMPONENTS = {
  'overview.card': {
    about: 'One of the cards at the top of the overview. A press on a card opens what it sums up.',
    fields: {
      id: text('`review`, `live`, `computers` or `limits`'),
      title: text('Its name'),
      value: text('Its number, such as `3` or `62%`'),
      unit: optional(text('What the number counts')),
      detail: text('The line under it'),
      tone: text(TONE),
      percent: optional(number('The number as a percent, 0 to 100, where it is one')),
      meters: list('Load of the busiest computer, on the card of the computers', {
        id: text('`cpu` or `memory`'),
        label: text('Its name and percent'),
        percent: number('0 to 100'),
      }),
    },
  },
  'overview.row': {
    about:
      'A row of the overview: what waits for you, what runs, what was delivered, the Bots, the next routines and what is done. A press on a row opens it.',
    fields: {
      place: text('`queue`, `live`, `delivery`, `bots`, `routines` or `done`'),
      kind: text(
        '`approval`, `question`, `delivery`, `message`, `workflow`, `bot`, `session`, `routine` or `pr`',
      ),
      title: text('What it is about'),
      code: flag('Whether the title is a command or a path'),
      status: optional(text('How it stands')),
      tone: text(TONE),
      project: optional(text('Name of the project')),
      host: optional(text('Name of the computer, when there are several')),
      who: optional(text('The agent or Bot it is from')),
      time: optional(text('When, or for how long')),
      detail: optional(text('More about it, such as what changed or a note')),
      badge: optional(
        text('A short mark, such as the step of a workflow or the number of a pull request'),
      ),
      selected: flag('Whether it is the one shown beside the list'),
      choice: flag('Whether several can be chosen together'),
      chosen: flag('Whether it is chosen'),
      busy: flag('Whether an answer is on its way'),
      buttons,
    },
    actions: { check: 'Chooses it together with others' },
    parts: {
      mark: 'Mark of the agent, the Bot’s picture or the ring of a workflow',
      activity: 'What it is doing now, as it changes; only for what runs',
    },
  },
  'market.card': {
    about:
      'Something to add, in the Marketplace: a plugin, a skill, an MCP server, a workflow, a theme or an avatar pack. A press on it opens its page, where it has one.',
    fields: {
      place: text(
        '`row` in the lists of Discover, `card` in a grid and among search hits, `featured` at the top of a page',
      ),
      kind: text('`plugin`, `skill`, `mcp`, `workflow`, `theme` or `avatarPack`'),
      kindName: optional(text('The same in the language of the interface, in a mixed list')),
      name: text('Its name'),
      publisher: optional(text('Who publishes it')),
      verified: flag('Whether Kettu verified the publisher'),
      description: optional(text('What it does')),
      fact: optional(text('One more fact, such as how often it was installed')),
      used: flag('Whether it is the theme in use'),
      also: optional(text('On how many of the computers it already is, in words')),
      why: optional(text('What is good about it, for a featured one')),
    },
    parts: {
      icon: 'Its picture',
      verified: 'The mark of a verified publisher',
      picture: 'How a theme looks, or the cover of a featured one',
      action: 'Install, Update, Use or that it is installed, with what each asks',
    },
  },
  'plugins.item': {
    about:
      'Something installed: a row of the Installed lists, and the top of its own page. Plugins, skills, MCP servers and workflows share it. A press on a row opens its page.',
    fields: {
      place: text('`list` or `page`'),
      kind: text('`plugin`, `skill`, `mcp`, `workflow`, `theme` or `avatarPack`'),
      kindName: text('The same in the language of the interface'),
      name: text('Its name'),
      publisher: optional(text('Who publishes it')),
      verified: flag('Whether Kettu verified the publisher'),
      description: optional(text('What it does')),
      version: optional(text('Its version')),
      installs: optional(text('How often it was installed, in words')),
      note: optional(text('What else to know, such as when it was last used')),
      host: optional(text('Name of the computer, when there are several')),
      tag: optional(text('A short mark, such as that it is loaded from a folder')),
      on: flag('Whether it is switched on'),
      status: optional(text('How it stands')),
      tone: text('`ok`, `off`, `update`, `warn` or `info`'),
    },
    actions: { publisher: 'Opens the page of its publisher, from its own page' },
    parts: {
      icon: 'Its picture',
      about: 'The middle of a row: what it does, or who can use it',
      status: 'How it stands, with its mark',
      step: 'What to do about it, when there is something',
      switch: 'Its switch, in a row',
      actions: 'Install, update, switch and menu, on its page',
      verified: 'The mark of a verified publisher',
    },
  },
} as const satisfies Record<string, ComponentSpec>
