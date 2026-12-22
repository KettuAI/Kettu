// Running an action a plugin put into a content slot, when the user clicks it. The script is told
// only what was clicked: the text, the artifact or the page, which the host reads itself wherever
// it can instead of taking the window's word for it, and the session only for a plugin that may see
// sessions. What it answers is a notice, an error or one of its own views to open.

import { CANVAS_FILE } from '@shared/canvas-doc'
import {
  PLUGIN_SLOT_EVENT,
  slotArtifactType,
  slotHolds,
  slotTrigger,
  type PluginSlotDecl,
  type PluginSlotId,
  type PluginSlotRunRequest,
  type PluginSlotSubject,
} from '@shared/plugin-slots'
import type { PluginViewActionResult, PluginViewDecl } from '@shared/plugin-views'
import type { PluginDeadline } from '@shared/plugin-host'
import type { FoundVersion } from '../artifacts/store'
import type { PluginSessionInfo } from './session-info'
import { parseActionResult, ViewDataError } from './view-data'
import { cut, silence, type Asked } from './views'

const NO_LISTENER = `No listener of ${PLUGIN_SLOT_EVENT} answered`

/** What each slot's action is clicked on. */
const SUBJECTS: Partial<Record<PluginSlotId, PluginSlotSubject['kind']>> = {
  'message.action': 'text',
  'artifact.action': 'artifact',
  'browser.action': 'page',
}

export interface PluginSlotsDeps {
  /** The entries of a plugin that is installed and on; none for one that is off. */
  slots(pluginId: string): PluginSlotDecl[]
  views(pluginId: string): PluginViewDecl[]
  permissions(pluginId: string): readonly string[]
  /** An artifact of the user's, or null when there is none of that id. */
  artifact(id: string): Promise<{ title: string; type: string } | null>
  /** What a plugin with these permissions may see of a session; null for one it may not. */
  session(id: string, permissions: readonly string[]): Promise<PluginSessionInfo | null>
  ask(
    pluginId: string,
    trigger: string,
    event: string,
    payload: unknown,
    deadline?: PluginDeadline,
  ): Promise<Asked>
  locale(): string
  log(level: 'info' | 'warn', message: string): void
}

export interface PluginSlotClick {
  pluginId: string
  entryId: string
  subject: PluginSlotSubject
  /** The session it was clicked in, when it was in one. */
  sessionId?: string
}

const NOT_FOUND: PluginViewActionResult = { ok: false, error: { code: 'not_found' } }

export class PluginSlots {
  constructor(private readonly deps: PluginSlotsDeps) {}

  async run({
    pluginId,
    entryId,
    subject,
    sessionId,
  }: PluginSlotClick): Promise<PluginViewActionResult> {
    const { deps } = this
    const entry = deps.slots(pluginId).find((item) => item.id === entryId)
    if (!entry || slotHolds(entry.slot) !== 'action' || SUBJECTS[entry.slot] !== subject.kind) {
      return NOT_FOUND
    }
    const about = await this.about(subject)
    if (about === null) return NOT_FOUND
    const request: PluginSlotRunRequest = {
      slot: entry.slot,
      id: entry.id,
      locale: deps.locale(),
      ...about,
    }
    const permissions = deps.permissions(pluginId)
    if (sessionId !== undefined && permissions.includes('sessions.summary')) {
      const session = await deps.session(sessionId, permissions)
      if (session) request.session = session
    }
    const trigger = slotTrigger(entry.id)
    const asked = await deps.ask(pluginId, trigger, PLUGIN_SLOT_EVENT, request, 'action')
    if (!asked.ok) return asked
    if (asked.reply.answers.length === 0) {
      return { ok: false, error: silence(asked.reply, NO_LISTENER) }
    }
    try {
      const views = deps.views(pluginId).filter((view) => !view.page)
      return parseActionResult(
        asked.reply.answers.find((item) => item !== null && item !== undefined),
        { views: new Set(views.map((view) => view.id)) },
      )
    } catch (error) {
      if (!(error instanceof ViewDataError)) throw error
      deps.log('warn', `${pluginId} answered the action ${entry.id} badly: ${error.message}`)
      return { ok: false, error: { code: 'invalid', detail: cut(error.message) } }
    }
  }

  /** What the script is told of what was clicked; null when it is gone. */
  private async about(
    subject: PluginSlotSubject,
  ): Promise<Pick<PluginSlotRunRequest, 'text' | 'cut' | 'artifact' | 'page'> | null> {
    switch (subject.kind) {
      case 'text':
        return { text: subject.text, ...(subject.cut ? { cut: true } : {}) }
      case 'page':
        return { page: { url: subject.url, title: subject.title } }
      case 'artifact': {
        const artifact = await this.deps.artifact(subject.id)
        return artifact && { artifact: { id: subject.id, ...artifact } }
      }
    }
  }
}

/** An artifact as an action is told of it. */
export function slotArtifact(found: FoundVersion): { title: string; type: string } {
  const canvas = found.files.some((file) => file.path === CANVAS_FILE)
  return {
    title: found.artifact.title,
    type: slotArtifactType(found.type?.name ?? null, canvas),
  }
}
