// Cards for the file access that macOS asks for.

import path from 'node:path'
import {
  type FileAccessCopiedFile,
  type FileAccessReopenFile,
  extractProtectedEpermFromTurn,
} from '@shared/file-access'
import type { FileAccessAskInfo, FileAccessSettleInfo } from '../file-access/service'
import type {
  FromDevice,
  Patch,
  SessionView,
  UserContent,
  QueuedComments,
  FromSession,
  FromChannel,
  FileAccessEntry,
  StopReason,
  ThreadEntry,
} from '@shared/thread'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import { agentEntryBefore } from '../artifacts/entries'
import { notFound } from '../errors'
import { t } from '../i18n'
import type { SessionRecord, JsonFileSaveOptions } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { fileAccessAllowedFrom, fileAccessReopenedFrom } from './resume'
import type { UpdateResume } from './update-resume'

/** What it needs of the session manager. */
export interface FileAccessCardsHost {
  readonly live: Map<string, Live>
  readonly fileAccessWaitMap: Map<
    number,
    { sessionId: string; entryId: string; declinedBy: FromDevice | null }
  >
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly updateResume: UpdateResume
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  touch(sessionId: string): void
  updateBadge(): void
  titleOf(live: Live): string
  stopWaiting(live: Live): void
  recordOf(sessionId: string): SessionRecord
  persist(live: Live): void
  revive(sessionId: string): Promise<Live>
  queue(
    sessionId: string,
    input: UserContent[],
    portId?: string,
    device?: FromDevice,
    comments?: QueuedComments,
    options?: {
      kettu?: true
      from?: FromSession
      language?: string
      channel?: FromChannel
      requestId?: string
      commentBatch?: CommentBatchMessage
    },
  ): Promise<{ itemId: string | null }>
  steer(sessionId: string, itemId: string, options?: { quickReply?: true }): Promise<void>
  stopped(): boolean
  isArchived(record: SessionRecord): boolean
  isProjectArchived(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner' | 'scratch'>,
  ): boolean
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  waitingCountOf(live: Live, now?: number): number
}

/** Asks for file access and says what to do when it is missing. */
export class FileAccessCards {
  constructor(private readonly host: FileAccessCardsHost) {}

  /** Posts a blocking macOS file access request card and marks the session as waiting. */
  fileAccessAsked(sessionId: string, requestId: number, info: FileAccessAskInfo): string | null {
    const live = this.host.live.get(sessionId)
    if (!live || this.host.fileAccessWaitMap.has(requestId)) return null
    const entry: FileAccessEntry = {
      kind: 'file_access',
      id: this.host.nextId(live),
      source: 'tool',
      requestId,
      paths: info.paths,
      access: info.access,
      reason: info.reason,
      hasDirectory: info.hasDirectory,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.fileAccessRequests.set(requestId, entry.id)
    this.host.fileAccessWaitMap.set(requestId, { sessionId, entryId: entry.id, declinedBy: null })
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    const firstFile = info.paths[0] ? path.basename(info.paths[0]) : ''
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      firstFile ? t('attention.fileAccessFile', { file: firstFile }) : t('attention.fileAccess'),
      { id: entry.id },
    )
    return entry.id
  }

