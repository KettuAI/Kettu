import { useEffect, useRef, useState, type RefObject } from 'react'
import { ArrowDown01Icon, SparklesIcon, Upload04Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ChangedFile, GitStatus } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Kbd } from '@renderer/components/ui/kbd'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { formatShortcut, isMod } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  clearCommitBoxProblem,
  editCommitBoxMessage,
  EMPTY_BOX,
  generateCommitMessage,
  ghStateOf,
  refreshGitProject,
  setLeftOut,
  setGitPaneTab,
  updateCommitBox,
  useGitStore,
} from '@renderer/stores/git'
import { lastLine, planSync, pushTargetOf, stepOf } from '../sync'
import { pushNow, runStep } from '../steps'
import { GitBar } from '../parts/bar'
import { GitButton } from '../parts/button'
import { gitButtonClass } from '../parts/button-class'
import { afterCommit, checkCommit, planCommit } from './commit-selection'

const NO_PATHS: readonly string[] = []

/** What a commit does once it is made: nothing, a push, or a push and the pull request page. */
type Then = 'commit' | 'push' | 'pullRequest'

/**
 * 位于变更文件列表下方的提交输入框与提交操作按钮。
 * 仅当用户显式点击右上角生成按钮时才请求生成提交信息，打开面板或切换仓库时不自动发起请求。
 */
