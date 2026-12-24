// SQLite storage helpers for artifact comment batches, agent-changed states, and inline draft edits.
// Runs in the thread worker alongside ThreadDb so db.ts stays under its file-size budget.

import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite'
import type { HostMessage } from '../i18n'
import {
  BATCHES_PER_ARTIFACT,
  type CommentBatch,
  type CommentBatchItem,
  type CommentBatchItemOutcome,
  type CommentBatchStatus,
  type SentThreadScope,
} from '@shared/artifact-comments'

/** Migration v18: additive columns on threads/versions + batch tables. Keeps existing resolved threads resolved. */
export const ARTIFACT_COMMENT_BATCHES_MIGRATION = `
  ALTER TABLE artifact_threads ADD COLUMN changed_at INTEGER;
  ALTER TABLE artifact_threads ADD COLUMN changed_by TEXT;
  ALTER TABLE artifact_threads ADD COLUMN batch_id TEXT;
  ALTER TABLE artifact_threads ADD COLUMN before_version INTEGER;
  ALTER TABLE artifact_threads ADD COLUMN after_version INTEGER;
  ALTER TABLE artifact_versions ADD COLUMN batch_id TEXT;
  CREATE TABLE artifact_comment_batches (
    artifact_id         TEXT NOT NULL REFERENCES artifacts (id) ON DELETE CASCADE,
    id                  TEXT NOT NULL,
    sent_by             TEXT NOT NULL,
    session_id          TEXT NOT NULL,
    note                TEXT,
    before_version      INTEGER NOT NULL,
    after_version       INTEGER,
    status              TEXT NOT NULL,
    created_at          INTEGER NOT NULL,
    ended_at            INTEGER,
    review_dismissed_at INTEGER,
    PRIMARY KEY (artifact_id, id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX artifact_comment_batches_by_session
    ON artifact_comment_batches (session_id, status);
  CREATE TABLE artifact_comment_batch_items (
    artifact_id     TEXT NOT NULL,
    batch_id        TEXT NOT NULL,
    seq             INTEGER NOT NULL,
    thread_id       TEXT NOT NULL,
    outcome         TEXT NOT NULL,
    changed_version INTEGER,
    updated_at      INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, batch_id, thread_id),
    FOREIGN KEY (artifact_id, batch_id)
      REFERENCES artifact_comment_batches (artifact_id, id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
`

type Row = Record<string, SQLOutputValue>

function optionalText(value: SQLOutputValue | undefined): string | null {
  return value === null || value === undefined ? null : String(value)
}

function optionalInt(value: SQLOutputValue | undefined): number | null {
  return value === null || value === undefined ? null : Number(value)
}

