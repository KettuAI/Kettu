// Side-panel tab types, persistence validators, and ephemeral blank-tab state shared by the view
// store and the side panel's tab strip.

import { create } from 'zustand'
import { githubReferenceOf } from '@shared/git'
import { MAX_REFERENCE_NUMBER } from '@shared/git-thread'
import { PLUGIN_ID } from '@shared/plugins'
import { PLUGIN_VIEW_ID, type PluginViewParams } from '@shared/plugin-views'
import type { AgentId } from '@shared/thread'

/**
 * What the side panel shows: the kind of its row's selected tab, or `surfaces`, the blank tab,
 * while no real tab is selected. A session has several terminals, browser pages, devices and side
 * chats, and one of each other kind.
 */
export type SidePane =
  | 'terminal'
  | 'files'
  | 'git'
  | 'browser'
  | 'devices'
  | 'surfaces'
  | 'computer'
  | 'requests'
  | 'artifacts'
  | 'file'
  | 'diff'
  | 'artifact'
  | 'plugin'
  | 'side'
  | 'ref'
  | 'board'
  | 'swarm'

/**
 * The kinds opened as individual tabs stored in `sideDocs`: files, diffs, artifacts, plugin panes,
 * side chats and GitHub issues or pull requests.
 */
export type DocKind = 'file' | 'diff' | 'artifact' | 'plugin' | 'side' | 'ref'

/** The kinds a session has one tab of. */
export type SingleTab = Exclude<SidePane, 'terminal' | 'browser' | 'devices' | 'surfaces' | DocKind>

/** What a file, diff, artifact, plugin or side chat tab shows; `id` tells it from the others. */
export type DocTarget =
  | {
      kind: 'file'
      /** The file's path: relative to the project, encoded `root\0path` for another root, or absolute in the session agent's folder. */
      id: string
      /** Workspace root when opening a file from an added folder of a multi-folder project. */
      root?: string
      /** Path relative to `root` when `root` differs from the panel's primary projectPath. */
      filePath?: string
      /** For a file of that folder, the session it is read through. */
      agent?: { sessionId: string; agentId: AgentId }
    }
  | {
      kind: 'diff'
      id: string
      /** Relative to the repository root, as git names it. */
      path: string
      oldPath: string | null
      /** The commit, or null for the working tree against HEAD. */
      ref: string | null
      /** When true with a non-null `ref`, compares `ref` against the working tree. */
      toWorkingTree?: boolean
      /** Optional base commit when comparing two refs (e.g. a PR merge-base to head). */
      baseRef?: string | null
      /** Pull/merge request URL when this diff belongs to a PR's changed files list. */
      prUrl?: string
      /** Target branch name of the PR/MR shown on the left side of split diffs. */
      prBase?: string
      /** Source branch name of the PR/MR shown on the right side of split diffs. */
      prHead?: string
      /** The same file as the project names it, or null when it lies outside the project. */
      projectFile: string | null
      /** Repository root when viewing a diff from a sub-repository or added repository folder. */
      repoPath?: string
    }
  | { kind: 'artifact'; id: string }
  | {
      // A pane of a plugin, which draws one of its views; `id` joins the plugin's and the view's.
      kind: 'plugin'
      id: string
      pluginId: string
      viewId: string
      params?: PluginViewParams
    }
  | {
      // A side chat session docked in the side panel as its own tab.
      kind: 'side'
      id: string
    }
  | {
      // A github.com issue or pull request, by its address as `githubReferenceOf` gives it.
      kind: 'ref'
      id: string
    }

/** A tab of those kinds; the preview tab is the one the next single click replaces. */
export type DocTab = DocTarget & { preview: boolean }

export type FileDocTab = Extract<DocTab, { kind: 'file' }>
export type SideDocTab = Extract<DocTab, { kind: 'side' }>

const DOC_KINDS: readonly SidePane[] = ['file', 'diff', 'artifact', 'plugin', 'side', 'ref']

export function isDocKind(pane: SidePane | null | undefined): pane is DocKind {
  return !!pane && DOC_KINDS.includes(pane)
}

/** A tab's key in the row: its kind, then its id within the kind. */
export function docKey(tab: Pick<DocTab, 'kind' | 'id'>): string {
  return `${tab.kind}:${tab.id}`
}

/** A plugin pane's id in the tab row: one tab per plugin and view. */
export function pluginPaneId(pluginId: string, viewId: string): string {
  return `${pluginId}/${viewId}`
}

/** Retired side-pane ids dropped when reading older persisted state. */
export const RETIRED_PANES: ReadonlySet<string> = new Set([
  'botWork',
  'botTasks',
  'botMemory',
  'botWorkspace',
  'gitGraph',
  'gitGraph:',
  'sideChat',
  'sideChat:',
])

