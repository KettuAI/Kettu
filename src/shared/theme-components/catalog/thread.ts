// The parts of the conversation a theme can redraw.

import { flag, group, number, optional, text, type ComponentSpec } from '../schema'

export const THREAD_COMPONENTS = {
  'thread.user': {
    about: 'A message sent to the agent, with what came with it and what can be done with it.',
    fields: {
      words: flag('Whether it has words, not attachments alone'),
      card: flag(
        'Whether the words come in a card that names their sender, such as another session',
      ),
      device: optional(text('Paired device it was sent from')),
      steered: optional(text('That it went into a turn already running')),
      at: optional(number('When it was sent, in milliseconds')),
      ended: optional(text('How the turn ended, when it got no reply')),
      canEdit: flag('Whether the conversation can go back to it to edit it'),
      copied: flag('Whether it was just copied'),
    },
    actions: {
      copy: 'Copies it',
      edit: 'Goes back to it to edit it, asking first when something would be lost',
    },
    parts: {
      message: 'Its words',
      attachments: 'Files and pictures sent with it',
      notes: 'What stands under it, such as the command or the routine it came from',
      channel: 'Chat channel it came from',
      actions: 'The time, Edit and Copy as Kettu draws them',
    },
  },
  'thread.reply': {
    about: 'A message of the agent.',
    fields: {
      agent: text('Agent, such as `claude-code`'),
      agentName: text('Name of the agent'),
      model: optional(text('Id of the model the session uses now')),
      writing: flag('Whether it is still being written'),
      at: optional(number('When it came, in milliseconds')),
    },
    parts: { message: 'What it says, with its code and pictures', agent: 'Mark of the agent' },
  },
  'thread.footer': {
    about: 'The row under a reply: when it came, how long it took, what it cost, Copy and Fork.',
    fields: {
      shown: flag('Whether the pointer is on the reply or something here is open'),
      at: optional(number('When the reply came, in milliseconds')),
      took: optional(text('How long the turn took')),
      ended: optional(text('How the turn ended, when it did not end on its own')),
      cost: optional(text('What the turn cost, or its tokens where no price is known')),
      error: optional(text('What went wrong with the fork')),
      copied: flag('Whether the reply was just copied'),
      canFork: flag('Whether the session can be forked from here'),
      forking: flag('Whether it is being forked'),
    },
    actions: {
      copy: 'Copies the reply',
      fork: 'Forks the session from here',
      cost: 'Opens the tokens and the cost by model',
    },
    parts: { plugins: 'The buttons plugins add to a reply; left out, they do not show' },
  },
  'thread.working': {
    about: 'The last line of the conversation while the agent works: for how long, and on what.',
    fields: {
      phase: text(
        'What the turn is at, such as `thinking`, `writing`, `tool`, `approval`, `question` or `waiting_model`',
      ),
      label: text('The same in the language of the interface'),
      waiting: flag('Whether it waits for you'),
      since: optional(number('Seconds the turn has run')),
      tokens: optional(number('Tokens the turn added')),
      thinkingTokens: optional(
        number('An estimate of the tokens in the thought it is in, to be shown as an estimate'),
      ),
      silent: optional(
        group('A model that has not answered for a while', {
          seconds: number('Seconds waited'),
          error: optional(text('The last error, in words')),
        }),
      ),
    },
    parts: { dots: 'The moving dots, unless it waits for you' },
  },
  'thread.latest': {
    about:
      'The button that jumps to the end of the conversation, there while the end is out of view. Kettu places it over the composer.',
    fields: {
      mark: text('`idle`, `running`, `waiting`, `ended` or `failed`'),
      state: optional(text('What the agent does or how the turn ended')),
      label: text('What a press does, for screen readers'),
    },
    parts: { dots: 'The moving dots, while the agent works' },
  },
  'thread.tool': {
    about:
      'A step of the work: a tool call, or something written to memory. Kettu gathers the steps between two replies under a line of its own.',
    fields: {
      kind: text(
        'What it does: `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`, `memory` or `other`',
      ),
      name: text('What it did or does, such as `Read`, or the name of the tool'),
      target: optional(text('What it works on, such as a file or a command')),
      note: optional(text('What is said beside it, such as who allowed it')),
      status: text('`running`, `success`, `error` or `cancelled`'),
      said: optional(text('That it failed or was cancelled')),
      seconds: optional(number('Seconds it has run or took')),
      rail: flag('Whether it stands with other steps under their line, not on its own'),
      more: flag('Whether a press on it opens something'),
      open: flag('Whether its details are open'),
    },
    actions: { more: 'Opens or closes its details, or goes to what it wrote' },
    parts: {
      icon: 'Icon of what it does',
      summary: 'What it works on, with the lines added and removed and the note',
      body: 'Its details, while they are open',
      pictures: 'Pictures it made or read, or Undo for what it wrote to memory',
    },
  },
  'thread.thought': {
    about: 'A thought of the agent among its steps.',
    fields: {
      label: text('What Kettu calls it'),
      title: optional(text('Its first words')),
      thinking: flag('Whether it is still thinking'),
      seconds: optional(number('Seconds it has thought or took')),
      rail: flag('Whether it stands with other steps under their line, not on its own'),
      more: flag('Whether it has words to open'),
      open: flag('Whether they are open'),
    },
    actions: { more: 'Opens or closes the thought' },
    parts: {
      icon: 'Icon of a thought',
      body: 'The thought, while it is open',
      translate: 'Translate, while it is open and can be translated',
    },
  },
  'thread.subagent': {
    about: 'A sub-agent at work for this session, which opens as a session of its own.',
    fields: {
      state: text('`waiting`, `failed`, `running`, `stopped`, `done` or `pending`'),
      said: optional(text('The same in the language of the interface')),
      name: text('Its title'),
      about: optional(text('What it was asked to do')),
      model: optional(text('Its model')),
      effort: optional(text('How hard its model thinks, such as `High`')),
      tools: optional(number('Number of tool calls')),
      seconds: optional(number('Seconds it has worked')),
      meta: text(
        'The model with its effort, then the tools and the time, or that it waits for you, in one line',
      ),
    },
    actions: { open: 'Opens it' },
    parts: { agent: 'Its mark, with the color of its agent' },
  },
  'thread.changes': {
    about: 'The files a turn changed, under its reply.',
    fields: {
      files: number('Number of files'),
      label: text('The same in words'),
      repositories: optional(text('In how many repositories, when there are several, in words')),
      added: optional(number('Lines added, once counted')),
      removed: optional(number('Lines removed, once counted')),
      open: flag('Whether the list is open'),
      undone: flag('Whether the changes were undone'),
      undo: optional(
        text('Name of Undo, or that it was done; missing where nothing can be undone'),
      ),
      review: optional(text('Name of the button that shows the changes or opens the files')),
      commit: optional(text('Name of Commit')),
    },
    actions: {
      more: 'Opens or closes the list',
      undo: 'Undoes the changes, asking first',
      review: 'Shows the changes, or opens the files',
      commit: 'Opens the changes to commit them',
    },
    parts: { list: 'The files with their lines and menus, while the list is open' },
  },
  'thread.compaction': {
    about: 'The line where the agent shortened what it remembers of the conversation.',
    fields: {
      state: text('`in_progress`, `completed`, `failed` or `cancelled`'),
      label: text('The same in the language of the interface'),
      more: flag('Whether it has a summary to open'),
      open: flag('Whether the summary is open'),
      heading: text('What Kettu calls the summary'),
    },
    actions: { more: 'Opens or closes the summary' },
    parts: { summary: 'The summary, while it is open' },
  },
  'thread.code': {
    about: 'The row over a block of code. Blocks of up to three lines have none.',
    fields: {
      language: optional(text('Language, such as `ts`')),
      file: optional(
        group('File the code is of', {
          folder: text('Its folder, with the last slash'),
          name: text('Its name'),
        }),
      ),
      lines: number('Number of lines'),
      wrap: flag('Whether long lines wrap'),
      copied: flag('Whether the code was just copied'),
    },
    actions: { wrap: 'Wraps long lines, or stops wrapping them', copy: 'Copies the code' },
    parts: { icon: 'Icon of the file', title: 'What stands for the file, such as a command' },
  },
  'thread.empty': {
    about: 'The heading of the New session page.',
    fields: {
      line: text('The line to show'),
      period: text('`morning`, `afternoon`, `evening` or `late`'),
      moment: text('The period, or `first`, `back`, `monday`, `friday` or `weekend`'),
      name: optional(text('Name on the account, once signed in')),
    },
  },
} as const satisfies Record<string, ComponentSpec>
