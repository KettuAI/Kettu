// Plugin views, format 1. A plugin declares its views in its manifest, and its script answers with
// the data of one when it is opened; Kettu draws that data with its own components and never runs
// the plugin's code in a window. Five kinds each draw one shape of data: a list, a detail, a form,
// actions, or a page the plugin puts together from blocks. The sixth, `custom`, is a page of the
// plugin's own HTML in a frame that reaches nothing but the plugin's script (`plugin-frame/`).
// A view may also be a pane, which opens as a tab of the side panel, and a plugin may declare
// actions that Search lists and that run its script.

import type { Locale } from './locale'
import type { PluginPageBlock, PluginTableAsks } from './plugin-page'
import type { PluginViewAbout, PluginViewSubject } from './plugin-slot-content'

/** The version of the view format. A version only ever adds fields, so Kettu passes over ones it does not know. */
export const PLUGIN_VIEW_FORMAT = 1

export const PLUGIN_VIEW_KINDS = ['list', 'detail', 'form', 'actions', 'page', 'custom'] as const
export type PluginViewKind = (typeof PLUGIN_VIEW_KINDS)[number]
/** The kinds Kettu draws itself, from the data the script gives. */
export type PluginDrawnKind = Exclude<PluginViewKind, 'custom'>

export function isPluginViewKind(value: unknown): value is PluginViewKind {
  return (PLUGIN_VIEW_KINDS as readonly unknown[]).includes(value)
}

/** What a script is asked, as events its listeners answer, and what its own pages tell it. */
export const PLUGIN_VIEW_EVENTS = ['view.data', 'view.action', 'action.run', 'ui.message'] as const

/** The icons a view may use, by name; one it does not know is left out. */
export const PLUGIN_VIEW_ICONS = [
  'alert',
  'bell',
  'branch',
  'bug',
  'calendar',
  'chart',
  'check',
  'clock',
  'code',
  'comment',
  'database',
  'file',
  'flag',
  'folder',
  'globe',
  'info',
  'link',
  'list',
  'lock',
  'mail',
  'play',
  'plus',
  'pull-request',
  'reload',
  'rocket',
  'search',
  'settings',
  'sparkles',
  'star',
  'tag',
  'tool',
  'trash',
  'user',
] as const
export type PluginViewIcon = (typeof PLUGIN_VIEW_ICONS)[number]

export function isPluginViewIcon(value: unknown): value is PluginViewIcon {
  return (PLUGIN_VIEW_ICONS as readonly unknown[]).includes(value)
}

export const PLUGIN_VIEW_TONES = ['neutral', 'info', 'success', 'warning', 'danger'] as const
export type PluginViewTone = (typeof PLUGIN_VIEW_TONES)[number]

/** A view's id in a manifest, which also names what wakes the plugin when it opens. */
export const PLUGIN_VIEW_ID = /^[a-z][a-z0-9-]{0,39}$/
/** What a script is told of the view that wakes it: `view:` and its id. */
export const PLUGIN_VIEW_TRIGGER = 'view:'

export function viewTrigger(viewId: string): string {
  return `${PLUGIN_VIEW_TRIGGER}${viewId}`
}

/** What a script is told of the declared action that wakes it: `action:` and its id. */
export const PLUGIN_ACTION_TRIGGER = 'action:'

export function actionTrigger(actionId: string): string {
  return `${PLUGIN_ACTION_TRIGGER}${actionId}`
}

export const PLUGIN_VIEW_PARAM_KEY = /^[a-z][A-Za-z0-9_]{0,31}$/
export const PLUGIN_ACTION_ID = /^[A-Za-z0-9_.:-]{1,64}$/
export const PLUGIN_FIELD_KEY = /^[a-z][a-zA-Z0-9_]{0,63}$/

/**
 * What one view may hold. A text over its limit is cut; more rows than `rows` are dropped and the
 * list says so; any other list over its limit is refused, with the reason. A page's own limits are
 * in `plugin-page.ts`.
 */
