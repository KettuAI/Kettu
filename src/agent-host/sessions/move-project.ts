// Moving a session to another project. Only its project changes in Kettu's list if nothing more is
// done, while its agent goes on in the folder it started in, so the move lets the agent's own
// session go and the next message starts a new one in the new folder, given the conversation so
// far. A session nobody has written in yet only changes folder. Files stay where they are.

import type { SessionChangeContract } from '@shared/session-change'
import { isMovableStatus } from '@shared/session-move'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { pathKey, samePath } from '../paths'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import { busyError } from './notices'
import { isConversationEntry } from './stored-entries'
import { sessionDrive } from './worktree-records'

type MoveToProject = SessionChangeContract['sessions.moveToProject']
export type MoveToProjectParams = MoveToProject['params']
type MoveToProjectResult = MoveToProject['result']

/** What `handOver` is given to move the session as its agent lets go. */
export interface MovedTo {
  /** The project's name, null for No project. */
  project: string | null
  /** Points the record at its new folder; runs once, before the takeover is told. */
  rebind(record: SessionRecord): void
}

interface Target {
  projectPath: string
  scratch: boolean
  projectOwner: string | undefined
  folders: string[] | undefined
  name: string | null
}

type Handoff = { token: symbol; generation: number }

/** A move hands over with no role, rank limit or quota-limit details: `handOver`'s middle three. */
export const NO_EXTRAS = [undefined, undefined, undefined] as const

/** What it needs of the session manager. */
export interface SessionMovesHost {
  readonly deps: SessionManagerDeps
  recordOf(sessionId: string): SessionRecord
  hasSubSessions(sessionId: string): boolean
  isArchived(record: SessionRecord): boolean
  isScratchRecord(record: SessionRecord): boolean
  allRecords(): Iterable<SessionRecord>
  projectOf(
    folder: string,
  ):
    | { path: string; name: string; folders?: readonly string[]; archivedAt?: number | null }
    | undefined
  projectOwnerOf(projectPath: string, asked?: string): string | undefined
  sessionFoldersOf(projectPath: string, projectOwner?: string): Promise<string[] | undefined>
  settled(sessionId: string): Promise<void>
  revive(sessionId: string): Promise<Live>
  ensureWhole(live: Live): Promise<void>
  /** Why the live session cannot change folder now, or null when nothing holds it. */
  moveHold(live: Live): string | null
  beginHandoff(live: Live): Handoff
  isHandoffOwned(live: Live, handoff: Handoff): boolean
  /** Lets the session's agent go and marks the takeover in the new folder, as a switch does. */
  handOver(live: Live, handoff: Handoff, moved: MovedTo): Promise<void>
  letGo(live: Live): Promise<void>
  /** What its old folder's project settings left: a card that waits, notices already shown. */
  leaveProject(sessionId: string): void
  clearPromptPrefix(record: SessionRecord): void
  /** Tells the session's new folder and saves it. */
  commit(live: Live, changes: { projectPath: string; acpSessionId: string; status: 'closed' }): void
  /** Writes the index entries of these sessions. */
  saveRecords(sessionIds: readonly string[]): void
  /** Resolves once the session's thread is written. */
  flushed(live: Live): Promise<void>
  /** Ends the handoff it began, and lets what waited for it go on. */
  endHandoff(live: Live, handoff: Handoff): void
}

/** Refuses what only some sessions can do, in the words the sidebar uses for it. */
function refuse(reason: string): never {
  throw new HostError('restricted', reason)
}

export class SessionMoves {
  /** The sessions being moved, which a second move waits for no turn of. */
  private readonly moving = new Set<string>()

  constructor(private readonly host: SessionMovesHost) {}

  /**
   * Points the sessions of projects merged into another at load at the spelling the one kept has
   * for the folder. It is the same folder, so nothing is marked moved and their agents go on.
   * Resolves to whether they are on disk then.
   */
  async followSpellings(merged: ReadonlyMap<string, string>): Promise<boolean> {
    if (merged.size === 0) return true
    const to = (value: string): string => merged.get(pathKey(value, this.deps.platform)) ?? value
    const changed: string[] = []
    for (const record of this.host.allRecords()) {
      const projectPath = to(record.projectPath)
      const owner = record.projectOwner === undefined ? undefined : to(record.projectOwner)
      const folders = record.folders?.map(to)
      const same = (folders ?? []).every((folder, i) => folder === record.folders?.[i])
      if (projectPath === record.projectPath && owner === record.projectOwner && same) continue
      record.projectPath = projectPath
      if (owner !== undefined) record.projectOwner = owner
      if (folders) record.folders = folders
      changed.push(record.id)
    }
    if (changed.length === 0) return true
    this.host.saveRecords(changed)
    return this.deps.file.flushWritten()
  }

