// State for the fullscreen preview floating chat overlay: panel display mode, resizable height,
// per-session draft text, and attached code/diff selection context chips.

import { createContext, use } from 'react'
import { create } from 'zustand'
import { panelSession, type SidePane } from './view'

export type PreviewChatMode = 'collapsed' | 'expanded' | 'hidden'

export type PreviewChatDiffSide = 'additions' | 'deletions' | 'mixed'

export interface PreviewChatContext {
  id: string
  /** Relative display path (e.g. `src/relay/reconnect.ts`). */
  path: string
  /** Short file name shown on the compact chip (e.g. `reconnect.ts`). */
  name: string
  /** Whether this context came from a file view or a Git diff view. */
  kind: 'file' | 'diff'
  /** 1-based inclusive line range, or null for rendered prose without line numbers. */
  lines: [number, number] | null
  /** Diff side when selected from a Git diff. */
  diffSide?: PreviewChatDiffSide
  /** Optional hunk header (e.g. `@@ -38,6 +38,11 @@`) for diff context. */
  hunkHeader?: string | null
  /** Selected code or diff excerpt; empty when referencing a whole file. */
  text: string
  /** True when the passage came from rendered Markdown prose. */
  prose?: boolean
}

export type PreviewChatContextInput = Omit<PreviewChatContext, 'id'>

export const MAX_PREVIEW_CHAT_CONTEXTS = 12
export const DEFAULT_PREVIEW_CHAT_HEIGHT = 360
export const MIN_PREVIEW_CHAT_HEIGHT = 240
export const MAX_PREVIEW_CHAT_HEIGHT = 640

export interface PreviewFloatingChatHost {
  active: boolean
  panel: string | null
  sessionId: string | null
}

const INACTIVE_HOST: PreviewFloatingChatHost = {
  active: false,
  panel: null,
  sessionId: null,
}

/** Provided by SidePanelArea so nested file and diff previews know when floating chat is active. */
export const PreviewFloatingChatContext = createContext<PreviewFloatingChatHost>(INACTIVE_HOST)

/** Reads whether the enclosing preview pane currently hosts the fullscreen floating chat. */
export function usePreviewFloatingChat(): PreviewFloatingChatHost {
  return use(PreviewFloatingChatContext)
}

/** Whether a side panel pane supports the fullscreen preview floating chat overlay. */
export function isPreviewChatPane(pane: SidePane | undefined): boolean {
  return pane === 'files' || pane === 'file'
}

/** Returns the session id when fullscreen preview floating chat should mount, else null. */
export function resolvePreviewChatSession(
  panel: string | null,
  pane: SidePane | undefined,
  maximized: boolean,
): string | null {
  if (!maximized || !panel || !isPreviewChatPane(pane)) return null
  return panelSession(panel)
}

interface PreviewChatState {
  modeByPanel: Record<string, PreviewChatMode>
  lastVisibleModeByPanel: Record<string, 'collapsed' | 'expanded'>
  heightByPanel: Record<string, number>
  draftBySession: Record<string, string>
  diffAskDraftByKey: Record<string, string>
  contextsBySession: Record<string, PreviewChatContext[]>
  focusTickBySession: Record<string, number>
}

export const usePreviewChatStore = create<PreviewChatState>(() => ({
  modeByPanel: {},
  lastVisibleModeByPanel: {},
  heightByPanel: {},
  draftBySession: {},
  diffAskDraftByKey: {},
  contextsBySession: {},
  focusTickBySession: {},
}))

let nextContextId = 1

function sameContext(a: PreviewChatContext, b: PreviewChatContextInput): boolean {
  return (
    a.path === b.path &&
    a.kind === b.kind &&
    a.diffSide === b.diffSide &&
    a.hunkHeader === b.hunkHeader &&
    a.text === b.text &&
    a.prose === b.prose &&
    a.lines?.[0] === b.lines?.[0] &&
    a.lines?.[1] === b.lines?.[1]
  )
}

export function setPreviewChatMode(panel: string, mode: PreviewChatMode): void {
  usePreviewChatStore.setState((s) => ({
    modeByPanel: { ...s.modeByPanel, [panel]: mode },
    lastVisibleModeByPanel:
      mode === 'hidden' ? s.lastVisibleModeByPanel : { ...s.lastVisibleModeByPanel, [panel]: mode },
  }))
}

