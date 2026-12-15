// Pure diff/thread context extraction helpers and `useReviewContextChips` hook shared between
// the Overview Decision Desk stage and the on-demand right Context Preview Drawer.

import { useMemo } from 'react'
import type { AgentInboxArtifact } from '@shared/agent-inbox'
import type { BotDelivery } from '@shared/bot-delivery'
import {
  isDiffContentItem,
  toolContentItems,
  type DiffContent,
  type ThreadState,
} from '@shared/thread'
import { useOutputs } from '@renderer/features/sidebar/use-outputs'
import { relativePath } from '@renderer/lib/format'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore } from '@renderer/stores/threads'

export const NO_OUTPUTS_SUMMARY = {
  id: '',
  updatedAt: 0,
} as Parameters<typeof useOutputs>[0]

const MAX_DIFF_FILES = 12
const MAX_DIFF_LINES_PER_FILE = 40
const MAX_THREAD_MESSAGES = 10

export interface ContextDrawerSubject {
  sessionId: string | null
  workSessionId?: string | null
  taskId: string | null
  projectPath: string
  hostId: string | null
  extraArtifacts?: readonly AgentInboxArtifact[]
  delivery?: BotDelivery | null
  entryId?: string | null
}

export interface ParsedDiffLine {
  kind: 'add' | 'del' | 'ctx'
  text: string
}

export interface ParsedDiffFile {
  path: string
  displayPath: string
  added: number
  removed: number
  lines: ParsedDiffLine[]
}

export interface RecentMessageItem {
  id: string
  role: 'user' | 'agent'
  text: string
  at: number | null
}

export interface ReviewContextChipsData {
  diffFileCount: number
  diffAdded: number
  diffRemoved: number
  artifacts: AgentInboxArtifact[]
  hasThread: boolean
}

function buildDiffLines(diff: DiffContent): {
  added: number
  removed: number
  lines: ParsedDiffLine[]
} {
  const lines: ParsedDiffLine[] = []
  let added = 0
  let removed = 0

  const appendPair = (oldText: string | null, newText: string) => {
    const oldLines = oldText ? oldText.replace(/\n$/, '').split('\n') : []
    const newLines = newText ? newText.replace(/\n$/, '').split('\n') : []
    let prefix = 0
    while (
      prefix < oldLines.length &&
      prefix < newLines.length &&
      oldLines[prefix] === newLines[prefix]
    ) {
      prefix++
    }
    let suffix = 0
    while (
      suffix < oldLines.length - prefix &&
      suffix < newLines.length - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix++
    }
    const delSlice = oldLines.slice(prefix, oldLines.length - suffix)
    const addSlice = newLines.slice(prefix, newLines.length - suffix)
    removed += delSlice.length
    added += addSlice.length

    const ctxBefore = oldLines.slice(Math.max(0, prefix - 2), prefix)
    for (const line of ctxBefore) {
      if (lines.length < MAX_DIFF_LINES_PER_FILE) lines.push({ kind: 'ctx', text: ` ${line}` })
    }
    for (const line of delSlice) {
      if (lines.length < MAX_DIFF_LINES_PER_FILE) lines.push({ kind: 'del', text: `-${line}` })
    }
    for (const line of addSlice) {
      if (lines.length < MAX_DIFF_LINES_PER_FILE) lines.push({ kind: 'add', text: `+${line}` })
    }
    const ctxAfter = newLines.slice(newLines.length - suffix, newLines.length - suffix + 2)
    for (const line of ctxAfter) {
      if (lines.length < MAX_DIFF_LINES_PER_FILE) lines.push({ kind: 'ctx', text: ` ${line}` })
    }
  }

  if (diff.hunks && diff.hunks.length > 0) {
    for (const hunk of diff.hunks) {
      appendPair(hunk.oldText, hunk.newText)
    }
  } else {
    appendPair(diff.oldText, diff.newText)
  }

  return { added, removed, lines }
}

