// Settings catalog entries for Settings › Roles (custom, Marketplace, and plugin roles).

export const ROLE_SETTINGS_CATALOG = {
  'agents.user-roles': {
    section: 'roles',
    row: 'roles-custom',
    group: 'roles.groups.custom',
    name: 'roles.groups.custom',
    description: 'pages.roles',
    keywords: 'roles.keywords',
    part: 'host',
    kind: 'list',
  },
  'roles.marketplace': {
    section: 'roles',
    row: 'roles-marketplace',
    group: 'roles.groups.marketplace',
    name: 'roles.groups.marketplace',
    description: 'roles.marketplace.description',
    keywords: 'roles.keywords',
    part: 'host',
    kind: 'list',
  },
  'roles.plugins': {
    section: 'roles',
    row: 'roles-plugins',
    group: 'roles.groups.plugins',
    name: 'roles.groups.plugins',
    description: 'roles.plugins.description',
    keywords: 'roles.keywords',
    part: 'host',
    kind: 'list',
  },
} as const
