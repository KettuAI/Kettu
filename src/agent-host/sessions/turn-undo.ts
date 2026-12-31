// Taking back a turn's file changes.

import type { Patch, ToolEntry } from '@shared/thread'
import { notFound, invalidParams, HostError } from '../errors'
import { t } from '../i18n'
import type { TurnUndoPreview, TurnUndoFileDigest, TurnUndoResult } from '@shared/turn-undo'
import { previewTurnUndo, applyTurnUndo } from '../turn-undo'
import { pathKey, isInside } from '../paths'
import type { SessionRecord } from '../storage'
import { sessionWorkspace } from '../session-workspace'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { busyError } from './notices'

/** What it needs of the session manager. */
export interface TurnUndoHost {
  readonly deps: SessionManagerDeps
  readonly turnUndos: Map<string, Promise<void>>
  readonly historyEdits: Map<string, Promise<void>>
  readonly branchSwitches: Map<string, Promise<void>>
  readonly live: Map<string, Live>
  isScratchRecord(
    record: Pick<SessionRecord, 'projectPath' | 'scratch'> &
      Partial<Pick<SessionRecord, 'origin' | 'parentId' | 'projectOwner'>>,
  ): boolean
  recordOf(sessionId: string): SessionRecord
  isArchived(record: SessionRecord): boolean
  workFolder(sessionId: string): string | null
  isLiveCurrent(sessionId: string, live: Live): boolean
  isTeardownPending(sessionId: string): boolean
  hasActiveTransition(
    live: Live,
    options?: {
      ignoreHandoff?: boolean
      ignoreRewinding?: boolean
      ignoreHistoryEdit?: boolean
      ignoreTurnUndo?: boolean
      ignoreBranchSwitch?: boolean
    },
  ): boolean
  revive(sessionId: string): Promise<Live>
  ensureWhole(live: Live): Promise<void>
  beginExclusiveReservation(map: Map<string, Promise<void>>, sessionId: string): () => void
  refreshRelease(from: Live): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  resumeDeferredDispatch(live: Live): void
}

/** Previews and undoes the file changes of a turn. */
export class TurnUndo {
  constructor(private readonly host: TurnUndoHost) {}

  /**
   * Additional workspace roots passed to turn-undo for `record`: all session-authorized roots
   * outside `cwd`, plus nested project repositories under `cwd` for per-repo attribution.
   * Single-repository worktrees stay isolated to their own root (`[]`), while task-folder
   * worktrees expose only their linked repository worktrees without inheriting shared project roots.
   */
  private async turnUndoAdditionalRoots(record: SessionRecord): Promise<string[]> {
    const { platform, projects } = this.host.deps
    const workspace = sessionWorkspace(record, platform)
    const roots: string[] = []
    const seen = new Set<string>([pathKey(workspace.cwd, platform)])
    const add = (folder: string): void => {
      if (!folder) return
      const key = pathKey(folder, platform)
      if (seen.has(key)) return
      seen.add(key)
      roots.push(folder)
    }
    for (const folder of workspace.folders) add(folder)
    if (record.worktree) return roots
    if (!this.host.isScratchRecord(record)) {
      const ownerPath = record.projectOwner ?? record.projectPath
      const project =
        (typeof projects.findPrimary === 'function'
          ? projects.findPrimary(ownerPath)
          : undefined) ??
        (typeof projects.find === 'function' ? projects.find(record.projectPath) : undefined)
      if (project && typeof projects.repositoriesOf === 'function') {
        const repos = await projects.repositoriesOf(project).catch(() => [])
        for (const repo of repos) {
          // Only include sub-repositories nested inside cwd automatically; external roots come
          // strictly from the session's captured `folders` snapshot.
          if (!repo.missing && isInside(repo.path, workspace.cwd, platform)) {
            add(repo.path)
          }
        }
      }
    }
    return roots
  }

  /** Resolves and validates the completed tool entries belonging to a single turn. */
  private resolveTurnToolEntries(
    live: Live,
    toolIds: readonly string[],
  ): { entries: ToolEntry[]; undoableEntryIds: string[]; alreadyUndone: boolean } {
    const uniqueIds = [...new Set(toolIds)]
    const positioned: { index: number; entry: ToolEntry }[] = []
    for (const id of uniqueIds) {
      const index = live.thread.order.indexOf(id)
      const entry = index >= 0 ? live.thread.byId[id] : undefined
      if (!entry || entry.kind !== 'tool') {
        throw notFound(t('turnUndo.noEntries'))
      }
      positioned.push({ index, entry })
    }
    positioned.sort((a, b) => a.index - b.index)

    if (positioned.length > 1) {
      const firstIndex = positioned[0]!.index
      const lastIndex = positioned[positioned.length - 1]!.index
      for (let i = firstIndex + 1; i < lastIndex; i++) {
        const between = live.thread.byId[live.thread.order[i]!]
        if (between?.kind === 'user' && !between.steered) {
          throw invalidParams(t('turnUndo.crossTurn'))
        }
      }
    }

    const entries = positioned.map(({ entry }) => entry)
    const diffTools = entries.filter(
      (entry) =>
        entry.status === 'completed' &&
        (entry.content.some((item) => item.type === 'diff') ||
          entry.toolKind === 'delete' ||
          entry.toolKind === 'move'),
    )
    const undoableEntryIds = diffTools.map((entry) => entry.id)
    const alreadyUndone = diffTools.length > 0 && diffTools.every((entry) => entry.undone === true)
    return { entries, undoableEntryIds, alreadyUndone }
  }