export function prepareCommentBatches(db: DatabaseSync) {
  const sql = (text: string): StatementSync => db.prepare(text)
  return {
    batchesOf: sql(`
      SELECT id, artifact_id, sent_by, session_id, note, before_version, after_version,
             status, created_at, ended_at, review_dismissed_at
      FROM artifact_comment_batches
      WHERE artifact_id = ?
      ORDER BY created_at DESC, id DESC`),
    batchOf: sql(`
      SELECT id, artifact_id, sent_by, session_id, note, before_version, after_version,
             status, created_at, ended_at, review_dismissed_at
      FROM artifact_comment_batches
      WHERE artifact_id = ? AND id = ?`),
    activeBatchesAll: sql(`
      SELECT b.id, b.artifact_id, b.sent_by, b.session_id, b.note, b.before_version, b.after_version,
             b.status, b.created_at, b.ended_at, b.review_dismissed_at
      FROM artifact_comment_batches b
      JOIN artifacts a ON a.id = b.artifact_id
      WHERE b.status IN ('running', 'queued')
        AND a.deleted_at IS NULL
        AND (a.owner_account_id IS NULL OR a.owner_account_id = ?)
      ORDER BY b.created_at ASC, b.id ASC`),
    activeBatchesForSession: sql(`
      SELECT b.id, b.artifact_id, b.sent_by, b.session_id, b.note, b.before_version, b.after_version,
             b.status, b.created_at, b.ended_at, b.review_dismissed_at
      FROM artifact_comment_batches b
      JOIN artifacts a ON a.id = b.artifact_id
      WHERE b.session_id = ? AND b.status IN ('running', 'queued')
        AND a.deleted_at IS NULL
        AND (a.owner_account_id IS NULL OR a.owner_account_id = ?)
      ORDER BY b.created_at ASC, b.id ASC`),
    batchItemsOf: sql(`
      SELECT batch_id, thread_id, outcome, changed_version, updated_at
      FROM artifact_comment_batch_items
      WHERE artifact_id = ?
      ORDER BY batch_id, seq`),
    batchItemsIn: sql(`
      SELECT thread_id, outcome, changed_version, updated_at
      FROM artifact_comment_batch_items
      WHERE artifact_id = ? AND batch_id = ?
      ORDER BY seq`),
    insertBatch: sql(`
      INSERT INTO artifact_comment_batches
        (artifact_id, id, sent_by, session_id, note, before_version, after_version, status, created_at, ended_at, review_dismissed_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL)`),
    insertBatchItem: sql(`
      INSERT INTO artifact_comment_batch_items
        (artifact_id, batch_id, seq, thread_id, outcome, changed_version, updated_at)
      VALUES (?, ?, ?, ?, 'queued', NULL, ?)`),
    pruneOldBatches: sql(`
      DELETE FROM artifact_comment_batches
      WHERE artifact_id = ? AND status IN ('completed', 'stopped')
        AND id NOT IN (
          SELECT id FROM artifact_comment_batches
          WHERE artifact_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        )`),
    setBatchStatus: sql(`
      UPDATE artifact_comment_batches
      SET status = ?, after_version = ?, ended_at = ?
      WHERE artifact_id = ? AND id = ?`),
    promoteBatch: sql(`
      UPDATE artifact_comment_batches
      SET status = 'running', before_version = ?
      WHERE artifact_id = ? AND id = ? AND status = 'queued'`),
    dismissBatch: sql(`
      UPDATE artifact_comment_batches
      SET review_dismissed_at = ?
      WHERE artifact_id = ? AND id = ?`),
    updateBatchItem: sql(`
      UPDATE artifact_comment_batch_items
      SET outcome = ?, changed_version = ?, updated_at = ?
      WHERE artifact_id = ? AND batch_id = ? AND thread_id = ?`),
    markItemAsked: sql(`
      UPDATE artifact_comment_batch_items
      SET outcome = 'asked', updated_at = ?
      WHERE artifact_id = ? AND batch_id = ? AND thread_id = ? AND outcome = 'queued'`),
    setThreadBatchSent: sql(`
      UPDATE artifact_threads
      SET sent_at = ?, sent_to = ?, batch_id = ?, changed_at = NULL, changed_by = NULL
      WHERE artifact_id = ? AND id = ?`),
    setThreadChanged: sql(`
      UPDATE artifact_threads
      SET changed_at = ?, changed_by = ?, before_version = COALESCE(?, before_version), after_version = ?
      WHERE artifact_id = ? AND id = ? AND resolved_at IS NULL`),
    setThreadBatchVersions: sql(`
      UPDATE artifact_threads
      SET before_version = ?, after_version = ?
      WHERE artifact_id = ? AND id = ?`),
    returnThreadToDraft: sql(`
      UPDATE artifact_threads
      SET sent_at = NULL, sent_to = NULL, batch_id = NULL, changed_at = NULL, changed_by = NULL
      WHERE artifact_id = ? AND id = ? AND resolved_at IS NULL`),
    clearCommentSentForBatch: sql(`
      UPDATE artifact_comments
      SET sent_at = NULL, sent_to = NULL
      WHERE artifact_id = ? AND thread_id = ? AND session_id IS NULL AND sent_at >= ?`),
    clearThreadChanged: sql(`
      UPDATE artifact_threads
      SET changed_at = NULL, changed_by = NULL, batch_id = NULL
      WHERE artifact_id = ? AND id = ?`),
    editCommentBody: sql(`
      UPDATE artifact_comments
      SET body = ?
      WHERE artifact_id = ? AND thread_id = ? AND n = ? AND session_id IS NULL AND sent_at IS NULL`),
    maxBatchVersion: sql(`
      SELECT MAX(n) AS n FROM artifact_versions WHERE artifact_id = ? AND batch_id = ?`),
  }
}

export type CommentBatchStatements = ReturnType<typeof prepareCommentBatches>

