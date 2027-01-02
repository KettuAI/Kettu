import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type Ref,
} from 'react'
import { SparklesIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ChangedFile, GitStatus } from '@shared/git'
import { keptCommitBox, planCommitActions, type CommitAction } from '@shared/git-commit'
import { matchesShortcutEvent, resolveShortcut } from '@shared/shortcuts'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { platform } from '@renderer/lib/platform'
import { isShortcutRecordingActive, useFormattedShortcut } from '@renderer/lib/shortcuts'
import { refreshFiles } from '@renderer/stores/files'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  clearCommitBoxProblem,
  editCommitBoxMessage,
  EMPTY_BOX,
  generateCommitMessage,
  ghStateOf,
  glabStateOf,
  leaveAmend,
  loadAmendMessage,
  refreshGitProject,
  setCommitAction,
  setGitPaneTab,
  setLeftOut,
  updateCommitBox,
  useCommitAction,
  useGitStore,
} from '@renderer/stores/git'
import {
  clearAllPartialForProject,
  clearPartialForFiles,
  collectPartialFileCommits,
  reconcilePartialSelections,
  usePartialSelections,
} from '@renderer/stores/git-partial-selection'
import { GitBar } from '../parts/bar'
import { GitIconButton } from '../parts/button'
import { CommitSplitButton } from '../parts/commit-split-button'
import { pushNow, runStep } from '../steps'
import { lastLine, stepOf } from '../sync'
import {
  afterCommit,
  checkCommit,
  leftOutExcept,
  planCommit,
  type TickState,
} from './commit-selection'

const NO_PATHS: readonly string[] = []

export interface CommitBoxHandle {
  focus: () => void
  submit: (action: 'commit' | 'push') => void
}

/** Splits a raw commit message into its first summary line and optional description body. */
function splitCommitMessage(raw: string): { subject: string; body: string } {
  if (!raw) return { subject: '', body: '' }
  const normalized = raw.replace(/\r\n/g, '\n')
  const nl = normalized.indexOf('\n')
  if (nl < 0) return { subject: normalized, body: '' }
  const subject = normalized.slice(0, nl)
  let rest = normalized.slice(nl + 1)
  if (rest.startsWith('\n')) rest = rest.slice(1)
  return { subject, body: rest }
}

/** Joins subject and optional description back into a standard Git commit message. */
function joinCommitMessage(subject: string, body: string): string {
  if (!body) return subject
  return `${subject}\n\n${body}`
}

/**
 * Edge-to-edge bottom dock holding the commit summary + description inputs, AI draft action,
 * select-all / selected-count checkbox, and shared commit split button.
 */
