// The parts of the composer a theme can redraw.

import { flag, group, list, number, numbers, optional, text, type ComponentSpec } from '../schema'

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
} as const satisfies Record<string, ComponentSpec>
