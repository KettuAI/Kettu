// The open pages of plugins' `custom` views, and what they and their scripts say to each other. A
// window opens a page here by an id it made up, bound to the window, the plugin and the view, so
// whatever comes from the page reaches that plugin's script alone, and a script reaches only pages
// of its own plugin.

import type { HostEvent } from '@shared/agent-host'
import type { Locale } from '@shared/locale'
import { Bucket } from '@shared/plugin-frame/bucket'
import { PLUGIN_FRAME_LIMITS } from '@shared/plugin-frame/policy'
import { PLUGIN_ACTION_TIMEOUT_MS } from '@shared/plugin-host'
import {
  viewTrigger,
  type PluginFrameMessage,
  type PluginFrameSaid,
  type PluginViewContext,
  type PluginViewDecl,
  type PluginViewParams,
  type PluginViewPlace,
} from '@shared/plugin-views'
import type { PluginViewSubject } from '@shared/plugin-slot-content'
import { silence, type PluginViews } from './views'

const NO_LISTENER = 'No listener of ui.message took the message'
/** Messages of one page its script may have not answered yet. */
const UNANSWERED = 100

export interface PluginFramesDeps {
  /** The views of a plugin that is installed and on. */
  views(pluginId: string): PluginViewDecl[]
  ask: PluginViews['ask']
  context(pluginId: string, place: PluginViewPlace): Promise<PluginViewContext | null>
  subject: PluginViews['subject']
  /** The language set on this host, for a window that did not say its own. */
  locale(): Locale
  open(portId: string): boolean
  send(portIds: string[], event: HostEvent): void
  /** Max time one message may hold a page's delivery queue before timing out. */
  timeoutMs?: number
}

export interface OpenFrame {
  id: string
  portId: string
  pluginId: string
  view: string
  params: PluginViewParams
  place: PluginViewPlace
}

interface Frame extends OpenFrame {
  /** What the page is shown for, read once: a window opens a new page when that changes. */
  subject?: Promise<{ subject?: PluginViewSubject } | null>
  unanswered: number
  /** The last message on its way to the script, which the next one follows. */
  last: Promise<unknown>
}

const GONE: PluginFrameSaid = { ok: false, error: { code: 'not_found' } }
const TIMEOUT: PluginFrameSaid = { ok: false, error: { code: 'timeout' } }

/** Runs `work` up to `ms`, returning `timedOut` and running `onTimeout` if it stalls. */
function within<T>(
  work: () => Promise<T>,
  ms: number,
  timedOut: T,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      onTimeout?.()
      resolve(timedOut)
    }, ms)
    timer.unref?.()
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(value)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(error)
        },
      )
  })
}

export class PluginFrames {
  private readonly frames = new Map<string, Frame>()
  /** What each plugin's script may still say, in characters. */
  private readonly rooms = new Map<string, Bucket>()
  private readonly timeoutMs: number

  constructor(private readonly deps: PluginFramesDeps) {
    this.timeoutMs = deps.timeoutMs ?? PLUGIN_ACTION_TIMEOUT_MS
  }

  open(frame: OpenFrame): void {
    for (const [id, { portId }] of this.frames) if (!this.deps.open(portId)) this.frames.delete(id)
    if (!this.declares(frame)) throw new Error(`${frame.view} is no page of ${frame.pluginId}`)
    const taken = this.frames.get(frame.id)
    // A window says again which pages it has once it is connected again.
    if (taken?.portId === frame.portId) return
    if (taken) throw new Error('The frame id is taken')
    this.frames.set(frame.id, { ...frame, unanswered: 0, last: Promise.resolve() })
  }

  close(id: string, portId: string): void {
    if (this.frames.get(id)?.portId === portId) this.frames.delete(id)
  }

  /** The plugin of a page the window has open. */
  pluginOf(id: string, portId: string): string | null {
    const frame = this.frames.get(id)
    return frame?.portId === portId ? frame.pluginId : null
  }