const SINGLE_TABS: readonly SidePane[] = [
  'files',
  'git',
  'board',
  'swarm',
  'requests',
  'artifacts',
  'computer',
]

export function isSingleTab(pane: SidePane | null | undefined): pane is SingleTab {
  return !!pane && SINGLE_TABS.includes(pane)
}

const SURFACE_PANES: readonly SidePane[] = ['terminal', 'browser', 'devices', 'surfaces']

export function isSidePane(pane: SidePane): boolean {
  return isDocKind(pane) || isSingleTab(pane) || SURFACE_PANES.includes(pane)
}

/**
 * Whether a saved tab can be one: of a known kind with an id and the text fields its kind reads,
 * and for a plugin's, naming a plugin and its view.
 */
export function validDocTab(value: unknown): value is DocTab {
  if (typeof value !== 'object' || value === null) return false
  const tab = value as DocTab
  if (!isDocKind(tab.kind) || typeof tab.id !== 'string') return false
  const optionalText = (text: unknown) => text == null || typeof text === 'string'
  if (tab.kind === 'file') {
    return (
      optionalText(tab.root) &&
      optionalText(tab.filePath) &&
      (tab.agent == null || typeof tab.agent.sessionId === 'string')
    )
  }
  if (tab.kind === 'diff') {
    return (
      typeof tab.path === 'string' &&
      [tab.oldPath, tab.ref, tab.projectFile, tab.repoPath].every(optionalText) &&
      (tab.toWorkingTree == null || typeof tab.toWorkingTree === 'boolean')
    )
  }
  if (tab.kind === 'side') {
    return tab.id.length > 0
  }
  if (tab.kind === 'ref') {
    const ref = githubReferenceOf(tab.id)
    return (
      ref !== null &&
      ref.kind !== 'stack' &&
      ref.number <= MAX_REFERENCE_NUMBER &&
      ref.url === tab.id
    )
  }
  if (tab.kind !== 'plugin') return true
  return (
    PLUGIN_ID.test(String(tab.pluginId)) &&
    PLUGIN_VIEW_ID.test(String(tab.viewId)) &&
    tab.id === pluginPaneId(tab.pluginId, tab.viewId)
  )
}

/** The key the blank tab holds in `sideOrder` while open. */
export const NEW_TAB_KEY = 'surfaces:'

/** The ephemeral key a side-chat notice tab holds in `sideOrder` when an agent cannot side-chat. */
export const SIDE_NOTICE_KEY = 'side:'

interface NewTabStore {
  /** Panels whose tab strip explicitly holds a blank "New tab" alongside other tabs (ephemeral). */
  byPanel: Record<string, true>
}

export const useNewTabStore = create<NewTabStore>()(() => ({ byPanel: {} }))

export function setNewTabOpen(panel: string, open: boolean): void {
  const current = useNewTabStore.getState().byPanel[panel] === true
  if (current === open) return
  useNewTabStore.setState((s) => {
    const byPanel = { ...s.byPanel }
    if (open) byPanel[panel] = true
    else delete byPanel[panel]
    return { byPanel }
  })
}

export function handNewTab(from: string, to: string): void {
  if (!useNewTabStore.getState().byPanel[from]) return
  useNewTabStore.setState((s) => {
    const byPanel = { ...s.byPanel }
    delete byPanel[from]
    byPanel[to] = true
    return { byPanel }
  })
}

export function hasOpenNewTab(panel: string, shownPane: SidePane | undefined): boolean {
  return shownPane === 'surfaces' || useNewTabStore.getState().byPanel[panel] === true
}

/** Replaces or removes `surfaces:` in a panel's tab order when a tab takes the blank tab's slot. */
export function replaceNewTabInOrder(
  order: readonly string[] | undefined,
  replacement?: string,
): string[] | undefined {
  if (!order || !order.includes(NEW_TAB_KEY)) return undefined
  if (replacement && !order.includes(replacement)) {
    return order.map((key) => (key === NEW_TAB_KEY ? replacement : key))
  }
  return order.filter((key) => key !== NEW_TAB_KEY)
}

/** Returns an updated `sideOrder` map with `surfaces:` replaced or dropped for `panel`. */
export function withNewTabReplaced(
  sideOrder: Record<string, string[]>,
  panel: string,
  replacement?: string,
): Record<string, string[]> {
  const next = replaceNewTabInOrder(sideOrder[panel], replacement)
  if (!next) return sideOrder
  const out = { ...sideOrder }
  if (next.length > 0) out[panel] = next
  else delete out[panel]
  return out
}

/** Returns an updated `sideOrder` map with `surfaces:` appended if absent. */
export function withNewTabAppended(
  sideOrder: Record<string, string[]>,
  panel: string,
): Record<string, string[]> {
  return withOrderKeyAppended(sideOrder, panel, NEW_TAB_KEY)
}

