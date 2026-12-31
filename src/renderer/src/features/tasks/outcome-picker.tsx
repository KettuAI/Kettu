// The outcome a step finished with, in its report: it can be changed to another of the step's, from
// where the task goes on again, after a dialog says what stops.

import { useRef, useState } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isBackArrow,
  type RoundView,
  type TaskView,
  type WorkflowOutcome,
  type WorkflowStep,
} from '@shared/workflow'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, taskHost } from '@renderer/lib/host'
import { outcomeTitle, stepTitle } from './model'
import {
  changeOutcome,
  skippedStepIds,
  stepsReached,
  stoppedByOutcomeChange,
  useHostSupportsWorkflowLeaveOut,
} from './workflow-leave-out'

type Way = 'back' | 'on' | 'done' | 'dropped'

/** Where an outcome leads now: the steps it reaches past those left out, or how the task ends. */
function leadsTo(
  view: TaskView,
  step: WorkflowStep,
  outcome: WorkflowOutcome,
): { way: Way; steps: string[] } {
  if (outcome.end === 'dropped') return { way: 'dropped', steps: [] }
  const steps = stepsReached(view.workflow, outcome.to, skippedStepIds(view))
  if (steps.length === 0) return { way: 'done', steps }
  return { way: isBackArrow(view.workflow, step.id, outcome) ? 'back' : 'on', steps }
}

export function OutcomePicker({
  view,
  step,
  round,
}: {
  view: TaskView
  step: WorkflowStep
  round: RoundView
}) {
  const { t } = useTranslation('tasks')
  const supported = useHostSupportsWorkflowLeaveOut(taskHost(view.id))
  // `n` tells one choice from the next, so each opens a dialog of its own.
  const [choice, setChoice] = useState<{ outcome: string; n: number } | null>(null)
  const [open, setOpen] = useState(false)
  if (round.outcome === null) return null
  const name = outcomeTitle(view.workflow, step.id, round.outcome)
  const changes =
    supported &&
    round.state === 'done' &&
    step.outcomes.length > 1 &&
    view.status !== 'cancelled' &&
    !skippedStepIds(view).has(step.id)
  if (!changes) return <span className="font-normal text-secondary">{name}</span>
  const chosen = step.outcomes.find((outcome) => outcome.name === choice?.outcome)
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label={t('outcome.change', { outcome: name })}
              className="-my-1 -mr-1.75 inline-flex h-6 items-center gap-1 rounded-[7px] px-1.75 font-normal text-secondary outline-none hover:bg-hover hover:text-primary focus-visible:ring-[1.5px] focus-visible:ring-(--focus) data-popup-open:bg-hover data-popup-open:text-primary"
            />
          }
        >
          {name}
          <Glyph icon={ArrowDown01Icon} size={11} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-52.5">
          <DropdownMenuRadioGroup
            value={round.outcome}
            onValueChange={(value: string) => {
              if (value === round.outcome) return
              setChoice((was) => ({ outcome: value, n: (was?.n ?? 0) + 1 }))
              setOpen(true)
            }}
          >
            {step.outcomes.map((outcome) => {
              const { way, steps } = leadsTo(view, step, outcome)
              const names = steps.map((id) => stepTitle(view.workflow, id)).join(t('andQuoted'))
              return (
                <DropdownMenuRadioItem key={outcome.name} value={outcome.name} closeOnClick>
                  <span className="flex min-w-0 flex-1 items-baseline justify-between gap-4.5">
                    <span className="truncate">
                      {outcomeTitle(view.workflow, step.id, outcome.name)}
                    </span>
                    <span className="max-w-48 truncate text-small text-tertiary">
                      {t(`outcome.to.${way}`, { step: names })}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              )
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {chosen && (
        <ChangeOutcomeDialog
          key={choice?.n}
          view={view}
          step={step}
          from={round.outcome}
          outcome={chosen}
          open={open}
          onOpenChange={setOpen}
        />
      )}
    </>
  )
}

/** Says what stops and where the task goes on, takes a note for the step there, then changes it. */
function ChangeOutcomeDialog({
  view,
  step,
  from,
  outcome,
  open,
  onOpenChange,
}: {
  view: TaskView
  step: WorkflowStep
  from: string
  outcome: WorkflowOutcome
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['tasks', 'common'])
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  // What it said when confirmed: the task moves on while the dialog closes.
  const [said, setSaid] = useState<string | null>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const { way, steps } = leadsTo(view, step, outcome)
  const names = (ids: string[]) =>
    ids.map((id) => stepTitle(view.workflow, id)).join(t('andQuoted'))
  const target = names(steps)
  const stopped = view.status === 'running' ? stoppedByOutcomeChange(view, step.id, from) : []
  const title = outcomeTitle(view.workflow, step.id, outcome.name)
  const ask = t(way === 'back' ? 'outcome.noteBack' : 'outcome.noteOn', { step: target })
  const body = [
    view.status !== 'running' && steps.length > 0 && t('outcome.reopens'),
    stopped.length > 0
      ? t(`outcome.stops.${way}`, { count: stopped.length, step: names(stopped), target })
      : t(`outcome.goes.${way}`, { target }),
    t('leaveOut.kept'),
  ]
    .filter(Boolean)
    .join(t('sentences'))
  const change = async () => {
    if (busy) return
    setBusy(true)
    setSaid(body)
    try {
      await changeOutcome(view.id, step.id, outcome.name, steps.length > 0 ? note : '')
      onOpenChange(false)
    } catch (error) {
      toast(errorMessage(error))
      setSaid(null)
      setBusy(false)
    }
  }
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent initialFocus={steps.length > 0 ? field : undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('outcome.title', { outcome: title })}</AlertDialogTitle>
          <AlertDialogDescription>{said ?? body}</AlertDialogDescription>
        </AlertDialogHeader>
        {steps.length > 0 && (
          <Textarea
            ref={field}
            rows={2}
            value={note}
            disabled={busy}
            aria-label={ask}
            placeholder={ask}
            onChange={(event) => setNote(event.target.value)}
            className="resize-none"
          />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void change()}
          >
            {t('outcome.confirm', { outcome: title })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
