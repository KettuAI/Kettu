// The parts of the pages a theme can redraw.

import {
  flag,
  group,
  list,
  number,
  numbers,
  optional,
  text,
  texts,
  type ComponentSpec,
} from '../schema'

const LEVEL = '`ok`, `mid`, `high` or `full`'
const TONE = '`ok`, `running`, `waiting`, `danger`, `new` or `muted`'

/** What a card or a row offers beside opening it; Kettu says what there is and in which words. */
const buttons = list('What it offers, in order; the `id` is the action of its button', {
  id: text('Its action'),
  label: text('Its words'),
  main: flag('Whether it is the one to press first'),
  danger: flag('Whether it stops, cancels or removes something'),
  off: flag('Whether it cannot be pressed now'),
})

const planWindow = {
  id: text('Window, such as `five_hour`; as an action it opens the usage in that window'),
  label: text('Its name in full, in the language of the interface'),
  short: text('Its name in short, such as `5h`'),
  used: number('Percent used, 0 to 100'),
  left: number('Percent left, 0 to 100'),
  shown: number('Percent in the view the user chose, used or left'),
  level: text(LEVEL),
  reached: flag('Whether nothing is left'),
  resetsIn: optional(number('Seconds until it resets')),
  resetsAt: optional(number('When it resets, in milliseconds')),
  status: optional(text('How it stands in words, such as when it resets')),
  amount: optional(text('The amount behind the percent, such as `120 / 500 credits`')),
  passed: optional(number('Percent of the window that is over')),
  forecast: optional(text('How it goes on at this pace, such as when it runs out')),
} as const

export const PAGES_COMPONENTS = {
  'usage.limits': {
    about:
      'The plan limits of one account. The usage page, the account card and its details, and the usage popover under the composer all draw them with this.',
    fields: {
      place: text('`usage`, `account`, `details` or `composer`'),
      name: text('Name of the account or its agent'),
      agent: optional(text('Agent, such as `claude-code`')),
      plan: optional(text('Plan, such as `Max`')),
      host: optional(text('Computers it is on, when there are several')),
      title: text('The heading “Plan limits” in the language of the interface'),
      view: text('`left` or `used`: what the user wants the percents to say'),
      state: text('`ready`, `reading`, `notYet` or `failed`'),
      status: optional(text('What to say while there is nothing to show, or that reading failed')),
      error: optional(text('Why reading failed')),
      age: optional(text('How old the reading is, once it is old')),
      tags: texts('What else to know of the account, such as that it is in use'),
      windows: list('Its limits, the longest first', planWindow),
      groups: list('The same limits by the models they hold for', {
        id: text('Its name for Kettu'),
        name: optional(text('What they hold for; missing when it is every model')),
        current: flag('Whether the session’s model is one of them'),
        windows: list('Its limits', planWindow),
      }),
      tightest: optional(group('The limit with the least left', planWindow)),
      balances: list('Credits and money left', {
        label: text('What it is'),
        value: text('How much, with its unit'),
        note: optional(text('Until when, or what it is used for')),
        empty: flag('Whether nothing is left'),
      }),
      resets: optional(
        group('Resets saved up, for accounts that have some', {
          count: number('How many'),
          label: text('How many, in words'),
          until: texts('Until when each can be used'),
        }),
      ),
      buttons,
    },
    actions: {
      open: 'Opens the usage page, at this account where it can',
      retry: 'Reads the limits again',
      reset: 'Asks whether to use a saved reset now',
      view: 'Switches between percent used and percent left',
    },
    parts: {
      mark: 'Mark of the agent or the provider',
      view: 'Switch between percent used and percent left',
      help: 'What to do about a failed reading, with its links',
    },
  },
  'usage.totals': {
    about:
      'The four figures of the usage page: tokens, requests, cost and what came from the prompt cache.',
    fields: {
      metric: text('What the page counts by: `tokens`, `requests` or `cost`'),
      figures: list('The figures', {
        id: text('`tokens`, `requests`, `cost` or `cache`; as an action it counts the page by it'),
        label: text('Its name'),
        value: optional(text('Its amount; missing when there is none')),
        change: optional(text('Change from the period before, such as `+12%`')),
        against: optional(text('The same as a sentence')),
        detail: text('A line about it, such as the average of a day'),
        selected: flag('Whether the page counts by it'),
        choice: flag('Whether the page can count by it'),
        series: numbers('Its amount in each period, oldest first'),
        bars: numbers('The same against the highest of them, 0 to 1'),
      }),
      kinds: list('What the tokens are made of', {
        id: text('`cacheRead`, `cacheWrite`, `input` or `output`'),
        label: text('Its name'),
        value: text('How many, in words'),
        percent: number('Percent of all, 0 to 100'),
        color: text('Its color in Kettu’s charts'),
      }),
    },
    actions: {
      tokens: 'Counts the page by tokens',
      requests: 'Counts the page by requests',
      cost: 'Counts the page by cost',
    },
  },
  'usage.chart': {
    about:
      'The chart over time on the usage page. The numbers come as they are, so a template can draw bars, lines or anything else.',
    fields: {
      title: text('What it shows, such as “Tokens a day”'),
      unit: text('`hour`, `day`, `week` or `month`: how long a period is'),
      metric: text('`tokens`, `requests`, `turns` or `cost`'),
      empty: flag('Whether nothing was used'),
      note: optional(text('What to say then')),
      top: number('The highest total, to measure the others by'),
      topText: text('The same in words'),
      average: optional(number('Average of the periods with any')),
      averageText: optional(text('The same in words')),
      totals: numbers('Total of each period up to now, for a line'),
      bars: list('The periods, oldest first', {
        label: text('Its date in full'),
        short: text('Its date in short'),
        axis: optional(text('What the axis says under it, where there is room')),
        total: number('Its total'),
        value: text('Its total in words'),
        share: number('Its total against the highest, 0 to 1'),
        later: flag('Whether it is still to come'),
        now: flag('Whether it is under way'),
        peak: flag('Whether it is the highest'),
        weekend: flag('Whether it is a day of the weekend'),
        agents: list('What each agent shown adds to it', {
          id: text('Agent'),
          name: text('Its name'),
          value: text('Its part in words'),
          share: number('Its part against the highest total, 0 to 1'),
          color: text('Its color'),
        }),
      }),
      agents: list('The agents, for a legend', {
        id: text('Agent; as an action it shows or hides it'),
        name: text('Its name'),
        value: text('Its total in words'),
        color: text('Its color'),
        hidden: flag('Whether the user hid it'),
      }),
    },
  },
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
