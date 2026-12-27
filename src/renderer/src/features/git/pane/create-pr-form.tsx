import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  GitBranchIcon,
  SparklesIcon,
  UnfoldMoreIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  defaultBranchPendingWork,
  isSamePullRequestBranch,
  isSameRepoDefaultBranch,
  planDefaultBranchPrSteps,
  suggestPrBranchName,
  validatePrBranchName,
  type ChangedFile,
  type DefaultBranchPrStep,
  type GitStatus,
} from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { refreshFiles } from '@renderer/stores/files'
import {
  collectPartialFileCommits,
  reconcilePartialSelections,
} from '@renderer/stores/git-partial-selection'
import { isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  clearPullRequestForm,
  createPullRequest,
  pullRequestDraftBranch,
  pullRequestFormOf,
  refreshGitProject,
  requestPullRequestDraft,
  runGitOperation,
  updatePullRequestForm,
  useGitStore,
} from '@renderer/stores/git'
import { normalizeRepoPathKey } from '@renderer/stores/project-repos'
import { panelSession } from '@renderer/stores/view'
import { GitBar } from '../parts/bar'
import { GitButton, GitIconButton } from '../parts/button'
import { GIT_MENU_CLASS } from '../parts/menu'
import { showCreatedPr } from '../steps'
import { lastLine, pullRequestHead, pushRequest, pushTargetOf } from '../sync'
import { checkSelection, notIncluded, tickedFiles, type CommitSelection } from './commit-selection'
import { CreateFailure } from './create-failure'
import { Field, Note } from './pane-ui'
import {
  isPullRequestGuideLockActive,
  resolveCreatePullRequestFormKey,
  usePullRequestDraft,
  type PullRequestGuideLock,
} from './pr-draft'
import { guideCommits, NO_PROGRESS, refusalOf, runPrGuide } from './pr-guide'

const NO_PATHS: readonly string[] = []
const NO_FILES: readonly ChangedFile[] = []

function useRepoBranches(projectPath: string): { branches: string[]; loaded: boolean } {
  const [state, setState] = useState<{ path: string; branches: string[] } | null>(null)
  useEffect(() => {
    let live = true
    host('git.branches', { projectPath }).then(
      (list) => {
        if (live) setState({ path: projectPath, branches: list.branches.map((b) => b.name) })
      },
      () => {
        if (live) setState({ path: projectPath, branches: [] })
      },
    )
    return () => {
      live = false
    }
  }, [projectPath])
  if (state?.path === projectPath) return { branches: state.branches, loaded: true }
  return { branches: [], loaded: false }
}

/**
 * Right-of-tabs tools for the Create PR form: "Merge into [base ⇅]" and the sparkle button that
 * asks the agent to draft title and description again.
 */