  /** Whether the session is changing folder now, which a sub-session it would leave behind waits for. */
  isMoving(sessionId: string): boolean {
    return this.moving.has(sessionId)
  }

  async move(params: MoveToProjectParams): Promise<MoveToProjectResult> {
    const { sessionId } = params
    if (this.moving.has(sessionId)) throw busyError('closed')
    this.moving.add(sessionId)
    try {
      return await this.moveNow(params)
    } finally {
      this.moving.delete(sessionId)
    }
  }

  private async moveNow(params: MoveToProjectParams): Promise<MoveToProjectResult> {
    const { host } = this
    const { platform } = host.deps
    const { sessionId } = params
    await host.settled(sessionId)
    const before = host.recordOf(sessionId)
    this.assertMovable(before, params.expectedProjectPath)
    const target = await this.resolveTarget(params)
    const scratchBefore = host.isScratchRecord(before)
    if (
      target === null ||
      (!scratchBefore &&
        !target.scratch &&
        samePath(before.projectPath, target.projectPath, platform) &&
        (before.projectOwner ?? null) === (target.projectOwner ?? null))
    ) {
      return { moved: false, projectName: target?.name ?? null }
    }
    let committed = false
    try {
      const live = await host.revive(sessionId)
      await host.ensureWhole(live)
      const record = host.recordOf(sessionId)
      this.assertMovable(record, params.expectedProjectPath)
      if (live.prepared) refuse(t('session.move.notUser'))
      if (live.thread.session.heldOutside) refuse(t('session.move.heldOutside'))
      const hold = host.moveHold(live)
      if (hold !== null || !isMovableStatus(live.thread.session.status)) {
        throw busyError(live.thread.session.status)
      }
      // The project may have gone, or been renamed, while the session was read back: the name the
      // marker, the sidebar and the window's notice show is the one it has now.
      target.name = this.standingName(target)
      // Nothing is awaited between the last check and taking the session.
      const handoff = host.beginHandoff(live)
      try {
        const oldFolder = live.record.projectPath
        const rebind = (next: SessionRecord): void => this.rebind(next, target)
        const talked =
          live.record.hasMessages === true ||
          live.thread.order.some((id) => isConversationEntry(live.thread.byId[id]))
        if (talked) {
          await host.handOver(live, handoff, { project: target.name, rebind })
        } else {
          await host.letGo(live)
          if (!host.isHandoffOwned(live, handoff) || live.connection !== null) {
            throw busyError(live.thread.session.status)
          }
          this.deps.mcp?.detached(sessionId)
          live.record.acpSessionId = ''
          delete live.record.configDir
          rebind(live.record)
          host.commit(live, {
            projectPath: live.record.projectPath,
            acpSessionId: '',
            status: 'closed',
          })
        }
        committed = true
        host.leaveProject(sessionId)
        // The old folder goes only once the session is written in the new one: a session read back
        // after a crash before then still finds the folder it is listed in.
        await host.flushed(live)
        const written = await host.deps.file.flushWritten()
        if (!written) {
          host.deps.diagnostics.log('warn', `Could not write ${sessionId} in its new folder yet`)
        } else if (scratchBefore && !this.othersIn(oldFolder, sessionId)) {
          void host.deps.scratch.removeIfEmpty(oldFolder).catch(() => {})
        }
        host.deps.diagnostics.event(
          live.record.agentId,
          'session moved',
          `${sessionId} to ${target.scratch ? 'No project' : target.projectPath}`,
        )
        return { moved: true, projectName: target.name }
      } finally {
        host.endHandoff(live, handoff)
      }
    } finally {
      // A folder made for No project that the session never took is not left behind.
      if (!committed && target.scratch) {
        void host.deps.scratch.removeIfEmpty(target.projectPath).catch(() => {})
      }
    }
  }

  /** Whether another session than `sessionId` works in `folder`, as a fork of it may. */
  private othersIn(folder: string, sessionId: string): boolean {
    for (const record of this.host.allRecords()) {
      if (record.id !== sessionId && samePath(record.projectPath, folder, this.deps.platform)) {
        return true
      }
    }
    return false
  }

