export const SETTINGS_SAMPLES = {
  'settings.nav': {
    phone: false,
    searching: false,
    groups: [
      {
        id: '0',
        scope: false,
        sections: [
          { id: 'general', title: 'General', current: false, dim: false },
          { id: 'appearance', title: 'Appearance', current: true, dim: false },
          {
            id: 'notifications',
            title: 'Notifications',
            current: false,
            dim: false,
            badge: 2,
            mark: '2 to look at',
            tone: 'attention',
          },
        ],
      },
      {
        id: '1',
        scope: true,
        sections: [{ id: 'agents', title: 'Agents', current: false, dim: false, count: 4 }],
      },
    ],
  },
  'settings.header': { thing: false, described: true },
  'settings.group': { titled: true, described: false, first: false, card: true },
  'settings.row': { described: true, block: false },
  'settings.item': { opens: true },
  'dialog.frame': {
    kind: 'dialog',
    size: 'form',
    danger: false,
    own: false,
    empty: false,
    titled: true,
    described: true,
    closable: true,
    actions: true,
  },
  'menu.frame': { kind: 'menu' },
  'menu.item': { kind: 'action', danger: false, disabled: false, inset: false, choice: false },
  'popover.frame': { kind: 'popover' },
  'tooltip.frame': {},
}
