// What passes between a window and a plugin's script about its entries in content slots: what the
// user clicked, the lines an entry shows, what one of its views is shown for, and the rows and files
// a script gives. The slots themselves are in `plugin-slots.ts`.

import type { Locale } from './locale'
import type {
  PluginBadges,
  PluginIcon,
  PluginMenuPlace,
  PluginSlotId,
  PluginUiRequest,
} from './plugin-slots'
import type {
  PluginAsker,
  PluginViewActionResult,
  PluginViewError,
  PluginViewIcon,
  PluginViewParams,
  PluginViewPlace,
  PluginViewTone,
} from './plugin-views'

/** What a script is asked for its entries. */
export const PLUGIN_SLOT_EVENTS = {
  /** The user clicked an action, an item or a result. */
  run: 'slot.run',
  /** The lines an entry shows now. */
  item: 'slot.item',
  /** The results of a source for what the user searches. */
  search: 'slot.search',
  /** A file in the entry's format, made of what the user exports. */
  export: 'slot.export',
} as const

export const PLUGIN_ITEM_LIMITS = {
  /** The rows one entry shows on a session's board; every other slot shows one line. */
  items: 50,
  id: 100,
  text: 80,
  detail: 200,
  value: 24,
  url: 2_000,
  /** The least and the most seconds until an item is asked for again. */
  refreshLeast: 15,
  refreshMost: 86_400,
} as const

export const PLUGIN_SEARCH_LIMITS = { query: 500, rows: 20, title: 200, subtitle: 300 } as const

export const PLUGIN_EXPORT_LIMITS = {
  title: 300,
  /** The characters of one part of what is exported; a longer text comes in several. */
  part: 400_000,
  parts: 200,
  name: 120,
} as const

/** The content of a file one crossing holds, in bytes; the start of a longer text is given. */
export const PLUGIN_FILE_BYTES = 600_000

/** What a window sends with a click: only what the user pointed at. */
export type PluginSlotSubject =
  | { kind: 'text'; text: string; cut?: boolean }
  | { kind: 'artifact'; id: string }
  | { kind: 'page'; url: string; title: string }
  /** What the composer holds, which may be nothing; `projectPath` is New session's chosen project. */
  | { kind: 'draft'; text: string; cut?: boolean; projectPath?: string }
  | { kind: 'session'; id: string }
  | { kind: 'project'; path: string }
  /** One of the lines the entry shows, by the id its script gave it. */
  | { kind: 'item'; id?: string }
  /** A result of Search. */
  | { kind: 'result'; id: string }
  /** The button alone. */
  | { kind: 'window' }

/** What the script is asked on `slot.run`. */
export interface PluginSlotRunRequest {
  slot: PluginSlotId
  /** The entry the user clicked. */
  id: string
  locale: string
  /** The menu a `menu.item` was picked from. */
  in?: PluginMenuPlace
  /** The selected text, the message's own when nothing in it was selected, or the draft. */
  text?: string
  /** The text was longer than a click carries, and its end is missing. */
  cut?: boolean
  artifact?: { id: string; title: string; type: string }
  page?: { url: string; title: string }
  /**
   * The project whose menu it was, or New session's chosen project for a composer action (with
   * `workspace.read` or `sessions.summary`); `projectPath` only with `projects.paths`.
   */
  project?: { projectKey: string; projectName: string | null; projectPath?: string }
  /** The id of the item or the result that was clicked. */
  item?: string
  /** The session it was clicked in, for a plugin with `sessions.summary`. */
  session?: unknown
}

/** What a script answers a click with; `insert` and `replace` are the composer's. */
export type PluginSlotRunResult =
  | (Extract<PluginViewActionResult, { ok: true }> & {
      /** Text to put at the caret of the draft. */
      insert?: string
      /** Text to put in place of the whole draft. */
      replace?: string
    })
  | Extract<PluginViewActionResult, { ok: false }>

/** One line an entry shows: in the row under the composer, on a board, a tile or the island. */
export interface PluginSlotItem {
  /** Its script's name for it, which a click brings back. */
  id?: string
  text: string
  /** A second line where there is room for one, else what the tooltip says. */
  detail?: string
  /** A figure or a word at its end, such as `3` or `failed`. */
  value?: string
  tone?: PluginViewTone
  icon?: PluginViewIcon
  /** How far it is, from 0 to 100. */
  progress?: number
  /** The view a click opens, in place of asking the script. */
  open?: { view: string; params?: PluginViewParams }
  /** The page a click opens in the browser. */
  url?: string
}

/** What an entry of items shows, in one session or everywhere. */
export interface PluginSlotItems {
  items: PluginSlotItem[]
  /** Ask for it again this many seconds later, while it is on screen. */
  refreshSeconds?: number
}

export type PluginSlotItemsResult =
  ({ ok: true } & PluginSlotItems) | { ok: false; error: PluginViewError }

/** What the script is asked on `slot.item`. */
export interface PluginSlotItemRequest {
  slot: PluginSlotId
  id: string
  locale: string
  /** The session it shows in, for a plugin with `sessions.summary`. */
  session?: unknown
}

/** An entry as a part of the app that knows no plugins draws it: the menu bar's panel, the island. */
export interface PluginPlacedEntry {
  pluginId: string
  entryId: string
  /** The plugin's name and the entry's title, in the host's language. */
  plugin: string
  title: string
  icon?: PluginIcon
  description?: string
}

/** The slots whose entries such a part draws. */
export const PLACED_SLOTS = ['tray.widget', 'island.item'] as const
export type PluginPlacedSlot = (typeof PLACED_SLOTS)[number]

