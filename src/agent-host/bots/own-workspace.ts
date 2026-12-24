// The Bots' own folders, which are no projects of the user's: which folder is one, and taking those
// that earlier versions listed as projects out of the sidebar again.

import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { canonicalizePath, isInside, samePath } from '../paths'
import type { Projects } from '../projects'
import type { ProjectRecord, SessionRecord } from '../storage'

/** The longest a session took to start once its folder was made a project for it. */
const ADDED_FOR_MS = 60_000

/** The Bot's own folder that `folder`, a canonical path, is or lies in; null for any other. */
async function workspaceAt(
  folder: string,
  userDataPath: string,
  platform: Platform,
): Promise<string | null> {
  const bots = path.join(userDataPath, 'bots')
  const root = await canonicalizePath(bots, platform, realpath).catch(() => null)
  if (root === null || !isInside(folder, root, platform)) return null
  const [bot] = path.relative(root, folder).split(path.sep)
  const workspace = path.join(root, bot!, 'workspace')
  const within = samePath(folder, workspace, platform) || isInside(folder, workspace, platform)
  return within ? workspace : null
}

export async function isInBotWorkspace(
  folder: string,
  { userDataPath, platform }: { userDataPath?: string; platform: Platform },
): Promise<boolean> {
  return !!userDataPath && (await workspaceAt(folder, userDataPath, platform)) !== null
}

/** Whether the user did anything with the project that shows they want it. */
function isUsed(record: ProjectRecord): boolean {
  const { customName, icon, pinnedAt, groupId, sessionSort } = record
  const lists = [
    record.folders,
    record.scripts,
    record.sessionOrder,
    record.ignoreRepositories,
    record.rememberedRepositories,
    Object.keys(record.worktree ?? {}),
  ]
  return (
    [customName, icon, pinnedAt, groupId, sessionSort].some((value) => value !== undefined) ||
    lists.some((list) => list !== undefined && list.length > 0)
  )
}

/**
 * Takes the Bots' own folders that a session started by a Bot's work made projects out of the
 * sidebar, once; their sessions and files stay. A folder goes only when such a session shows that
 * it was added for it, and neither the user nor a session of theirs has used the project.
 */
export async function dropAddedWorkspaces(
  projects: Projects,
  sessions: { allRecords(): Iterable<SessionRecord> },
  userDataPath: string,
  platform: Platform,
): Promise<void> {
  if (projects.botWorkspacesSorted) return
  const records = [...sessions.allRecords()]
  const byId = new Map(records.map((record) => [record.id, record]))
  const byBot = ({ startedBy }: SessionRecord) =>
    startedBy !== undefined && byId.get(startedBy)?.bot !== undefined
  for (const { path: folder } of projects.known()) {
    const project = projects.findPrimary(folder)
    const workspace = await workspaceAt(folder, userDataPath, platform)
    if (!project || !workspace || !samePath(folder, workspace, platform)) continue
    const here = records.filter((record) => samePath(record.projectPath, folder, platform))
    const theirs = here.some(
      (record) => !record.bot && record.parentId === null && record.startedBy === undefined,
    )
    const addedFor = here.some((record) => {
      const after = record.createdAt - project.addedAt
      return byBot(record) && !record.bot && after >= 0 && after <= ADDED_FOR_MS
    })
    if (addedFor && !theirs && !isUsed(project)) projects.remove(project)
  }
  projects.noteBotWorkspacesSorted()
}
