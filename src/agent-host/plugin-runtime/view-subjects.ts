// What a view in a content slot is shown for: a card's place, a file, a code block or a call of one
// of the plugin's own tools. A window only says which; the host checks that the entry takes it and
// reads it itself, so a script gets a file its entry names, and never another's tool call.

import {
  PLUGIN_FILE_BYTES,
  type PluginFilePlace,
  type PluginViewAbout,
  type PluginViewSubject,
} from '@shared/plugin-slot-content'
import { fileFacts, slotShows, type PluginSlotDecl, type PluginSlotId } from '@shared/plugin-slots'
import { pluginToolCallOf, type PluginToolOwner } from '@shared/plugin-tool-call'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import type { PluginActivityFact } from './activity'
import { cutOutput, toolOutputText } from './tool-text'

/** The characters a text takes at most as JSON, well under what may cross to a plugin at once. */
const TEXT_ROOM = 800_000
/** A call's arguments past this are not given: they are the tool's own, which its script saw. */
const INPUT_ROOM = 100_000

const SLOTS: Readonly<Record<PluginViewAbout['kind'], readonly PluginSlotId[]>> = {
  card: ['overview.card', 'usage.card'],
  file: ['file.preview'],
  code: ['code.fence'],
  tool: ['thread.tool-card'],
}

export interface ViewSubjectDeps {
  slots(pluginId: string): PluginSlotDecl[]
  /** The tools of the plugins that are on, in the order the service lists them. */
  tools(): readonly PluginToolOwner[]
  /** A file of a folder the user has open, or why there is none. */
  file(
    about: Extract<PluginViewAbout, { kind: 'file' }>,
    pluginId: string,
  ): Promise<SubjectFile | null>
  entry(sessionId: string, entryId: string): Promise<ThreadEntry | null>
  record(pluginId: string, fact: PluginActivityFact): void
}

/** A file as the host read it: its text, its bytes, or neither for one too large. */
export interface SubjectFile {
  /** Where it is, for the plugin's activity: its project and the path in it, as `files.*` say it. */
  at: string
  /** The same place, as `files.*` take it; left out where they could not reach it. */
  place?: PluginFilePlace
  size: number
  text?: string
  bytes?: Buffer
}

/** The start of a text that takes at most this many characters as JSON. */
export function fitted(text: string, room: number): string {
  let out = text.slice(0, room)
  for (;;) {
    const size = JSON.stringify(out).length
    if (size <= room) break
    out = out.slice(0, Math.floor((out.length * room) / size))
  }
  return out.length === text.length ? out : out.replace(/[\ud800-\udbff]$/, '')
}

const STATUS: Readonly<
  Record<ToolEntry['status'], NonNullable<PluginViewSubject['tool']>['status']>
> = {
  pending: 'running',
  in_progress: 'running',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
}

export class ViewSubjects {
  constructor(private readonly deps: ViewSubjectDeps) {}

  /**
   * What a view is shown for, as its script is told; null when it is gone, or when no entry of the
   * plugin holds this view for it.
   */
  async of(
    pluginId: string,
    viewId: string,
    about: PluginViewAbout,
  ): Promise<PluginViewSubject | null> {
    const entry = this.deps.slots(pluginId).find((item) => item.id === about.entry)
    if (!entry || entry.view !== viewId || !SLOTS[about.kind].includes(entry.slot)) return null
    const subject: PluginViewSubject = { slot: entry.slot, id: entry.id }
    switch (about.kind) {
      case 'card':
        return subject
      case 'code': {
        const { language, code } = about
        return slotShows(entry, { languages: language })
          ? { ...subject, code: { language, text: code } }
          : null
      }
      case 'file': {
        const name = about.path.slice(about.path.lastIndexOf('/') + 1)
        if (!slotShows(entry, fileFacts(name))) return null
        const read = await this.deps.file(about, pluginId)
        if (!read) return null
        this.deps.record(pluginId, { kind: 'file-read', target: read.at, received: read.size })
        const file: NonNullable<PluginViewSubject['file']> = {
          name,
          path: about.path,
          size: read.size,
          ...(read.place ? { at: read.place } : {}),
        }
        if (read.text !== undefined) {
          file.text = fitted(read.text, TEXT_ROOM)
          if (file.text.length < read.text.length) file.cut = true
        } else if (read.bytes && read.bytes.length <= PLUGIN_FILE_BYTES) {
          file.base64 = read.bytes.toString('base64')
        }
        return { ...subject, file }
      }
      case 'tool': {
        const call = await this.deps.entry(about.sessionId, about.callId)
        if (call?.kind !== 'tool') return null
        const ran = pluginToolCallOf(call, this.deps.tools())
        if (ran?.pluginId !== pluginId || !slotShows(entry, { tools: ran.tool })) return null
        const status = STATUS[call.status]
        const small = JSON.stringify(ran.input).length <= INPUT_ROOM
        const tool: NonNullable<PluginViewSubject['tool']> = {
          name: ran.tool,
          input: small ? ran.input : {},
          status,
        }
        if (status !== 'running') {
          tool.output = fitted(cutOutput(toolOutputText(call.content), TEXT_ROOM / 2), TEXT_ROOM)
        }
        return { ...subject, tool }
      }
    }
  }
}
