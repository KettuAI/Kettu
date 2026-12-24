// The views of plugins on this host: what the view manager needs of the host's own managers, read
// when a view asks since most of them are made after it, and who reads a view.

import type { PluginViewContext, PluginViewPlace } from '@shared/plugin-views'
import { PLUGIN_FILE_BYTES } from '@shared/plugin-slot-content'
import type { FilesService } from '../files'
import type { CardImageProxy } from '../plugin-runtime/card-images'
import { framePage } from '../plugin-runtime/frame-page'
import { PageImages } from '../plugin-runtime/page-images'
import { PluginPlaces } from '../plugin-runtime/places'
import { PATHS_PERMISSION } from '../plugin-runtime/session-info'
import { ViewRefreshes } from '../plugin-runtime/view-refreshes'
import { ViewSubjects, type SubjectFile } from '../plugin-runtime/view-subjects'
import { PluginViews, type ViewClient, type ViewReader } from '../plugin-runtime/views'
import type { PluginHostParts } from './plugin-domains'

type Parts = Pick<
  PluginHostParts,
  | 'activity'
  | 'files'
  | 'homeDir'
  | 'hub'
  | 'log'
  | 'platform'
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

/** Runs a read in a folder the user has open, or that the session's Bot was given. */
type InFolder = <T>(
  folder: string,
  sessionId: string | undefined,
  read: (root: string) => Promise<T>,
) => Promise<T>

/** A file for a preview: its text, or its bytes when it is not one and few enough to cross. */
async function subjectFile(
  files: FilesService,
  root: string,
  path: string,
): Promise<Omit<SubjectFile, 'at' | 'place'> | null> {
  const content = await files.read(root, path, true)
  switch (content.kind) {
    case 'text':
      return { size: content.size, text: content.text }
    case 'binary': {
      const crosses = content.size <= PLUGIN_FILE_BYTES
      const bytes = crosses ? await files.fileBytes(root, path, PLUGIN_FILE_BYTES) : undefined
      return { size: content.size, ...(bytes ? { bytes } : {}) }
    }
    case 'too-large':
      return { size: content.size }
    default:
      return null
  }
}

export function createPluginViews(
  parts: () => Parts,
  own: { client: ViewClient; images: Pick<CardImageProxy, 'resolve'>; inFolder: InFolder },
): PluginViews {
  const places = new PluginPlaces(parts)
  const subjects = new ViewSubjects({
    slots: (pluginId) => parts().plugins.slots(pluginId),
    tools: () => parts().plugins.tools(),
    file: async ({ projectPath, path, sessionId }, pluginId) => {
      const read = await own
        .inFolder(projectPath, sessionId, (root) => subjectFile(parts().files, root, path))
        .catch(() => null)
      if (!read) return null
      const paths = parts().plugins.permissionsOf(pluginId).includes(PATHS_PERMISSION)
      const place = await places.fileAt(projectPath, path, { paths, sessionId })
      return {
        ...read,
        at: `${places.titleOf(projectPath)}/${path}`,
        ...(place ? { place } : {}),
      }
    },
    entry: (sessionId, entryId) =>
      parts()
        .sessions.entry(sessionId, entryId)
        .catch(() => null),
    record: (pluginId, fact) => parts().activity.record(pluginId, fact),
  })
  return new PluginViews({
    subjects,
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
