export const SETTINGS_SAMPLES = {
  'settings.frame': { phone: false, view: 'page' },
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
  'menu.account': {
    name: 'Robin Lake',
    line: 'robin@example.com',
    state: 'signed-in',
    plan: 'Free',
    paid: false,
    groups: [
      {
        id: '0',
        entries: [
          { id: 'devices', label: 'Devices', used: '3', limit: '5', unread: false },
          {
            id: 'storage',
            label: 'Cloud storage',
            used: '930 MB',
            limit: '1 GB',
            level: 'high',
            unread: false,
          },
        ],
      },
      {
        id: '1',
        entries: [
          { id: 'shortcuts', label: 'Keyboard shortcuts', shortcut: '⌘/', unread: false },
          { id: 'whats-new', label: "What's new", detail: '0.1.98', unread: false },
        ],
      },
      { id: '2', entries: [{ id: 'sign-out', label: 'Sign out', unread: false }] },
    ],
  },
  'popover.frame': { kind: 'popover' },
  'tooltip.frame': {},
}