function batchItemRow(row: Row): CommentBatchItem {
  return {
    threadId: String(row.thread_id),
    outcome: String(row.outcome) as CommentBatchItemOutcome,
    changedVersion: optionalInt(row.changed_version),
    updatedAt: Number(row.updated_at),
  }
}

function batchRow(row: Row, items: CommentBatchItem[]): CommentBatch {
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    sentBy: String(row.sent_by),
    sessionId: String(row.session_id),
    note: optionalText(row.note),
    beforeVersion: Number(row.before_version),
    afterVersion: optionalInt(row.after_version),
    status: String(row.status) as CommentBatchStatus,
    createdAt: Number(row.created_at),
    endedAt: optionalInt(row.ended_at),
    reviewDismissedAt: optionalInt(row.review_dismissed_at),
    items,
  }
}

export function readArtifactBatches(
  sql: CommentBatchStatements,
  artifactId: string,
): CommentBatch[] {
  const itemsByBatch = new Map<string, CommentBatchItem[]>()
  for (const row of sql.batchItemsOf.all(artifactId)) {
    const id = String(row.batch_id)
    const list = itemsByBatch.get(id)
    const item = batchItemRow(row)
    if (list) list.push(item)
    else itemsByBatch.set(id, [item])
  }
  return sql.batchesOf
    .all(artifactId)
    .map((row) => batchRow(row, itemsByBatch.get(String(row.id)) ?? []))
}

export function readOneBatch(
  sql: CommentBatchStatements,
  artifactId: string,
  batchId: string,
): CommentBatch | null {
  const row = sql.batchOf.get(artifactId, batchId)
  if (!row) return null
  return batchRow(row, sql.batchItemsIn.all(artifactId, batchId).map(batchItemRow))
}

export function readActiveBatches(
  sql: CommentBatchStatements,
  sessionId: string | null,
  accountId: string | null,
): CommentBatch[] {
  const rows =
    sessionId !== null
      ? sql.activeBatchesForSession.all(sessionId, accountId)
      : sql.activeBatchesAll.all(accountId)
  return rows.map((row) => {
    const artifactId = String(row.artifact_id)
    const id = String(row.id)
    return batchRow(row, sql.batchItemsIn.all(artifactId, id).map(batchItemRow))
  })
}

export function insertCommentBatch(
  batchSql: CommentBatchStatements,
  threadSql: {
    assertThread: (threadId: string) => void
    markCommentSentAt: (
      at: number,
      sessionId: string,
      artifactId: string,
      threadId: string,
      n: number,
      createdAt: number,
    ) => void
    markCommentSent: (
      at: number,
      sessionId: string,
      artifactId: string,
      threadId: string,
      n: number,
    ) => void
    markCommentsSent: (at: number, sessionId: string, artifactId: string, threadId: string) => void
    hasUnsentComment: (artifactId: string, threadId: string) => boolean
  },
  params: {
    id: string
    batchId: string
    sentBy: string
    sessionId: string
    threadIds: readonly string[]
    note: string | null
    sentComments?: readonly SentThreadScope[]
    queued: boolean
    head: number
    at: number
  },
): CommentBatch {
  const existing = readOneBatch(batchSql, params.id, params.batchId)
  if (existing) return existing

  const uniqueIds = [...new Set(params.threadIds)]
  for (const threadId of uniqueIds) threadSql.assertThread(threadId)

  const status: CommentBatchStatus = params.queued ? 'queued' : 'running'
  batchSql.insertBatch.run(
    params.id,
    params.batchId,
    params.sentBy,
    params.sessionId,
    params.note,
    params.head,
    status,
    params.at,
  )

  const scopeByThread =
    params.sentComments !== undefined
      ? new Map(params.sentComments.map((scope) => [scope.threadId, scope]))
      : null

  uniqueIds.forEach((threadId, seq) => {
    batchSql.insertBatchItem.run(params.id, params.batchId, seq, threadId, params.at)
    const scope = scopeByThread?.get(threadId)
    if (scope !== undefined) {
      for (const ref of scope.comments) {
        if (ref.createdAt !== undefined) {
          threadSql.markCommentSentAt(
            params.at,
            params.sessionId,
            params.id,
            threadId,
            ref.n,
            ref.createdAt,
          )
        } else {
          threadSql.markCommentSent(params.at, params.sessionId, params.id, threadId, ref.n)
        }
      }
      if (!threadSql.hasUnsentComment(params.id, threadId)) {
        batchSql.setThreadBatchSent.run(
          params.at,
          params.sessionId,
          params.batchId,
          params.id,
          threadId,
        )
      }
    } else {
      threadSql.markCommentsSent(params.at, params.sessionId, params.id, threadId)
      batchSql.setThreadBatchSent.run(
        params.at,
        params.sessionId,
        params.batchId,
        params.id,
        threadId,
      )
    }
  })

  batchSql.pruneOldBatches.run(params.id, params.id, BATCHES_PER_ARTIFACT)
  return readOneBatch(batchSql, params.id, params.batchId)!
}