export const PLUGIN_VIEW_LIMITS = {
  /** Views one plugin declares. */
  views: 16,
  /** Actions one plugin declares for Search. */
  searchActions: 24,
  params: 8,
  paramValue: 200,
  /** A window draws only the rows near what is on screen. */
  rows: 5_000,
  /** What a client that does not draw pages gets, which may draw every row. */
  plainRows: 200,
  groups: 100,
  groupTitle: 120,
  rowId: 128,
  title: 200,
  subtitle: 300,
  end: 40,
  scope: 4,
  scopePart: 80,
  badges: 4,
  badgeText: 40,
  rowActions: 4,
  actions: 12,
  actionLabel: 60,
  actionDescription: 200,
  confirm: 300,
  fields: 50,
  fieldLabel: 80,
  fieldValue: 500,
  body: 20_000,
  formFields: 30,
  formLabel: 120,
  formDescription: 300,
  options: 50,
  optionValue: 200,
  textLines: 20,
  placeholder: 120,
  textValue: 2_000,
  textDefaultMax: 500,
  text: 500,
  emptyTitle: 120,
  emptyDescription: 300,
  notice: 300,
  error: 300,
  /** The least and the most seconds between two reads of a view that names `refreshSeconds`. */
  refreshLeast: 5,
  refreshMost: 86_400,
  /** Open tables a window may say the page or the order of. */
  tables: 40,
  /** Pictures a window may say it has. */
  known: 100,
} as const

/** What a manifest declares of a view; the script gives what it shows. */
export interface PluginViewDecl {
  id: string
  kind: PluginViewKind
  /** By language tag, such as `en` and `zh-CN`; at least one. */
  title: Record<string, string>
  description?: Record<string, string>
  icon?: PluginViewIcon
  /** The view is a pane: the side panel lists it and opens it as a tab. */
  pane?: true
  /**
   * The view is drawn only on the plugin's own page, never in a session: its state, a test, or
   * whether it is connected. Never with `pane`.
   */
  page?: true
  /** Of a `custom` view: its HTML file, `./` and a path in `PLUGIN_FRAME_FOLDER`. */
  entry?: string
  /** Of a `custom` view: the plugin's view that is shown where its page cannot be. */
  fallback?: string
}

/** What a manifest declares of an action Search lists; its script runs it. */
export interface PluginActionDecl {
  id: string
  /** By language tag, such as `en` and `zh-CN`; at least one, each at most `actionLabel` long. */
  title: Record<string, string>
  /** Each at most `actionDescription` long. */
  description?: Record<string, string>
  icon?: PluginViewIcon
}

/** The parameters a view is opened with, which its script reads. */
export type PluginViewParams = Record<string, string>

export interface PluginViewBadge {
  text: string
  tone?: PluginViewTone
}

/** A button or a row's action: it runs the script's action, or opens another view of the plugin. */
export interface PluginViewAction {
  /** What the script is told when it runs; unused by an action that opens a view. */
  id: string
  label: string
  icon?: PluginViewIcon
  /** A line under the label, where the view has room for one. */
  description?: string
  /** Drawn as the primary button; at most one of a view's actions. */
  primary?: boolean
  /** Asked about before it runs. */
  destructive?: boolean
  /** The question of that confirmation. */
  confirm?: string
  disabled?: boolean
  /** Goes to another view of the same plugin without running the script's action. */
  open?: { view: string; params?: PluginViewParams }
}

export interface PluginViewRow {
  id: string
  title: string
  subtitle?: string
  /** The subtitle in the code face, for a path or a version. */
  mono?: boolean
  icon?: PluginViewIcon
  badges?: PluginViewBadge[]
  /** A figure at the row's end. */
  end?: string
  /** The group of the list it stands in; the rows of no group come first. */
  group?: string
  progress?: PluginProgress
  /** A time in milliseconds: the row's end counts on from it, in the window. */
  since?: number
  /** The first runs when the row is clicked; every one is in the row's menu. */
  actions?: PluginViewAction[]
}

/** How far something is: `done` of `total`, which is 100 when left out. */
export interface PluginProgress {
  done: number
  total: number
  tone?: PluginViewTone
}

/** A heading over some of a list's rows. */
export interface PluginListGroup {
  id: string
  title: string
  /** A figure beside the title, such as how many there are. */
  end?: string
}

interface ViewCommon {
  /** The short parts of what the view shows, such as a project and a period, on its context bar. */
  scope?: string[]
  /** While the view is on screen, it is read again this often. */
  refreshSeconds?: number
  /** Buttons at the foot. */
  actions?: PluginViewAction[]
  /** The view stands in for a `custom` one, which the client that asked does not draw. */
  standsIn?: true
}

export interface PluginListContent extends ViewCommon {
  kind: 'list'
  groups?: PluginListGroup[]
  rows: PluginViewRow[]
  /** Rows past the limit were dropped. */
  truncated?: boolean
  empty?: { title: string; description?: string }
}

export interface PluginViewField {
  label: string
  value: string
  mono?: boolean
}