  private get deps(): SessionManagerDeps {
    return this.host.deps
  }

  /**
   * Refuses a session whose folder is not its own to change, the rules the sidebar shows, or one no
   * longer in the folder the window saw it in.
   */
  private assertMovable(record: SessionRecord, expectedPath: string): void {
    const { host } = this
    if (!samePath(record.projectPath, expectedPath, this.deps.platform)) {
      refuse(t('session.move.changed'))
    }
    if (
      record.origin !== 'user' ||
      record.bot ||
      record.movedChat ||
      record.remoteStartedBy ||
      record.startedOutside ||
      record.permissionPolicy ||
      record.stepAllowedPaths
    ) {
      refuse(t('session.move.notUser'))
    }
    if (record.side) refuse(t('session.move.sideChat'))
    if (record.parentId !== null) refuse(t('session.move.subSession'))
    if (host.isArchived(record)) refuse(t('session.move.archived'))
    if (record.worktree || record.agentWorktree) refuse(t('session.move.worktree'))
    if (host.hasSubSessions(record.id)) refuse(t('session.move.hasSubSessions'))
    // What waits to go to the agent was written for the folder it is in. A takeover whose turn has
    // not gone moves with it: the conversation it carries goes to the agent in the new folder.
    if (
      record.rewound ||
      record.queue?.length ||
      record.pendingInterSession?.length ||
      record.lastTurn?.continuesAt != null ||
      record.goal?.status === 'active'
    ) {
      refuse(t('session.move.pending'))
    }
  }

  /** The target project's name now; refuses one removed or archived since the move was asked for. */
  private standingName(target: Target): string | null {
    if (target.scratch) return null
    const project = this.host.projectOf(target.projectOwner ?? target.projectPath)
    if (!project || project.archivedAt) throw invalidParams(t('session.move.noProject'))
    return project.name
  }

  /** The folder, project and name the session moves to; null when it is where it would go. */
  private async resolveTarget(params: MoveToProjectParams): Promise<Target | null> {
    const { host } = this
    const { projects, scratch, platform } = host.deps
    if (params.projectPath === null) {
      if (host.isScratchRecord(host.recordOf(params.sessionId))) return null
      // A folder of its own, also when No project sessions share the root folder.
      const projectPath = await scratch.create({ isolated: true })
      return { projectPath, scratch: true, projectOwner: undefined, folders: undefined, name: null }
    }
    const real = await projects.resolveDirectory(params.projectPath)
    if (scratch.contains(real)) throw invalidParams(t('session.move.noProject'))
    const named =
      params.projectOwner === undefined ? undefined : host.projectOf(params.projectOwner)
    if (
      params.projectOwner !== undefined &&
      !samePath(named?.path ?? '', params.projectOwner, platform)
    ) {
      throw invalidParams(t('session.move.noProject'))
    }
    // The folder as its project stores it, which may be another spelling of the one asked for, as
    // through a link: its sessions, settings and the sidebar name it so.
    const projectPath = projects.spellingOf(real, named?.path)
    const project = projectPath === undefined ? undefined : (named ?? host.projectOf(projectPath))
    if (!projectPath || !project || project.archivedAt) {
      throw invalidParams(t('session.move.noProject'))
    }
    const projectOwner = host.projectOwnerOf(projectPath, params.projectOwner)
    const folders = await host.sessionFoldersOf(projectPath, projectOwner)
    return { projectPath, scratch: false, projectOwner, folders, name: project.name }
  }

  /** Points the record at the new folder, dropping what belonged to the old one. */
  private rebind(record: SessionRecord, target: Target): void {
    record.projectPath = target.projectPath
    if (target.scratch) record.scratch = true
    else delete record.scratch
    if (target.projectOwner) record.projectOwner = target.projectOwner
    else delete record.projectOwner
    if (target.folders && target.folders.length > 1) record.folders = [...target.folders]
    else delete record.folders
    delete record.drivePath
    Object.assign(record, sessionDrive(this.deps, target.projectPath, target.projectPath))
    delete record.folderMoved
    record.branch = null
    // Pinned in its project, it is not pinned in the next one; pinned everywhere, it stays.
    if (record.pinScope === 'project') {
      delete record.pinnedAt
      delete record.pinScope
    }
    delete record.sessionAlwaysAllow
    delete record.memorySentTo
    delete record.systemPromptSentTo
    delete record.outsideTail
    this.host.clearPromptPrefix(record)
  }
}