export function CommitBox({
  ref,
  status,
  files,
  changesError = null,
  panel,
}: {
  ref?: Ref<CommitBoxHandle>
  status: GitStatus
  /** Every changed file, null while they load. */
  files: readonly ChangedFile[] | null
  /** Non-null when the latest `git.changes` load failed, pausing list-dependent commit actions. */
  changesError?: string | null
  panel: string
}) {
  const { t } = useTranslation('git')
  const commitShortcut = useFormattedShortcut('gitCommit')
  const commitAndPushShortcut = useFormattedShortcut('gitCommitAndPush')
  const { projectPath } = status
  const hostId = hostOfPath(projectPath)
  const box = useGitStore((s) => s.box[projectPath] ?? EMPTY_BOX)
  const leftOut = useGitStore((s) => s.leftOut[projectPath] ?? NO_PATHS)
  const partialMap = usePartialSelections(projectPath)
  const gh = useGitStore((s) => ghStateOf(s, hostId))
  const glab = useGitStore((s) => glabStateOf(s, hostId, status.remote?.gitlab))
  const pr = useGitStore((s) => s.currentPr[projectPath] ?? null)
  const running = useGitStore((s) => s.running[projectPath] ?? null)
  const remembered = useCommitAction(projectPath)
  const busy = box.busy ?? null
  const { writing, problem } = box
  const alive = useRef(true)
  const subjectRef = useRef<HTMLInputElement>(null)
  const bodyRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const blocked = !!status.operation || status.changes.conflicted > 0
  const actionPlan = planCommitActions({ status, pr, gh, glab, remembered })
  const message = box.message.trim()
  const { subject, body } = splitCommitMessage(box.message)
  const commitPlan = planCommit({
    files,
    changesError,
    leftOut,
    message,
    blocked,
    running: running !== null,
  })
  const { ticked, total } = commitPlan
  const changesUnavailable = !files || changesError !== null
  const hasPartial = ticked.some((file) => Boolean(partialMap[file.path]))
  const tickState: TickState =
    ticked.length === 0 ? 'none' : ticked.length === total && !hasPartial ? 'all' : 'some'

  // Clear stale draft/commit errors when opening the pane or switching repositories.
  useEffect(() => {
    clearCommitBoxProblem(projectPath)
  }, [projectPath])

  // Keep HEAD's commit message synced when active action is `amend`, and clear an unedited
  // auto-filled amend message if the active action moves away (e.g. after pushing HEAD).
  useEffect(() => {
    if (busy) return
    if (actionPlan.active === 'amend') {
      if (
        status.head.oid &&
        !box.edited &&
        !box.writing &&
        box.amendHead !== status.head.oid &&
        box.message.trim() === ''
      ) {
        void loadAmendMessage(projectPath, status.head.oid, {
          isVisible: () => alive.current,
          quiet: true,
        })
      }
      return
    }
    if (box.amendHead !== null && !box.edited) {
      leaveAmend(projectPath)
    }
  }, [
    actionPlan.active,
    box.amendHead,
    box.edited,
    box.message,
    box.writing,
    busy,
    projectPath,
    status.head.oid,
  ])

  // Auto-fit description textarea height to its content up to its CSS max-height.
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.max(18, el.scrollHeight)}px`
  }, [body])

  const write = async (): Promise<void> => {
    if (busy || changesUnavailable || commitPlan.paths.length === 0) return
    await generateCommitMessage(projectPath, commitPlan.paths, {
      isVisible: () => alive.current,
      onConflict: () => refreshFiles(projectPath),
    })
  }

  const reason =
    commitPlan.blockReason === 'blocked'
      ? t(`sync.step.${stepOf(status)}`)
      : commitPlan.blockReason === 'changesError'
        ? (changesError ? lastLine(changesError) || changesError : '') || t('pane.stale')
        : commitPlan.blockReason === 'noFiles'
          ? t('pane.box.tickFiles')
          : commitPlan.blockReason === 'emptyMessage'
            ? t('pane.box.writeMessage')
            : commitPlan.blockReason === 'running'
              ? t('sync.waiting')
              : null

  const commit = useCallback(
    async (action: CommitAction, hold: (settle: () => void) => void): Promise<void> => {
      if (!commitPlan.canCommit || busy || writing || !files || changesError !== null) return
      if (!actionPlan.items[action].enabled) return
      if (action === 'amend' && !status.head.oid) return
      updateCommitBox(projectPath, { busy: action, problem: null })
      const kept = () =>
        keptCommitBox(box.message, useGitStore.getState().box[projectPath]?.message)
      // Clears once, so that the call on the way out cannot end the mark of a later commit.
      let held = true
      const settle = () => {
        if (held) updateCommitBox(projectPath, { ...kept(), busy: null })
        held = false
      }
      hold(settle)
      const refuse = (why: string): void => {
        settle()
        updateCommitBox(projectPath, { ...kept(), problem: why })
      }
      const leftOutNow = (): readonly string[] =>
        useGitStore.getState().leftOut[projectPath] ?? NO_PATHS
      // Another git client or an agent may have staged, renamed or undone files since the list was
      // read, so what the user saw ticked is checked against the changes as they are now.
      let now: ChangedFile[]
      try {
        now = await host('git.changes', { projectPath })
      } catch (failure) {
        refuse(errorMessage(failure))
        return
      }
      await reconcilePartialSelections(projectPath, now, [
        ...new Set(ticked.map((file) => file.path)),
      ])
      const check = checkCommit(ticked, now, leftOutNow())
      if (check.kind !== 'ok') {
        refuse(
          check.kind === 'split'
            ? t('pane.box.splitPath', { path: check.path })
            : t('pane.box.filesChanged'),
        )
        refreshGitProject(projectPath)
        return
      }
      const { paths } = check
      const partialFiles = collectPartialFileCommits(projectPath, paths)
      const done = await runStep(
        projectPath,
        action === 'amend'
          ? {
              kind: 'amend',
              message,
              paths,
              expectedHead: status.head.oid!,
              ...(partialFiles.length > 0 ? { partialFiles } : {}),
            }
          : {
              kind: 'commit',
              message,
              paths,
              ...(partialFiles.length > 0 ? { partialFiles } : {}),
            },
        { quietFailure: true, noNext: action === 'push' || action === 'pr' },
      )
      if (!done) {
        if (partialFiles.length > 0) {
          refreshFiles(projectPath)
          refreshGitProject(projectPath)
          await reconcilePartialSelections(projectPath, undefined, paths)
        }
        settle()
        updateCommitBox(projectPath, {
          ...kept(),
          problem: useGitStore.getState().failed[projectPath]?.log ?? '',
        })
        return
      }
      settle()
      // If Amend fell back to Commit (e.g. after pushing HEAD), keep Commit as the remembered
      // action so the button does not unexpectedly jump back to Amend on the fresh local commit.
      if (remembered === 'amend' && action === 'commit') {
        setCommitAction(projectPath, 'commit')
      }
      updateCommitBox(projectPath, kept() ?? { ...EMPTY_BOX })
      if (action !== 'amend') updateCommitBox(projectPath, { aside: null })
      clearPartialForFiles(projectPath, paths)
      setLeftOut(projectPath, afterCommit(now, leftOutNow(), paths))
      refreshFiles(projectPath)
      if (action === 'push' || action === 'pr') void pushNow(projectPath)
      if (action === 'pr') setGitPaneTab(panel, 'pr')
    },
    [
      commitPlan.canCommit,
      busy,
      writing,
      files,
      changesError,
      actionPlan.items,
      status.head.oid,
      projectPath,
      ticked,
      message,
      box.message,
      remembered,
      panel,
      t,
    ],
  )

  // A commit that throws must not leave the box busy.
  const execute = useCallback(
    async (action: CommitAction): Promise<void> => {
      let settle = () => {}
      await commit(action, (own) => (settle = own)).finally(() => settle())
    },
    [commit],
  )

  const handleSelectAction = (action: CommitAction): void => {
    if (action === 'amend') {
      if (status.head.oid) {
        void loadAmendMessage(projectPath, status.head.oid, {
          force: true,
          isVisible: () => alive.current,
        })
      }
      subjectRef.current?.focus()
      return
    }
    const hadUneditedAmend = box.amendHead !== null && !box.edited
    if (hadUneditedAmend) {
      leaveAmend(projectPath, { problem: null })
      subjectRef.current?.focus()
      return
    }
    if (commitPlan.canCommit && !busy && !writing) {
      void execute(action)
      return
    }
    subjectRef.current?.focus()
  }

  useImperativeHandle(
    ref,
    () => ({
      focus: () => subjectRef.current?.focus(),
      submit: (action) => {
        if (commitPlan.canCommit && !busy && !writing && actionPlan.items[action].enabled) {
          void execute(action)
          return
        }
        if (actionPlan.items[action].enabled) {
          setCommitAction(projectPath, action)
          subjectRef.current?.focus()
        }
      },
    }),
    [execute, commitPlan.canCommit, busy, writing, actionPlan.items, projectPath],
  )

  const handleShortcutKeyDown = (event: KeyboardEvent<HTMLElement>): boolean => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || isShortcutRecordingActive()) {
      return false
    }
    const overrides = useSettingsStore.getState().settings.shortcuts?.overrides
    if (
      matchesShortcutEvent(
        event.nativeEvent,
        resolveShortcut('gitCommitAndPush', overrides),
        platform,
      )
    ) {
      event.preventDefault()
      event.stopPropagation()
      void execute('push')
      return true
    }
    if (
      matchesShortcutEvent(event.nativeEvent, resolveShortcut('gitCommit', overrides), platform)
    ) {
      event.preventDefault()
      event.stopPropagation()
      void execute('commit')
      return true
    }
    return false
  }

  const handleSubjectKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (handleShortcutKeyDown(event)) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' || event.key === 'ArrowDown') {
      event.preventDefault()
      const el = bodyRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(0, 0)
      }
    }
  }

  const handleSubjectPaste = (event: ClipboardEvent<HTMLInputElement>): void => {
    const text = event.clipboardData.getData('text/plain')
    if (!text.includes('\n') && !text.includes('\r')) return
    event.preventDefault()
    const input = event.currentTarget
    const start = input.selectionStart ?? subject.length
    const end = input.selectionEnd ?? subject.length
    const pasted = text.replace(/\r\n/g, '\n')
    const nl = pasted.indexOf('\n')
    const firstLine = pasted.slice(0, nl)
    let rest = pasted.slice(nl + 1)
    if (rest.startsWith('\n')) rest = rest.slice(1)
    const nextSubject = `${subject.slice(0, start)}${firstLine}${subject.slice(end)}`
    const nextBody = body ? `${rest}\n${body}` : rest
    editCommitBoxMessage(projectPath, joinCommitMessage(nextSubject, nextBody))
  }

  const handleBodyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (handleShortcutKeyDown(event)) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const el = event.currentTarget
    if (
      event.key === 'Backspace' &&
      el.selectionStart === 0 &&
      el.selectionEnd === 0 &&
      body === ''
    ) {
      event.preventDefault()
      const sub = subjectRef.current
      if (sub) {
        sub.focus()
        sub.setSelectionRange(sub.value.length, sub.value.length)
      }
      return
    }
    if (
      event.key === 'ArrowUp' &&
      el.selectionStart === el.selectionEnd &&
      !body.slice(0, el.selectionStart).includes('\n')
    ) {
      event.preventDefault()
      subjectRef.current?.focus()
    }
  }

  const handleToggleAll = (): void => {
    if (!files || changesError !== null) return
    clearAllPartialForProject(projectPath)
    setLeftOut(projectPath, leftOutExcept(files, tickState === 'all' ? [] : null))
  }

  const draftReason =
    ticked.length === 0 ? t('pane.box.tickFiles') : changesUnavailable ? t('pane.stale') : null

  return (
    <GitBar dock="bottom" data-git-commit-box="" className="kg-commit">
      <div
        className="kg-commit__well"
        onMouseDown={(event) => {
          if (event.target !== event.currentTarget) return
          event.preventDefault()
          if (subject) bodyRef.current?.focus()
          else subjectRef.current?.focus()
        }}
      >
        <input
          ref={subjectRef}
          type="text"
          value={subject}
          readOnly={writing}
          aria-label={t('dialog.commit.message')}
          placeholder={writing ? t('dialog.commit.writing') : t('dialog.commit.subjectPlaceholder')}
          onChange={(event) =>
            editCommitBoxMessage(projectPath, joinCommitMessage(event.target.value, body))
          }
          onPaste={handleSubjectPaste}
          onKeyDown={handleSubjectKeyDown}
          className="kg-commit__subject"
        />
        <textarea
          ref={bodyRef}
          rows={1}
          value={body}
          readOnly={writing}
          aria-label={t('dialog.commit.description')}
          placeholder={subject && !writing ? t('dialog.commit.descriptionPlaceholder') : undefined}
          onChange={(event) =>
            editCommitBoxMessage(projectPath, joinCommitMessage(subject, event.target.value))
          }
          onKeyDown={handleBodyKeyDown}
          className="kg-commit__body"
        />
        <div className="kg-commit__draft">
          <GitIconButton
            inRow
            icon={SparklesIcon}
            label={writing ? t('dialog.commit.writing') : t('dialog.commit.write')}
            busy={writing}
            disabled={ticked.length === 0 || !!busy || changesUnavailable}
            reason={draftReason}
            onClick={() => void write()}
          />
        </div>
      </div>
      {problem !== null && (
        <p
          role="alert"
          title={problem}
          className="mt-1.5 px-1 text-small leading-normal text-danger [overflow-wrap:anywhere]"
        >
          {lastLine(problem)}
        </p>
      )}
      <div className="kg-commit__foot">
        <label className="inline-flex min-w-0 cursor-default items-center gap-1.75 select-none">
          <Checkbox
            checked={tickState === 'all'}
            indeterminate={tickState === 'some'}
            disabled={total === 0 || changesUnavailable}
            aria-label={t('pane.changes.tickAll')}
            onCheckedChange={handleToggleAll}
            className="kg-ck"
          />
          <span className="truncate text-ui text-secondary tabular">
            {tickState === 'some'
              ? t('dialog.commit.filesChosen', { count: ticked.length, chosen: ticked.length })
              : t('pane.changes.selectAll')}
          </span>
        </label>
        <span className="flex-1" />
        <CommitSplitButton
          projectPath={projectPath}
          status={status}
          pr={pr}
          gh={gh}
          glab={glab}
          variant="execute"
          primary
          busy={busy !== null}
          mainDisabled={reason !== null || !!busy || writing}
          mainReason={reason}
          menuDisabled={!!busy || writing}
          tip={
            actionPlan.active === 'commit'
              ? commitShortcut
              : actionPlan.active === 'push'
                ? commitAndPushShortcut
                : undefined
          }
          onAction={(action) => void execute(action)}
          onSelect={handleSelectAction}
        />
      </div>
    </GitBar>
  )
}