export interface PluginDetailContent extends ViewCommon {
  kind: 'detail'
  title?: string
  subtitle?: string
  icon?: PluginViewIcon
  badges?: PluginViewBadge[]
  fields?: PluginViewField[]
  /** Plain Markdown, drawn as the app draws a reply's; no HTML. */
  body?: string
}

interface FormFieldCommon {
  key: string
  label: string
  description?: string
}

export type PluginFormField =
  | (FormFieldCommon & { type: 'switch'; value: boolean })
  | (FormFieldCommon & {
      type: 'choice'
      options: { value: string; label: string }[]
      value: string
    })
  | (FormFieldCommon & {
      type: 'text'
      value: string
      placeholder?: string
      maxLength: number
      required?: boolean
      /** More than one draws a field of that many lines. */
      lines?: number
    })
  // The rest stand only in a page's forms, since the apps that draw no page do not know them.
  | (FormFieldCommon & {
      type: 'number'
      value: number | null
      min?: number
      max?: number
      step?: number
      unit?: string
      required?: boolean
    })
  | (FormFieldCommon & {
      type: 'choices'
      options: { value: string; label: string }[]
      value: string[]
    })
  | (FormFieldCommon & {
      /** Its value only ever goes to the script. */
      type: 'secret'
      placeholder?: string
      maxLength: number
      required?: boolean
    })
  | (FormFieldCommon & {
      type: 'url'
      value: string
      placeholder?: string
      required?: boolean
    })

/** A switch's boolean, a choice's value, a text, a number or null for none, or several choices. */
export type PluginFormValue = string | boolean | number | null | string[]

/** The values a form sends, by the keys of its fields. */
export type PluginFormValues = Record<string, PluginFormValue>

export interface PluginFormContent extends ViewCommon {
  kind: 'form'
  fields: PluginFormField[]
  /** The button that sends the values; `actions` are others that send them too. */
  submit: PluginViewAction
}

export interface PluginActionsContent extends ViewCommon {
  kind: 'actions'
  text?: string
  actions: PluginViewAction[]
}

export interface PluginPageContent extends ViewCommon {
  kind: 'page'
  blocks: PluginPageBlock[]
}

export interface PluginCustomContent extends ViewCommon {
  kind: 'custom'
  /** The plugin's page with everything it uses in it, as the package has it. */
  html: string
}

/** A view Kettu draws from the script's data. */
export type PluginDrawnContent =
  | PluginListContent
  | PluginDetailContent
  | PluginFormContent
  | PluginActionsContent
  | PluginPageContent

export type PluginViewContent = PluginDrawnContent | PluginCustomContent

/**
 * Why a view or an action did not come out. `not_found`: the view is not one of a plugin that is on.
 * `disabled`: the plugin crashed too often. `crashed`: its script was stopped for passing a limit.
 * `timeout`: it did not answer in time. `unavailable`: the plugin host is not running.
 * `failed`: its script threw, or has no listener. `invalid`: what it answered is not a view.
 * `request_failed`: the window's own request to the host failed, which the host never sends.
 */
export type PluginViewErrorCode =
  | 'not_found'
  | 'disabled'
  | 'crashed'
  | 'timeout'
  | 'unavailable'
  | 'failed'
  | 'invalid'
  | 'request_failed'

export interface PluginViewError {
  code: PluginViewErrorCode
  /** The technical detail, such as the script's own message or the path of the bad field. */
  detail?: string
}

export type PluginViewResult =
  { ok: true; view: PluginViewContent } | { ok: false; error: PluginViewError }

/** What an action did: it may carry a message to show, or a view to go to. */
export type PluginViewActionResult =
  | { ok: true; notice?: string; open?: { view: string; params?: PluginViewParams } }
  | { ok: false; error: PluginViewError }

/** What an app says of itself with a call that a plugin's script answers. */
export interface PluginAsker {
  /**
   * The language the app shows, which the script answers this one call in. Left out, as by an older
   * app, it is the one set on the host.
   */
  locale?: Locale
}

/** What a window says it shows a view beside, for the host to look up; never what a script gets. */
export interface PluginViewPlace {
  /** The session in front. */
  sessionId?: string
  /** The project of a new session that has not started. */
  projectPath?: string
  /** What a view in a content slot is shown for. */
  about?: PluginViewAbout
}

/** A slot's subject belongs to its root; opened views keep only the surrounding context. */
export function scopePluginViewPlace(place: PluginViewPlace, isRoot: boolean): PluginViewPlace {
  if (isRoot || place.about === undefined) return place
  return {
    ...(place.sessionId !== undefined ? { sessionId: place.sessionId } : {}),
    ...(place.projectPath !== undefined ? { projectPath: place.projectPath } : {}),
  }
}