export function PrCreateHeaderTools({ status }: { status: GitStatus }) {
  const { t } = useTranslation('git')
  const { projectPath } = status
  const target = pushTargetOf(status)
  const headBranch = target?.branch ?? status.head.branch ?? ''
  const branchScope = pullRequestDraftBranch(status)
  const form = useGitStore((s) => pullRequestFormOf(s, projectPath, branchScope))
  const base = form.base ?? status.defaultBranch ?? ''
  const sameBranch = isSamePullRequestBranch(status, base, headBranch)
  const pending = defaultBranchPendingWork(status)
  const canGuideDefault =
    sameBranch &&
    isSameRepoDefaultBranch(status) &&
    !pending.hasConflicts &&
    !pending.hasOperation &&
    (pending.committableCount > 0 || pending.aheadCount > 0)
  const { branches } = useRepoBranches(projectPath)

  if (canGuideDefault) return null

  const choices = [...new Set([base, ...branches.filter((b) => b !== headBranch)])].filter(Boolean)
  const trimmedBase = base.trim()
  const canRedraft = !sameBranch && !form.drafting && branchScope !== '' && trimmedBase !== ''
  const redraftLabel = form.drafting ? t('pane.pr.drafting') : t('pane.pr.redraft')

  return (
    <div className="flex h-7 items-center gap-1">
      <span className="shrink-0 text-small text-tertiary">{t('pane.pr.mergeInto')}</span>
      <Select
        value={base}
        items={choices.map((name) => ({ value: name, label: name }))}
        onValueChange={(next) =>
          next && updatePullRequestForm(projectPath, branchScope, { base: next as string })
        }
      >
        <SelectTrigger
          aria-label={t('dialog.createPr.base')}
          variant="quiet"
          size="sm"
          className="kg-pr-base max-w-32 data-[size=sm]:h-6 [&>svg:last-child]:hidden"
        >
          <span className="min-w-0 truncate">
            <SelectValue />
          </span>
          <Glyph icon={UnfoldMoreIcon} size={12} className="shrink-0 text-tertiary" />
        </SelectTrigger>
        <SelectContent className={GIT_MENU_CLASS}>
          <SelectGroup>
            {choices.map((name) => (
              <SelectItem key={name} value={name}>
                {name}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <GitIconButton
        icon={SparklesIcon}
        label={redraftLabel}
        inRow
        busy={form.drafting}
        disabled={!canRedraft}
        onClick={() =>
          void requestPullRequestDraft(projectPath, branchScope, trimmedBase, { force: true })
        }
      />
    </div>
  )
}

/**
 * The pull request to open from this branch, filling the pane without card chrome. The agent's
 * small model drafts its title and description from the branch's commits; what the user typed is
 * kept. When opened on the default branch with uncommitted edits or unpushed commits, guides the
 * user through creating a feature branch, committing, pushing, and then auto-drafting the PR.
 */
export function CreatePullRequest({
  status,
  files,
  changesError,
  panel,
}: {
  status: GitStatus
  /** Every changed file, null while they load. */
  files: readonly ChangedFile[] | null
  changesError: string | null
  panel: string
}) {
  const [guideLock, setGuideLock] = useState<PullRequestGuideLock | null>(null)
  const effectiveGuideLock = isPullRequestGuideLockActive(status, guideLock) ? guideLock : null
  if (guideLock !== null && effectiveGuideLock === null) {
    setGuideLock(null)
  }
  const projectKey = normalizeRepoPathKey(status.projectPath)
  return (
    <CreatePullRequestForm
      key={resolveCreatePullRequestFormKey(status, effectiveGuideLock)}
      status={status}
      files={files}
      changesError={changesError}
      panel={panel}
      onGuideStart={(fromBranch, targetBranch) =>
        setGuideLock({ projectKey, fromBranch, targetBranch })
      }
      onGuideEnd={() => setGuideLock(null)}
    />
  )
}

function CreatePullRequestForm({
  status,
  files,
  changesError,
  panel,
  onGuideStart,
  onGuideEnd,
}: {
  status: GitStatus
  files: readonly ChangedFile[] | null
  changesError: string | null
  panel: string
  onGuideStart: (fromBranch: string, targetBranch: string) => void
  onGuideEnd: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const { projectPath } = status
  const target = pushTargetOf(status)
  const { branches: repoBranches, loaded: branchesLoaded } = useRepoBranches(projectPath)
  const [addedBranches, setAddedBranches] = useState<string[]>([])
  const branches = useMemo(
    () => [...new Set([...addedBranches, ...repoBranches])],
    [addedBranches, repoBranches],
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [branchDraft, setBranchDraft] = useState<string | null>(null)
  const [commitMsg, setCommitMsg] = useState(
    () => useGitStore.getState().box[projectPath]?.message ?? '',
  )
  const [writingCommit, setWritingCommit] = useState(false)
  const [commitDraftError, setCommitDraftError] = useState<string | null>(null)
  const [guidePhase, setGuidePhase] = useState<DefaultBranchPrStep | null>(null)
  const [progress, setProgress] = useState(NO_PROGRESS)
  const guideDone = progress.done
  const [guideFailedStep, setGuideFailedStep] = useState<DefaultBranchPrStep | null>(null)
  const [guideError, setGuideError] = useState<string | null>(null)
  const alive = useRef(true)

  const guideActive = guidePhase !== null || guideError !== null
  const { branchScope, headBranch, base, sameBranch, pending, canGuideDefault, showGuide, form } =
    usePullRequestDraft(status, guideActive)
  const { drafting, draftError } = form

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const suggestedBranch = useMemo(
    () => (canGuideDefault && branchesLoaded ? suggestPrBranchName(status, branches) : ''),
    [canGuideDefault, branchesLoaded, status, branches],
  )
  const newBranch = branchDraft ?? suggestedBranch

  // Unpublished, or with commits the remote does not have yet, it is pushed before it is opened.
  const pushesFirst = !!target && (target.setUpstream || (status.upstream?.ahead ?? 0) > 0)
  const valid = target !== null && form.title.trim() !== '' && base.trim() !== '' && !sameBranch

  const remainingSteps = useMemo(() => planDefaultBranchPrSteps(status), [status])
  const needsBranchStep = remainingSteps.includes('createBranch')
  const needsCommitStep = guideCommits(status, progress)
  const leftOut = useGitStore((s) => s.leftOut[projectPath] ?? NO_PATHS)
  // A retry keeps what the first try took, whatever is ticked or changed since.
  const selection = useMemo<CommitSelection>(
    () => progress.selection ?? { ticked: files ? tickedFiles(files, leftOut) : NO_FILES, leftOut },
    [progress.selection, files, leftOut],
  )
  const leftOutCount = files ? notIncluded(selection.ticked, files).length : 0
  const filesProblem =
    !needsCommitStep || progress.selection
      ? null
      : changesError !== null
        ? lastLine(changesError) || t('pane.stale')
        : files && selection.ticked.length === 0
          ? t('dialog.createPr.guide.nothingTicked')
          : null
  const branchValidation = needsBranchStep
    ? validatePrBranchName(newBranch, branches, base || status.defaultBranch)
    : 'ok'
  const guideValid =
    remainingSteps.length > 0 &&
    branchValidation === 'ok' &&
    (!needsCommitStep || (commitMsg.trim() !== '' && files !== null && filesProblem === null)) &&
    !pending.hasConflicts &&
    !pending.hasOperation

  const finishGuide = (targetBase: string, targetHead: string): void => {
    setGuidePhase(null)
    setGuideError(null)
    setGuideFailedStep(null)
    setProgress(NO_PROGRESS)
    updatePullRequestForm(projectPath, targetHead, {
      base: targetBase || null,
      draftedFor: null,
      drafting: false,
      draftError: null,
      draftFallback: null,
    })
    onGuideEnd()
  }

  const draftCommitMessage = async (): Promise<void> => {
    if (writingCommit || guidePhase !== null) return
    setWritingCommit(true)
    setCommitDraftError(null)
    try {
      const prepare = async (changed: ChangedFile[]) => {
        const candidatePaths = [...new Set(selection.ticked.map((file) => file.path))]
        const reconciled = await reconcilePartialSelections(projectPath, changed, candidatePaths)
        const baseLeftOut = progress.selection
          ? selection.leftOut
          : (useGitStore.getState().leftOut[projectPath] ?? selection.leftOut)
        const effectiveLeftOut =
          reconciled.movedToLeftOut.length > 0
            ? [...new Set([...baseLeftOut, ...reconciled.movedToLeftOut])]
            : baseLeftOut
        const check = checkSelection(
          { ticked: selection.ticked, leftOut: effectiveLeftOut },
          changed,
        )
        if (check.kind !== 'ok') throw new Error(refusalOf(check))
        return { check, reconciled }
      }

      const changed = await host('git.changes', { projectPath })
      const { check } = await prepare(changed)
      if (check.paths.length === 0) {
        if (alive.current) setWritingCommit(false)
        return
      }
      const partialFiles = collectPartialFileCommits(projectPath, check.paths)
      let written: string
      try {
        written = await host('git.commitMessage', {
          projectPath,
          paths: check.paths,
          ...(partialFiles.length > 0 ? { partialFiles } : {}),
        })
      } catch (failure) {
        if (errorCode(failure) !== 'conflict' || partialFiles.length === 0) throw failure
        const freshChanged = await host('git.changes', { projectPath })
        const retry = await prepare(freshChanged)
        if (retry.check.paths.length === 0) {
          if (alive.current) setWritingCommit(false)
          return
        }
        if (retry.reconciled.reconciledPaths.length === 0) throw failure
        const retryPartial = collectPartialFileCommits(projectPath, retry.check.paths)
        written = await host('git.commitMessage', {
          projectPath,
          paths: retry.check.paths,
          ...(retryPartial.length > 0 ? { partialFiles: retryPartial } : {}),
        })
      }
      if (!alive.current) return
      setCommitMsg(written)
      setWritingCommit(false)
    } catch (failure) {
      if (errorCode(failure) === 'conflict') {
        await reconcilePartialSelections(projectPath)
        refreshFiles(projectPath)
        refreshGitProject(projectPath)
      }
      if (!alive.current) return
      setCommitDraftError(errorMessage(failure))
      setWritingCommit(false)
    }
  }

  const runGuidedFlow = async (): Promise<void> => {
    if (guidePhase !== null || writingCommit || !guideValid) return
    const latestStart = useGitStore.getState().status[projectPath] ?? status
    const stepsToRun = planDefaultBranchPrSteps(latestStart)
    const targetBase = latestStart.defaultBranch ?? base
    if (stepsToRun.length === 0) {
      finishGuide(targetBase, pullRequestDraftBranch(latestStart))
      return
    }
    const branchCandidate = newBranch.trim()
    if (
      stepsToRun.includes('createBranch') &&
      validatePrBranchName(branchCandidate, branches, targetBase || null) !== 'ok'
    ) {
      return
    }
    const message = commitMsg.trim()
    if (guideCommits(latestStart, progress) && (message === '' || filesProblem !== null)) return

    setGuideError(null)
    setGuideFailedStep(null)
    // Busy from the first check on, so a second click starts nothing.
    setGuidePhase(stepsToRun[0]!)
    const result = await runPrGuide({
      status: latestStart,
      branch: branchCandidate,
      message,
      shown: selection,
      progress,
      onProgress: (next) => {
        if (!alive.current) return
        setProgress(next)
        if (next.done.includes('createBranch')) {
          setAddedBranches((prev) =>
            prev.includes(branchCandidate) ? prev : [branchCandidate, ...prev],
          )
        }
      },
      onStep: (step) => {
        if (step === 'createBranch') {
          onGuideStart(pullRequestDraftBranch(latestStart), branchCandidate)
        }
        setGuidePhase(step)
      },
      isAlive: () => alive.current,
    })
    if (result.kind === 'stopped') return
    if (result.kind === 'failed') {
      if (result.step === 'createBranch') onGuideEnd()
      setGuidePhase(null)
      setGuideFailedStep(result.step)
      setGuideError(result.error)
      return
    }
    finishGuide(targetBase, pullRequestDraftBranch(result.status))
  }

  const submit = async (): Promise<void> => {
    if (!valid || busy) return
    setBusy(true)
    setError(null)
    try {
      if (pushesFirst) {
        const request = pushRequest(status)
        if (!request || !(await runGitOperation(projectPath, request))) {
          if (alive.current) setError(useGitStore.getState().failed[projectPath]?.log ?? '')
          return
        }
      }
      const latestStatus = useGitStore.getState().status[projectPath] ?? status
      if (pullRequestDraftBranch(latestStatus) !== branchScope) return
      if (!pullRequestHead(latestStatus)) {
        if (alive.current) setError(t('dialog.createPr.notOnGitHub'))
        return
      }
      const { pr, existing } = await createPullRequest(projectPath, {
        title: form.title.trim(),
        body: form.body,
        base: base.trim(),
        draft: form.draft,
      })
      // One that was already open has its own words, so what was typed here is kept.
      if (!existing) clearPullRequestForm(projectPath, branchScope)
      showCreatedPr(projectPath, pr.number, panelSession(panel), existing)
    } catch (failure) {
      if (alive.current) setError(errorMessage(failure))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const guideSummaryText = (() => {
    if (!needsBranchStep) return t('dialog.createPr.guide.summaryResume', { branch: headBranch })
    const branch = status.defaultBranch ?? headBranch
    if (pending.committableCount > 0 && pending.aheadCount > 0) {
      return t('dialog.createPr.guide.summaryBoth', {
        branch,
        changes: pending.committableCount,
        commits: pending.aheadCount,
      })
    }
    if (pending.committableCount > 0) {
      return t('dialog.createPr.guide.summaryChanges', {
        branch,
        count: pending.committableCount,
      })
    }
    if (pending.aheadCount > 0) {
      return t('dialog.createPr.guide.summaryCommits', {
        branch,
        count: pending.aheadCount,
      })
    }
    return t('dialog.createPr.guide.summaryResume', { branch: headBranch })
  })()

  const guideStepsDisplay = useMemo(() => {
    const ordered: DefaultBranchPrStep[] = ['createBranch', 'commit', 'push']
    return ordered.filter(
      (step) =>
        (step === 'commit' ? needsCommitStep : remainingSteps.includes(step)) ||
        guideDone.includes(step) ||
        guideFailedStep === step,
    )
  }, [remainingSteps, needsCommitStep, guideDone, guideFailedStep])

  const branchValidationText =
    branchValidation === 'invalid'
      ? t('dialog.newBranch.invalid')
      : branchValidation === 'exists'
        ? t('dialog.createPr.guide.branchExists')
        : branchValidation === 'sameAsBase'
          ? t('dialog.createPr.guide.branchSameAsBase')
          : null

  if (showGuide) {
    return (
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(event) => {
          event.preventDefault()
          void runGuidedFlow()
        }}
      >
        <div className="kg-pr-form overflow-y-auto overscroll-contain">
          <Note icon={GitBranchIcon} tone="warn">
            {guideSummaryText}
          </Note>

          <div className="flex flex-wrap items-center gap-1.5" aria-live="polite">
            {guideStepsDisplay.map((step) => {
              const isDone = guideDone.includes(step)
              const isRunning = guidePhase === step
              const isFailed = guideFailedStep === step
              return (
                <span
                  key={step}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-caption font-medium',
                    isFailed
                      ? 'bg-danger-tint text-danger'
                      : isDone
                        ? 'bg-success-tint text-success'
                        : isRunning
                          ? 'bg-info-tint text-primary'
                          : 'bg-subtle text-tertiary',
                  )}
                >
                  {isRunning ? (
                    <Spinner className="size-2.5 shrink-0" />
                  ) : isDone ? (
                    <Glyph icon={CheckmarkCircle02Icon} size={11} className="shrink-0" />
                  ) : isFailed ? (
                    <Glyph icon={Alert02Icon} size={11} className="shrink-0" />
                  ) : null}
                  <span>{t(`dialog.createPr.guide.step.${step}`)}</span>
                </span>
              )
            })}
            <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-caption font-medium text-tertiary">
              <Glyph icon={SparklesIcon} size={11} className="shrink-0" />
              <span>{t('dialog.createPr.guide.step.draftPr')}</span>
            </span>
          </div>

          {(filesProblem !== null || leftOutCount > 0) && (
            <p
              role="status"
              title={filesProblem === null ? undefined : (changesError ?? undefined)}
              className="text-small leading-normal text-secondary [overflow-wrap:anywhere]"
            >
              {filesProblem ?? t('dialog.createPr.guide.notIncluded', { count: leftOutCount })}
            </p>
          )}

          {needsBranchStep && (
            <Field label={t('dialog.createPr.guide.branchLabel')} htmlFor="pr-guide-branch">
              <Input
                id="pr-guide-branch"
                value={newBranch}
                disabled={guidePhase !== null}
                spellCheck={false}
                placeholder={t('dialog.createPr.guide.branchPlaceholder')}
                aria-invalid={(newBranch.trim() !== '' && branchValidation !== 'ok') || undefined}
                className="kg-pr-input h-8.5 font-mono text-command focus-visible:ring-0"
                onChange={(event) => setBranchDraft(event.target.value)}
              />
              {newBranch.trim() !== '' && branchValidationText && (
                <p className="text-small text-danger">{branchValidationText}</p>
              )}
            </Field>
          )}

          {needsCommitStep && (
            <Field label={t('dialog.createPr.guide.commitLabel')} htmlFor="pr-guide-commit">
              <div className="relative">
                <Textarea
                  id="pr-guide-commit"
                  value={commitMsg}
                  rows={3}
                  readOnly={writingCommit}
                  disabled={guidePhase !== null}
                  placeholder={
                    writingCommit
                      ? t('dialog.commit.writing')
                      : t('dialog.createPr.guide.commitPlaceholder')
                  }
                  className="kg-pr-input max-h-40 min-h-18 resize-none pr-9 text-control leading-[1.5] focus-visible:ring-0"
                  onChange={(event) => setCommitMsg(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return
                    if (event.key === 'Enter' && isMod(event) && guideValid) {
                      event.preventDefault()
                      void runGuidedFlow()
                    }
                  }}
                />
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="quiet"
                        size="icon-xs"
                        aria-label={t('dialog.commit.write')}
                        disabled={
                          writingCommit ||
                          guidePhase !== null ||
                          changesError !== null ||
                          selection.ticked.length === 0
                        }
                        onClick={() => void draftCommitMessage()}
                        className="absolute top-1.5 right-1.5 text-tertiary"
                      />
                    }
                  >
                    {writingCommit ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <Glyph icon={SparklesIcon} size={14} />
                    )}
                  </TooltipTrigger>
                  <TooltipContent>
                    {writingCommit ? t('dialog.commit.writing') : t('dialog.commit.write')}
                  </TooltipContent>
                </Tooltip>
              </div>
              {commitDraftError !== null && (
                <p
                  className="text-small leading-normal text-tertiary [overflow-wrap:anywhere]"
                  title={commitDraftError}
                >
                  {lastLine(commitDraftError)}
                </p>
              )}
            </Field>
          )}

          {guideError !== null && (
            <p
              role="alert"
              title={guideError}
              className="text-small leading-normal text-danger [overflow-wrap:anywhere]"
            >
              {lastLine(guideError)}
            </p>
          )}
        </div>

        <GitBar dock="bottom" className="kg-pr-dock">
          <span className="min-w-0 flex-1 truncate text-hint text-tertiary">
            {guidePhase !== null ? t(`dialog.createPr.guide.running.${guidePhase}`) : ''}
          </span>
          {!sameBranch && guideError !== null && (
            <GitButton
              type="button"
              disabled={guidePhase !== null}
              label={t('dialog.createPr.guide.continueToForm')}
              onClick={() => finishGuide(status.defaultBranch ?? base, branchScope)}
            />
          )}
          <GitButton
            type="submit"
            primary
            busy={guidePhase !== null}
            disabled={!guideValid || guidePhase !== null || writingCommit}
            label={
              guideError !== null
                ? t('dialog.createPr.guide.retry')
                : needsCommitStep
                  ? t('dialog.createPr.guide.actionCommit')
                  : t('dialog.createPr.guide.actionPush')
            }
          />
        </GitBar>
      </form>
    )
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <div className="kg-pr-form">
        {sameBranch && (
          <div role="status">
            <Note icon={Alert02Icon} tone="warn">
              {t('dialog.createPr.sameBranchNotice', { branch: headBranch })}
            </Note>
          </div>
        )}
        <Input
          id="pr-title"
          aria-label={t('dialog.createPr.titleField')}
          value={form.title}
          placeholder={
            sameBranch
              ? t('dialog.createPr.sameBranchTitlePlaceholder')
              : drafting
                ? t('pane.pr.drafting')
                : t('dialog.createPr.titleField')
          }
          className="kg-pr-input h-8.5 px-2.5 text-control text-primary focus-visible:ring-0"
          onChange={(event) =>
            updatePullRequestForm(projectPath, branchScope, {
              title: event.target.value,
              titleEdited: true,
            })
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter' && isMod(event) && valid) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <Textarea
          id="pr-body"
          aria-label={t('dialog.createPr.body')}
          value={form.body}
          placeholder={
            sameBranch
              ? t('dialog.createPr.sameBranchBodyPlaceholder')
              : drafting
                ? t('pane.pr.drafting')
                : t('pane.pr.descriptionPlaceholder')
          }
          className="kg-pr-input min-h-0 flex-1 resize-none px-2.5 py-2 text-control leading-[1.55] focus-visible:ring-0"
          onChange={(event) =>
            updatePullRequestForm(projectPath, branchScope, {
              body: event.target.value,
              bodyEdited: true,
            })
          }
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter' && isMod(event) && valid) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        {draftError !== null && (
          <p
            className="text-small leading-normal text-tertiary [overflow-wrap:anywhere]"
            title={draftError}
          >
            {lastLine(draftError)}
          </p>
        )}
        {error !== null && <CreateFailure log={error} />}
      </div>
      <GitBar dock="bottom" className="kg-pr-dock">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-control text-secondary select-none">
          <Checkbox
            checked={form.draft}
            onCheckedChange={(on) => updatePullRequestForm(projectPath, branchScope, { draft: on })}
            className="kg-ck"
          />
          {t('pane.pr.draftToggle')}
        </label>
        <span className="flex-1" />
        <GitButton
          type="submit"
          primary
          busy={busy}
          disabled={!valid || busy}
          label={t(pushesFirst ? 'pane.pr.pushAndCreate' : 'pane.pr.create')}
        />
      </GitBar>
    </form>
  )
}
