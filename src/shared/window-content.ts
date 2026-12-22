// What a window's page shows, by kind only, as the log names it: never a title, path or id.

const MAIN_KINDS = [
  'launch',
  'session',
  'new',
  'usage',
  'overview',
  'routines',
  'routine',
  'bot',
  'bot-edit',
  'bot-settings',
  'artifacts',
  'artifact',
  'marketplace',
  'task',
  'workflow-editor',
  'remote-desktop-hub',
  'remote-desktop',
  'plugin-page',
  'settings',
] as const

const SIDE_KINDS = [
  'terminal',
  'files',
  'git',
  'gitGraph',
  'browser',
  'devices',
  'surfaces',
  'computer',
  'requests',
  'artifacts',
  'file',
  'diff',
  'artifact',
  'plugin',
  'board',
  'sideChat',
  'swarm',
] as const

export type WindowMainKind = (typeof MAIN_KINDS)[number]
export type WindowSideKind = (typeof SIDE_KINDS)[number]

export interface WindowContent {
  main: WindowMainKind
  /** The side panel's kind; null while it is closed. */
  side: WindowSideKind | null
}

/** The kinds a page reported, or null when either is not one of the known ones. */
export function windowContent(main: unknown, side: unknown): WindowContent | null {
  const mainKind = MAIN_KINDS.find((kind) => kind === main)
  const sideKind = side === null ? null : SIDE_KINDS.find((kind) => kind === side)
  return mainKind === undefined || sideKind === undefined
    ? null
    : { main: mainKind, side: sideKind }
}
