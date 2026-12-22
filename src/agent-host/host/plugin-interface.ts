// The interface as plugins reach it: their entries in content slots, the badges on their pages, and
// which of them is answering a click right now.

import type { PluginClickContract } from '@shared/plugin-slots'
import type { PluginViewActionResult, PluginViewContract } from '@shared/plugin-views'
import { PluginBadgeBoard } from '../plugin-runtime/badges'
import { PluginFrames } from '../plugin-runtime/frames'
import { PluginSlots, slotArtifact, type PluginSlotClick } from '../plugin-runtime/slots'
import { UserActions } from '../plugin-runtime/user-actions'
import type { PluginViews } from '../plugin-runtime/views'
import type { Handlers } from '../rpc'
import type { PluginHostParts } from './plugin-domains'
import { viewContext, viewReader } from './plugin-views'

export class PluginInterface {
  readonly userActions = new UserActions()
  readonly badges: PluginBadgeBoard
  /** The open pages of plugins' own HTML. */
  readonly frames: PluginFrames
  /** What the windows ask of plugins' views, actions and slots. */
  readonly handlers: Pick<Handlers, keyof PluginViewContract | keyof PluginClickContract>
  private readonly slots: PluginSlots

  constructor(
    private readonly parts: () => PluginHostParts,
    views: PluginViews,
  ) {
    this.handlers = {
      'plugins.viewData': ({ pluginId, viewId, params, ...input }, { portId }) =>
        views.data(pluginId, viewId, params ?? {}, input, viewReader(parts().hub, portId)),
      'plugins.viewAction': (
        { pluginId, viewId, params, sessionId, projectPath, ...input },
        { portId },
      ) =>
        this.clicked(pluginId, portId, () =>
          views.act(pluginId, viewId, params ?? {}, input, { sessionId, projectPath }),
        ),
      'plugins.frameOpen': (
        { pluginId, viewId, params, frame, sessionId, projectPath },
        { portId },
      ) =>
        this.frames.open({
          id: frame,
          portId,
          pluginId,
          view: viewId,
          params: params ?? {},
          place: { sessionId, projectPath },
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
      'plugins.badges': () => ({ badges: this.badges.all() }),
    }
    this.frames = new PluginFrames({
      views: (pluginId) => parts().plugins.views(pluginId),
      ask: (...asked) => views.ask(...asked),
      context: (pluginId, place) =>
        viewContext(parts(), parts().plugins.permissionsOf(pluginId), place),
      locale: () => parts().settings.locale,
      open: (portId) => parts().hub.has(portId),
      send: (portIds, event) => parts().hub.send(portIds, event),
    })
    this.badges = new PluginBadgeBoard((badges) =>
      parts().hub.broadcast({ type: 'plugins.badges', badges }),
    )
    this.slots = new PluginSlots({
      slots: (pluginId) => parts().plugins.slots(pluginId),
      views: (pluginId) => parts().plugins.views(pluginId),
      permissions: (pluginId) => parts().plugins.permissionsOf(pluginId),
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
      ask: (...asked) => views.ask(...asked),
      locale: () => parts().settings.locale,
      log: (level, message) => parts().log(level, message),
    })
  }

  /** Runs what answers a click. Only one from a window of the user's lets the script answer it. */
  clicked<T>(pluginId: string, portId: string, answer: () => Promise<T>): Promise<T> {
    return this.parts().hub.isUserPort(portId)
      ? this.userActions.during(pluginId, portId, answer)
      : answer()
  }

  /** Runs an action of a slot the user clicked. */
  run(click: PluginSlotClick, portId: string): Promise<PluginViewActionResult> {
    return this.clicked(click.pluginId, portId, () => this.slots.run(click))
  }
}
