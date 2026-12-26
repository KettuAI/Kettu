import { create } from 'zustand'
import { normalizeWebPageFile } from '@shared/artifact-change-walk'
import { normalizeArtifactVersionPatch, type ArtifactCompareState } from '@shared/artifact-compare'
import type { SideCards } from '@shared/artifact-fit'
import {
  ArtifactScrollStore,
  type ArtifactScrollPosition,
  type ArtifactScrollTarget,
} from '@shared/artifact-scroll'

/** What the viewer lets the user do with the content: look, pin comments, or change it. */
export type ViewerMode = 'view' | 'comment' | 'edit'

/** What the right card holds, one at a time; an element picked in Edit shows its look over these. */
export type RightCard = 'comments' | 'history' | 'tweaks' | 'mermaid' | 'props'

/** What a canvas's Pages card lists: every frame, the changed ones, or those with comments. */
export type PagesFilter = 'all' | 'changed' | 'comments'

/**
 * How an opened frame or a presented one is sized: the reading size, the whole frame on screen,
 * its width filling the room, or its own size.
 */
export type FitMode = 'auto' | 'screen' | 'width' | 'actual'

/** Where a canvas's camera was, in screen pixels at zoom `z`. */
export interface ViewerCamera {
  x: number
  y: number
  z: number
  /** Whether it was fitted to the pages, so it fits them again in another size. */
  fitted: boolean
  /** The cards its last fit counted, so it goes on fitting the same way. */
  cards?: SideCards | null
  /** The view's width it was left in, so another width shows the same middle. */
  width?: number
}

/**
 * What an open artifact's viewer carries across Expand, Restore, Chat and a change of width tier,
 * which unmount or reflow it: kept here, by artifact, instead of in the viewer's own state.
 */
export interface ViewerState {
  mode: ViewerMode
  /** The left card as the user left it; null follows the width tier. */
  left: boolean | null
  right: RightCard | null
  /** An earlier version on screen, from the history or compare toggle; null for the latest. */
  version: number | null
  /** Explicit before-and-after comparison state, non-null only while comparing via the toggle. */
  compare: ArtifactCompareState | null
  /** A canvas document's canvas on screen, or null for its first. */
  page: string | null
  /** The frame opened at reading size, by its id; for a canvas of one file, its page index. */
  opened: string | null
  /** A web page's HTML file on screen, kept across reloads and new versions; null for its entry. */
  file: string | null
  /** The frames selected on the canvas. */
  selection: readonly string[]
  pagesFilter: PagesFilter
  /** How an opened frame is sized. */
  fit: FitMode
}

export const VIEWER_DEFAULTS: ViewerState = {
  mode: 'view',
  left: null,
  right: null,
  version: null,
  compare: null,
  page: null,
  opened: null,
  file: null,
  selection: [],
  pagesFilter: 'all',
  fit: 'auto',
}

interface ArtifactViewerStore {
  byId: Record<string, ViewerState>
}

export const useArtifactViewerStore = create<ArtifactViewerStore>()(() => ({ byId: {} }))

/** An artifact's viewer state, or the defaults until something changes it. */
export function viewerStateOf(id: string): ViewerState {
  return useArtifactViewerStore.getState().byId[id] ?? VIEWER_DEFAULTS
}

export function useViewerState<T>(id: string, pick: (state: ViewerState) => T): T {
  return useArtifactViewerStore((s) => pick(s.byId[id] ?? VIEWER_DEFAULTS))
}

export function setViewerState(
  id: string,
  patch: Partial<ViewerState> | ((state: ViewerState) => Partial<ViewerState>),
): void {
  useArtifactViewerStore.setState((s) => {
    const was = s.byId[id] ?? VIEWER_DEFAULTS
    const partial = typeof patch === 'function' ? patch(was) : patch
    const normalized = normalizeArtifactVersionPatch(was, partial)
    const file =
      'file' in partial ? normalizeWebPageFile(partial.file) : normalizeWebPageFile(was.file)
    const next: ViewerState = { ...was, ...partial, ...normalized, file }
    const same = (Object.keys(next) as Array<keyof ViewerState>).every((k) => next[k] === was[k])
    return same ? s : { byId: { ...s.byId, [id]: next } }
  })
}