export function settleBatchInDb(
  batchSql: CommentBatchStatements,
  params: {
    id: string
    batchId: string
    status: 'completed' | 'stopped'
    head: number
    at: number
  },
): { batch: CommentBatch; returnedThreadIds: string[] } | null {
  const batch = readOneBatch(batchSql, params.id, params.batchId)
  if (!batch) return null
  if (batch.status === 'completed' || batch.status === 'stopped') {
    return { batch, returnedThreadIds: [] }
  }

  const maxTagged = optionalInt(batchSql.maxBatchVersion.get(params.id, params.batchId)?.n)
  const afterVersion =
    maxTagged !== null && maxTagged > batch.beforeVersion
      ? maxTagged
      : params.head > batch.beforeVersion
        ? params.head
        : null

  const returnedThreadIds: string[] = []
  for (const item of batch.items) {
    if (item.outcome === 'queued') {
      batchSql.updateBatchItem.run(
        'returned',
        null,
        params.at,
        params.id,
        params.batchId,
        item.threadId,
      )
      batchSql.returnThreadToDraft.run(params.id, item.threadId)
      // Also restore unsent status on user messages sent as part of this batch so they stay editable and included in the next send.
      batchSql.clearCommentSentForBatch.run(params.id, item.threadId, batch.createdAt)
      returnedThreadIds.push(item.threadId)
    } else if (item.outcome === 'changed' && afterVersion !== null) {
      batchSql.setThreadBatchVersions.run(
        batch.beforeVersion,
        afterVersion,
        params.id,
        item.threadId,
      )
    }
  }

  batchSql.setBatchStatus.run(params.status, afterVersion, params.at, params.id, params.batchId)
  return {
    batch: readOneBatch(batchSql, params.id, params.batchId)!,
    returnedThreadIds,
  }
}

export function promoteBatchInDb(
  batchSql: CommentBatchStatements,
  params: { id: string; batchId: string; head: number },
): CommentBatch | null {
  const result = batchSql.promoteBatch.run(params.head, params.id, params.batchId)
  if (Number(result.changes) === 0) return null
  return readOneBatch(batchSql, params.id, params.batchId)
}

export function markThreadChangedInDb(
  batchSql: CommentBatchStatements,
  params: {
    id: string
    threadId: string
    sessionId: string
    batchId: string | null
    head: number
    at: number
  },
): void {
  const batch = params.batchId ? readOneBatch(batchSql, params.id, params.batchId) : null
  const beforeVersion = batch ? batch.beforeVersion : null
  const afterVersion = batch && params.head > batch.beforeVersion ? params.head : null
  batchSql.setThreadChanged.run(
    params.at,
    params.sessionId,
    beforeVersion,
    afterVersion,
    params.id,
    params.threadId,
  )
  if (batch) {
    batchSql.updateBatchItem.run(
      'changed',
      afterVersion ?? params.head,
      params.at,
      params.id,
      batch.id,
      params.threadId,
    )
  }
}

