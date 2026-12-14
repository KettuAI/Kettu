import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowLeft02Icon,
  CheckmarkCircle02Icon,
  GitBranchIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  defaultBranchPendingWork,
  isSamePullRequestBranch,
  isSameRepoDefaultBranch,
  planDefaultBranchPrSteps,
  suggestPrBranchName,
  validatePrBranchName,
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
import { errorMessage, host } from '@renderer/lib/host'
import { isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  clearPullRequestForm,
  createPullRequest,
  EMPTY_PULL_REQUEST_FORM,
  runGitOperation,
  setGitPaneTab,
  updatePullRequestForm,
  useGitStore,
  type PullRequestForm,
} from '@renderer/stores/git'
import { panelSession } from '@renderer/stores/view'
import { pushRequest, showCreatedPr } from '../steps'
import { lastLine, pullRequestHead, pushTargetOf } from '../sync'
import { committable } from './commit-selection'
import { Field, Note, PAGE_PAD } from './pane-ui'

/**
 * The pull request to open from this branch, in the pane in place of one. The agent's small model
 * drafts its title and description from the branch's commits; what the user typed is kept.
 * When opened on the default branch with uncommitted edits or unpushed commits, guides the user
 * through creating a feature branch, committing, pushing, and then auto-drafting the PR.
 */
export function CreatePullRequest({ status, panel }: { status: GitStatus; panel: string }) {
  return <CreatePullRequestForm key={status.projectPath} status={status} panel={panel} />
}

