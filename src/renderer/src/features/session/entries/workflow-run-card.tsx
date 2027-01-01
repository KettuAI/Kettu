// The card of a workflow in the conversation it started from, from its start to its result: what
// each step did, does or waits for, and the one thing to press when it waits for the user.

import { useContext, useRef, useState, type ReactNode } from 'react'
import { CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { sessionKey } from '@shared/session-keys'
import type { SessionSummary } from '@shared/agent-host'
import type { TaskDeliveryEntry } from '@shared/thread'
import {
  doneSteps,
  type TaskStepSummary,
  type TaskSummary,
  type TaskView,
  type Workflow,
  type WorkflowSuggestion,
} from '@shared/workflow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  blockedText,
  heldRound,
  openStepSession,
  stepTitle,
  stepWord,
  stuckText,
} from '@renderer/features/tasks/model'
import { CancelTaskDialog } from '@renderer/features/tasks/task-menu'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { useTaskSessions, useTaskView } from '@renderer/features/tasks/use-task'
import { retryHeldStep } from '@renderer/features/tasks/workflow-stop'
import { runningFor } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useClock } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openTaskOn } from '@renderer/stores/task-absence'
import { useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore } from '@renderer/stores/threads'
import { foldWorkflowCard, useWorkflowCardFold } from '@renderer/stores/workflow-card-fold'
import { doingOf, type Doing } from '../doing-text'
import { WorkflowPlacesContext } from '../workflow-places'
import { StepAnswer } from './workflow-run-answer'
import { useRunChanges } from './workflow-run-changes'
import {
  ended,
  foldedEnds,
  runFocus,
  stepLook,
  stepsTook,
  stepTook,
  type RunFocus,
} from './workflow-run-model'
import { PublishNote, RunResult, WrittenActions } from './workflow-run-result'
import {
  RunEndIcon,
  RunFold,
  RunFoldedRows,
  RunFoot,
  RunFrame,
  RunStepRow,
  RunSteps,
} from './workflow-run-view'

const MINUTE = 60_000

const taskText = i18n.getFixedT(null, 'tasks')

/** How long since `from`, once it is a minute, so a time on screen moves by whole minutes. */
function useMinutesSince(from: number | null): string | null {
  return useClock((now) => (from !== null && now - from >= MINUTE ? runningFor(now - from) : null))
}

/** The segments of many steps lie closer, so they still read as one ring. */
const ringGap = (steps: number): number | undefined => (steps > 7 && steps <= 12 ? 0.13 : undefined)

const joined = (...parts: (string | null | undefined)[]): string =>
  parts.filter(Boolean).join(' · ')

function sessionOf(
  byId: Record<string, SessionSummary>,
  step: TaskStepSummary | undefined,
): SessionSummary | undefined {
  const id = step?.sessionId
  if (!id) return undefined
  return (step.hostId && byId[sessionKey(step.hostId, id)]) || byId[id]
}

const useDoing = (step: TaskStepSummary | undefined): Doing =>
  useSessionsStore(useShallow((s) => doingOf(sessionOf(s.byId, step))))

/** The card a suggestion becomes once its workflow started. */
export function StartedWorkflowCard({
  card,
  taskId,
  agent,
}: {
  card: WorkflowSuggestion
  taskId: string
  agent: string
}) {
  const { hostId } = useHostScope()
  const { t } = useTranslation('session')
  const task = useTasksStore((s) => s.summaries[taskId])
  const end = useContext(WorkflowPlacesContext)[taskId]?.end ?? null
  const entry = useThreadsStore((s) => {
    const found = end ? s.replicas[card.sessionId]?.state?.byId[end] : undefined
    return found?.kind === 'task_delivery' ? found : undefined
  })
  const workflow = card.workflow.locales[i18n.language]?.name ?? card.workflow.name
  if (task || entry) {
    return (
      <WorkflowRunCard
        sessionId={card.sessionId}
        hostId={hostId}
        taskId={taskId}
        title={task?.title ?? entry?.title ?? workflow}
        task={task}
        entry={entry}
        workflow={card.workflow}
        written={entry ? entry.written !== null : card.source.kind === 'draft'}
      />
    )
  }
  return (
    <RunFrame
      title={card.title?.trim() || workflow}
      lead={<Glyph icon={CheckmarkCircle02Icon} size={17} className="ks-flow__ok" />}
      sub={
        card.source.kind === 'draft'
          ? t('workflow.card.startedWritten', { agent })
          : t('workflow.card.startedAs', { workflow })
      }
      shut={false}
      actions={
        <Button
          size="compact"
          variant="ghost"
          data-opens="task"
          onClick={() => openTaskOn(taskId, hostId)}
        >
          {t('workflow.delivery.openTask')}
        </Button>
      }
    />
  )
}