export function deleteCommentInDb<TThread>(
  threadSql: {
    commentAt: (artifactId: string, threadId: string, n: number) => Row | undefined
    deleteCommentAt: (artifactId: string, threadId: string, n: number) => void
    commentsIn: (artifactId: string, threadId: string) => Row[]
    deleteArtifactThread: (artifactId: string, threadId: string) => void
    lastSentComment: (artifactId: string, threadId: string) => Row | undefined
    lastAgentComment: (artifactId: string, threadId: string) => Row | undefined
    setSent: (at: number | null, to: string | null, artifactId: string, threadId: string) => void
    threadNow: (artifactId: string, threadId: string) => TThread
    fail: (message: string, code: 'not_found' | 'conflict', i18n?: HostMessage) => Error
  },
  id: string,
  threadId: string,
  commentN: number,
): TThread | null {
  const comment = threadSql.commentAt(id, threadId, commentN)
  if (!comment) {
    throw threadSql.fail(`${threadId} has no comment ${commentN}`, 'not_found', {
      key: 'artifacts.noComment',
      params: { thread: threadId, comment: commentN },
    })
  }
  if (comment.session_id !== null || comment.sent_at !== null) {
    throw threadSql.fail(
      `Comment ${commentN} in ${threadId} cannot be deleted individually`,
      'conflict',
      {
        key: 'artifacts.commentCannotDelete',
      },
    )
  }
  threadSql.deleteCommentAt(id, threadId, commentN)
  const remaining = threadSql.commentsIn(id, threadId)
  if (remaining.length === 0) {
    threadSql.deleteArtifactThread(id, threadId)
    return null
  }
  const hasUnsent = remaining.some((c) => c.session_id === null && c.sent_at === null)
  if (!hasUnsent) {
    const lastSent = threadSql.lastSentComment(id, threadId)
    if (lastSent && lastSent.sent_at !== null) {
      threadSql.setSent(Number(lastSent.sent_at), optionalText(lastSent.sent_to), id, threadId)
    } else {
      const lastAgent = threadSql.lastAgentComment(id, threadId)
      if (lastAgent) {
        threadSql.setSent(
          Number(lastAgent.created_at),
          optionalText(lastAgent.session_id),
          id,
          threadId,
        )
      }
    }
  }
  return threadSql.threadNow(id, threadId)
}

export function markThreadsSentInDb(
  threadSql: {
    assertThread: (threadId: string) => void
    markCommentSentAt: (
      at: number,
      sessionId: string,
      artifactId: string,
      threadId: string,
      n: number,
      createdAt: number,
    ) => void
    markCommentSent: (
      at: number,
      sessionId: string,
      artifactId: string,
      threadId: string,
      n: number,
    ) => void
    markCommentsSent: (at: number, sessionId: string, artifactId: string, threadId: string) => void
    hasUnsentComment: (artifactId: string, threadId: string) => boolean
    setSent: (at: number | null, to: string | null, artifactId: string, threadId: string) => void
  },
  params: {
    id: string
    threadIds: readonly string[]
    sessionId: string
    at: number
    sentComments?: readonly SentThreadScope[]
  },
): null {
  const scopeByThread =
    params.sentComments !== undefined
      ? new Map(params.sentComments.map((scope) => [scope.threadId, scope]))
      : null
  for (const threadId of params.threadIds) {
    threadSql.assertThread(threadId)
    const scope = scopeByThread?.get(threadId)
    if (scope !== undefined) {
      for (const ref of scope.comments) {
        if (ref.createdAt !== undefined) {
          threadSql.markCommentSentAt(
            params.at,
            params.sessionId,
            params.id,
            threadId,
            ref.n,
            ref.createdAt,
          )
        } else {
          threadSql.markCommentSent(params.at, params.sessionId, params.id, threadId, ref.n)
        }
      }
      if (threadSql.hasUnsentComment(params.id, threadId)) {
        threadSql.setSent(null, null, params.id, threadId)
      } else {
        threadSql.setSent(params.at, params.sessionId, params.id, threadId)
      }
    } else {
      threadSql.setSent(params.at, params.sessionId, params.id, threadId)
      threadSql.markCommentsSent(params.at, params.sessionId, params.id, threadId)
    }
  }
  return null
}

export interface CommentBatchDbHost {
  artifactIn: (
    id: string,
    project: string | null,
    live: boolean,
    accountId: string | null,
  ) => { head: number }
  threadRow: (artifactId: string, threadId: string) => Row
  threadNow: (artifactId: string, threadId: string) => unknown
  commentAt: (artifactId: string, threadId: string, n: number) => Row | undefined
  markCommentSentAt: (
    at: number,
    sessionId: string,
    artifactId: string,
    threadId: string,
    n: number,
    createdAt: number,
  ) => void
  markCommentSent: (
    at: number,
    sessionId: string,
    artifactId: string,
    threadId: string,
    n: number,
  ) => void
  markCommentsSent: (at: number, sessionId: string, artifactId: string, threadId: string) => void
  hasUnsentComment: (artifactId: string, threadId: string) => boolean
  transaction: <T>(run: () => T) => T
  fail: (message: string, code: 'not_found' | 'conflict') => Error
}

