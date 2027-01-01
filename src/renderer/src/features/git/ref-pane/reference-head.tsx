import { type MouseEvent, type Ref } from 'react'
import {
  Copy01Icon,
  GitBranchIcon,
  Link01Icon,
  LinkSquare02Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  Unlink01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { githubReferenceOf } from '@shared/git'
import type { ReferenceThread } from '@shared/git-thread'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { openSessionLink } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { boardReferenceKey } from '@renderer/features/board/status-model'
import { dismissSessionReference } from '@renderer/stores/board'
import { useGitStore } from '@renderer/stores/git'
import { useSessionsStore } from '@renderer/stores/sessions'
import { CopyButton } from '../copy-button'
import { Pill, RepositoryReferenceIcon } from '../gh-reference'
import { openGitPane } from '../pane/open-pane'
import { GitIconButton } from '../parts/button'
import { LineCounts } from '../parts/counts'
import { GIT_MENU_CLASS } from '../parts/menu'

// GitHub's own state words, kept in English in every language so the pill reads as it does there.
const PULL_STATE_WORD = {
  open: 'Open',
  draft: 'Draft',
  merged: 'Merged',
  closed: 'Closed',
} as const
const ISSUE_STATE_WORD = { open: 'Open', completed: 'Closed', not_planned: 'Not planned' } as const

const PULL_TONE = { open: 'open', draft: 'gray', merged: 'merged', closed: 'closed' } as const
const ISSUE_TONE = { open: 'open', completed: 'merged', not_planned: 'gray' } as const

/** One spelling of an issue or pull request for comparing addresses, or null. */
function referenceKey(url: string): string | null {
  const ref = githubReferenceOf(url)
  return ref ? boardReferenceKey(ref) : null
}

/** The tab's bar: the state, where it lives, and what can be done with it. */
export function ReferenceBar({
  url,
  thread,
  sessionId,
  projectPath,
  panel,
  refreshing,
  onRefresh,
}: {
  url: string
  thread: ReferenceThread | null
  sessionId: string | null
  projectPath: string | null
  panel: string
  refreshing: boolean
  onRefresh: () => void
}) {
  const { t } = useTranslation('git')
  const place = thread ?? githubReferenceOf(url)
  const currentPr = useGitStore((s) => (projectPath ? s.currentPr[projectPath] : null))
  const isCurrentPr =
    !!currentPr &&
    !!thread &&
    thread.kind === 'pull' &&
    currentPr.url.toLowerCase() === thread.url.toLowerCase()
  const name = place ? `${place.owner}/${place.repo}#${place.number}` : url
  const dismissed = useSessionsStore((s) => {
    const list = sessionId ? s.byId[sessionId]?.dismissedReferences : undefined
    const key = referenceKey(url)
    return !!list && !!key && list.some((other) => referenceKey(other) === key)
  })
  const link = thread?.url ?? url

  // GitHub's page opens in the browser, with no session's agent named as its author.
  const openOnGitHub = (event?: MouseEvent<HTMLElement>) => {
    event?.preventDefault()
    openSessionLink(link, null, { destination: 'browser' })
  }

  const detach = () => {
    if (!sessionId) return
    dismissSessionReference(sessionId, url).then(
      () => toast(t('thread.detached', { ref: name })),
      (error: unknown) =>
        toast(t('thread.detachFailed', { error: errorMessage(error) }), undefined, {
          tone: 'warning',
        }),
    )
  }

  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-(--git-line) pr-1.5 pl-3.5">
      {thread && <StatePill thread={thread} />}
      <span className="min-w-0 truncate text-xs text-tertiary tabular-nums" title={name}>
        {place ? `${place.owner}/${place.repo} #${place.number}` : url}
      </span>
      {thread && thread.commentCount > 0 && (
        <span className="shrink-0 text-xs text-tertiary tabular-nums">
          · {t('ref.comments', { count: thread.commentCount })}
        </span>
      )}
      <span className="flex-1" />
      <GitIconButton
        icon={RefreshIcon}
        label={t('thread.refresh')}
        busy={refreshing}
        onClick={onRefresh}
      />
      <GitIconButton
        icon={LinkSquare02Icon}
        label={t('thread.openOnGitHub')}
        onClick={openOnGitHub}
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="quiet"
              size="icon-sm"
              aria-label={t('thread.more')}
              title={t('thread.more')}
              className="rounded-(--git-button-radius) text-tertiary"
            />
          }
        >
          <Glyph icon={MoreHorizontalIcon} size={15} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={cn(GIT_MENU_CLASS, 'min-w-52')}>
          <DropdownMenuItem onClick={() => void copyOrTell(link)}>
            <Glyph icon={Link01Icon} size={14} />
            {t('thread.copyLink')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void copyOrTell(name)}>
            <Glyph icon={Copy01Icon} size={14} />
            {t('thread.copyReference')}
          </DropdownMenuItem>
          {isCurrentPr && projectPath && (
            <DropdownMenuItem onClick={() => openGitPane(projectPath, { tab: 'pr', panel })}>
              <Glyph icon={GitBranchIcon} size={14} />
              {t('thread.openInGit')}
            </DropdownMenuItem>
          )}
          {sessionId && !dismissed && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={detach}>
                <Glyph icon={Unlink01Icon} size={14} />
                {t('thread.detach')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function StatePill({ thread }: { thread: ReferenceThread }) {
  if (thread.kind === 'pull' && thread.pullState) {
    return (
      <Pill tone={PULL_TONE[thread.pullState]}>
        <RepositoryReferenceIcon
          item={{ kind: 'pull', state: thread.pullState }}
          size={13}
          className="text-current"
        />
        {PULL_STATE_WORD[thread.pullState]}
      </Pill>
    )
  }
  if (thread.kind === 'issue' && thread.issueState) {
    return (
      <Pill tone={ISSUE_TONE[thread.issueState]}>
        <RepositoryReferenceIcon
          item={{ kind: 'issue', state: thread.issueState }}
          size={13}
          className="text-current"
        />
        {ISSUE_STATE_WORD[thread.issueState]}
      </Pill>
    )
  }
  return null
}

/**
 * The title, and for a pull request where it goes, how to check it out and what it changes. It
 * folds away while a view is scrolled down, and comes back at the top.
 */
export function ReferenceTitle({
  thread,
  projectPath,
  folded,
  onFiles,
  ref,
}: {
  thread: ReferenceThread
  projectPath: string | null
  folded: boolean
  onFiles: () => void
  ref?: Ref<HTMLDivElement>
}) {
  const { t } = useTranslation('git')
  const pull = thread.kind === 'pull' ? thread.pull : null
  const projectRepo = useGitStore((s) => {
    const github = projectPath ? s.status[projectPath]?.remote?.github : null
    return github ? `${github.owner}/${github.repo}`.toLowerCase() : null
  })
  const repo = `${thread.owner}/${thread.repo}`
  // Outside its own repository, the command names the one the pull request is in.
  const command =
    projectRepo === repo.toLowerCase()
      ? `gh pr checkout ${thread.number}`
      : `gh pr checkout ${thread.number} --repo ${repo}`
  const head = pull?.headOwner ? `${pull.headOwner}:${pull.head}` : pull?.head
  return (
    <div className="kg-ref-title" data-folded={folded || undefined} inert={folded}>
      <div className="min-h-0 overflow-hidden">
        <div ref={ref} className="flex flex-col gap-1.5 px-3.5 pt-2.5 pb-2.5">
          <h2
            className="line-clamp-3 font-heading text-subheading leading-snug font-medium text-primary wrap-anywhere select-text"
            title={thread.title}
          >
            {thread.title}
          </h2>
          {pull && (
            <div className="flex min-w-0 items-center gap-1.5 text-xs text-tertiary">
              {pull.base && head && (
                <span
                  className="flex min-w-0 items-center gap-1.5"
                  aria-label={t('thread.meta.branches', { base: pull.base, head })}
                >
                  <Glyph icon={GitBranchIcon} size={13} className="shrink-0" />
                  <code className="kg-ref-branch max-w-[40%] shrink-0 truncate" title={pull.base}>
                    {pull.base}
                  </code>
                  <span aria-hidden className="shrink-0">
                    ←
                  </span>
                  <code className="kg-ref-branch min-w-0 shrink-[2] truncate" title={head}>
                    {head}
                  </code>
                  <CopyButton
                    text={command}
                    label={t('thread.meta.copyCheckout', { command })}
                    className="text-tertiary"
                  />
                </span>
              )}
              <span className="min-w-2 flex-1" />
              <button
                type="button"
                onClick={onFiles}
                className="kg-ref-size"
                title={t('thread.view.files')}
              >
                <span className="tabular-nums">
                  {t('thread.files.files', { count: pull.changedFiles })}
                </span>
                <LineCounts insertions={pull.additions} deletions={pull.deletions} />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