  private assertReadyForTurnUndo(sessionId: string): { workDir: string } {
    const record = this.host.recordOf(sessionId)
    if (this.host.isArchived(record)) {
      throw new HostError('restricted', t('turnUndo.archived'))
    }
    const workDir = this.host.workFolder(sessionId)
    if (!workDir) {
      throw notFound(t('turnUndo.noWorkspace'))
    }
    return { workDir }
  }

  private assertIdleForTurnUndo(live: Live, options?: { ignoreTurnUndo?: boolean }): void {
    const { status } = live.thread.session
    if (
      !this.host.isLiveCurrent(live.id, live) ||
      this.host.isTeardownPending(live.id) ||
      live.turn !== null ||
      status === 'running' ||
      status === 'awaiting_permission' ||
      status === 'starting' ||
      live.silentReplay ||
      this.host.hasActiveTransition(live, options)
    ) {
      throw busyError(status)
    }
  }

  /** Previews reversing one turn's file edits against current disk files without writing anything. */
  async previewUndoTurn(sessionId: string, toolIds: string[]): Promise<TurnUndoPreview> {
    const { workDir } = this.assertReadyForTurnUndo(sessionId)
    if (this.host.turnUndos.has(sessionId)) {
      throw new HostError('busy', t('turnUndo.busy'))
    }
    const live = await this.host.revive(sessionId)
    this.assertIdleForTurnUndo(live)
    if (toolIds.some((id) => !(id in live.thread.byId))) await this.host.ensureWhole(live)
    const { entries, alreadyUndone } = this.resolveTurnToolEntries(live, toolIds)
    const additionalRoots = await this.turnUndoAdditionalRoots(live.record)
    try {
      return await previewTurnUndo({
        workRoot: workDir,
        ...(additionalRoots.length > 0 ? { additionalRoots } : {}),
        entries,
        platform: this.host.deps.platform,
        alreadyUndone,
        ...(this.host.deps.gitExec ? { gitExec: this.host.deps.gitExec } : {}),
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw notFound(t('turnUndo.noWorkspace'))
      }
      throw error
    }
  }

  /**
   * Re-verifies current disk files against `expectedDigests` and applies one turn's reverse edits
   * all-or-nothing, marking its tool entries undone only after disk writes succeed.
   */
  async undoTurn(
    sessionId: string,
    toolIds: string[],
    expectedDigests: TurnUndoFileDigest[],
  ): Promise<{ result: TurnUndoResult; workDir: string }> {
    const { workDir } = this.assertReadyForTurnUndo(sessionId)
    if (this.host.turnUndos.has(sessionId)) {
      throw new HostError('busy', t('turnUndo.busy'))
    }
    if (
      this.host.historyEdits.has(sessionId) ||
      this.host.branchSwitches.has(sessionId) ||
      this.host.isTeardownPending(sessionId)
    ) {
      throw busyError(this.host.live.get(sessionId)?.thread.session.status ?? 'closed')
    }
    const existingLive = this.host.live.get(sessionId)
    if (existingLive) {
      this.assertIdleForTurnUndo(existingLive)
    }
    let live: Live | null = null
    const releaseTurnUndo = this.host.beginExclusiveReservation(this.host.turnUndos, sessionId)
    try {
      const current = await this.host.revive(sessionId)
      live = current
      this.assertIdleForTurnUndo(current, { ignoreTurnUndo: true })
      if (this.host.isArchived(current.record)) {
        throw new HostError('restricted', t('turnUndo.archived'))
      }
      this.host.refreshRelease(current)
      if (toolIds.some((id) => !(id in current.thread.byId))) await this.host.ensureWhole(current)
      this.assertIdleForTurnUndo(current, { ignoreTurnUndo: true })
      if (this.host.isArchived(current.record)) {
        throw new HostError('restricted', t('turnUndo.archived'))
      }
      const { entries, undoableEntryIds, alreadyUndone } = this.resolveTurnToolEntries(
        current,
        toolIds,
      )
      const additionalRoots = await this.turnUndoAdditionalRoots(current.record)
      this.assertIdleForTurnUndo(current, { ignoreTurnUndo: true })
      if (this.host.isArchived(current.record)) {
        throw new HostError('restricted', t('turnUndo.archived'))
      }
      let result: TurnUndoResult
      const runTurnUndo = this.host.deps.applyTurnUndo ?? applyTurnUndo
      try {
        result = await runTurnUndo({
          workRoot: workDir,
          ...(additionalRoots.length > 0 ? { additionalRoots } : {}),
          entries,
          expectedDigests,
          platform: this.host.deps.platform,
          alreadyUndone,
          ...(this.host.deps.gitExec ? { gitExec: this.host.deps.gitExec } : {}),
        })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw notFound(t('turnUndo.noWorkspace'))
        }
        throw error
      }
      if (
        result.status === 'applied' &&
        undoableEntryIds.length > 0 &&
        this.host.isLiveCurrent(sessionId, live) &&
        !this.host.isArchived(live.record)
      ) {
        live.historyGeneration++
        this.host.emit(
          live,
          undoableEntryIds.map((id): Patch => ({
            op: 'entry.update',
            id,
            changes: { undone: true },
          })),
        )
        this.host.checkpoint(live)
      }
      return { result, workDir }
    } finally {
      releaseTurnUndo()
      if (live && this.host.isLiveCurrent(sessionId, live)) {
        this.host.refreshRelease(live)
        this.host.resumeDeferredDispatch(live)
      }
    }
  }
}
