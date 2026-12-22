import type { ComponentData } from '../catalog'
import type { UI_COMPONENTS } from '../catalog/ui'

export const UI_SAMPLES: { [Id in keyof typeof UI_COMPONENTS]: ComponentData<Id> } = {
  'ui.button': {
    variant: 'primary',
    size: 'sm',
    label: 'Save',
    iconOnly: false,
    danger: false,
    disabled: false,
    busy: false,
  },
  'ui.switch': { checked: true, disabled: false, size: 'md' },
  'ui.checkbox': { state: 'on', disabled: false, invalid: false },
  'ui.segmented': {
    look: 'tray',
    size: 'md',
    full: false,
    pages: false,
    disabled: false,
    options: [
      { id: 'light', label: 'Light', content: 'Light', chosen: true, disabled: false },
      { id: 'dark', label: 'Dark', content: 'Dark', chosen: false, disabled: false },
      { id: 'auto', label: 'Auto', content: 'Auto', chosen: false, disabled: false },
    ],
  },
  'ui.input': { lines: false, disabled: false, invalid: false, readOnly: false },
  'ui.badge': { tone: 'recommended', label: 'Recommended' },
  'ui.avatar': { size: 32, kind: 'bot', name: 'Fox', state: 'running' },
  'ui.empty': {
    title: 'No sessions yet',
    text: 'Start one and it shows here.',
    icon: true,
    actions: true,
    card: false,
  },
  'ui.ring': { value: 0.42, size: 14, width: 2, gap: 0, look: 'ring' },
  'ui.steps': {
    size: 14,
    count: 5,
    done: 2,
    steps: [
      { state: 'done' },
      { state: 'done' },
      { state: 'running' },
      { state: 'waiting' },
      { state: 'waiting' },
    ],
  },
  'ui.bar': { value: 0.62, level: 'ok', label: '5-hour limit' },
  'ui.spinner': { label: 'Loading', look: 'work' },
}
