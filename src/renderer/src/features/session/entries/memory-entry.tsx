import { memo, useState } from 'react'
import { Undo02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  activateMemoryStepTarget,
  resolveMemoryStepActivation,
} from '@shared/memory-step-activation'
import { isMemoryProposal, type MemoryWriteEntry } from '@shared/thread'
import { openBotColumn, openBotMemoryDoc } from '@renderer/stores/bot-panel'
import { useBotWorkReadOnly } from '@renderer/stores/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import type { ToolCallCardProps, ToolCallLabels } from '@renderer/components/affect/tool-call-card'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { openMemoryItem } from '@renderer/features/settings/memory-items'
import { host } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { memoryErrorText, memoryRefusal } from '@renderer/lib/memory-errors'
import { cn } from '@renderer/lib/utils'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openBot, useViewStore } from '@renderer/stores/view'
import { Clamp } from '../clamp'
import { Markdown } from '../markdown'
import { useEntry, useEntryAnimation } from '../use-thread'
import { AccessCard, type AccessDecision } from './access-card'
import { ToolStep } from './themed-step'
import { MEMORY_GLYPH, stepFacts, useToolCallLabels } from './tool-call-model'

/**
 * An agent's write to Kettu's memory: a direct project or Bot write as a step of the work around
 * it, and a proposed global or confirmation-gated Bot write as the permission card, which neither
 * holds the turn nor marks the session waiting.
 */
export const MemoryEntry = memo(function MemoryEntry({
  sessionId,
  entryId,
  agentName,
}: {
  sessionId: string
  entryId: string
  agentName: string
}) {
  const entry = useEntry(sessionId, entryId, 'memory')
  const animation = useEntryAnimation(sessionId, entryId)
  const labels = useToolCallLabels()
  if (!entry) return null
  if (isMemoryProposal(entry)) {
    return (
      <MemoryProposal
        sessionId={sessionId}
        entry={entry}
        agentName={agentName}
        className={animation}
      />
    )
  }
  // A direct write the thread did not fold into a run, which a run of one would draw the same.
  const facts = stepFacts(sessionId, entry)
  if (!facts) return null
  const { glyph, ...rest } = facts
  return (
    <div className={cn('min-w-0', animation)}>
      <MemoryStep
        sessionId={sessionId}
        entry={entry}
        card={{
          ...rest,
          icon: <Icon icon={glyph} size={14} />,
          labels,
          chevron: 'before',
        }}
      />
    </div>
  )
})

/** What a step's card takes from its run, beside what the write itself names. */
type StepCardProps = Pick<
  ToolCallCardProps,
  | 'status'
  | 'startedAt'
  | 'duration'
  | 'time'
  | 'icon'
  | 'chevron'
  | 'className'
  | 'shine'
  | 'onOpenChange'
> & { labels: Partial<ToolCallLabels> }

/**
 * A direct project or Bot memory write on its step's row: what it did and the entry's title,
 * which opens the Bot memory document/column or the project entry in Settings, and Undo at the end
 * while the write stands. An undone write says so where the time would be; the host refuses an undo
 * once the entry changed again, and the toast says why.
 */
