import type { ComponentData } from '../catalog'

export const WINDOW_SAMPLES: {
  'window.activity': ComponentData<'window.activity'>
  'window.actions': ComponentData<'window.actions'>
  'window.chip': ComponentData<'window.chip'>
  'board.card': ComponentData<'board.card'>
  'panel.launcher': ComponentData<'panel.launcher'>
  'panel.tab': ComponentData<'panel.tab'>
  'search.result': ComponentData<'search.result'>
  'window.toast': ComponentData<'window.toast'>
} = {
  'window.activity': {
    id: 'overview',
    label: 'Overview',
    detail: '2 waiting for you',
    current: true,
    open: false,
    count: '2',
  },
  'window.actions': {
    id: 'activity',
    place: 'right',
    label: 'Activity',
    pressed: false,
    disabled: false,
    mark: 'needs',
  },
  'window.chip': {
    id: 'plan',
    label: 'Step 2 of 5: Write the tests',
    text: 'Write the tests',
    count: '1/5',
    tone: 'running',
    pressed: false,
    room: 'wide',
  },
  'board.card': {
    id: 'agents',
    title: 'Agents',
    open: true,
    first: true,
    place: 'thread',
    tone: 'live',
  },
  'panel.launcher': {
    id: 'terminal',
    group: 'kind',
    label: 'Terminal',
    key: 'T',
  },
  'panel.tab': {
    kind: 'terminal',
    name: 'pnpm dev',
    selected: true,
    preview: false,
    dim: false,
    dragging: false,
    failed: false,
    tone: 'live',
    mark: 'Running',
    canClose: true,
    closeLabel: 'Close pnpm dev',
  },
  'search.result': {
    kind: 'session',
    title: 'Fix the login page',
    about: 'garden',
    when: '2 h ago',
    keys: [],
    selected: true,
    disabled: false,
  },
  'window.toast': {
    tone: 'success',
    title: 'Archived 3 sessions',
    description: 'They stay in the archive until you delete them.',
    buttons: [{ id: 'button-1', label: 'Undo' }],
    behind: false,
    seconds: 6,
    closeLabel: 'Dismiss',
  },
}