/**
 * Shows a canvas's page with one of its frames opened at reading size, as a link to the frame or
 * a landing on a change asks; the camera follows.
 */
export function openCanvasFrame(id: string, page: string, frame: string): void {
  setViewerState(id, { page, opened: frame, selection: [frame] })
}

// The camera moves every frame, so it is kept apart from what renders.
const cameras = new Map<string, ViewerCamera>()

/** The camera a canvas left, by artifact and canvas. */
export function savedCamera(id: string, page: string): ViewerCamera | null {
  return cameras.get(`${id}\0${page}`) ?? null
}

export function saveCamera(id: string, page: string, camera: ViewerCamera): void {
  cameras.set(`${id}\0${page}`, camera)
}

// Where the camera was before a frame opened, which Esc goes back to.
const before = new Map<string, ViewerCamera>()

export function cameraBeforeOpen(id: string, page: string): ViewerCamera | null {
  return before.get(`${id}\0${page}`) ?? null
}

export function keepCameraBeforeOpen(id: string, page: string, camera: ViewerCamera | null): void {
  if (camera) before.set(`${id}\0${page}`, camera)
  else before.delete(`${id}\0${page}`)
}

// Scroll positions move frequently, so they live outside Zustand in a bounded LRU map keyed by
// panel/session, artifact, version, and sub-page.
const artifactScrolls = new ArtifactScrollStore()

/** Reads and refreshes recency for a saved viewer scroll position, or null when absent. */
export function savedArtifactScroll(target: ArtifactScrollTarget): ArtifactScrollPosition | null {
  return artifactScrolls.get(target)
}

/** Whether a saved viewer scroll position exists for `target` without changing LRU order. */
export function hasSavedArtifactScroll(target: ArtifactScrollTarget): boolean {
  return artifactScrolls.has(target)
}

/** Saves a viewer scroll position for `target`. */
export function saveArtifactScroll(
  target: ArtifactScrollTarget,
  position: Partial<ArtifactScrollPosition>,
): void {
  artifactScrolls.set(target, position)
}

/** Clears saved viewer scroll positions for a specific artifact tab closed in `panel`. */
export function clearArtifactScrollForPanelArtifact(panel: string, artifactId: string): void {
  artifactScrolls.clearPanelArtifact(panel, artifactId)
}

/** Clears all saved viewer scroll positions belonging to `panel`. */
export function clearArtifactScrollForPanel(panel: string): void {
  artifactScrolls.clearPanel(panel)
}

/** Moves saved viewer scroll positions from a draft panel key to its created session id. */
export function migrateArtifactScrollPanel(fromPanel: string, toPanel: string): void {
  artifactScrolls.migratePanel(fromPanel, toPanel)
}

/** Clears cached viewer, camera, and scroll state for hidden artifacts (or all when `ids` is omitted). */
export function clearArtifactViewerState(ids?: ReadonlySet<string>): void {
  if (!ids) {
    useArtifactViewerStore.setState({ byId: {} })
    cameras.clear()
    before.clear()
    artifactScrolls.clear()
    return
  }
  if (ids.size === 0) return
  useArtifactViewerStore.setState((s) => {
    let changed = false
    const byId = { ...s.byId }
    for (const id of ids) {
      if (id in byId) {
        delete byId[id]
        changed = true
      }
    }
    return changed ? { byId } : s
  })
  for (const map of [cameras, before]) {
    for (const key of [...map.keys()]) {
      const id = key.slice(0, key.indexOf('\0'))
      if (ids.has(id)) map.delete(key)
    }
  }
  artifactScrolls.clearArtifacts(ids)
}
