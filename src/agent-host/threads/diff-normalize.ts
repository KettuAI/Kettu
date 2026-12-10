// Unified write-path normalization for edit diffs entering a live thread before broadcast and
// persistence. Guarantees all harnesses share the same lossless compaction boundary without
// affecting file creations (`oldText: null`), deletions (`toolKind: 'delete'`), or small edits.

import { compactDiffItem } from '@shared/diff-hunks'
import type { EntryChanges, Patch, ThreadState, ToolContent, ToolEntry } from '@shared/thread'

/** Compacts eligible large edit diffs inside a tool content array, preserving identity when unchanged. */
export function compactToolContent(
  content: readonly ToolContent[],
  toolKind?: string,
): ToolContent[] {
  let out: ToolContent[] | null = null
  for (let i = 0; i < content.length; i++) {
    const item = content[i]!
    if (item.type !== 'diff') continue
    const compacted = compactDiffItem(item, { toolKind })
    if (compacted !== item) {
      out ??= [...content]
      out[i] = compacted
    }
  }
  return out ?? (content as ToolContent[])
}

/** Compacts eligible large edit diffs on a tool entry, preserving identity when unchanged. */
export function compactToolEntryDiffs(entry: ToolEntry): ToolEntry {
  if (entry.content.length === 0) return entry
  const nextContent = compactToolContent(entry.content, entry.toolKind)
  return nextContent === entry.content ? entry : { ...entry, content: nextContent }
}

/**
 * Normalizes large edit diffs carried by `entry.add` and `entry.update` patches before they enter
 * `live.thread`, client patch broadcasts, and SQLite checkpoints.
 */
export function compactToolDiffPatch(thread: ThreadState, patch: Patch): Patch {
  if (patch.op === 'entry.add') {
    if (patch.entry.kind !== 'tool' || patch.entry.content.length === 0) return patch
    const nextEntry = compactToolEntryDiffs(patch.entry)
    return nextEntry === patch.entry ? patch : { op: 'entry.add', entry: nextEntry }
  }
  if (patch.op === 'entry.update') {
    const changes = patch.changes as Partial<ToolEntry>
    if (!Array.isArray(changes.content) || changes.content.length === 0) return patch
    const existing = thread.byId[patch.id]
    if (existing !== undefined && existing.kind !== 'tool') return patch
    const toolKind = changes.toolKind ?? (existing?.kind === 'tool' ? existing.toolKind : undefined)
    const nextContent = compactToolContent(changes.content, toolKind)
    if (nextContent === changes.content) return patch
    return {
      ...patch,
      changes: { ...patch.changes, content: nextContent } as EntryChanges,
    }
  }
  return patch
}