/**
 * The workflow's card, from its summary while there is one and from the entry that tells how it
 * ended. `result` is the one at the end of a conversation that went on: its result alone, while
 * the card above it folds to one line.
 */
export function WorkflowRunCard({
  sessionId,
  hostId,
  taskId,
  title,
  task,
  entry,
  workflow,
  written,
  result = false,
}: {
  sessionId: string
  hostId: string | null
  taskId: string
  title: string
  task: TaskSummary | undefined
  entry: TaskDeliveryEntry | undefined
  workflow?: Workflow
  written: boolean
  result?: boolean
}) {
  const { t } = useTranslation(['session', 'tasks'])
  const place = useContext(WorkflowPlacesContext)[taskId]
  const status = entry?.status ?? task?.status ?? 'running'
  const over = ended(status)
  // Its result shows further down: here it is one line, and opened, the steps alone.
  const above = over && !result && place?.below === true
  const fold = useWorkflowCardFold(taskId, result ? 'below' : above ? 'above' : undefined)
  const shut = fold ? fold === 'shut' : above
  const setShut = (next: boolean) =>
    foldWorkflowCard(taskId, next ? 'shut' : 'open', result ? 'below' : above ? 'above' : undefined)
  const [stopping, setStopping] = useState(false)
  const [answer, setAnswer] = useState<{ stepId: string; asked: string; sent: boolean } | null>(
    null,
  )
  const [seen, setSeen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const focus = task && !over ? runFocus(task) : null
  const waits = focus !== null && focus.look !== 'run'
  const { view } = useTaskView(taskId, waits)
  const begun = task?.steps.filter((step) => ['run', 'held'].includes(stepLook(step, over))) ?? []
  useTaskSessions(taskId, begun.map((step) => step.sessionId ?? '').join(' '), !over)
  const changes = useRunChanges(sessionId, hostId, task)

  const nameOf = (step: TaskStepSummary) =>
    stepTitle(view?.workflow ?? workflow, step.id, step.displayName ?? step.name)
  const openStep = (step: TaskStepSummary) =>
    step.sessionId && task
      ? openStepSession(step.sessionId, task.projectPath, step.hostId, step.projectPath)
      : openTaskOn(taskId, hostId)
  const goOn = async (step: TaskStepSummary) => {
    setBusy(true)
    setError(null)
    try {
      await retryHeldStep(taskId, step.id)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setBusy(false)
    }
  }

  const now = useClock((at) => (focus?.look === 'ask' ? Math.floor(at / MINUTE) * MINUTE : 0))
  const helpOf = (step: TaskStepSummary): StepHelp | null => {
    const look = stepLook(step, over)
    if (look !== 'ask' && look !== 'bad') return null
    return stepHelp(step, look, view, hostId, now, nameOf(step))
  }
  // An answer belongs to the one question it was opened for. An agent that asks again at once may
  // never show here as at work in between, and its next question needs the button.
  const answered = answer && task?.steps.find((step) => step.id === answer.stepId)
  if (answer && (!answered || askedBy(answered, helpOf(answered)) !== answer.asked)) {
    setAnswer(null)
  }
  // The button of a question is gone while its field is open, and takes the focus back after it.
  const refocus = useRef(false)
  const helpButton = (step: TaskStepSummary, help: StepHelp, inRow: boolean) => {
    if (answer?.stepId === step.id) return null
    if (help.press === 'retry') {
      return (
        <Button size="compact" disabled={busy} onClick={() => void goOn(step)}>
          {t('tasks:retry.button')}
        </Button>
      )
    }
    if (help.press === 'open' || help.press === 'page') {
      const open = () =>
        help.press === 'open' ? openStep(step) : openTaskOn(taskId, hostId, step.id)
      return (
        <Button
          size="compact"
          data-opens={help.press === 'open' && step.sessionId ? undefined : 'task'}
          onClick={open}
        >
          {t(help.asks ? 'workflow.run.answer' : 'workflow.run.openThis')}
        </Button>
      )
    }
    return (
      <Button
        ref={(button) => {
          if (!inRow || !button || !refocus.current) return
          refocus.current = false
          button.focus({ preventScroll: true })
        }}
        size="compact"
        onClick={() => {
          setShut(false)
          setAnswer({ stepId: step.id, asked: askedBy(step, help), sent: false })
        }}
      >
        {t('workflow.run.answer')}
      </Button>
    )
  }
  const closeAnswer = (step: TaskStepSummary, help: StepHelp, sent: boolean) => {
    refocus.current = !sent
    setAnswer(sent ? { stepId: step.id, asked: askedBy(step, help), sent } : null)
  }

  const first = focus?.steps[0]
  const firstHelp = first ? helpOf(first) : null
  const steps = task && (
    <Steps
      task={task}
      over={over}
      hostId={hostId}
      nameOf={nameOf}
      openStep={openStep}
      helpOf={(step) => {
        const help = helpOf(step)
        if (!help) return null
        const open = answer?.stepId === step.id && !answer.sent
        return {
          text: help.text,
          button: helpButton(step, help, true),
          field: help.press === 'answer' && step.sessionId && (
            <StepAnswer
              step={step}
              sessionId={step.sessionId}
              name={nameOf(step)}
              open={open}
              onDone={(sent) => closeAnswer(step, help, sent)}
            />
          ),
        }
      }}
    />
  )
  const stepCount = task ? doneSteps(task.steps) : (entry?.steps ?? 0)

  return (
    <>
      <RunFrame
        title={title}
        lead={
          status === 'running' ? (
            task && <TaskRing task={task} size={17} gap={ringGap(task.steps.length)} />
          ) : (
            <RunEndIcon status={status} />
          )
        }
        sub={
          status === 'running' ? (
            focus && task && <RunningLine focus={focus} since={task.createdAt} />
          ) : (
            <EndedLine
              status={status}
              count={stepCount}
              early={task?.endedEarly ? lastDone(task, nameOf) : null}
              took={
                entry?.durationMs ??
                (task?.endedAt ? Math.max(0, task.endedAt - task.createdAt) : null)
              }
            />
          )
        }
        brief={
          focus && first ? <BriefLine focus={focus} nameOf={nameOf} help={firstHelp} /> : undefined
        }
        shut={shut}
        onShut={(next) => {
          setShut(next)
          // What was typed is kept, and the folded card has the button that opens the field again.
          if (next && answer && !answer.sent) setAnswer(null)
        }}
        error={error}
        actions={
          !over &&
          task && (
            <>
              <Button size="compact" variant="ghost" onClick={() => setStopping(true)}>
                {t('tasks:stepTray.stopWorkflow')}
              </Button>
              {focus?.look === 'held' && first && (
                <Button size="compact" disabled={busy} onClick={() => void goOn(first)}>
                  {t('tasks:stepTray.keepGoing')}
                </Button>
              )}
            </>
          )
        }
        late={first && firstHelp && helpButton(first, firstHelp, false)}
      >
        {status === 'running' || (above && place?.end) ? (
          steps
        ) : (
          <>
            <RunResult
              sessionId={sessionId}
              hostId={hostId}
              status={status}
              says={task?.result ?? entry?.result}
              halfway={task ? cutShort(task).map(nameOf) : []}
              deliverables={entry?.deliverables ?? []}
              changes={changes.own || !place?.past ? changes : null}
            />
            <RunFoot
              label={t(steps ? 'workflow.run.seeSteps' : 'workflow.delivery.openTask')}
              open={steps ? seen : undefined}
              onToggle={() => (steps ? setSeen(!seen) : openTaskOn(taskId, hostId))}
            >
              {written && status === 'done' && (
                <WrittenActions hostId={hostId} taskId={taskId} onError={setError} />
              )}
              {changes.canOpen && !(status === 'done' && changes.clean) && (
                <Button
                  size="compact"
                  variant="outline"
                  data-opens="pane:git"
                  onClick={changes.open}
                >
                  {t('workflow.run.viewChanges')}
                </Button>
              )}
            </RunFoot>
            {entry && <PublishNote sessionId={sessionId} hostId={hostId} entry={entry} />}
            {steps && <RunFold open={seen}>{steps}</RunFold>}
          </>
        )}
      </RunFrame>
      {task && !over && <CancelTaskDialog task={task} open={stopping} onOpenChange={setStopping} />}
    </>
  )
}

/** The steps the end cut short, of a workflow the user ended as good as it is. */
const cutShort = (task: TaskSummary): TaskStepSummary[] =>
  task.endedEarly ? task.steps.filter((step) => step.stoppedHalfway && !step.skipped) : []

function lastDone(task: TaskSummary, nameOf: (step: TaskStepSummary) => string): string | null {
  const step = task.steps.findLast((one) => one.state === 'done' && !one.skipped)
  return step ? nameOf(step) : null
}

/** What waits for the user in a step, and what the button beside it does. */
interface StepHelp {
  text: string
  press: 'answer' | 'open' | 'page' | 'retry'
  /** It asks something, if only in its session. */
  asks: boolean
}

/** Tells a question from the next one of its step: by its round and its words. */
const askedBy = (step: TaskStepSummary, help: StepHelp | null): string =>
  help?.press === 'answer' ? `${step.rounds} ${help.text}` : ''

function stepHelp(
  step: TaskStepSummary,
  look: 'ask' | 'bad',
  view: TaskView | undefined,
  hostId: string | null,
  now: number,
  name: string,
): StepHelp {
  const need = view?.needs.find((one) => one.stepId === step.id)
  const word = stepWord(step, view)
  const text = word ? taskText(`state.${word}`) : ''
  if (look === 'bad') {
    const why =
      need?.kind === 'stuck'
        ? [stuckText(need.reason, name), need.detail].filter(Boolean).join(' ')
        : need?.kind === 'end_merge'
          ? need.error
          : null
    return { text: why || text, press: 'retry', asks: false }
  }
  const question = step.question ?? (need?.kind === 'asking' ? need.question : undefined)
  if (question) return { text: question, press: step.sessionId ? 'answer' : 'page', asks: true }
  if (need?.kind === 'blocked') {
    const held = view !== undefined && heldRound(view, step.id) !== undefined
    return { text: blockedText(need.reason, hostId, now, held), press: 'retry', asks: false }
  }
  // A request is answered in the step's session, and everything else only on the task's page.
  const asks = need ? need.kind === 'asking' : word === 'asking'
  return { text, press: asks && step.sessionId ? 'open' : 'page', asks }
}

function RunningLine({ focus, since }: { focus: RunFocus; since: number }) {
  const { t } = useTranslation('session')
  const time = useMinutesSince(since)
  const { look, at, total } = focus
  if (look === 'ask') return t('workflow.run.askAt', { at })
  if (look === 'bad') return t('workflow.run.badAt', { at })
  if (look === 'held') return t('workflow.run.heldAt', { at })
  return joined(t('workflow.run.at', { at, total }), time)
}

function EndedLine({
  status,
  count,
  early,
  took,
}: {
  status: TaskDeliveryEntry['status']
  count: number
  /** The last step done, for a workflow the user ended there. */
  early: string | null
  took: number | null
}) {
  const { t } = useTranslation(['session', 'tasks'])
  const time = took === null ? null : runningFor(took)
  if (status === 'cancelled') {
    return count > 0 ? t('workflow.run.stopped', { count }) : t('tasks:state.stopped')
  }
  if (status === 'dropped') return joined(t('workflow.run.dropped'), time)
  return joined(
    early ? t('workflow.run.doneEarly', { step: early }) : t('workflow.run.done', { count }),
    time,
  )
}

/** What a folded card says is going on. */
function BriefLine({
  focus,
  nameOf,
  help,
}: {
  focus: RunFocus
  nameOf: (step: TaskStepSummary) => string
  help: StepHelp | null
}) {
  const { t } = useTranslation('session')
  const first = focus.steps[0]
  const doing = useDoing(focus.look === 'run' ? first : undefined)
  if (!first) return null
  const step = nameOf(first)
  switch (focus.look) {
    case 'ask':
      return help?.press === 'answer'
        ? t('workflow.run.asks', { step, question: help.text })
        : t('workflow.run.askAt', { at: focus.at })
    case 'bad':
      return t('workflow.run.doing', { step, text: help?.text ?? '' })
    case 'held':
      return t('workflow.run.heldIn', { step })
    case 'run':
      return focus.steps.length > 1
        ? t('workflow.run.doingSeveral', {
            steps: focus.steps.map(nameOf).join(t('cards.listSeparator')),
          })
        : t('workflow.run.doing', { step, text: doing.text })
  }
}

interface RowHelp {
  text: string
  button: ReactNode
  field: ReactNode
}

function Steps({
  task,
  over,
  hostId,
  nameOf,
  openStep,
  helpOf,
}: {
  task: TaskSummary
  over: boolean
  hostId: string | null
  nameOf: (step: TaskStepSummary) => string
  openStep: (step: TaskStepSummary) => void
  helpOf: (step: TaskStepSummary) => RowHelp | null
}) {
  const { t } = useTranslation('session')
  const [open, setOpen] = useState({ before: false, after: false })
  const looks = task.steps.map((step) => stepLook(step, over))
  const { before, after } = over ? { before: 0, after: 0 } : foldedEnds(looks)
  const rowsOf = (steps: TaskStepSummary[]) =>
    steps.map((step) => (
      <Step
        key={step.id}
        step={step}
        over={over}
        hostId={hostId}
        name={nameOf(step)}
        onOpen={() => openStep(step)}
        help={helpOf(step)}
      />
    ))
  const counted = (steps: TaskStepSummary[]) => steps.filter((step) => !step.skipped).length
  const head = task.steps.slice(0, before)
  const tail = after > 0 ? task.steps.slice(-after) : []
  const took = stepsTook(head)
  return (
    <RunSteps>
      {head.length > 0 && (
        <RunFoldedRows
          label={t('workflow.run.foldedDone', { count: counted(head) })}
          time={took === null ? null : runningFor(took)}
          open={open.before}
          onOpen={(next) => setOpen({ ...open, before: next })}
        >
          {rowsOf(head)}
        </RunFoldedRows>
      )}
      {rowsOf(task.steps.slice(before, task.steps.length - after))}
      {tail.length > 0 && (
        <RunFoldedRows
          label={t('workflow.run.foldedNext', { count: counted(tail) })}
          open={open.after}
          onOpen={(next) => setOpen({ ...open, after: next })}
        >
          {rowsOf(tail)}
        </RunFoldedRows>
      )}
    </RunSteps>
  )
}

function Step({
  step,
  over,
  hostId,
  name,
  onOpen,
  help,
}: {
  step: TaskStepSummary
  over: boolean
  hostId: string | null
  name: string
  onOpen: () => void
  help: RowHelp | null
}) {
  const { t } = useTranslation(['session', 'tasks'])
  const look = stepLook(step, over)
  const doing = useDoing(look === 'run' ? step : undefined)
  const since = useMinutesSince(look === 'run' ? (step.roundStartedAt ?? step.startedAt) : null)
  // A held step has not ended; its session tells when it stopped working.
  const stoppedAt = useSessionsStore((s) =>
    look === 'held' ? (sessionOf(s.byId, step)?.lastTurn?.endedAt ?? null) : null,
  )
  const took =
    look === 'done' ? stepTook(step) : stoppedAt ? stepTook({ ...step, endedAt: stoppedAt }) : null
  let text: string | undefined
  let state: string
  switch (look) {
    case 'done':
      text = step.did
      state = t('tasks:state.done')
      break
    case 'run':
      text = doing.text
      state = t('tasks:state.running')
      break
    case 'held':
      text =
        step.heldByUser === 'talking'
          ? t('tasks:stepTray.talkingNote')
          : t('workflow.run.youStopped')
      state = t('tasks:state.stopped')
      break
    case 'ask':
    case 'bad':
      text = help?.text
      state = t(look === 'ask' ? 'tasks:state.needsYou' : 'tasks:state.failed')
      break
    case 'cut':
      text = step.skipped
        ? t('workflow.run.skipped')
        : t(step.startedAt === null ? 'workflow.run.notRun' : 'workflow.run.unfinished')
      state = text
      break
    case 'wait':
      state = t('tasks:state.waiting')
  }
  const worked = look === 'cut' ? !step.skipped && step.startedAt !== null : look !== 'wait'
  return (
    <RunStepRow
      look={look}
      state={state}
      name={name}
      open={t('workflow.run.openStep', { step: name })}
      onOpen={onOpen}
      text={text}
      textKey={text}
      whole={look === 'run' ? doing.whole : undefined}
      end={
        help?.button ||
        (worked && step.agentId && (
          <>
            <AgentMark agent={step.agentId} size={14} hostId={step.hostId ?? hostId} />
            <time>{since ?? (took === null ? '' : runningFor(took))}</time>
          </>
        ))
      }
      below={help?.field}
    />
  )
}