export function CommitBox({
  status,
  files,
  changesError = null,
  panel,
  textarea,
  repoName,
}: {
  status: GitStatus
  /** Every changed file, null while they load. */
  files: readonly ChangedFile[] | null
  /** Non-null when the latest `git.changes` load failed, pausing list-dependent commit actions. */
  changesError?: string | null
  panel: string
  textarea: RefObject<HTMLTextAreaElement | null>
  /** Active repository name shown in placeholder for multi-repository projects. */
  repoName?: string | null
}) {
  const { t } = useTranslation('git')
  const { projectPath } = status
  const box = useGitStore((s) => s.box[projectPath] ?? EMPTY_BOX)
  const leftOut = useGitStore((s) => s.leftOut[projectPath] ?? NO_PATHS)
  const gh = useGitStore((s) => ghStateOf(s, hostOfPath(projectPath)))
  const pr = useGitStore((s) => s.currentPr[projectPath] ?? null)
  const running = useGitStore((s) => s.running[projectPath] ?? null)
  const [busyState, setBusyState] = useState<{ projectPath: string; then: Then } | null>(null)
  const busy = busyState?.projectPath === projectPath ? busyState.then : null
  const { writing, problem } = box
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const blocked = !!status.operation || status.changes.conflicted > 0
  const plan = planSync(status, gh)
  const pushable = pushTargetOf(status) !== null && plan.push.reason !== 'diverged'
  const prOffer =
    pushable && !pr && !!status.remote?.github && gh === 'ready' && status.defaultBranch !== null
  const message = box.message.trim()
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

  // 打开 Git 面板或切换仓库时清理陈旧的生成/提交报错，不自动触发生成请求。
  useEffect(() => {
    clearCommitBoxProblem(projectPath)
  }, [projectPath])

  const write = async (): Promise<void> => {
    if (busy || changesUnavailable || commitPlan.paths.length === 0) return
    await generateCommitMessage(projectPath, commitPlan.paths, {
      isVisible: () => alive.current,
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
  const commit = async (then: Then): Promise<void> => {
    if (!commitPlan.canCommit || busy || writing || !files || changesError !== null) return
    setBusyState({ projectPath, then })
    updateCommitBox(projectPath, { problem: null })
    const settle = (): void => {
      if (alive.current) {
        setBusyState((prev) => (prev?.projectPath === projectPath ? null : prev))
      }
    }
    const refuse = (why: string): void => {
      settle()
      updateCommitBox(projectPath, { problem: why })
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
    const done = await runStep(
      projectPath,
      { kind: 'commit', message, paths },
      { quietFailure: true, noNext: then !== 'commit' },
    )
    settle()
    if (!done) {
      updateCommitBox(projectPath, {
        problem: useGitStore.getState().failed[projectPath]?.log ?? '',
      })
      return
    }
    updateCommitBox(projectPath, { ...EMPTY_BOX })
    setLeftOut(projectPath, afterCommit(now, leftOutNow(), paths))
    if (then !== 'commit') void pushNow(projectPath)
    if (then === 'pullRequest') setGitPaneTab(panel, 'pr')
  }
  // Mod+Enter does what the box was opened for: a commit, Commit and push, or Commit, push and PR.
  const primary: Then =
    box.andPr && prOffer ? 'pullRequest' : box.andPush && pushable ? 'push' : 'commit'

  return (
    <GitBar dock="bottom" className="@container p-2.5">
      <div className="relative rounded-(--git-button-radius) border border-(--git-button-line) bg-(--git-well) focus-within:border-(--focus-ring-color)">
        <Textarea
          ref={textarea}
          value={box.message}
          rows={3}
          readOnly={writing}
          aria-label={t('dialog.commit.message')}
          placeholder={
            writing
              ? t('dialog.commit.writing')
              : repoName
                ? t('dialog.commit.placeholderForRepo', { name: repoName })
                : t('dialog.commit.placeholder')
          }
          onChange={(event) => editCommitBoxMessage(projectPath, event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter' && isMod(event)) {
              event.preventDefault()
              void commit(primary)
            }
          }}
          className="max-h-44 min-h-16 resize-none border-0 bg-transparent py-1.5 pr-9 pl-2.5 leading-[1.5] shadow-none hover:border-0 focus-visible:shadow-none"
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="quiet"
                size="icon-xs"
                aria-label={t('dialog.commit.write')}
                disabled={ticked.length === 0 || !!busy || writing || changesUnavailable}
                onClick={() => void write()}
                className="absolute top-1 right-1 text-tertiary"
              />
            }
          >
            {writing ? <Spinner className="size-3.5" /> : <Glyph icon={SparklesIcon} size={14} />}
          </TooltipTrigger>
          <TooltipContent>
            {writing ? t('dialog.commit.writing') : t('dialog.commit.write')}
          </TooltipContent>
        </Tooltip>
      </div>
      {problem !== null && (
        <p
          role="alert"
          title={problem}
          className="mt-1 px-1.5 text-small leading-normal text-danger [overflow-wrap:anywhere]"
        >
          {lastLine(problem)}
        </p>
      )}
      <div className="mt-2 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-small text-tertiary">
          {/* All of them is what the tab's number says already. */}
          {ticked.length < total && (
            <span className="mr-2 text-secondary tabular">
              {t('dialog.commit.filesChosen', { count: ticked.length, chosen: ticked.length })}
            </span>
          )}
          <Kbd className="align-middle @max-sm:hidden">{formatShortcut('Mod+Enter')}</Kbd>
        </span>
        <GitButton
          label={t('dialog.commit.commit')}
          busy={busy === 'commit'}
          disabled={reason !== null || !!busy || writing}
          reason={reason}
          onClick={() => void commit('commit')}
        />
        <span className="inline-flex">
          <GitButton
            label={t('dialog.commit.commitAndPush')}
            icon={Upload04Icon}
            busy={busy === 'push'}
            disabled={reason !== null || !!busy || writing || !pushable}
            reason={reason ?? (pushable ? null : t('pane.box.cannotPush'))}
            primary
            className={cn(prOffer && 'rounded-r-none')}
            onClick={() => void commit('push')}
          />
          {prOffer && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="default"
                    size="sm"
                    aria-label={t('pane.box.moreWays')}
                    disabled={reason !== null || !!busy || writing}
                    className={cn(
                      gitButtonClass(true),
                      'rounded-l-none border-l-primary-foreground/20 px-1.5',
                    )}
                  />
                }
              >
                <Glyph icon={ArrowDown01Icon} size={12} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuItem onClick={() => void commit('pullRequest')}>
                  {t('pane.box.commitPushAndPr')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </span>
      </div>
    </GitBar>
  )
}
