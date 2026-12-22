// The parts of the sidebar a theme can redraw. Each is one row: Kettu keeps what a press, a key, a
// drag and the right button do on it, its hover card and its menu, and the template draws it.

import { flag, group, number, optional, text, type ComponentSpec } from '../schema'

const ROW = 'A press opens it; its hover card, its menu and dragging stay as they are.'

const status = {
  status: text(
    'What it asks for or does: `waiting`, `failed`, `running`, `interrupted`, `background`, `starting`, `expiring` (its prompt cache), `unread`, or empty',
  ),
  statusLabel: text('The same in words; empty for `expiring`, which the part `status` names'),
  waiting: number('Requests that wait for an answer'),
} as const

const row = {
  ...status,
  current: flag('Whether the page shows it'),
  away: flag('Whether its computer is offline'),
  host: optional(text('Its computer, where rows of several computers stand together')),
} as const

const picking = {
  selected: flag('Whether it is picked together with others'),
  selecting: flag('Whether rows are being picked, when none has a menu or an archive button'),
} as const

const gutter = flag(
  'Whether there is room before its mark, inside `var(--indent)`, for what folds it',
)

/** What its buttons are called, for `title` and `aria-label`. */
const labels = <const F extends Readonly<Record<string, string>>>(names: F) =>
  group(
    "What its buttons are called, in the interface's language",
    Object.fromEntries(Object.entries(names).map(([name, about]) => [name, text(about)])) as {
      readonly [K in keyof F]: { readonly type: 'text'; readonly about: string }
    },
  )

