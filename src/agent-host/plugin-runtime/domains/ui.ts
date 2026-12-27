// What a script may ask of Kettu's interface: a short notice, one of its own views, a badge on one
// of its pages, the line an entry of its shows, a message to its own open pages, and, only as the answer to a user's click, another
// session or an artifact. None of it needs a permission, since none of it reads anything, and none
// of it takes the screen unasked.

import { PLUGIN_FRAME_LIMITS } from '@shared/plugin-frame/policy'
import {
  PLACED_SLOTS,
  type PluginPlacedSlot,
  type PluginSlotItems,
} from '@shared/plugin-slot-content'
import {
  slotHolds,
  PLUGIN_SLOT_LIMITS,
  type PluginSlotDecl,
  type PluginUiRequest,
} from '@shared/plugin-slots'
import {
  PLUGIN_FRAME_ID,
  PLUGIN_VIEW_ID,
  PLUGIN_VIEW_TONES,
  type PluginViewTone,
} from '@shared/plugin-views'
import { usableWorkflow } from '@shared/workflow'
import type { PluginHostParts } from '../../host/plugin-domains'
import { isAbsolutePath, pathKey } from '../../paths'
import { oneOf, options, text, uiCompose } from '../args'
import type { PluginDomain } from '../call'
import { Paced } from '../paced'
import { PATHS_PERMISSION } from '../session-info'
import { parseItems, parseRefresh } from '../slot-items'
import { parseParams } from '../view-data'

/** A plugin's notices reach the windows this far apart; of more in between, the last one does. */
const TOAST_EVERY_MS = 1_000
const ID_CHARS = 200

function clickNeeded(call: string): Error {
  return new Error(
    `${call} works only as the answer to a user's click: call it from your listener of ` +
      'slot.run, view.action, action.run or ui.message, once for each click',
  )
}

/** Resolves a project ref for `ui.compose`, rejecting unavailable, archived, or unknown targets. */
async function resolveComposeProject(
  ref: string,
  permissions: readonly string[],
  {
    platform,
    projects,
    projectRefs,
  }: Pick<PluginHostParts, 'platform' | 'projects' | 'projectRefs'>,
): Promise<string> {
  const list = projects.list()
  let found: (typeof list)[number] | undefined
  if (isAbsolutePath(ref, platform)) {
    if (!permissions.includes(PATHS_PERMISSION)) {
      throw new Error('A project path needs the permission projects.paths; pass projectKey instead')
    }
    const record = projects.find(ref)
    if (record) {
      const targetKey = pathKey(record.path, platform)
      found = list.find((item) => pathKey(item.path, platform) === targetKey)
    }
    if (!found) {
      throw new Error(
        `${ref.slice(0, ID_CHARS)} is not one of the user's projects on this computer`,
      )
    }
  } else {
    const refs = await projectRefs.of(list.map((item) => item.path))
    const at = refs.findIndex((known) => known.projectKey === ref)
    if (at < 0) throw new Error(`No project here has the key ${ref.slice(0, ID_CHARS)}`)
    found = list[at]!
  }
  if (found.archivedAt !== null) throw new Error('That project is archived')
  if (found.missing) {
    throw new Error('The folder of that project is not available on this computer')
  }
  return found.path
}

