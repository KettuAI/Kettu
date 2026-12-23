// The interface as plugins reach it: their entries in content slots, the badges and lines they show,
// and which of them is answering a click right now.

import type { PluginClickContract, PluginSlotRunResult } from '@shared/plugin-slot-content'
import type { PluginViewContract } from '@shared/plugin-views'
import { PluginBadgeBoard } from '../plugin-runtime/badges'
import { PluginFrames } from '../plugin-runtime/frames'
import { PATHS_PERMISSION } from '../plugin-runtime/session-info'
import { PluginItemBoard } from '../plugin-runtime/slot-items'
import { PluginSlots, slotArtifact, type PluginSlotClick } from '../plugin-runtime/slots'
import { UserActions } from '../plugin-runtime/user-actions'
import type { PluginViews } from '../plugin-runtime/views'
import type { Handlers } from '../rpc'
import type { PluginHostParts } from './plugin-domains'
import { viewContext, viewReader } from './plugin-views'

export class PluginInterface {
  /** What the plugin API reaches of it. */
  readonly shown: Pick<PluginHostParts, 'userActions' | 'badges' | 'items'>
  /** The open pages of plugins' own HTML. */
  readonly frames: PluginFrames
  /** What the windows ask of plugins' views, actions and slots. */
  readonly handlers: Pick<Handlers, keyof PluginViewContract | keyof PluginClickContract>
  private readonly slots: PluginSlots

  constructor(
    private readonly parts: () => PluginHostParts,
    views: PluginViews,
  ) {
    const badges = new PluginBadgeBoard((all) =>
      parts().hub.broadcast({ type: 'plugins.badges', badges: all }),
    )
    const items = new PluginItemBoard((pluginId, entryId, sessionId, shows, again) =>
      parts().hub.broadcast({
        type: 'plugins.items',
        pluginId,
        entryId,
        sessionId,
        shows,
        ...(again ? { again } : {}),
      }),
    )
    this.shown = { userActions: new UserActions(), badges, items }
    this.slots = this.createSlots(views)
    const { slots } = this
    this.handlers = {
      'plugins.viewData': ({ pluginId, viewId, params, ...input }, { portId }) =>
        views.data(pluginId, viewId, params ?? {}, input, viewReader(parts().hub, portId)),
      'plugins.viewAction': (
        { pluginId, viewId, params, sessionId, projectPath, about, ...input },
        { portId },
      ) =>
        this.clicked(pluginId, portId, () =>
          views.act(pluginId, viewId, params ?? {}, input, { sessionId, projectPath, about }),
        ),
      'plugins.frameOpen': (
        { pluginId, viewId, params, frame, sessionId, projectPath, about },
        { portId },
      ) =>
        this.frames.open({
          id: frame,
          portId,
          pluginId,
          view: viewId,
          params: params ?? {},
          place: { sessionId, projectPath, about },
        }),
      'plugins.frameSay': ({ frame, message, clicked }, { portId }) => {
        const say = () => this.frames.say(frame, portId, message)
        const pluginId = clicked ? this.frames.pluginOf(frame, portId) : null
        return pluginId === null ? say() : this.clicked(pluginId, portId, say)
      },
      'plugins.frameLog': ({ frame, text }, { portId }) => {
        const pluginId = this.frames.pluginOf(frame, portId)
        if (pluginId !== null) views.tell(pluginId, `Page: ${text}`)
      },
      'plugins.frameClose': ({ frame }, { portId }) => this.frames.close(frame, portId),
      'plugins.actionRun': ({ pluginId, actionId, ...place }, { portId }) =>
        this.clicked(pluginId, portId, () => views.run(pluginId, actionId, place)),
      'plugins.slotRun': (click, { portId }) => this.run(click, portId),
      'plugins.slotItems': ({ pluginId, entryId, sessionId, fresh }) =>
        slots.items(pluginId, entryId, sessionId, fresh),
      'plugins.placed': ({ slot }) => ({ entries: slots.placed(slot) }),
      'plugins.slotSearch': ({ pluginId, entryId, query }) =>
        slots.search(pluginId, entryId, query),
      'plugins.slotExport': ({ pluginId, entryId, ...given }) =>
        slots.export(pluginId, entryId, given),
      'plugins.badges': () => ({ badges: badges.all() }),
    }
    this.frames = new PluginFrames({
      views: (pluginId) => parts().plugins.views(pluginId),
      ask: (...asked) => views.ask(...asked),
      context: (pluginId, place) =>
        viewContext(parts(), parts().plugins.permissionsOf(pluginId), place),
      subject: (...asked) => views.subject(...asked),
      locale: () => parts().settings.locale,
      open: (portId) => parts().hub.has(portId),
      send: (portIds, event) => parts().hub.send(portIds, event),
    })
  }

  private createSlots(views: PluginViews): PluginSlots {
    const { parts } = this
    return new PluginSlots({
      slots: (pluginId) => parts().plugins.slots(pluginId),
      views: (pluginId) => parts().plugins.views(pluginId),
      permissions: (pluginId) => parts().plugins.permissionsOf(pluginId),
      plugins: () => {
        const { plugins, settings } = parts()
        return plugins.scripts().map(({ id }) => ({
          id,
          title: plugins.infoOf(id, settings.locale)?.title ?? id,
        }))
      },
      artifact: async (id) => {
        const found = await parts()
          .artifacts.get(id)
          .catch(() => null)
        return found && slotArtifact(found)
      },
      session: async (id, permissions) => {
        const { sessions, sessionInfos } = parts()
        const summary = sessions.pluginSessions.get(id)
        return summary && sessionInfos.one(summary, permissions)
      },
      project: async (path, permissions) => {
        const { projects, projectRefs } = parts()
        const folder = projects.find(path)?.path
        if (folder === undefined) return null
        const { projectKey, projectName } = await projectRefs.one(folder)
        if (projectKey === null) return null
        const paths = permissions.includes(PATHS_PERMISSION)
        return { projectKey, projectName, ...(paths ? { projectPath: folder } : {}) }
      },
      ask: (...asked) => views.ask(...asked),
      board: this.shown.items,
      locale: () => parts().settings.locale,
      log: (level, message) => parts().log(level, message),
    })
  }

  localeChanged(): void {
    this.shown.items.forgetAnswers()
  }

  /** Runs what answers a click. Only one from a window of the user's lets the script answer it. */
  clicked<T>(pluginId: string, portId: string, answer: () => Promise<T>): Promise<T> {
    return this.parts().hub.isUserPort(portId)
      ? this.shown.userActions.during(pluginId, portId, answer)
      : answer()
  }

  /** Runs what the user clicked of an entry. */
  run(click: PluginSlotClick, portId: string): Promise<PluginSlotRunResult> {
    return this.clicked(click.pluginId, portId, () => this.slots.run(click))
  }
}