export function runCommentBatchCall(
  bSql: CommentBatchStatements,
  host: CommentBatchDbHost,
  call: { name: string; params: Record<string, unknown> },
): unknown {
  const p = call.params
  switch (call.name) {
    case 'editComment':
      return host.transaction(() => {
        const id = String(p.id)
        const threadId = String(p.threadId)
        const commentN = Number(p.commentN)
        host.artifactIn(
          id,
          (p.project as string | null) ?? null,
          true,
          (p.accountId as string | null) ?? null,
        )
        host.threadRow(id, threadId)
        const row = host.commentAt(id, threadId, commentN)
        if (!row) throw host.fail(`${threadId} has no comment ${commentN}`, 'not_found')
        if (row.session_id !== null || row.sent_at !== null) {
          throw host.fail(`Comment ${commentN} in ${threadId} cannot be edited`, 'conflict')
        }
        bSql.editCommentBody.run(String(p.body), id, threadId, commentN)
        return host.threadNow(id, threadId)
      })
    case 'markThreadChanged':
      return host.transaction(() => {
        const id = String(p.id)
        const threadId = String(p.threadId)
        const artifact = host.artifactIn(
          id,
          (p.project as string | null) ?? null,
          true,
          (p.accountId as string | null) ?? null,
        )
        const row = host.threadRow(id, threadId)
        if (row.resolved_at === null) {
          markThreadChangedInDb(bSql, {
            id,
            threadId,
            sessionId: String(p.sessionId),
            batchId: optionalText(row.batch_id),
            head: artifact.head,
            at: Number(p.at),
          })
        }
        return host.threadNow(id, threadId)
      })
    case 'commentBatches': {
      const id = String(p.id)
      host.artifactIn(
        id,
        (p.project as string | null) ?? null,
        false,
        (p.accountId as string | null) ?? null,
      )
      return readArtifactBatches(bSql, id)
    }
    case 'activeCommentBatches':
      return readActiveBatches(
        bSql,
        (p.sessionId as string | null) ?? null,
        (p.accountId as string | null) ?? null,
      )
    case 'startCommentBatch':
      return host.transaction(() => {
        const id = String(p.id)
        const artifact = host.artifactIn(id, null, true, (p.accountId as string | null) ?? null)
        return insertCommentBatch(
          bSql,
          {
            assertThread: (tid) => void host.threadRow(id, tid),
            markCommentSentAt: host.markCommentSentAt,
            markCommentSent: host.markCommentSent,
            markCommentsSent: host.markCommentsSent,
            hasUnsentComment: host.hasUnsentComment,
          },
          {
            id,
            batchId: String(p.batchId),
            sentBy: String(p.sentBy),
            sessionId: String(p.sessionId),
            threadIds: p.threadIds as readonly string[],
            note: (p.note as string | null) ?? null,
            sentComments: p.sentComments as readonly SentThreadScope[] | undefined,
            queued: Boolean(p.queued),
            head: artifact.head,
            at: Number(p.at),
          },
        )
      })
    case 'settleCommentBatch':
      return host.transaction(() => {
        const id = String(p.id)
        const artifact = host.artifactIn(id, null, false, (p.accountId as string | null) ?? null)
        const settled = settleBatchInDb(bSql, {
          id,
          batchId: String(p.batchId),
          status: p.status as 'completed' | 'stopped',
          head: artifact.head,
          at: Number(p.at),
        })
        if (!settled) throw host.fail(`No batch ${String(p.batchId)}`, 'not_found')
        return settled
      })
    case 'promoteCommentBatch':
      return host.transaction(() => {
        const id = String(p.id)
        const artifact = host.artifactIn(id, null, true, (p.accountId as string | null) ?? null)
        return promoteBatchInDb(bSql, { id, batchId: String(p.batchId), head: artifact.head })
      })
    case 'dismissCommentBatch': {
      const id = String(p.id)
      host.artifactIn(id, null, false, (p.accountId as string | null) ?? null)
      bSql.dismissBatch.run(Number(p.at), id, String(p.batchId))
      return null
    }
    default:
      throw new Error(`Unknown comment batch call ${call.name}`)
  }
}