  /** Updates a blocking file access card once settled and resumes the session status. */
  fileAccessSettled(requestId: number, info: FileAccessSettleInfo): void {
    const waiting = this.host.fileAccessWaitMap.get(requestId)
    if (!waiting) return
    this.host.fileAccessWaitMap.delete(requestId)
    const live = this.host.live.get(waiting.sessionId)
    if (!live) return
    live.fileAccessRequests.delete(requestId)
    const device = info.outcome === 'declined' ? waiting.declinedBy : null
    const entry = live.thread.byId[waiting.entryId]
    if (entry?.kind === 'file_access') {
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: waiting.entryId,
          changes: {
            outcome: info.outcome,
            ...(info.copied && info.copied.length > 0 ? { copied: info.copied } : {}),
            ...(device ? { device } : {}),
          },
        },
      ])
    }
    this.host.stopWaiting(live)
    this.host.touch(live.id)
    this.host.updateBadge()
  }

  /** Not now on a waiting macOS file access card; returns the host request id to settle. */
  declineFileAccess(sessionId: string, entryId: string, device?: FromDevice): number {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const requestId = live && [...live.fileAccessRequests].find(([, id]) => id === entryId)?.[0]
    const waiting = requestId === undefined ? undefined : this.host.fileAccessWaitMap.get(requestId)
    if (!waiting || requestId === undefined) throw notFound(t('session.waiting.fileAccess.gone'))
    waiting.declinedBy = device ?? null
    return requestId
  }

  /** Resolves a live `file_access` entry (either blocking tool card or non-blocking fallback card). */
  findFileAccessEntry(
    sessionId: string,
    entryId: string,
  ): { entry: FileAccessEntry; requestId: number | null } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'file_access') return null
    const requestId =
      entry.source === 'tool'
        ? ([...live.fileAccessRequests].find(([, id]) => id === entryId)?.[0] ?? null)
        : null
    return { entry, requestId }
  }

  /** Dismisses a non-blocking turn-end file access fallback hint card. */
  dismissFileAccessFallback(sessionId: string, entryId: string): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'file_access' || entry.source !== 'fallback') return
    if (entry.dismissed) return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { dismissed: true } }])
    this.host.persist(live)
  }

  /**
   * Settles a fallback file access hint card after the user grants access and sends a Kettu
   * divider continuation prompt to the session, respecting the running-turn send default.
   */
  async completeFileAccessFallback(
    sessionId: string,
    entryId: string,
    options: {
      mode: 'fda' | 'copied'
      copied?: FileAccessCopiedFile[]
      runningSend?: 'queue' | 'steer' | 'quickReply'
      portId?: string
    },
  ): Promise<boolean> {
    this.host.recordOf(sessionId)
    const live = await this.host.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'file_access' || entry.source !== 'fallback') return false
    if (entry.outcome !== null) return false

    const copied = options.copied && options.copied.length > 0 ? options.copied : undefined
    const outcome = options.mode === 'copied' ? 'copied' : 'granted'
    this.host.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          outcome,
          ...(copied ? { copied } : {}),
        },
      },
    ])
    this.host.persist(live)

    const primaryName =
      copied?.[0]?.name ?? (entry.paths[0] ? path.basename(entry.paths[0]) : 'file')
    const label =
      copied || entry.paths.length <= 1
        ? primaryName
        : `${primaryName} (+${entry.paths.length - 1})`
    const promptText =
      options.mode === 'copied' && copied?.[0]
        ? `Allowed reading ${primaryName}. Read the read-only copy at "${copied[0].copiedPath}" (edits do not affect the original) and continue the previous task.`
        : `Full Disk Access is now enabled for Kettu. Retry accessing ${entry.paths.join(', ')} and continue the previous task.`

    const queued = await this.host.queue(
      sessionId,
      [{ type: 'text', text: promptText }],
      options.portId,
      undefined,
      undefined,
      { kettu: true, from: fileAccessAllowedFrom(label) },
    )
    if (
      queued.itemId !== null &&
      (options.runningSend === 'steer' || options.runningSend === 'quickReply')
    ) {
      await this.host.steer(sessionId, queued.itemId).catch(() => {})
    }
    return true
  }

  /**
   * After Kettu reopens following a macOS Full Disk Access prompt, marks the waiting card settled
   * and posts the Kettu reopened divider so the agent picks up where it left off.
   */
  async reconcileFileAccessReopenOnStartup(
    reopen: FileAccessReopenFile | null,
    granted: boolean,
  ): Promise<string[]> {
    if (!reopen || reopen.items.length === 0 || !granted || this.host.stopped()) return []
    const resumed: string[] = []
    for (const item of reopen.items) {
      const record = this.host.records.get(item.sessionId)
      if (!record || this.host.isArchived(record) || this.host.isProjectArchived(record)) continue
      try {
        const live = await this.host.revive(item.sessionId)
        const existing = live.thread.byId[item.entryId]
        if (existing?.kind === 'file_access') {
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: item.entryId,
              changes: { outcome: 'granted', reopened: true },
            },
          ])
        }
        this.host.updateResume.clearInterrupted(item.sessionId, { save: false, touch: false })
        this.host.persist(live)
        const pathList = item.paths.join(', ')
        const promptText = `Kettu reopened with Full Disk Access enabled. Retry accessing ${pathList} and continue the previous task.`
        await this.host.queue(
          item.sessionId,
          [{ type: 'text', text: promptText }],
          undefined,
          undefined,
          undefined,
          { kettu: true, from: fileAccessReopenedFrom() },
        )
        resumed.push(item.sessionId)
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not resume file access session ${item.sessionId} after reopen: ${String(error)}`,
        )
      }
    }
    if (resumed.length > 0) {
      this.host.saveIndex()
      await this.host.deps.file.flush()
    }
    return resumed
  }

  /** Checks a finished turn for EPERM on protected macOS paths and appends a fallback hint card. */
  maybeAppendFileAccessFallback(live: Live, stopReason: StopReason | null): void {
    if (stopReason !== 'end_turn' || live.closing || this.host.stopped()) return
    if (this.host.deps.platform !== 'darwin' || !this.host.deps.fileAccess?.isDesktopApp) return
    if (live.record.origin !== 'user') return
    if (this.host.waitingCountOf(live) > 0) return

    const entries = live.thread.order
      .map((id) => live.thread.byId[id])
      .filter((entry): entry is ThreadEntry => entry !== undefined)
    const detected = extractProtectedEpermFromTurn(entries, this.host.deps.fileAccess.homeDir)
    if (!detected) return

    const turnAnchor = agentEntryBefore(live.thread)
    const entryCount = live.thread.order.length
    void this.host.deps.fileAccess
      .probeFullDiskAccess()
      .then((status) => {
        if (status === 'granted') return
        if (this.host.stopped() || live.closing || this.host.live.get(live.id) !== live) return
        if (live.turn !== null) return
        // Skip if new entries arrived while probing.
        if (live.thread.order.length !== entryCount) return
        const entry: FileAccessEntry = {
          kind: 'file_access',
          id: this.host.nextId(live),
          source: 'fallback',
          requestId: 0,
          paths: detected.paths,
          access: detected.access,
          reason: '',
          hasDirectory: detected.hasDirectory,
          outcome: null,
          after: turnAnchor,
        }
        this.host.emit(live, [{ op: 'entry.add', entry }])
        this.host.persist(live)
      })
      .catch(() => {})
  }
}