export function extractDiffFiles(
  state: ThreadState | null | undefined,
  projectPath: string,
  focusEntryId?: string | null,
): ParsedDiffFile[] {
  if (!state) return []
  const byPath = new Map<string, ParsedDiffFile>()

  const inspectEntry = (entryId: string) => {
    const entry = state.byId[entryId]
    if (!entry || (entry.kind !== 'tool' && entry.kind !== 'bot_work_request')) return
    const items = entry.kind === 'tool' ? toolContentItems(entry) : []
    for (const item of items) {
      if (!isDiffContentItem(item)) continue
      const parsed =
        item.type === 'diff'
          ? buildDiffLines(item)
          : { added: item.added ?? 0, removed: item.removed ?? 0, lines: [] as ParsedDiffLine[] }
      const displayPath = relativePath(item.path, projectPath) || item.path
      const existing = byPath.get(item.path)
      if (existing) {
        existing.added += parsed.added
        existing.removed += parsed.removed
        if (existing.lines.length < MAX_DIFF_LINES_PER_FILE) {
          existing.lines.push(
            ...parsed.lines.slice(0, MAX_DIFF_LINES_PER_FILE - existing.lines.length),
          )
        }
      } else {
        byPath.set(item.path, {
          path: item.path,
          displayPath,
          added: parsed.added,
          removed: parsed.removed,
          lines: parsed.lines,
        })
      }
    }
    if (entry.kind === 'tool' && (entry.toolKind === 'edit' || entry.toolKind === 'delete')) {
      for (const loc of entry.locations) {
        if (byPath.has(loc.path)) continue
        byPath.set(loc.path, {
          path: loc.path,
          displayPath: relativePath(loc.path, projectPath) || loc.path,
          added: 0,
          removed: 0,
          lines: [],
        })
      }
    }
  }

  if (focusEntryId && state.byId[focusEntryId]) {
    inspectEntry(focusEntryId)
  }
  for (let i = state.order.length - 1; i >= 0 && byPath.size < MAX_DIFF_FILES; i--) {
    const entryId = state.order[i]!
    if (entryId === focusEntryId) continue
    inspectEntry(entryId)
  }
  return [...byPath.values()].slice(0, MAX_DIFF_FILES)
}

export function extractRecentMessages(state: ThreadState | null | undefined): RecentMessageItem[] {
  if (!state) return []
  const out: RecentMessageItem[] = []
  for (let i = state.order.length - 1; i >= 0 && out.length < MAX_THREAD_MESSAGES; i--) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'agent') {
      const text = entry.markdown.trim()
      if (!text) continue
      out.push({ id: entry.id, role: 'agent', text: text.slice(0, 420), at: null })
    } else if (entry.kind === 'user' && !entry.approval && !entry.kettu) {
      const text = entry.content
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n')
        .trim()
      if (!text) continue
      out.push({ id: entry.id, role: 'user', text: text.slice(0, 320), at: entry.at ?? null })
    }
  }
  return out.reverse()
}

/** Lightweight context summary for rendering clickable Diff / Artifact / Thread chips in the stage. */
export function useReviewContextChips(
  subject: ContextDrawerSubject | null,
): ReviewContextChipsData {
  const targetSessionId = subject?.workSessionId ?? subject?.sessionId ?? null
  const sessionSummary = useSessionsStore((s) =>
    targetSessionId ? s.byId[targetSessionId] : undefined,
  )
  const resolvedTaskId = subject?.taskId ?? sessionSummary?.task?.taskId ?? null
  const taskView = useTasksStore((s) => (resolvedTaskId ? s.views[resolvedTaskId] : undefined))
  const replicaState = useThreadsStore((s) =>
    targetSessionId ? s.replicas[targetSessionId]?.state : undefined,
  )
  const outputs = useOutputs(sessionSummary ?? NO_OUTPUTS_SUMMARY)
  const sessionOutputs = sessionSummary ? outputs : null

  return useMemo(() => {
    if (!subject) {
      return { diffFileCount: 0, diffAdded: 0, diffRemoved: 0, artifacts: [], hasThread: false }
    }
    const diffFiles = extractDiffFiles(replicaState, subject.projectPath, subject.entryId)
    let diffFileCount = diffFiles.length
    let diffAdded = diffFiles.reduce((sum, f) => sum + f.added, 0)
    let diffRemoved = diffFiles.reduce((sum, f) => sum + f.removed, 0)
    if (diffFileCount === 0 && subject.delivery && (subject.delivery.files ?? 0) > 0) {
      diffFileCount = subject.delivery.files ?? 0
      diffAdded = subject.delivery.added ?? 0
      diffRemoved = subject.delivery.removed ?? 0
    }

    const artMap = new Map<string, AgentInboxArtifact>()
    for (const art of subject.extraArtifacts ?? []) artMap.set(art.id, art)
    for (const round of taskView?.rounds ?? []) {
      if (round.document) {
        artMap.set(round.document.artifactId, {
          id: round.document.artifactId,
          title: round.document.title,
        })
      }
    }
    for (const art of sessionOutputs?.artifacts ?? []) {
      if (!artMap.has(art.id)) artMap.set(art.id, { id: art.id, title: art.title })
    }

    const hasThread = Boolean(targetSessionId || resolvedTaskId)
    return {
      diffFileCount,
      diffAdded,
      diffRemoved,
      artifacts: [...artMap.values()],
      hasThread,
    }
  }, [subject, replicaState, taskView, sessionOutputs, targetSessionId, resolvedTaskId])
}