export function uiDomain(parts: () => PluginHostParts): PluginDomain {
  const toasts = new Paced(TOAST_EVERY_MS)
  const send = (pluginId: string, portId: string | null, request: PluginUiRequest): void => {
    const { hub, plugins } = parts()
    hub.send(portId === null ? hub.interactivePorts() : [portId], {
      type: 'plugins.ui',
      pluginId,
      title: plugins.titleOf(pluginId) ?? pluginId,
      request,
    })
  }
  /** The entry of the plugin's slots a script names. */
  const entryOf = (pluginId: string, given: unknown): PluginSlotDecl => {
    const id = text({ entry: given }, 'entry', 40)
    const entry = parts()
      .plugins.slots(pluginId)
      .find((item) => item.id === id)
    if (!entry) throw new Error(`${id} is not an entry of this plugin's slots`)
    return entry
  }
  return {
    calls: {
      'ui.toast': {
        permission: null,
        run: ({ pluginId }, [given, tone]) => {
          const line = text({ text: given }, 'text', PLUGIN_SLOT_LIMITS.toast)
          const request: PluginUiRequest = {
            kind: 'toast',
            text: line.replace(/\s+/g, ' ').trim(),
            tone:
              oneOf<PluginViewTone>({ tone: tone ?? undefined }, 'tone', PLUGIN_VIEW_TONES) ??
              'neutral',
          }
          const portId = parts().userActions.latest(pluginId)
          toasts.run(pluginId, () => send(pluginId, portId, request))
          return null
        },
      },
      'ui.openView': {
        permission: null,
        run: ({ pluginId }, [view, given]) => {
          const views = parts()
            .plugins.views(pluginId)
            .filter((item) => !item.page)
          if (typeof view !== 'string' || !PLUGIN_VIEW_ID.test(view)) {
            throw new Error('view must be the id of a view of this plugin')
          }
          if (!views.some((item) => item.id === view)) {
            throw new Error(`${view} is not a view this plugin declares outside its own page`)
          }
          const params = parseParams(given ?? undefined, 'params')
          const portId = parts().userActions.take(pluginId)
          send(pluginId, portId, {
            kind: 'view',
            view,
            ...(Object.keys(params).length > 0 ? { params } : {}),
            clicked: portId !== null,
          })
          return { opened: portId !== null }
        },
      },
      'ui.postMessage': {
        permission: null,
        run: ({ pluginId }, [message, given]) => {
          const json = JSON.stringify(message ?? null)
          if (json.length > PLUGIN_FRAME_LIMITS.message) {
            throw new Error('The message is larger than 1 MB')
          }
          const { view, frame } = options(given, ['view', 'frame'])
          if (view !== undefined) {
            const { plugins } = parts()
            if (typeof view !== 'string' || !PLUGIN_VIEW_ID.test(view)) {
              throw new Error('view must be the id of a view of this plugin')
            }
            const custom = plugins.views(pluginId).filter((item) => item.kind === 'custom')
            if (!custom.some((item) => item.id === view)) {
              throw new Error(`${view} is not a custom view of this plugin`)
            }
          }
          if (frame !== undefined && (typeof frame !== 'string' || !PLUGIN_FRAME_ID.test(frame))) {
            throw new Error('frame must be the frame of a ui.message')
          }
          return parts().pluginFrames.tell(pluginId, json, { view, frame })
        },
      },
      'ui.setBadge': {
        permission: null,
        run: ({ pluginId }, [entry, value]) => {
          const { id, slot } = entryOf(pluginId, entry)
          if (slot !== 'sidebar.page') {
            throw new Error(`${id} is in ${slot}, which shows no badge: only sidebar.page does`)
          }
          const max = PLUGIN_SLOT_LIMITS.badge
          const counts = typeof value === 'number' && Number.isInteger(value) && value >= 0
          if (value !== null && value !== true && !(counts && value <= max)) {
            throw new Error(
              `The badge must be a whole number from 0 to ${max}, true for a dot, or null for none`,
            )
          }
          parts().badges.set(pluginId, id, value === 0 ? null : value)
          return null
        },
      },
      'ui.setItem': {
        permission: null,
        run: ({ pluginId, permissions }, [given, value, more]) => {
          const { items, plugins, sessions } = parts()
          const { id, slot } = entryOf(pluginId, given)
          if (slotHolds(slot) !== 'item') {
            throw new Error(`${id} is in ${slot}, which shows no line its script sets`)
          }
          const { session, refreshSeconds } = options(more, ['session', 'refreshSeconds'])
          if (session !== undefined) {
            if (PLACED_SLOTS.includes(slot as PluginPlacedSlot)) {
              throw new Error(`${slot} is not in a session, so it takes no session`)
            }
            if (!permissions.includes('sessions.summary')) {
              throw new Error('session needs the permission sessions.summary')
            }
            const known = text({ session }, 'session', ID_CHARS)
            if (!sessions.pluginSessions.get(known)) throw new Error(`There is no session ${known}`)
          }
          const views = plugins.views(pluginId).filter((view) => !view.page)
          const shows: PluginSlotItems = {
            items: parseItems(slot, value, { views: new Set(views.map((view) => view.id)) }),
          }
          const refresh = parseRefresh(refreshSeconds)
          if (refresh !== undefined) shows.refreshSeconds = refresh
          items.set(pluginId, id, (session as string | undefined) ?? null, shows)
          return null
        },
      },
      'ui.focusSession': {
        permission: null,
        run: ({ pluginId }, [given]) => {
          const { sessions, userActions } = parts()
          const id = text({ id: given }, 'id', ID_CHARS)
          if (userActions.latest(pluginId) === null) throw clickNeeded('ui.focusSession')
          if (!sessions.pluginSessions.get(id)) throw new Error(`There is no session ${id}`)
          send(pluginId, userActions.take(pluginId), { kind: 'session', sessionId: id })
          return null
        },
      },
      'ui.openArtifact': {
        permission: null,
        run: async ({ pluginId }, [given]) => {
          const { artifacts, userActions } = parts()
          const id = text({ id: given }, 'id', ID_CHARS)
          if (userActions.latest(pluginId) === null) throw clickNeeded('ui.openArtifact')
          const found = await artifacts.get(id).catch(() => null)
          if (!found) throw new Error(`There is no artifact ${id}`)
          const portId = userActions.take(pluginId)
          if (portId === null) throw clickNeeded('ui.openArtifact')
          send(pluginId, portId, { kind: 'artifact', artifactId: id })
          return null
        },
      },
      'ui.compose': {
        permission: null,
        run: async ({ pluginId, permissions }, [given]) => {
          const { text: draftText, project, workflowId, focus } = uiCompose(given)
          const hostParts = parts()
          const { settings, userActions, workflows } = hostParts
          if (userActions.latest(pluginId) === null) throw clickNeeded('ui.compose')
          let projectPath: string | null | undefined
          if (project === null) {
            projectPath = null
          } else if (project !== undefined) {
            projectPath = await resolveComposeProject(project, permissions, hostParts)
          }
          if (workflowId !== undefined) {
            if (settings.workflow.enabled === false) {
              throw new Error('Workflows are turned off in Settings')
            }
            const entry = (await workflows.list()).find((item) => item.id === workflowId)
            if (!entry) throw new Error(`There is no workflow ${workflowId}`)
            if (entry.enabled === false) throw new Error(`Workflow ${workflowId} is turned off`)
            if (entry.workflow === null || entry.problems.length > 0) {
              throw new Error(`Workflow ${workflowId} has errors and cannot be used`)
            }
            if (!usableWorkflow(entry)) {
              throw new Error(`Workflow ${workflowId} is not approved`)
            }
          }
          const portId = userActions.take(pluginId)
          if (portId === null) throw clickNeeded('ui.compose')
          send(pluginId, portId, {
            kind: 'compose',
            ...(draftText !== undefined ? { text: draftText } : {}),
            ...(projectPath !== undefined ? { projectPath } : {}),
            ...(workflowId !== undefined ? { workflowId } : {}),
            focus,
          })
          return null
        },
      },
      'views.refresh': {
        permission: null,
        run: ({ pluginId }, [given]) => {
          const { view, params } = options(given, ['view', 'params'])
          const { plugins, pluginViews } = parts()
          if (view === undefined) {
            if (params !== undefined) throw new Error('params needs the view that has them')
            pluginViews.refreshes.changed(pluginId)
            return null
          }
          if (typeof view !== 'string' || !PLUGIN_VIEW_ID.test(view)) {
            throw new Error('view must be the id of a view of this plugin')
          }
          if (!plugins.views(pluginId).some((item) => item.id === view)) {
            throw new Error(`${view} is not a view the plugin's manifest declares`)
          }
          const read = params === undefined ? undefined : parseParams(params, 'params')
          for (const { id, fallback } of plugins.views(pluginId)) {
            // A client that shows the view in place of a custom one knows it by that one's id.
            if (id === view || fallback === view) pluginViews.refreshes.changed(pluginId, id, read)
          }
          return null
        },
      },
    },
    stopped: (pluginId) => {
      toasts.forget(pluginId)
      parts().badges.clear(pluginId)
      parts().items.clear(pluginId)
      parts().pluginViews.refreshes.stopped(pluginId)
      parts().pluginFrames.stopped(pluginId)
    },
    dispose: () => {
      toasts.dispose()
      parts().items.dispose()
      parts().pluginViews.refreshes.dispose()
    },
  }
}