  /** Tells the script what one of its pages said, in the order the page said it. */
  async say(
    id: string,
    portId: string,
    message: string,
    locale: Locale = this.deps.locale(),
  ): Promise<PluginFrameSaid> {
    const frame = this.frames.get(id)
    if (frame?.portId !== portId || !this.declares(frame)) return GONE
    if (frame.unanswered >= UNANSWERED) {
      const detail = `The script has not answered ${UNANSWERED} messages of this page`
      return { ok: false, error: { code: 'failed', detail } }
    }
    const { pluginId, view, params, place } = frame
    const told: Omit<PluginFrameMessage, 'context'> = {
      view,
      params,
      locale,
      frame: id,
      message: JSON.parse(message) as unknown,
    }
    frame.unanswered += 1
    const previous = frame.last
    const deliver = previous.then(async (): Promise<PluginFrameSaid> => {
      if (this.frames.get(id) !== frame || !this.declares(frame)) return GONE
      let createdSubject: Promise<{ subject?: PluginViewSubject } | null> | undefined
      let subjectSettled = false
      return within(
        async (): Promise<PluginFrameSaid> => {
          const context = this.deps.context(pluginId, place)
          let about = frame.subject
          if (!about) {
            about = this.deps.subject(pluginId, view, place)
            frame.subject = about
            createdSubject = about
          }
          let beside: PluginViewContext | null
          let subject: { subject?: PluginViewSubject } | null
          try {
            ;[beside, subject] = await Promise.all([context, about])
            subjectSettled = true
          } catch (error) {
            if (createdSubject && frame.subject === createdSubject) delete frame.subject
            throw error
          }
          if (!subject) {
            if (frame.subject === about) delete frame.subject
            return GONE
          }
          if (this.frames.get(id) !== frame || !this.declares(frame)) return GONE
          const asked = await this.deps.ask(
            pluginId,
            viewTrigger(view),
            'ui.message',
            { ...told, ...subject, ...(beside ? { context: beside } : {}) },
            'action',
          )
          if (!asked.ok) return asked
          const { reply } = asked
          const heard = reply.answers.length > 0
          return heard ? { ok: true } : { ok: false, error: silence(reply, NO_LISTENER) }
        },
        this.timeoutMs,
        TIMEOUT,
        () => {
          if (!subjectSettled && createdSubject && frame.subject === createdSubject) {
            delete frame.subject
          }
        },
      )
    })
    frame.last = deliver.then(
      () => undefined,
      () => undefined,
    )
    try {
      return await deliver
    } finally {
      frame.unanswered -= 1
    }
  }

  /** Says something to the plugin's open pages that match, and how many there are. */
  tell(pluginId: string, message: string, to: { view?: string; frame?: string }): number {
    const byPort = new Map<string, string[]>()
    let count = 0
    for (const frame of this.frames.values()) {
      if (frame.pluginId !== pluginId || !this.deps.open(frame.portId)) continue
      if (to.frame !== undefined && frame.id !== to.frame) continue
      if (to.view !== undefined && frame.view !== to.view) continue
      byPort.set(frame.portId, [...(byPort.get(frame.portId) ?? []), frame.id])
      count += 1
    }
    if (count === 0) return 0
    const { charsPerSecond } = PLUGIN_FRAME_LIMITS
    const room = this.rooms.get(pluginId) ?? new Bucket(charsPerSecond, 2 * charsPerSecond)
    this.rooms.set(pluginId, room)
    if (!room.take(message.length * byPort.size)) {
      throw new Error('Too much was said to the pages in a moment; wait a second and try again')
    }
    for (const [portId, frames] of byPort) {
      this.deps.send([portId], { type: 'plugins.frameTold', frames, message })
    }
    return count
  }

  /** The script stopped. Its pages stay while the plugin is on: the next message starts it again. */
  stopped(pluginId: string): void {
    this.rooms.delete(pluginId)
    for (const [id, frame] of this.frames) {
      if (frame.pluginId === pluginId && !this.declares(frame)) this.frames.delete(id)
    }
  }

  private declares({ pluginId, view }: Pick<OpenFrame, 'pluginId' | 'view'>): boolean {
    return this.deps.views(pluginId).some((item) => item.id === view && item.kind === 'custom')
  }
}
