import type { ComponentData } from '../catalog'

export const WINDOW_SAMPLES: {
  'window.activity': ComponentData<'window.activity'>
  'window.actions': ComponentData<'window.actions'>
  'panel.launcher': ComponentData<'panel.launcher'>
  'panel.tab': ComponentData<'panel.tab'>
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
}
