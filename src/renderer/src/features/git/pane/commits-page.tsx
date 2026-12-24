import { useTranslation } from 'react-i18next'
import type { GitStatus } from '@shared/git'
import { resolveCommitListSummary } from '@shared/git-counts'
import { CommitRow, PushLine, TreeLine } from '../branch-tree'
import { useCommitCards } from '../commit-cards'
import { Count, PartHead } from '../rows'
import { pushTargetOf } from '../sync'
import { branchName, popoverKeys } from '../popover-keys'
import { glideRef } from '@renderer/lib/row-glide'

const attachRowsGlide = glideRef({
  resolve: (target) => target.closest('[data-git-line]'),
  ownsFill: (row) => row.matches(':focus'),
})

/** The branch's commits as a tree: those only this computer has, the push line, the pushed ones. */
export function CommitsPage({
  status,
  panelProjectPath,
}: {
  status: GitStatus
  panelProjectPath?: string
}) {
  const { t } = useTranslation('git')
  const { upstream, defaultBranch, head, commits } = status
  const cards = useCommitCards()
  const behind = upstream?.behind ?? 0
  const { local, pushed, unpushedCount, hiddenLocalCount, hiddenPushedCount, recentLimitReached } =
    resolveCommitListSummary(status)
  const remote = pushTargetOf(status)?.remote ?? status.remote?.name ?? ''
  const onDefault = head.branch !== null && head.branch === defaultBranch
  const nothing = () => {}

  if (commits.length === 0 && behind === 0 && unpushedCount === 0) {
    return (
      <div className="grid flex-1 place-items-center content-center gap-1.5 px-6 py-10 text-center">
        <b className="text-row font-semibold">{t('pane.commits.emptyTitle')}</b>
        <p className="max-w-72 text-small text-tertiary">
          {defaultBranch && !onDefault
            ? t('pane.commits.emptyFrom', { base: defaultBranch })
            : t('pane.commits.emptyText')}
        </p>
      </div>
    )
  }

  return (
    <div
      ref={attachRowsGlide}
      onKeyDown={(event) => popoverKeys(event, branchName(status))}
      className="relative isolate flex flex-col pb-2 [--glide-fill-bg:var(--bg-hover)]"
    >
      {behind > 0 && (
        <>
          <PartHead>
            <span className="text-warning">{t('pane.commits.toPull')}</span>
          </PartHead>
          <div className="relative">
            <TreeLine kind="pull" end={t('tree.notPulled')}>
              <span className="font-mono text-code-sm text-tertiary">{remote}</span>
            </TreeLine>
          </div>
        </>
      )}
      <div className="relative">
        <span
          aria-hidden
          className="absolute top-3.5 bottom-3.5 left-[8.25px] w-[1.5px] bg-border-strong"
        />
        {unpushedCount > 0 && (
          <PartHead>
            <span>{t('pane.commits.notPushed')}</span>
          </PartHead>
        )}
        {local.map((commit) => (
          <CommitRow
            key={commit.oid}
            status={status}
            commit={commit}
            cards={cards}
            onOpened={nothing}
            pane
            panelProjectPath={panelProjectPath}
          />
        ))}
        {hiddenLocalCount > 0 && (
          <TreeLine
            kind="gap"
            end={
              recentLimitReached
                ? t('pane.commits.recentLimit', { count: commits.length })
                : undefined
            }
          >
            <span className="text-tertiary">
              {t('tree.moreLocal', { count: hiddenLocalCount })}
            </span>
          </TreeLine>
        )}
        {!status.operation && (
          <PushLine
            status={status}
            remote={remote}
            localCount={unpushedCount}
            behind={behind}
            published={upstream !== null}
            attention={(unpushedCount > 0 || upstream === null) && behind === 0}
            action={null}
            busy={false}
            label=""
            counted={false}
            onPush={nothing}
          />
        )}
        {(pushed.length > 0 || hiddenPushedCount > 0) && (
          <PartHead>
            <span>{t('pane.commits.pushed')}</span>
            <Count>{pushed.length + hiddenPushedCount}</Count>
          </PartHead>
        )}
        {pushed.map((commit) => (
          <CommitRow
            key={commit.oid}
            status={status}
            commit={commit}
            cards={cards}
            onOpened={nothing}
            pane
            panelProjectPath={panelProjectPath}
          />
        ))}
        {hiddenPushedCount > 0 && (
          <TreeLine
            kind="gap"
            end={
              recentLimitReached
                ? t('pane.commits.recentLimit', { count: commits.length })
                : undefined
            }
          >
            <span className="text-tertiary">
              {t('tree.morePushed', { count: hiddenPushedCount })}
            </span>
          </TreeLine>
        )}
        {defaultBranch && !onDefault && (
          <TreeLine kind="base">
            <span className="text-tertiary">
              {t('tree.from')} <span className="font-mono text-code-sm">{defaultBranch}</span>
            </span>
          </TreeLine>
        )}
      </div>
    </div>
  )
}