/** Returns an updated `sideOrder` map with `key` appended if absent. */
export function withOrderKeyAppended(
  sideOrder: Record<string, string[]>,
  panel: string,
  key: string,
): Record<string, string[]> {
  const current = sideOrder[panel] ?? []
  if (current.includes(key)) return sideOrder
  return { ...sideOrder, [panel]: [...current, key] }
}

/** Returns an updated `sideOrder` map with `key` removed from `panel`. */
export function withoutOrderKey(
  sideOrder: Record<string, string[]>,
  panel: string,
  key: string,
): Record<string, string[]> {
  const order = sideOrder[panel]
  if (!order || !order.includes(key)) return sideOrder
  const next = order.filter((other) => other !== key)
  const out = { ...sideOrder }
  if (next.length > 0) out[panel] = next
  else delete out[panel]
  return out
}

// Per panel, the key of the tab its row shows as selected, which a tab opened from a list in the
// panel goes after. The row says, since a terminal, page or device is chosen in its own store.
const selectedKeys = new Map<string, string>()

/** The row's word on which of its tabs is selected. */
export function noteSelectedTab(panel: string, key: string | null): void {
  if (key) selectedKeys.set(panel, key)
  else selectedKeys.delete(panel)
}

/** Last selected tab key reported by `SurfaceTabs` for `panel`. */
export const selectedTabKey = (panel: string): string | undefined => selectedKeys.get(panel)

/** Replaces `panel`'s doc list in `all`, removing the entry when empty. */
export function withDocs(
  all: Record<string, DocTab[]>,
  panel: string,
  docs: DocTab[],
): Record<string, DocTab[]> {
  const next = { ...all }
  delete next[panel]
  if (docs.length > 0) next[panel] = docs
  return next
}

/** Fallback tab when moving a kind or tab out of a side panel that may still hold other tabs. */
export type SidePanelFallback = SidePane | { docKey: string } | null

/** Picks the nearest tab in `panel` other than `exclude`, or null when none remains. */
export function defaultFallbackExcluding(
  s: {
    sideOrder: Record<string, string[]>
    sideTabs: Record<string, SingleTab[]>
    sideDocs: Record<string, DocTab[]>
  },
  panel: string,
  exclude: 'terminal' | 'board',
): SidePanelFallback {
  const order = s.sideOrder[panel] ?? []
  const lastExcluded = order.findLastIndex((key) => key.startsWith(`${exclude}:`))
  const singleTabs = new Set<string>(s.sideTabs[panel] ?? [])
  const docKeys = new Set((s.sideDocs[panel] ?? []).map(docKey))
  const others = order
    .map((key, index) => ({
      key,
      kind: key.slice(0, key.indexOf(':')) as SidePane,
      index,
    }))
    .filter((other) => {
      if (other.kind === exclude || other.kind === 'surfaces') return false
      if (isDocKind(other.kind)) return docKeys.has(other.key)
      if (other.kind === 'browser' || other.kind === 'devices') return true
      return singleTabs.has(other.kind)
    })
  const next = others.find((other) => other.index > lastExcluded) ?? others.at(-1)
  if (next) return isDocKind(next.kind) ? { docKey: next.key } : next.kind
  if (s.sideDocs[panel]?.[0]) return { docKey: docKey(s.sideDocs[panel][0]) }
  const firstTab = (s.sideTabs[panel] ?? []).find((tab) => tab !== exclude)
  if (firstTab) return firstTab
  return null
}

/** Moves any active `paneKind` tab in `sidePane`/`sideLast` out when undocking it from the side panel. */
export function undockKindFromSaved(
  panels: {
    sidePane: Record<string, SidePane>
    sideLast: Record<string, SidePane>
    sideTabs: Record<string, SingleTab[]>
    sideOrder: Record<string, string[]>
    sideDocs: Record<string, DocTab[]>
    sideDoc: Record<string, string>
  },
  kind: 'terminal' | 'board',
  onShown?: (panel: string) => void,
  shouldUndock?: (panel: string) => boolean,
): void {
  for (const [panel, pane] of Object.entries(panels.sidePane)) {
    if (pane !== kind || (shouldUndock && !shouldUndock(panel))) continue
    onShown?.(panel)
    const fallback = defaultFallbackExcluding(panels, panel, kind)
    if (!fallback) {
      delete panels.sidePane[panel]
    } else if (typeof fallback === 'object') {
      const fallbackKind = fallback.docKey.slice(0, fallback.docKey.indexOf(':')) as SidePane
      panels.sidePane[panel] = fallbackKind
      panels.sideDoc[panel] = fallback.docKey
    } else {
      panels.sidePane[panel] = fallback
    }
  }
  for (const [panel, pane] of Object.entries(panels.sideLast)) {
    if (pane === kind && (!shouldUndock || shouldUndock(panel))) delete panels.sideLast[panel]
  }
}