function CreatePullRequestForm({ status, panel }: { status: GitStatus; panel: string }) {
  const { t } = useTranslation(['git', 'common'])
  const { projectPath } = status
  const form = useGitStore((s) => s.pullRequestForm[projectPath] ?? EMPTY_PULL_REQUEST_FORM)
  const target = pushTargetOf(status)
  const headBranch = target?.branch ?? status.head.branch ?? ''
  const base = form.base ?? status.defaultBranch ?? ''
  const [branches, setBranches] = useState<string[]>([])
  const [branchesLoaded, setBranchesLoaded] = useState(false)
  const { drafting, draftError } = form
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [branchDraft, setBranchDraft] = useState<string | null>(null)
  const [commitMsg, setCommitMsg] = useState(
    () => useGitStore.getState().box[projectPath]?.message ?? '',
  )
  const [writingCommit, setWritingCommit] = useState(false)
  const [commitDraftError, setCommitDraftError] = useState<string | null>(null)
  const [guidePhase, setGuidePhase] = useState<DefaultBranchPrStep | null>(null)
  const [guideDone, setGuideDone] = useState<DefaultBranchPrStep[]>([])
  const [guideFailedStep, setGuideFailedStep] = useState<DefaultBranchPrStep | null>(null)
  const [guideError, setGuideError] = useState<string | null>(null)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    let live = true
    host('git.branches', { projectPath }).then(
      (list) => {
        if (!live) return
        setBranches(list.branches.map((b) => b.name))
        setBranchesLoaded(true)
      },
      () => {
        if (live) setBranchesLoaded(true)
      },
    )
    return () => {
      live = false
    }
  }, [projectPath])

  const sameBranch = isSamePullRequestBranch(status, base, headBranch)
  const onSameRepoDefault = isSameRepoDefaultBranch(status)
  const pending = defaultBranchPendingWork(status)
  const canGuideDefault =
    sameBranch &&
    onSameRepoDefault &&
    !pending.hasConflicts &&
    !pending.hasOperation &&
    (pending.committableCount > 0 || pending.aheadCount > 0)
  const guideActive = guidePhase !== null || guideError !== null
  const showGuide = canGuideDefault || guideActive

  const suggestedBranch = useMemo(
    () => (canGuideDefault && branchesLoaded ? suggestPrBranchName(status, branches) : ''),
    [canGuideDefault, branchesLoaded, status, branches],
  )
  const newBranch = branchDraft ?? suggestedBranch

  // Once for each base the user looks at; skip while source === base or guided preparation runs.
  useEffect(() => {
    if (showGuide || sameBranch) return
    const now = useGitStore.getState().pullRequestForm[projectPath] ?? EMPTY_PULL_REQUEST_FORM
    if (base === '' || now.draftedFor === base) return
    updatePullRequestForm(projectPath, {
      draftedFor: base,
      drafting: true,
      draftError: null,
      draftFallback: null,
    })
    // The form lives in the store, so a draft that lands after the page was left still shows.
    const current = (): PullRequestForm | null => {
      const stored = useGitStore.getState().pullRequestForm[projectPath]
      return stored?.draftedFor === base ? stored : null
    }
    host('git.pullRequestDraft', { projectPath, base }).then(
      (draft) => {
        const typed = current()
        if (!typed) return
        updatePullRequestForm(projectPath, {
          ...(typed.titleEdited ? {} : { title: draft.title }),
          ...(typed.bodyEdited ? {} : { body: draft.body }),
          drafting: false,
          draftFallback:
            draft.fallbackFrom && draft.agent
              ? { agent: draft.agent, from: draft.fallbackFrom }
              : null,
        })
      },
      (failure: unknown) => {
        if (current()) {
          updatePullRequestForm(projectPath, { drafting: false, draftError: errorMessage(failure) })
        }
      },
    )
  }, [projectPath, base, headBranch, sameBranch, showGuide])

  // Unpublished, or with commits the remote does not have yet, it is pushed before it is opened.
  const pushesFirst = !!target && (target.setUpstream || (status.upstream?.ahead ?? 0) > 0)
  const valid = target !== null && form.title.trim() !== '' && base.trim() !== '' && !sameBranch
  const choices = [...new Set([base, ...branches.filter((b) => b !== headBranch)])].filter(Boolean)
  const drafted = !sameBranch && form.draftedFor === base && !drafting && draftError === null

  const remainingSteps = useMemo(() => planDefaultBranchPrSteps(status), [status])
  const needsBranchStep = remainingSteps.includes('createBranch')
  const needsCommitStep = remainingSteps.includes('commit')
  const branchValidation = needsBranchStep
    ? validatePrBranchName(newBranch, branches, base || status.defaultBranch)
    : 'ok'
  const guideValid =
    remainingSteps.length > 0 &&
    branchValidation === 'ok' &&
    (!needsCommitStep || commitMsg.trim() !== '') &&
    !pending.hasConflicts &&
    !pending.hasOperation

  const finishGuide = (targetBase: string): void => {
    setGuidePhase(null)
    setGuideError(null)
    setGuideFailedStep(null)
    setGuideDone([])
    updatePullRequestForm(projectPath, {
      base: targetBase || null,
      draftedFor: null,
      drafting: false,
      draftError: null,
      draftFallback: null,
    })
  }

  const draftCommitMessage = async (): Promise<void> => {
    if (writingCommit || guidePhase !== null) return
    setWritingCommit(true)
    setCommitDraftError(null)
    try {
      const changed = await host('git.changes', { projectPath })
      const paths = committable(changed).map((file) => file.path)
      if (paths.length === 0) {
        if (alive.current) setWritingCommit(false)
        return
      }
      const written = await host('git.commitMessage', { projectPath, paths })
      if (!alive.current) return
      setCommitMsg(written)
      setWritingCommit(false)
    } catch (failure) {
      if (!alive.current) return
      setCommitDraftError(errorMessage(failure))
      setWritingCommit(false)
    }
  }

  const runGuidedFlow = async (): Promise<void> => {
    if (guidePhase !== null || writingCommit) return
    const latestStart = useGitStore.getState().status[projectPath] ?? status
    const stepsToRun = planDefaultBranchPrSteps(latestStart)
    const targetBase = latestStart.defaultBranch ?? base
    if (stepsToRun.length === 0) {
      finishGuide(targetBase)
      return
    }
    const branchCandidate = newBranch.trim()
    if (
      stepsToRun.includes('createBranch') &&
      validatePrBranchName(branchCandidate, branches, targetBase || null) !== 'ok'
    ) {
      return
    }
    const trimmedMessage = commitMsg.trim()
    if (stepsToRun.includes('commit') && trimmedMessage === '') return

    setGuideError(null)
    setGuideFailedStep(null)
    const completed = new Set<DefaultBranchPrStep>(guideDone)
    let currentStatus = latestStart

    if (stepsToRun.includes('createBranch')) {
      setGuidePhase('createBranch')
      const switched = await runGitOperation(projectPath, {
        kind: 'switch',
        branch: branchCandidate,
        create: true,
      })
      if (!alive.current) return
      if (!switched) {
        setGuidePhase(null)
        setGuideFailedStep('createBranch')
        setGuideError(
          useGitStore.getState().failed[projectPath]?.log ||
            t('dialog.createPr.guide.failedBranch'),
        )
        return
      }
      currentStatus = switched.status
      completed.add('createBranch')
      setGuideDone([...completed])
      setBranches((prev) => (prev.includes(branchCandidate) ? prev : [branchCandidate, ...prev]))
    }

    const afterSwitchPending = defaultBranchPendingWork(currentStatus)
    if (afterSwitchPending.committableCount > 0) {
      setGuidePhase('commit')
      try {
        const changed = await host('git.changes', { projectPath })
        if (!alive.current) return
        const paths = committable(changed).map((file) => file.path)
        if (paths.length > 0) {
          const committed = await runGitOperation(projectPath, {
            kind: 'commit',
            message: trimmedMessage,
            paths,
          })
          if (!alive.current) return
          if (!committed) {
            setGuidePhase(null)
            setGuideFailedStep('commit')
            setGuideError(
              useGitStore.getState().failed[projectPath]?.log ||
                t('dialog.createPr.guide.failedCommit'),
            )
            return
          }
          currentStatus = committed.status
        }
      } catch (failure) {
        if (!alive.current) return
        setGuidePhase(null)
        setGuideFailedStep('commit')
        setGuideError(errorMessage(failure))
        return
      }
      completed.add('commit')
      setGuideDone([...completed])
    }

    const req = pushRequest(currentStatus)
    if (req) {
      setGuidePhase('push')
      const pushed = await runGitOperation(projectPath, req)
      if (!alive.current) return
      if (!pushed) {
        setGuidePhase(null)
        setGuideFailedStep('push')
        setGuideError(
          useGitStore.getState().failed[projectPath]?.log || t('dialog.createPr.guide.failedPush'),
        )
        return
      }
      completed.add('push')
      setGuideDone([...completed])
    } else if (pushTargetOf(currentStatus) === null) {
      setGuidePhase(null)
      setGuideFailedStep('push')
      setGuideError(t('pane.box.cannotPush'))
      return
    }

    finishGuide(targetBase)
  }

  const submit = async (): Promise<void> => {
    if (!valid || busy) return
    setBusy(true)
    setError(null)
    try {
      if (pushesFirst) {
        const request = pushRequest(status)
        if (!request || !(await runGitOperation(projectPath, request))) {
          setError(useGitStore.getState().failed[projectPath]?.log ?? '')
          return
        }
      }
      if (!pullRequestHead(useGitStore.getState().status[projectPath] ?? status)) {
        setError(t('dialog.createPr.notOnGitHub'))
        return
      }
      const pr = await createPullRequest(projectPath, {
        title: form.title.trim(),
        body: form.body,
        base: base.trim(),
        draft: form.draft,
      })
      clearPullRequestForm(projectPath)
      showCreatedPr(projectPath, pr.number, panelSession(panel))
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }

  const guideSummaryText = (() => {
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
        remainingSteps.includes(step) || guideDone.includes(step) || guideFailedStep === step,
    )
  }, [remainingSteps, guideDone, guideFailedStep])

  const branchValidationText =
    branchValidation === 'invalid'
      ? t('dialog.newBranch.invalid')
      : branchValidation === 'exists'
        ? t('dialog.createPr.guide.branchExists')
        : branchValidation === 'sameAsBase'
          ? t('dialog.createPr.guide.branchSameAsBase')
          : null

  return (
    <form
      className={PAGE_PAD}
      onSubmit={(event) => {
        event.preventDefault()
        if (showGuide) {
          void runGuidedFlow()
        } else {
          void submit()
        }
      }}
    >
      <div className="rounded-xl bg-card p-3 shadow-outline">
        <div className="flex items-center gap-2 text-control text-secondary">
          <Select
            value={base}
            items={choices.map((name) => ({ value: name, label: name }))}
            onValueChange={(next) =>
              next && updatePullRequestForm(projectPath, { base: next as string })
            }
          >
            <SelectTrigger
              aria-label={t('dialog.createPr.base')}
              variant="quiet"
              size="sm"
              className="gap-1.5 rounded-xl px-2.5 text-control font-medium text-primary data-[size=sm]:h-6.5 data-[variant=quiet]:bg-subtle [&>svg:last-child]:hidden"
            >
              <Glyph icon={GitBranchIcon} className="size-3.25" />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {choices.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <Glyph icon={ArrowLeft02Icon} className="size-3.5 shrink-0 text-tertiary" />
          <span className="min-w-0 truncate font-mono text-command text-primary">{headBranch}</span>
          <span className="flex-1" />
          <span
            className="inline-flex min-w-0 items-center gap-1 text-hint text-tertiary"
            title={
              drafted && form.draftFallback
                ? t('pane.pr.draftedFallback', {
                    agent: form.draftFallback.agent,
                    from: form.draftFallback.from,
                  })
                : undefined
            }
          >
            {!showGuide && drafting ? (
              <>
                <Spinner className="size-3 shrink-0" />
                {t('pane.pr.drafting')}
              </>
            ) : (
              !showGuide &&
              drafted && (
                <>
                  <Glyph icon={SparklesIcon} size={12} className="shrink-0" />
                  <span className="truncate">
                    {form.draftFallback
                      ? t('pane.pr.draftedFallback', {
                          agent: form.draftFallback.agent,
                          from: form.draftFallback.from,
                        })
                      : t('pane.pr.drafted')}
                  </span>
                </>
              )
            )}
          </span>
        </div>

        {showGuide ? (
          <div className="mt-3">
            <Note icon={GitBranchIcon} tone="warn">
              {guideSummaryText}
            </Note>

            <div className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-live="polite">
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

            {needsBranchStep && (
              <Field label={t('dialog.createPr.guide.branchLabel')} htmlFor="pr-guide-branch">
                <Input
                  id="pr-guide-branch"
                  value={newBranch}
                  disabled={guidePhase !== null}
                  spellCheck={false}
                  placeholder={t('dialog.createPr.guide.branchPlaceholder')}
                  aria-invalid={(newBranch.trim() !== '' && branchValidation !== 'ok') || undefined}
                  className="h-8.5 font-mono text-command"
                  onChange={(event) => {
                    setBranchDraft(event.target.value)
                  }}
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
                    className="max-h-40 min-h-18 resize-none pr-9 text-control leading-[1.5]"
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
                          disabled={writingCommit || guidePhase !== null}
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
                className="mt-3 text-small leading-normal text-danger [overflow-wrap:anywhere]"
              >
                {lastLine(guideError)}
              </p>
            )}

            <div className="mt-3.5 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-hint text-tertiary">
                {guidePhase !== null ? t(`dialog.createPr.guide.running.${guidePhase}`) : ''}
              </span>
              {!sameBranch && guideError !== null && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={guidePhase !== null}
                  onClick={() => finishGuide(status.defaultBranch ?? base)}
                >
                  {t('dialog.createPr.guide.continueToForm')}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={guidePhase !== null}
                onClick={() => {
                  clearPullRequestForm(projectPath)
                  setGitPaneTab(panel, 'changes')
                }}
              >
                {t('common:actions.cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={!guideValid || guidePhase !== null || writingCommit}
              >
                {guidePhase !== null && <Spinner data-icon="inline-start" />}
                {guideError !== null
                  ? t('dialog.createPr.guide.retry')
                  : needsCommitStep
                    ? t('dialog.createPr.guide.actionCommit')
                    : t('dialog.createPr.guide.actionPush')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {sameBranch && (
              <div className="mt-3" role="status">
                <Note icon={Alert02Icon} tone="warn">
                  {t('dialog.createPr.sameBranchNotice', { branch: headBranch })}
                </Note>
              </div>
            )}
            <Field label={t('dialog.createPr.titleField')} htmlFor="pr-title">
              <Input
                id="pr-title"
                value={form.title}
                placeholder={
                  sameBranch
                    ? t('dialog.createPr.sameBranchTitlePlaceholder')
                    : drafting
                      ? t('pane.pr.drafting')
                      : undefined
                }
                className="h-8.5 text-control"
                onChange={(event) =>
                  updatePullRequestForm(projectPath, {
                    title: event.target.value,
                    titleEdited: true,
                  })
                }
              />
            </Field>
            <Field label={t('dialog.createPr.body')} htmlFor="pr-body">
              <Textarea
                id="pr-body"
                value={form.body}
                rows={6}
                placeholder={
                  sameBranch
                    ? t('dialog.createPr.sameBranchBodyPlaceholder')
                    : drafting
                      ? t('pane.pr.drafting')
                      : undefined
                }
                className="max-h-72 min-h-32 resize-none text-control leading-[1.55]"
                onChange={(event) =>
                  updatePullRequestForm(projectPath, { body: event.target.value, bodyEdited: true })
                }
              />
            </Field>
            {draftError !== null && (
              <p
                className="mt-2 text-small leading-normal text-tertiary [overflow-wrap:anywhere]"
                title={draftError}
              >
                {lastLine(draftError)}
              </p>
            )}
            <label className="mt-3 flex items-center gap-2.25 text-control text-primary">
              <Checkbox
                checked={form.draft}
                onCheckedChange={(on) => updatePullRequestForm(projectPath, { draft: on })}
              />
              {t('dialog.createPr.draft')}
            </label>
            {error !== null && (
              <p
                role="alert"
                title={error}
                className="mt-3 text-small leading-normal text-danger [overflow-wrap:anywhere]"
              >
                {lastLine(error)}
              </p>
            )}
            <div className="mt-3.5 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-hint text-tertiary">
                {!sameBranch && pushesFirst ? t('dialog.createPr.pushesFirst') : ''}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  clearPullRequestForm(projectPath)
                  setGitPaneTab(panel, 'changes')
                }}
              >
                {t('common:actions.cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={!valid || busy}>
                {busy && <Spinner data-icon="inline-start" />}
                {t('dialog.createPr.action')}
              </Button>
            </div>
          </>
        )}
      </div>
    </form>
  )
}
