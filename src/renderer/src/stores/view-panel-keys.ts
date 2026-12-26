// Pure string-key helpers for side panels (New session drafts, task pages, Bot pages, and sessions).

import { DRAFT_BROWSER_PREFIX } from '@shared/browser'
import { hostOfPath } from '@renderer/lib/host-paths'

export const NEW_SESSION_PANEL = DRAFT_BROWSER_PREFIX
export const NEW_SESSION_NO_PROJECT_PANEL = `${NEW_SESSION_PANEL}no-project:`
export const LOCAL_PANEL_HOST = 'local'
export const TASK_PANEL = 'task:'
export const BOT_PANEL = 'bot:'

/** The key of New session's side panel in a project, which passes to the session it creates. */
export function newSessionPanel(projectPath: string): string {
  return `${NEW_SESSION_PANEL}${projectPath}`
}

/** The key of New session's side panel when no project is chosen on `hostId` (local by default). */
export function newSessionNoProjectPanel(hostId?: string | null): string {
  return `${NEW_SESSION_NO_PROJECT_PANEL}${hostId || LOCAL_PANEL_HOST}`
}

/** Whether `panel` belongs to a New session draft screen rather than an existing session. */
export function isNewSessionPanel(panel: string): boolean {
  return panel.startsWith(NEW_SESSION_PANEL)
}

/** Whether `panel` belongs to a New session draft screen without a selected project folder. */
export function isNewSessionNoProjectPanel(panel: string): boolean {
  return panel.startsWith(NEW_SESSION_NO_PROJECT_PANEL)
}

/** The project path encoded in a New session side panel key, or null for project-less or other panels. */
export function newSessionPanelPath(panel: string): string | null {
  if (!panel.startsWith(NEW_SESSION_PANEL) || isNewSessionNoProjectPanel(panel)) return null
  return panel.slice(NEW_SESSION_PANEL.length)
}

/** The host id encoded in a New session panel key (null for this computer), or null for other panels. */
export function newSessionPanelHost(panel: string): string | null {
  if (isNewSessionNoProjectPanel(panel)) {
    const host = panel.slice(NEW_SESSION_NO_PROJECT_PANEL.length)
    return !host || host === LOCAL_PANEL_HOST ? null : host
  }
  const path = newSessionPanelPath(panel)
  return path ? hostOfPath(path) : null
}

/** Whether `panel` is backed by a project folder (false for project-less New session drafts). */
export function hasPanelProject(panel: string | null | undefined): boolean {
  return !!panel && !isNewSessionNoProjectPanel(panel)
}

/** Whether `panel` belongs to a task page rather than a session or New session screen. */
export function isTaskPanel(panel: string): boolean {
  return panel.startsWith(TASK_PANEL)
}

/** The session a panel belongs to; null for New session's, task pages' and Bot pages' own. */
export function panelSession(panel: string): string | null {
  return panel.startsWith(NEW_SESSION_PANEL) ||
    panel.startsWith(TASK_PANEL) ||
    panel.startsWith(BOT_PANEL)
    ? null
    : panel
}

/**
 * The browser context key owned by `panel`: a session id for persisted sessions, the draft panel
 * key itself for a New session draft screen, or null for task/Bot pre-session panels.
 */
export function panelBrowserSession(panel: string | null): string | null {
  if (!panel) return null
  return panelSession(panel) ?? (isNewSessionPanel(panel) ? panel : null)
}

/** The side panel of a Bot's page before its main chat exists; after that it is the chat's own. */
export function botPanel(botId: string): string {
  return `${BOT_PANEL}${botId}`
}

/** The Bot a `botPanel` key belongs to, or null for any other panel. */
export function botOfPanel(panel: string): string | null {
  return panel.startsWith(BOT_PANEL) ? panel.slice(BOT_PANEL.length) : null
}
