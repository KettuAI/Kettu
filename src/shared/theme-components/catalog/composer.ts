// The parts of the composer a theme can redraw.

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

const limit = {
  id: text('Window, such as `five_hour`'),
  label: text('Name of the window in the language of the interface'),
  used: number('Percent used, 0 to 100'),
  left: number('Percent left, 0 to 100'),
  level: text(LEVEL),
  reached: flag('Whether nothing is left'),
  resetsIn: optional(number('Seconds until it resets')),
  resetsAt: optional(number('When it resets, in milliseconds')),
} as const

export const COMPOSER_COMPONENTS = {
  'composer.foot': {
    about: 'The row under the composer: place, branch, speed, cache, limits and context.',
    fields: {
      project: optional(text('Name of the project; missing in a session without one')),
      host: optional(text('Name of the computer when it is another one')),
      branch: optional(
        group('Branch the session works on, and what changed on it', {
          name: text('Its name'),
          changed: number('Files changed and not committed'),
          added: number('Lines added in them'),
          removed: number('Lines removed in them'),
          ahead: number('Commits not pushed'),
          behind: number('Commits not pulled'),
        }),
      ),
      error: optional(text('What went wrong with the last message')),
      running: flag('Whether the agent is working'),
      speed: optional(
        group('Output speed, once a reply was measured', {
          rate: number('Tokens per second of the latest reply'),
          recent: numbers('Tokens per second of the latest replies, oldest first'),
        }),
      ),
      cache: optional(
        group('Prompt cache, for agents that tell when it ends', {
          state: text('`warm`, `ending` or `expired`'),
          left: number('Seconds left'),
          ttl: number('Seconds it lasts in all'),
          tokens: number('Tokens in the cache'),
        }),
      ),
      limits: list('Plan limits of the account in use', limit),
      tightest: optional(group('The limit with the least left', limit)),
      context: optional(
        group('Context window', {
          used: number('Tokens used'),
          size: number('Tokens it holds'),
          percent: number('Percent used, 0 to 100'),
          level: text(LEVEL),
        }),
      ),
      hit: optional(number('Percent of the latest request read from the cache')),
      accounts: list('Every account with plan limits, the one in use first', {
        name: text('Name of the account or its agent'),
        agent: text('Agent, such as `claude-code`'),
        plan: optional(text('Plan, such as `Max`')),
        current: flag('Whether this session uses it'),
        used: number('Percent used of its tightest limit'),
        left: number('Percent left of its tightest limit'),
        level: text(LEVEL),
        resetsIn: optional(number('Seconds until that limit resets')),
      }),
    },
    actions: {
      usage: 'Opens the context window and the plan limits',
      cache: 'Opens the prompt cache',
      speed: 'Opens the output speed',
      limits: 'Opens the usage page at the plan limits',
    },
    parts: {
      place: 'Computer and project, with their menus',
      branch: 'Branch or worktree, with its menu',
      agent: 'Mark of the agent',
    },
    layout: { at: ['composer', 'window.bottom'], hideable: true },
  },
  'composer.tools': {
    about:
      'The row of controls under the message: what to add, the permission mode, model and Send.',
    fields: {
      mode: optional(
        group('Permission mode, for agents that have some', {
          id: text('Its id, as the agent names it'),
          name: text('Its name in the language of the interface'),
          full: flag('Whether the agent acts without asking'),
          open: flag('Whether its menu is open'),
        }),
      ),
      adding: flag('Whether the menu of things to add is open'),
      canAdd: flag('Whether something can be added now'),
      running: flag('Whether the agent is working'),
    },
    actions: {
      add: 'Opens the menu of files, artifacts and other things to add',
      mode: 'Opens the permission modes',
    },
    parts: {
      mode: 'Icon of the permission mode',
      options: 'Menus for further options of the agent',
      more: 'Stash, and the options that stand by the model',
      model: 'The model button, which `composer.model` draws',
      send: 'Send, Stop or Continue, which `composer.send` draws',
    },
  },
  'composer.model': {
    about: 'The button that names the agent, model and effort, and opens the menu to change them.',
    fields: {
      agent: optional(text('Agent, such as `claude-code`; missing until one is chosen')),
      agentName: optional(text('Name of the agent')),
      model: text('Name of the model, or a call to choose an agent'),
      provider: optional(text('Name of the model provider, when it is not the agent’s own')),
      role: optional(text('Role the agent has taken')),
      effort: optional(text('Reasoning effort, when it is not the usual one')),
      fast: flag('Whether the faster mode is on'),
      badges: list('Other choices that are not the usual ones, such as a larger context', {
        id: text('Its id'),
        label: text('Its name'),
        strong: flag('Whether it stands out, such as the fastest speed'),
      }),
      extras: texts('Names of the switches that are on'),
      warning: flag('Whether the model is out of credit'),
      label: text('What the button is called for screen readers'),
    },
    parts: { agent: 'Mark of the agent, with the color of its account' },
  },
  'composer.effort': {
    about:
      'The control for the reasoning effort in the model menu. It can be dragged across, and the arrow keys move it.',
    fields: {
      label: text('What it is called'),
      level: text('Name of the chosen level'),
      index: number('Place of the chosen level, from 0'),
      count: number('Number of levels'),
      levels: list('The levels, weakest first. `k-action="{level.id}"` on an element chooses one', {
        id: text('Its id'),
        name: text('Its name'),
        chosen: flag('Whether it is the chosen one'),
        passed: flag('Whether it is the chosen one or a weaker one'),
      }),
      disabled: flag('Whether it can not be changed now'),
    },
    actions: { up: 'Chooses the next stronger level', down: 'Chooses the next weaker level' },
  },
  'composer.send': {
    about: 'The button that sends the message, stops the agent or lets a stopped one go on.',
    fields: {
      state: text('`send`, `sending`, `queue`, `stop`, `stopping`, `continue` or `continuing`'),
      enabled: flag('Whether it can be pressed'),
      label: text('What a press does, for screen readers'),
    },
  },
} as const satisfies Record<string, ComponentSpec>