/** One result of a source, as Search lists it. */
export interface PluginSearchRow {
  id: string
  title: string
  subtitle?: string
  icon?: PluginViewIcon
  open?: { view: string; params?: PluginViewParams }
  url?: string
}

export interface PluginSlotSearchRequest {
  id: string
  query: string
  locale: string
}

export type PluginSlotSearchResult =
  { ok: true; rows: PluginSearchRow[] } | { ok: false; error: PluginViewError }

/** What the script is asked on `slot.export`, once for each part of the text. */
export interface PluginSlotExportRequest {
  id: string
  locale: string
  of: 'conversation' | 'artifact'
  title: string
  /** An artifact's type, such as `document` or `page`. */
  type?: string
  /** This part of the text: Markdown for a conversation, the artifact's own file otherwise. */
  text: string
  /** Which part it is, from 1, and how many there are. */
  part: number
  parts: number
}

/** A file as a script gave it, in the order its parts were asked for. */
export type PluginSlotExportResult =
  | { ok: true; name?: string; content: ({ text: string } | { base64: string })[] }
  | { ok: false; error: PluginViewError }

/** What a view is shown for, as a window says it: the host reads the rest itself. */
export type PluginViewAbout =
  /** A card of a page, by itself. */
  | { kind: 'card'; entry: string }
  | {
      kind: 'file'
      entry: string
      projectPath: string
      /** Relative to the project, as the Files panel names it. */
      path: string
      /** The session a file outside the user's projects is read through. */
      sessionId?: string
    }
  | { kind: 'code'; entry: string; language: string; code: string }
  /** A call of one of the plugin's own tools. */
  | { kind: 'tool'; entry: string; sessionId: string; callId: string }

/** What a view is shown for, as its script is told on `view.data` and `view.action`. */
/** A file as plugins' `files.*` calls name it: a path in a project or in a session's folder. */
export type PluginFilePlace = { project: string; path: string } | { session: string; path: string }

export interface PluginViewSubject {
  slot: PluginSlotId
  /** The entry that holds the view. */
  id: string
  file?: {
    name: string
    /** Relative to the project. */
    path: string
    /** The same file for `files.*`, where they can reach it. */
    at?: PluginFilePlace
    size: number
    /** A text file's content, as text; a longer one is cut at its end, and `cut` says so. */
    text?: string
    /** Any other file's bytes; absent for one too large to cross. */
    base64?: string
    cut?: boolean
  }
  code?: { language: string; text: string }
  tool?: {
    name: string
    input: Record<string, unknown>
    status: 'running' | 'completed' | 'failed' | 'cancelled'
    /** What the tool answered, as the agent got it; absent while it runs. */
    output?: string
  }
}

/** The longest code block a view is shown for, in characters. */
export const PLUGIN_CODE_CHARS = 200_000

interface EntryAsk {
  pluginId: string
  entryId: string
}

/** The host's methods for plugins' entries: what a click runs, and what they show. */
export interface PluginClickContract {
  // Runs an action a plugin declares for Search. Its answer may open a pane of the plugin; like a
  // view's, a failure is `ok: false` with why, never an error.
  'plugins.actionRun': {
    params: { pluginId: string; actionId: string } & PluginViewPlace & PluginAsker
    result: PluginViewActionResult
  }
  // Runs what the user clicked of a plugin's entry in a content slot. A failure is `ok: false`
  // with why, never an error.
  'plugins.slotRun': {
    params: EntryAsk & { subject: PluginSlotSubject; sessionId?: string } & PluginAsker
    result: PluginSlotRunResult
  }
  // What an entry of items shows, in a session or everywhere: what its script set last, else what
  // it answers now. `fresh` asks the script again.
  'plugins.slotItems': {
    params: EntryAsk & { sessionId?: string; fresh?: boolean } & PluginAsker
    result: PluginSlotItemsResult
  }
  // The entries of a slot for the menu bar's panel or the island; what each shows is asked for by
  // itself.
  'plugins.placed': {
    params: { slot: PluginPlacedSlot }
    result: { entries: PluginPlacedEntry[] }
  }
  // The results of a source for what the user searches.
  'plugins.slotSearch': {
    params: EntryAsk & { query: string } & PluginAsker
    result: PluginSlotSearchResult
  }
  // Makes a file of a conversation or an artifact in the entry's format.
  'plugins.slotExport': {
    params: EntryAsk & {
      of: 'conversation' | 'artifact'
      title: string
      type?: string
      text: string
    } & PluginAsker
    result: PluginSlotExportResult
  }
  // The badges plugins have on their pages now; `plugins.badges` events tell of every change.
  'plugins.badges': { params: void; result: { badges: PluginBadges } }
}
export const PLUGIN_CLICK_METHODS = [
  'plugins.actionRun',
  'plugins.slotRun',
  'plugins.slotItems',
  'plugins.placed',
  'plugins.slotSearch',
  'plugins.slotExport',
  'plugins.badges',
] as const satisfies readonly (keyof PluginClickContract)[]

export type PluginUiEvent =
  // A plugin's script asked something of the interface, for the windows it is sent to.
  | { type: 'plugins.ui'; pluginId: string; title: string; request: PluginUiRequest }
  // Every badge plugins have on their pages.
  | { type: 'plugins.badges'; badges: PluginBadges }
  // What an entry shows changed, in one session or, without one, everywhere. `shows` is null when
  // its script no longer says, so it is asked for the next time it is shown, or at once with `again`.
  // `locale` is the language of an answer, which goes only to the apps in that language; what a script
  // set by itself has none and is for all of them.
  | {
      type: 'plugins.items'
      pluginId: string
      entryId: string
      sessionId: string | null
      shows: PluginSlotItems | null
      again?: true
      locale?: Locale
    }
