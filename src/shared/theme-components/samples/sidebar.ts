import type { ComponentData } from '../catalog'

const row = { status: '', statusLabel: '', waiting: 0, away: false }
const more = 'More actions'

type Id =
  | 'sidebar.session'
  | 'sidebar.task'
  | 'sidebar.bot'
  | 'sidebar.project'
  | 'sidebar.host'
  | 'sidebar.account'
  | 'sidebar.pages'

export const SIDEBAR_SAMPLES: { [K in Id]: ComponentData<K> } = {
  'sidebar.session': {
    ...row,
    id: 'session',
    title: 'Fix the login page',
    agent: 'claude-code',
    agentName: 'Claude Code',
    branch: 'fix/login',
    status: 'running',
    statusLabel: 'Working',
    current: true,
    selected: false,
    selecting: false,
    split: false,
    unread: false,
    pinned: false,
    draft: false,
    archiving: false,
    canArchive: true,
    depth: 0,
    children: 2,
    expanded: false,
    gutter: true,
    worktree: true,
    updatedAt: 1_766_000_000_000,
    showsTime: false,
    labels: { more, archive: 'Archive', toggle: 'Expand', draft: 'Draft' },
  },
  'sidebar.task': {
    ...row,
    id: 'task',
    title: 'Ship the new checkout',
    workflow: 'Spec to release',
    state: 'running',
    status: 'waiting',
    statusLabel: '1 request waiting for you',
    waiting: 1,
    current: false,
    selected: false,
    selecting: false,
    unread: false,
    draft: false,
    canArchive: false,
    steps: 3,
    expanded: false,
    gutter: true,
    step: { at: 2, total: 5 },
    labels: { more, archive: 'Archive', toggle: 'Expand', draft: 'Draft' },
  },
  'sidebar.bot': {
    ...row,
    id: 'bot',
    name: 'Reviewer',
    agent: 'codex',
    model: 'GPT-5',
    status: 'unread',
    statusLabel: 'Unread',
    current: false,
    paused: false,
    private: false,
    unread: true,
    chats: 3,
    expanded: false,
    running: 0,
    showsTime: true,
    labels: {
      more,
      new: 'New conversation with Reviewer',
      toggle: 'Show conversations',
      needs: 'See what needs you',
      chats: '3 conversations',
    },
  },
  'sidebar.project': {
    ...row,
    name: 'garden',
    path: '/projects/garden',
    open: true,
    sessions: 6,
    draft: false,
    canStart: true,
    labels: { more, new: 'New session in garden', draft: 'Draft' },
  },
  'sidebar.host': {
    name: 'Studio',
    platform: 'darwin',
    local: false,
    connection: 'online',
    open: true,
    canStart: true,
    labels: { more, new: 'New on Studio', network: 'Open network map' },
  },
  'sidebar.account': { name: 'Robin Lake', state: 'signed-in', hidden: false, open: false },
  'sidebar.pages': {
    id: 'overview',
    label: 'Overview',
    current: true,
    detail: '2 waiting for you',
    draft: false,
  },
}