export function togglePreviewChatHidden(panel: string): PreviewChatMode {
  const state = usePreviewChatStore.getState()
  const current = state.modeByPanel[panel] ?? 'collapsed'
  const next: PreviewChatMode =
    current === 'hidden' ? (state.lastVisibleModeByPanel[panel] ?? 'collapsed') : 'hidden'
  setPreviewChatMode(panel, next)
  return next
}

export function setPreviewChatHeight(panel: string, height: number): void {
  const clamped = Math.round(
    Math.max(MIN_PREVIEW_CHAT_HEIGHT, Math.min(MAX_PREVIEW_CHAT_HEIGHT, height)),
  )
  usePreviewChatStore.setState((s) => ({
    heightByPanel: { ...s.heightByPanel, [panel]: clamped },
  }))
}

export function setPreviewChatDraft(sessionId: string, draft: string): void {
  usePreviewChatStore.setState((s) => ({
    draftBySession: { ...s.draftBySession, [sessionId]: draft },
  }))
}

export function setDiffAskDraft(key: string, draft: string): void {
  usePreviewChatStore.setState((s) => ({
    diffAskDraftByKey: { ...s.diffAskDraftByKey, [key]: draft },
  }))
}

export function focusPreviewChat(sessionId: string): void {
  usePreviewChatStore.setState((s) => ({
    focusTickBySession: {
      ...s.focusTickBySession,
      [sessionId]: (s.focusTickBySession[sessionId] ?? 0) + 1,
    },
  }))
}

/**
 * Appends a selected code or diff excerpt as a context chip in the floating chat. Deduplicates
 * identical selections, optionally expands or reveals the floating chat, and focuses its input.
 */
export function addPreviewChatContext(
  sessionId: string,
  input: PreviewChatContextInput,
  options?: {
    panel?: string | null
    expand?: boolean
    focus?: boolean
  },
): { added: boolean; limitReached: boolean } {
  const state = usePreviewChatStore.getState()
  const existing = state.contextsBySession[sessionId] ?? []
  const duplicate = existing.some((item) => sameContext(item, input))
  let nextContexts = existing
  let added = false
  let limitReached = false

  if (!duplicate) {
    if (existing.length >= MAX_PREVIEW_CHAT_CONTEXTS) {
      limitReached = true
    } else {
      const created: PreviewChatContext = {
        ...input,
        id: `pctx-${nextContextId++}`,
      }
      nextContexts = [...existing, created]
      added = true
    }
  }

  const panel = options?.panel ?? null
  const nextModeByPanel = { ...state.modeByPanel }
  const nextVisibleByPanel = { ...state.lastVisibleModeByPanel }
  if (panel) {
    const currentMode = state.modeByPanel[panel] ?? 'collapsed'
    if (options?.expand) {
      nextModeByPanel[panel] = 'expanded'
      nextVisibleByPanel[panel] = 'expanded'
    } else if (currentMode === 'hidden') {
      nextModeByPanel[panel] = 'collapsed'
      nextVisibleByPanel[panel] = 'collapsed'
    }
  }

  const shouldFocus = options?.focus !== false
  usePreviewChatStore.setState({
    contextsBySession: added
      ? { ...state.contextsBySession, [sessionId]: nextContexts }
      : state.contextsBySession,
    modeByPanel: panel ? nextModeByPanel : state.modeByPanel,
    lastVisibleModeByPanel: panel ? nextVisibleByPanel : state.lastVisibleModeByPanel,
    focusTickBySession: shouldFocus
      ? {
          ...state.focusTickBySession,
          [sessionId]: (state.focusTickBySession[sessionId] ?? 0) + 1,
        }
      : state.focusTickBySession,
  })

  return { added, limitReached }
}

export function removePreviewChatContext(sessionId: string, id: string): void {
  usePreviewChatStore.setState((s) => {
    const existing = s.contextsBySession[sessionId]
    if (!existing) return s
    const filtered = existing.filter((item) => item.id !== id)
    return {
      contextsBySession: { ...s.contextsBySession, [sessionId]: filtered },
    }
  })
}

export function clearPreviewChatContexts(sessionId: string): void {
  usePreviewChatStore.setState((s) => {
    if (!s.contextsBySession[sessionId]?.length) return s
    return {
      contextsBySession: { ...s.contextsBySession, [sessionId]: [] },
    }
  })
}

export function resetPreviewChatStore(): void {
  nextContextId = 1
  usePreviewChatStore.setState({
    modeByPanel: {},
    lastVisibleModeByPanel: {},
    heightByPanel: {},
    draftBySession: {},
    diffAskDraftByKey: {},
    contextsBySession: {},
    focusTickBySession: {},
  })
}