/** What the script is asked on `view.data`. */
export interface PluginViewDataRequest {
  view: string
  params: PluginViewParams
  locale: string
  /** With `sessions.summary`: the session and the project in front, each when there is one. */
  context?: PluginViewContext
  /** What the user picked in the tables of a page that have `paging`. */
  tables?: PluginTableAsks
  /** For a view in a content slot: the entry that holds it, and the file, code or call it shows. */
  subject?: PluginViewSubject
}

/** The session is as `sessions.list` gives it to the same plugin. */
export interface PluginViewContext {
  session?: object
  project?: object
}

/** What the script is asked on `view.action`. */
export interface PluginViewActionRequest extends PluginViewDataRequest {
  action: string
  /** The block of a page the action is in, when it has an id. */
  block?: string
  /** The row whose action it is. */
  row?: string
  /** The form's values, for an action of a form. */
  values?: PluginFormValues
}

/** What the script is asked on `action.run`. */
export interface PluginActionRunRequest {
  action: string
  locale: string
  context?: PluginViewContext
}

/** What the script is told on `ui.message`: one of its `custom` views said something. */
export interface PluginFrameMessage extends Omit<PluginViewDataRequest, 'tables'> {
  /** The open page that said it, for an answer to that one alone. */
  frame: string
  message: unknown
}

/** What `plugins.viewAction` takes beyond the view. */
export interface PluginViewActionInput {
  action: string
  block?: string
  row?: string
  values?: PluginFormValues
}

/** What `plugins.viewData` takes beyond the view. */
export interface PluginViewDataInput extends PluginViewPlace {
  tables?: PluginTableAsks
  /** The pictures of the view the window has already, by their hash. */
  known?: string[]
}

/** One view of a plugin, as a window asks for it. */
interface PluginViewAsk {
  pluginId: string
  viewId: string
  params?: PluginViewParams
}

/** The host's calls for the views of plugins. */
export interface PluginViewContract {
  // A view of a plugin that is on, as its script gives it now. A script that fails, hangs or
  // answers badly gives `ok: false` with why, never an error, so one view alone shows it.
  'plugins.viewData': {
    params: PluginViewAsk & PluginViewDataInput & PluginAsker
    result: PluginViewResult
  }
  // Tells a view's script that one of its actions ran, with a form's values, and says what it answered.
  'plugins.viewAction': {
    params: PluginViewAsk & PluginViewActionInput & PluginViewPlace & PluginAsker
    result: PluginViewActionResult
  }
  // A window opened the page of a `custom` view, by an id it made up for it. From here on the
  // page's messages go by that id, so a page never says which plugin or view it is.
  'plugins.frameOpen': { params: PluginViewAsk & PluginViewPlace & { frame: string }; result: void }
  // The page said something, as JSON; `clicked` when the user clicked or typed in it just before.
  'plugins.frameSay': {
    params: { frame: string; message: string; clicked?: true } & PluginAsker
    result: PluginFrameSaid
  }
  // A line about the page for the plugin's own log, such as an error in its code.
  'plugins.frameLog': { params: { frame: string; text: string }; result: void }
  'plugins.frameClose': { params: { frame: string }; result: void }
}

export const PLUGIN_VIEW_METHODS = [
  'plugins.viewData',
  'plugins.viewAction',
  'plugins.frameOpen',
  'plugins.frameSay',
  'plugins.frameLog',
  'plugins.frameClose',
] as const satisfies readonly (keyof PluginViewContract)[]

/** The id a window gives a page it opens. */
export const PLUGIN_FRAME_ID = /^[0-9a-f]{32}$/

/** Whether the script took the message in; `not_found` for a page the host does not know (any more). */
export type PluginFrameSaid = { ok: true } | { ok: false; error: PluginViewError }

/** The script says something to open pages of its `custom` views in this window, as JSON. */
export interface PluginFrameToldEvent {
  type: 'plugins.frameTold'
  frames: string[]
  message: string
}

/** A view whose script has new data for it; without parameters, whatever it was opened with. */
export interface PluginViewChange {
  view: string
  params?: PluginViewParams
}

/**
 * A plugin's script has new data for these of its views, or for all of them. Sent to the windows
 * that read one: those that show one read it again.
 */
export interface PluginViewChangedEvent {
  type: 'plugins.viewChanged'
  pluginId: string
  views: PluginViewChange[] | null
}
