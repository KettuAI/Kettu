import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { isMemoryStep, type ThreadEntry } from '@shared/thread'
import { ToolCallCard, type ToolCallLabels } from '@renderer/components/affect/tool-call-card'
import { cn } from '@renderer/lib/utils'
import { useFindRevealNonce } from '@renderer/stores/find'
import {
  thoughtTranslationOf,
  useThoughtTranslationsStore,
} from '@renderer/stores/thought-translations'
import { isFresh } from '@renderer/stores/threads'
import { isGitCommand } from '../timeline-rail'
import { thoughtTitle, toolLabel } from './helpers'
import { MemoryStep } from './memory-entry'
import { entryPictures } from './row-pictures'
import { RowThumbs } from './row-thumbs'
import { ThoughtBody, ToolBody, ToolSummary } from './tool-call-parts'
import { toolHasBody, type StepFacts } from './tool-call-model'
import {
  expandPrefsKey,
  shouldAutoExpandStep,
  useAutoExpand,
  useThreadExpandPrefs,
} from './use-opened'

/**
 * Stands in for a step's card while its group is folded. The group's line reads the icon, status
 * and times off its children's props, so it needs them even when nothing is drawn.
 */
export function StepStub(props: Omit<StepFacts, 'glyph'> & { icon: ReactNode }): null {
  void props
  return null
}

/**
 * A step of the thread's work on affectUI's Tool Call Card: a tool call, a thought or a project
 * memory write. Its facts come as props of their own (tool-call-model.ts), which a group reads.
 * `note` follows a tool call's target; a call a routine allowed says so by default. Its content
 * renders once the card first opens; until then the body is null, since false would leave the card
 * without one. A step on its own leads with its chevron, as the runs around it do; on a run's
 * `rail` the chevron closes the row.
 */
export function StepCard({
  sessionId,
  entry,
  projectPath,
  labels,
  note,
  rail = false,
  status,
  startedAt,
  duration,
  time,
  icon,
  late = false,
}: Omit<StepFacts, 'glyph'> & {
  sessionId: string
  entry: ThreadEntry
  projectPath: string
  labels: Partial<ToolCallLabels>
  note?: string
  rail?: boolean
  icon: ReactNode
  /** Mounted after its run first opened, out of view, so it takes no part in the entrance. */
  late?: boolean
}) {
  const { t } = useTranslation('session')
  // A step that arrived while shown draws its part of a run's timeline in (session.css).
  const [fresh] = useState(() => isFresh(sessionId, entry.id))
  const prefs = useThreadExpandPrefs()
  const revealNonce = useFindRevealNonce(sessionId, entry.id)
  const autoOpen = shouldAutoExpandStep(entry, status, prefs)
  const { open, opened, onOpenChange, opening } = useAutoExpand(
    autoOpen,
    expandPrefsKey(prefs),
    revealNonce,
  )
  const openOnError = prefs.autoExpandTools !== 'none' && prefs.autoExpandDepth !== 'groups'
  const facts = {
    'data-entry-id': entry.id,
    status,
    startedAt,
    duration,
    time,
    icon,
    labels,
    chevron: rail ? ('after' as const) : ('before' as const),
    className:
      cn(
        fresh && 'ks-step-new',
        opening && 'ks-step-opening',
        late && 'ks-step-late',
        entry.kind === 'tool' && isGitCommand(entry) && status !== 'error' && 'ks-step-git',
      ) || undefined,
    shine: true,
    onOpenChange,
  }
  if (entry.kind === 'tool') {
    const label = toolLabel(entry, projectPath, entry.status === 'completed')
    const pictures = entryPictures(entry)
    const result = entry.permissionResult
    if (note === undefined && typeof result === 'object' && result?.by === 'routine') {
      note = t('permission.answer.allowedByRoutine')
    }
    return (
      <ToolCallCard
        {...facts}
        open={open}
        openOnError={openOnError}
        name={label.verb ?? label.target ?? entry.title}
        summary={
          label.verb && label.target ? (
            <ToolSummary entry={entry} target={label.target} note={note} />
          ) : (
            note
          )
        }
        trail={
          pictures.length > 0 ? <RowThumbs sessionId={sessionId} pictures={pictures} /> : undefined
        }
      >
        {toolHasBody(entry, projectPath) ? (
          opened ? (
            <ToolBody sessionId={sessionId} entryId={entry.id} projectPath={projectPath} />
          ) : null
        ) : (
          false
        )}
      </ToolCallCard>
    )
  }
  if (entry.kind === 'memory' && isMemoryStep(entry)) {
    return <MemoryStep sessionId={sessionId} entry={entry} card={facts} />
  }
  if (entry.kind === 'thought') {
    return (
      <ThoughtStepCard
        sessionId={sessionId}
        entry={entry}
        facts={facts}
        open={open}
        opened={opened}
      />
    )
  }
  return null
}

function ThoughtStepCard({
  sessionId,
  entry,
  facts,
  open,
  opened,
}: {
  sessionId: string
  entry: Extract<ThreadEntry, { kind: 'thought' }>
  facts: Omit<Parameters<typeof ToolCallCard>[0], 'name' | 'summary' | 'children'>
  open: boolean
  opened: boolean
}) {
  const { t, i18n } = useTranslation('session')
  const language = i18n.language || 'en'
  const record = useThoughtTranslationsStore((s) =>
    thoughtTranslationOf(s.records, sessionId, entry.id, entry.markdown, language),
  )
  const showingTranslation =
    !entry.streaming &&
    record.status === 'translated' &&
    record.view === 'translation' &&
    record.translation !== null
  const summarySource = showingTranslation ? record.translation! : entry.markdown
  return (
    <ToolCallCard
      {...facts}
      open={open}
      openOnError={false}
      name={t('summary.thought')}
      summary={thoughtTitle(summarySource) ?? undefined}
    >
      {entry.markdown.trim() ? (
        opened ? (
          <ThoughtBody sessionId={sessionId} entryId={entry.id} />
        ) : null
      ) : (
        false
      )}
    </ToolCallCard>
  )
}