export function MemoryStep({
  sessionId,
  entry,
  card,
}: {
  sessionId: string
  entry: MemoryWriteEntry
  card: StepCardProps
}) {
  const { t } = useTranslation('session')
  const session = useSessionsStore((s) => s.byId[sessionId] ?? null)
  const projectPath = session?.projectPath ?? null
  const [undoing, setUndoing] = useState(false)
  const botId = session?.bot?.botId ?? null
  const botWorkReadOnly = useBotWorkReadOnly(session)
  const target = resolveMemoryStepActivation({ entry, botId, projectPath })
  const open = target
    ? () =>
        activateMemoryStepTarget(target, {
          getBotView: () => {
            const { main, settings, botManage } = useViewStore.getState()
            return {
              mainKind: main.kind,
              mainBotId: main.kind === 'bot' ? main.botId : null,
              settingsOpen: settings.open,
              botManageOpen: botManage !== null,
            }
          },
          openBot,
          openBotMemoryDoc,
          openBotMemoryColumn: (id) => openBotColumn(id, 'memory'),
          openProjectMemory: (path, memoryId) =>
            openMemoryItem(
              hostOfPath(path),
              { layer: 'project', project: hostPath(path) },
              memoryId,
            ),
        })
    : undefined

  const undo = async (): Promise<void> => {
    setUndoing(true)
    try {
      await host('sessions.undoMemory', { sessionId, entryId: entry.id })
    } catch (error) {
      toast(memoryErrorText(error))
    } finally {
      setUndoing(false)
    }
  }

  return (
    <ToolStep
      {...card}
      kind="memory"
      target={entry.title}
      labels={{ ...card.labels, cancelled: t('memory.undone') }}
      name={t(`memory.action.${entry.action}`)}
      summary={entry.title}
      onActivate={open}
      trail={
        entry.status === 'written' && entry.undo !== null && !botWorkReadOnly ? (
          <Button
            variant="quiet"
            size="xs"
            disabled={undoing}
            onClick={() => void undo()}
            aria-label={t('memory.undoLabel', { title: entry.title })}
          >
            <Icon icon={Undo02Icon} size={12} />
            {t('memory.undo')}
          </Button>
        ) : undefined
      }
    >
      {false}
    </ToolStep>
  )
}

/** A proposed entry's text as it will read in Settings, folded after about six lines. */
function MemoryText({ markdown }: { markdown: string }) {
  return (
    <Clamp maxHeight={120} buttonClassName="-mx-1.5">
      <Markdown markdown={markdown} className="markdown-compact ks-memory-text" />
    </Clamp>
  )
}

/** How the card reads the proposal's answer: accepted as allowed, declined as denied. */
function shown(entry: MemoryWriteEntry): string | null {
  if (entry.status === 'proposed') return null
  return entry.status === 'declined' ? 'deny' : 'session'
}

/**
 * A proposed write to global or Bot memory, on the permission card: what the agent wants to
 * remember, change or forget, with the entry's title and text; Skip and Remember. Nothing is
 * written before the user answers, and the agent carries on meanwhile.
 */
function MemoryProposal({
  sessionId,
  entry,
  agentName,
  className,
}: {
  sessionId: string
  entry: MemoryWriteEntry
  agentName: string
  className?: string
}) {
  const { t } = useTranslation('session')
  const action = entry.action
  const copy = entry.layer === 'bot' ? 'memory.botProposal' : 'memory.proposal'
  const body = entry.draft?.body ?? ''
  const request = async (decision: AccessDecision): Promise<void> => {
    try {
      await host('sessions.answerMemory', {
        sessionId,
        entryId: entry.id,
        decision: decision === 'deny' ? 'skip' : 'remember',
      })
    } catch (error) {
      // The card words an answer given elsewhere itself; a refusal it shows as said here.
      const refusal = memoryRefusal(error)
      throw refusal === null ? error : new Error(refusal)
    }
  }
  return (
    <AccessCard
      sessionId={sessionId}
      entryId={entry.id}
      agentName={agentName}
      className={className}
      action={t(`${copy}.${action}.action`)}
      target={entry.draft?.title ?? entry.title}
      glyph={MEMORY_GLYPH}
      reason={body ? <MemoryText markdown={body} /> : undefined}
      answer={shown(entry)}
      device={entry.device}
      words={{
        allow: { session: t(`${copy}.${action}.allow`), always: '' },
        deny: t(`${copy}.${action}.deny`),
        answer: (answer) =>
          answer === 'deny' ? t(`${copy}.${action}.declined`) : t(`${copy}.${action}.accepted`),
      }}
      request={request}
      trailing={null}
      title={
        entry.layer === 'global'
          ? (name, what) => (
              <>
                <Trans
                  t={t}
                  i18nKey="permission.card.title"
                  values={{ agent: name, action: what }}
                  components={{ b: <b dir="auto" /> }}
                />
                <span className="ml-1.5 inline-flex h-[calc(18px*var(--ui-scale))] items-center rounded bg-(--bg-subtle) px-1.5 align-middle text-[calc(11px*var(--ui-scale))] font-normal text-tertiary">
                  {t('memory.globalAlwaysAsks')}
                </span>
              </>
            )
          : undefined
      }
    />
  )
}
