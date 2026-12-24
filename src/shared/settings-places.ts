// Where things are in Settings: its sections, and the parts gathered into them. Kept apart from the
// settings catalog, whose rows are long and which the window does not need as it opens.

/** The sections Settings lists, in its order: this client's, then a host's, then Updates & About. */
export const SETTINGS_SECTIONS = [
  'general',
  'appearance',
  'layout',
  'conversation',
  'notifications',
  'shortcuts',
  'browser',
  'account',
  'hosts',
  'agents',
  'roles',
  'harnesses',
  'providers',
  'memory',
  'workflows',
  'devtools',
  'artifacts',
  'remote',
  'ssh-servers',
  'permissions',
  'storage',
  'advanced',
  'updates',
  'about',
] as const
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]

/**
 * Sections Settings had before they were gathered into others, and the section each is part of
 * now. Links, catalog rows and saved places still name them, so they open that part of it.
 */
export const SETTINGS_PARTS = {
  bots: 'workflows',
  usage: 'storage',
  migration: 'storage',
  devices: 'permissions',
  sync: 'account',
  sharing: 'artifacts',
  archived: 'storage',
  git: 'devtools',
  terminal: 'devtools',
  'computer-use': 'permissions',
  'system-permissions': 'permissions',
  'project-config': 'permissions',
} as const satisfies Record<string, SettingsSection>

export type SettingsPart = SettingsSection | keyof typeof SETTINGS_PARTS

/** Parts that are a page of their own inside their section, opened from a row there. */
const PART_PAGES: ReadonlySet<SettingsPart> = new Set(['sync', 'archived'])

/** First row to focus when opening a former top-level section by its legacy alias. */
const PART_DEFAULT_ROWS: Partial<Record<SettingsPart, string>> = {
  bots: 'bots-manage',
  usage: 'from-computer',
  migration: 'migration-orca',
}

/** The default row to scroll to and flash when opening a folded section alias directly. */
export function defaultRowOfPart(part: SettingsPart): string | null {
  return PART_DEFAULT_ROWS[part] ?? null
}

export function isSettingsPart(value: string): value is SettingsPart {
  return (
    (SETTINGS_SECTIONS as readonly string[]).includes(value) || Object.hasOwn(SETTINGS_PARTS, value)
  )
}

/** The section a part is in. */
export function sectionOfPart(part: SettingsPart): SettingsSection {
  return Object.hasOwn(SETTINGS_PARTS, part)
    ? SETTINGS_PARTS[part as keyof typeof SETTINGS_PARTS]
    : (part as SettingsSection)
}

/**
 * Where a part's page, or one of its items, is now: its section, and the item that section
 * knows it by, `part:item` for a part gathered into it, or the part for one that is a page there.
 */
export function settingsPlace(
  part: SettingsPart,
  item: string | null,
): { section: SettingsSection; item: string | null } {
  const section = sectionOfPart(part)
  if (section === part) return { section, item }
  if (PART_PAGES.has(part)) return { section, item: part }
  return { section, item: item === null ? null : `${part}:${item}` }
}
