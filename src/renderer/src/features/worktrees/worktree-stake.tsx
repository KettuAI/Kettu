// What is lost with a worktree: the one list every question about removing one shows.

import { GitCommitIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SAVED_COMMITS_DAYS, type WorktreeInspection } from '@shared/git'
import { Trans } from '@renderer/components/trans'
import {
  DialogList,
  DialogListItem,
  DialogNote,
  DialogSub,
} from '@renderer/components/ui/dialog-parts'
import { commitsAtStake, removalChoice } from './remove-worktree-model'

export function WorktreeStake({
  inspected,
  dropsBranch,
}: {
  inspected: WorktreeInspection
  dropsBranch?: boolean
}) {
  const { t } = useTranslation('sidebar')
  const stake = commitsAtStake(inspected, dropsBranch)
  const files = <b className="font-semibold text-primary" />
  return (
    <>
      {removalChoice(inspected) === 'atStake' && (
        <DialogNote tone="danger">
          <div>
            {inspected.uncommitted > 0 && (
              <span className="block">
                <Trans
                  t={t}
                  i18nKey="worktree.uncommitted"
                  count={inspected.uncommitted}
                  components={{ files }}
                />
              </span>
            )}
            {stake.onBranch > 0 && (
              <span className="block">
                <Trans
                  t={t}
                  i18nKey="worktree.unpushed"
                  count={stake.onBranch}
                  components={{ files }}
                />
              </span>
            )}
            {stake.elsewhere.map(({ branch, count }) => (
              <span key={branch} className="block">
                <Trans
                  t={t}
                  i18nKey="worktree.onOtherBranch"
                  count={count}
                  values={{ branch }}
                  components={{ files }}
                />
              </span>
            ))}
            {stake.lost.count > 0 && (
              <span className="block">
                <Trans
                  t={t}
                  i18nKey="worktree.lostCommits"
                  count={stake.lost.count}
                  components={{ files }}
                />
              </span>
            )}
            {stake.unknown && <span className="block">{t('worktree.unknownState')}</span>}
          </div>
        </DialogNote>
      )}

      {stake.lost.count > 0 && (
        <>
          {stake.lost.commits.length > 0 && (
            <DialogList className="shrink-0">
              {stake.lost.commits.map((commit) => (
                <DialogListItem key={commit.oid} icon={GitCommitIcon} meta={commit.oid.slice(0, 7)}>
                  {commit.subject}
                </DialogListItem>
              ))}
              {stake.lost.count > stake.lost.commits.length && (
                <DialogListItem>
                  {t('worktree.moreCommits', {
                    count: stake.lost.count - stake.lost.commits.length,
                  })}
                </DialogListItem>
              )}
            </DialogList>
          )}
          <DialogSub className="text-hint">
            {t('worktree.recoverable', { days: SAVED_COMMITS_DAYS, refs: 'refs/kettu/removed' })}
          </DialogSub>
        </>
      )}
    </>
  )
}
