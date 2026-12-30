// What a thread's work shows on affectUI's Tool Call Card: each step's glyph, status and time.
// A Tool Call Group reads its cards' own props (icon, status, startedAt, duration) to sum them
// up, so a step's card takes these straight from here.

import { useMemo } from 'react'
import {
  AiBrain01Icon,
  ArrowDataTransferHorizontalIcon,
  ComputerTerminal01Icon,
  Delete02Icon,
  File01Icon,
  FileEditIcon,
  Globe02Icon,
  Image01Icon,
  Notebook01Icon,
  RepeatIcon,
  Search01Icon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { toolHasExpandableFailureDetail } from '@shared/hook-failure'
import { isMcpToolDisplay } from '@shared/mcp-call'
import {
  hasToolDigest,
  isMemoryStep,
  toolContentItems,
  type ThreadEntry,
  type ToolEntry,
  type ToolKind,
} from '@shared/thread'
import type { ToolCallLabels, ToolCallStatus } from '@renderer/components/affect/tool-call-card'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import { isSwarmToolEntry } from '@renderer/features/swarm/swarm-model'
import { toolMedia } from '../media/named'
import { toolTime } from '../tool-times'
import { toolLabel, toolStep } from './helpers'
import { drawingOfEntry, entryPictures, type RowPicture } from './row-pictures'
import { hasCommandContent } from './shell'

export const KIND_GLYPH: Record<ToolKind, IconSvgElement> = {
  read: File01Icon,
  edit: FileEditIcon,
  delete: Delete02Icon,
  move: ArrowDataTransferHorizontalIcon,
  search: Search01Icon,
  execute: ComputerTerminal01Icon,
  think: AiBrain01Icon,
  fetch: Globe02Icon,
  switch_mode: RepeatIcon,
  other: Wrench01Icon,
}

/** Kettu's memory, wherever a write to it shows. */
export const MEMORY_GLYPH = Notebook01Icon

export const toolCallStatus = (status: ToolEntry['status']): ToolCallStatus =>
  status === 'completed'
    ? 'success'
    : status === 'failed'
      ? 'error'
      : status === 'cancelled'
        ? 'cancelled'
        : 'running'

/** A step's card facts: its glyph, status and, when this window saw it, its time. */
export interface StepFacts {
  glyph: IconSvgElement
  status: ToolCallStatus
  startedAt?: number
  duration?: number
  /** Whether its time is known, so the card shows one. */
  time: boolean
}

export function stepFacts(sessionId: string, entry: ThreadEntry): StepFacts | null {
  if (entry.kind === 'tool') {
    const drawing = drawingOfEntry(entry)
    const step = drawing ? toolStep(entry) : null
    const status = toolCallStatus(step?.kind === 'tool' ? step.status : entry.status)
    const seen = toolTime(sessionId, entry.id)
    const time = {
      startedAt: seen.startedAt,
      durationMs: status === 'running' ? undefined : (drawing?.ms ?? seen.durationMs),
    }
    const effectiveKind: ToolKind =
      entry.toolKind === 'execute' && isMcpToolDisplay(entry) ? 'other' : entry.toolKind
    return {
      glyph: drawing
        ? Image01Icon
        : isSwarmToolEntry(entry)
          ? SWARM_ICON
          : KIND_GLYPH[effectiveKind],
      status,
      startedAt: time.startedAt,
      duration: time.durationMs,
      time: status === 'running' ? time.startedAt !== undefined : time.durationMs !== undefined,
    }
  }
  if (entry.kind === 'thought') {
    return {
      glyph: AiBrain01Icon,
      status: entry.streaming ? 'running' : 'success',
      duration: entry.durationMs,
      time: entry.durationMs !== undefined,
    }
  }
  // A direct project or Bot memory write is done as it shows; an undone one reads as cancelled, its word "Undone".
  if (entry.kind === 'memory' && isMemoryStep(entry)) {
    return {
      glyph: MEMORY_GLYPH,
      status: entry.status === 'undone' ? 'cancelled' : 'success',
      time: false,
    }
  }
  return null
}

/**
 * The kinds a run's row stacks: those of its latest steps, each once and up to three, oldest
 * first, each keyed by its latest step so a new step's icon pops in.
 */
export function stackedGlyphs(
  sessionId: string,
  entries: readonly ThreadEntry[],
): { id: string; glyph: IconSvgElement }[] {
  const stack: { id: string; glyph: IconSvgElement }[] = []
  for (let i = entries.length - 1; i >= 0 && stack.length < 3; i--) {
    const entry = entries[i]!
    const glyph = stepFacts(sessionId, entry)?.glyph
    if (glyph && !stack.some((s) => s.glyph === glyph)) stack.unshift({ id: entry.id, glyph })
  }
  return stack
}

const toolHasBodyCache = new WeakMap<ToolEntry, { projectPath: string; value: boolean }>()

function computeToolHasBody(entry: ToolEntry, projectPath: string): boolean {
  if (hasToolDigest(entry) || drawingOfEntry(entry)) return true
  if (typeof entry.permissionResult === 'object' && entry.permissionResult?.by === 'side') {
    return true
  }
  if (toolHasExpandableFailureDetail(entry)) return true
  const label = toolLabel(entry, projectPath)
  const command = label.kind === 'command' ? label.target : null
  if (command) {
    if (command.length > 60 || command.includes('\n')) return true
    if (hasCommandContent(toolContentItems(entry), command)) return true
    return toolMedia(entry, projectPath).length > 0
  }
  return entry.content.length > 0 || toolMedia(entry, projectPath).length > 0
}

/** Whether a call has details to open. */
export function toolHasBody(entry: ToolEntry, projectPath: string): boolean {
  const cached = toolHasBodyCache.get(entry)
  if (cached && cached.projectPath === projectPath) return cached.value
  const value = computeToolHasBody(entry, projectPath)
  toolHasBodyCache.set(entry, { projectPath, value })
  return value
}

/** The pictures of a run's steps, in thread order. */
export function runPictures(
  entries: readonly (ThreadEntry | undefined)[],
  workspaceRoot?: string | null,
): RowPicture[] {
  return entries.flatMap((entry) =>
    entry?.kind === 'tool' ? entryPictures(entry, workspaceRoot) : [],
  )
}

/** The card's and the group's words. */
export function useToolCallLabels(): Partial<ToolCallLabels> {
  const { t } = useTranslation('session')
  return useMemo(
    () => ({
      failed: t('status.failed'),
      cancelled: t('status.cancelled'),
      usingTools: t('toolCall.usingTools'),
      used: (count: number) => t('summary.tool', { count }),
      failedCount: (failed: number) => t('summary.failed', { failed }),
      announce: (name: string, status: ToolCallStatus) =>
        t(`toolCall.announce.${status}`, { name }),
      copy: (what: string) => t('toolCall.copy', { what: what.toLowerCase() }),
      copied: t('toolCall.copied'),
      collapse: t('toolCall.collapse'),
    }),
    [t],
  )
}
