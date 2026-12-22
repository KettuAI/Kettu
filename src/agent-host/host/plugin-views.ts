// The views of plugins on this host: what the view manager needs of the host's own managers, read
// when a view asks since most of them are made after it, and who reads a view.

import type { PluginViewContext, PluginViewPlace } from '@shared/plugin-views'
import type { CardImageProxy } from '../plugin-runtime/card-images'
import { framePage } from '../plugin-runtime/frame-page'
import { PageImages } from '../plugin-runtime/page-images'
import { PATHS_PERMISSION } from '../plugin-runtime/session-info'
import { ViewRefreshes } from '../plugin-runtime/view-refreshes'
import { PluginViews, type ViewClient, type ViewReader } from '../plugin-runtime/views'
import type { PluginHostParts } from './plugin-domains'

type Parts = Pick<
  PluginHostParts,
  | 'hub'
  | 'log'
  | 'pluginHost'
  | 'plugins'
  | 'projectRefs'
  | 'projects'
  | 'sessionInfos'
  | 'sessions'
  | 'settings'
>

/**
 * The session and project a view is shown beside, as a plugin with these permissions sees them:
 * null for one without `sessions.summary`. A session plugins never hear of, and a folder that is
 * no project of the user's, are left out as if there were none.
 */
export async function viewContext(
  parts: Pick<Parts, 'projectRefs' | 'projects' | 'sessionInfos'> & {
    sessions: { pluginSessions: Pick<Parts['sessions']['pluginSessions'], 'get'> }
  },
  permissions: readonly string[],
  { sessionId, projectPath }: PluginViewPlace,
): Promise<PluginViewContext | null> {
  if (!permissions.includes('sessions.summary')) return null
  const session = sessionId === undefined ? null : parts.sessions.pluginSessions.get(sessionId)
  const folder = session
    ? session.scratch
      ? null
      : (session.projectOwner ?? session.projectPath)
    : sessionId === undefined && projectPath !== undefined
      ? (parts.projects.find(projectPath)?.path ?? null)
      : null
  const [info, project] = await Promise.all([
    session && parts.sessionInfos.one(session, permissions),
    folder === null ? null : parts.projectRefs.one(folder),
  ])
  return {
    ...(info ? { session: info } : {}),
    ...(project && project.projectKey !== null
      ? {
          project: {
            ...project,
            ...(permissions.includes(PATHS_PERMISSION) ? { projectPath: folder } : {}),
          },
        }
      : {}),
  }
}

export function createPluginViews(
  parts: () => Parts,
  own: { client: ViewClient; images: Pick<CardImageProxy, 'resolve'> },
): PluginViews {
  return new PluginViews({
    client: own.client,
    views: (pluginId) => parts().plugins.views(pluginId),
    actions: (pluginId) => parts().plugins.actions(pluginId),
    locale: () => parts().settings.locale,
    log: (level, message) => parts().log(level, message),
    note: (pluginId, text) =>
      parts().pluginHost.recordLog(pluginId, 'warn', text, { source: 'host' }),
    context: (pluginId, place) =>
      viewContext(parts(), parts().plugins.permissionsOf(pluginId), place),
    images: new PageImages({
      packageDir: (pluginId) => parts().plugins.packageDirOf(pluginId),
      fetch: (url, auth) => own.images.resolve(url, auth),
      permissions: (pluginId) => parts().plugins.permissionsOf(pluginId),
      customOrigins: (pluginId) => parts().plugins.customOrigins(pluginId),
    }),
    page: (pluginId, entry) => framePage(parts().plugins.packageDirOf(pluginId) ?? '', entry),
    refreshes: new ViewRefreshes({
      open: (portId) => parts().hub.has(portId),
      send: (portIds, event) => parts().hub.send(portIds, event),
    }),
  })
}

/** Who asks for a view: a window draws every kind, and a device's client what its hello said. */
export function viewReader(
  hub: Pick<PluginHostParts['hub'], 'deviceOf'>,
  portId: string,
): ViewReader {
  const device = hub.deviceOf(portId)
  return {
    portId,
    drawsPages: !device || device.pluginPages === true,
    drawsFrames: !device || device.pluginFrames === true,
  }
}