export const SIDEBAR_COMPONENTS = {
  'sidebar.session': {
    about: `A session in the sidebar: in a project, among the pinned ones, in Activity, and those under another session. ${ROW} \`var(--indent)\` is how far in it starts. While it is renamed, Kettu draws it.`,
    fields: {
      id: text('Its id'),
      title: text('Its title'),
      agent: text('Its agent, such as `claude-code`'),
      agentName: text('Name of the agent'),
      model: optional(text('Id of the model of its last turn')),
      branch: optional(text('Branch of its last turn')),
      ...row,
      ...picking,
      split: flag('Whether another pane shows it'),
      unread: flag('Whether something in it was not read yet'),
      pinned: flag('Whether it is pinned'),
      draft: flag('Whether a message was begun and not sent'),
      archiving: flag('Whether it is being archived'),
      canArchive: flag('Whether `archive` does something now'),
      depth: number('0 for a session of its own, 1 for one under it, and so on'),
      children: number('Sessions under it'),
      expanded: flag('Whether they show'),
      gutter,
      worktree: flag('Whether it works in a worktree'),
      context: optional(text('Its project or where it comes from, in lists across projects')),
      folder: optional(text('Folder it works in, when that is not the project')),
      updatedAt: number('When it last changed, for `ago`'),
      showsTime: flag('Whether the user wants the time shown and nothing else takes its place'),
      labels: labels({
        more: 'Of `more`',
        archive: 'Of `archive`',
        toggle: 'Of `toggle`',
        draft: 'Of a draft',
      }),
    },
    actions: {
      more: 'Opens its menu',
      archive: 'Archives it',
      toggle: 'Shows or hides the sessions under it',
      draft: 'Goes on with the session begun under it',
    },
    parts: {
      agent: 'Mark of the agent, or the avatar of the Bot',
      title: 'Its title, with the step it does marked in it',
      status: "Kettu's own mark for its state",
      time: 'How long ago it last changed, kept up to date: `5m`',
      worktree: 'Mark of its worktree, with a card',
      pulls: 'Its pull requests, with a card',
      subagents: 'Its sub-agents, with a card',
    },
  },
  'sidebar.task': {
    about: `A workflow's task in the sidebar. ${ROW} \`var(--indent)\` is how far in it starts. The rows of its steps are drawn by Kettu.`,
    fields: {
      id: text('Its id'),
      title: text('Its title'),
      workflow: text('Name of its workflow'),
      state: text('`running`, `done`, `dropped` or `cancelled`'),
      ...row,
      ...picking,
      unread: flag('Whether something in it was not read yet'),
      draft: flag('Whether a message was begun in it and not sent'),
      canArchive: flag('Whether `archive` does something now'),
      steps: number('Rows under it: the steps that started and where it came from'),
      expanded: flag('Whether they show'),
      gutter,
      step: optional(
        group('Where it is, while it runs and its steps are folded', {
          at: number('Step it is on'),
          total: number('Steps in all'),
        }),
      ),
      branch: optional(text('Its branch')),
      context: optional(text('Its project, in lists across projects')),
      labels: labels({
        more: 'Of `more`',
        archive: 'Of `archive`',
        toggle: 'Of `toggle`',
        draft: 'Of a draft',
      }),
    },
    actions: {
      more: 'Opens its menu',
      archive: 'Archives it',
      toggle: 'Shows or hides its steps',
    },
    parts: {
      ring: 'Its steps as a ring, one segment each',
      status: "Kettu's own mark for its state",
      pulls: 'Its pull requests, with a card',
    },
  },
  'sidebar.bot': {
    about: `A Bot in the sidebar. ${ROW} The rows of its conversations are drawn by Kettu.`,
    fields: {
      id: text('Its id'),
      name: text('Its name'),
      agent: text('Its agent, such as `claude-code`'),
      model: text('Its model, short'),
      ...row,
      paused: flag('Whether it is paused'),
      private: flag('Whether only its owner sees what it does'),
      unread: flag('Whether something in it was not read yet'),
      chats: number('Its conversations'),
      expanded: flag('Whether they show'),
      running: number('Sessions it runs now'),
      showsTime: flag('Whether the time shows, which a running Bot leaves out'),
      labels: labels({
        more: 'Of `more`',
        new: 'Of `new`',
        toggle: 'Of `toggle`',
        needs: 'Of `needs`',
        chats: 'How many conversations, in words',
      }),
    },
    actions: {
      more: 'Opens its menu',
      new: 'Starts a conversation with it',
      toggle: 'Shows or hides its conversations',
      needs: 'Opens what waits for the user',
    },
    parts: {
      avatar: 'Its avatar, with its state',
      agent: 'Mark of its agent',
      line: 'What it does now, its latest message or what it is for',
      status: "Kettu's own mark for its state",
      time: 'How long ago it last did something, kept up to date',
    },
  },
  'sidebar.project': {
    about:
      "A project's folder in the sidebar, over its sessions. A press folds or unfolds it; its menu and dragging stay as they are.",
    fields: {
      name: text('Its name; the group of sessions without a project has one too'),
      path: optional(text('Its folder; missing for the sessions without a project')),
      hint: optional(text('What tells it from another project of the same name')),
      missing: optional(text('That its folder is gone, in words')),
      ...status,
      away: row.away,
      host: row.host,
      open: flag('Whether its sessions show'),
      sessions: number('Sessions and tasks in it'),
      draft: flag('Whether a session was begun in it and not sent'),
      canStart: flag('Whether `new` does something now'),
      labels: labels({ more: 'Of `more`', new: 'Of `new`', draft: 'Of a draft' }),
    },
    actions: {
      more: 'Opens its menu',
      new: 'Starts a session in it, or goes on with the one begun',
    },
    parts: {
      icon: "Its icon, or Kettu's folder",
      status: "Kettu's own mark for what goes on in it while it is folded",
    },
  },
  'sidebar.host': {
    about:
      "A computer's heading, where the sidebar shows several. A press folds or unfolds it; its menu and dragging stay as they are.",
    fields: {
      name: text('Its name'),
      platform: text('`darwin`, `win32` or `linux`'),
      local: flag('Whether it is this computer'),
      connection: text('`local`, `online`, `connecting`, `offline` or `stopped`'),
      open: flag('Whether what is on it shows'),
      canStart: flag('Whether `new` does something now'),
      labels: labels({ more: 'Of `more`', new: 'Of `new`', network: 'Of `network`' }),
    },
    actions: {
      more: 'Opens its menu',
      new: 'Opens what can be started on it',
      network: 'Shows how it is reached',
    },
    parts: {
      icon: 'Mark of its system',
      state: 'How it is reached, or since when it is not',
      status: 'What goes on on it while it is folded',
      bots: 'Its Bots while it is folded',
    },
  },
  'sidebar.account': {
    about:
      "The account at the sidebar's foot. A press opens its menu. The buttons beside it, such as Settings, are drawn by Kettu.",
    fields: {
      name: text('Name of the account, or what stands in its place, such as that nobody signed in'),
      state: text(
        '`signed-in`, `signing-in`, `signed-out`, `self-hosted` without an account, or `host` where the web client shows a computer',
      ),
      hidden: flag('Whether the user hides who they are, when `name` is masked'),
      open: flag('Whether its menu is open'),
    },
    parts: { picture: 'Picture of the account, its initials or a mark' },
  },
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
