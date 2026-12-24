import { useState } from 'react'
import { ArrowDown01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MERGE_METHODS, type GitStatus, type MergeMethod, type PullRequest } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import {
  mergeMethodNote,
  mergeMethodText,
  savedDeleteBranch,
  savedMergeMethod,
  saveDeleteBranch,
  saveMergeMethod,
} from '../merge-method'
import { nextStepOf, readyToMerge } from '../next-step'
import { GitBar } from '../parts/bar'
import { GitButton } from '../parts/button'
import { gitButtonClass } from '../parts/button-class'
import { GIT_MENU_CLASS } from '../parts/menu'
import { runStep } from '../steps'
import type { MergeState } from '../use-merge-state'

/**
 * The PR page's bottom edge: rendered only when there is one concrete action to take next:
 * fix failing checks, merge with the remembered method and branch-deletion option, or switch back
 * to the default branch after merging.
 */
export function PrMergeDock({
  status,
  pr,
  merge,
  onFix,
}: {
  status: GitStatus
  pr: PullRequest
  merge: MergeState
  onFix: () => void
}) {
  const { t } = useTranslation('git')
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const [chosenMethod, setChosenMethod] = useState<{ url: string; method: MergeMethod } | null>(
    null,
  )
  const [chosenDelete, setChosenDelete] = useState<{ url: string; value: boolean } | null>(null)

  if (pr.state === 'closed') return null

  if (pr.state === 'merged') {
    const target = status.defaultBranch ?? (pr.base || null)
    if (!target || status.head.branch === target) return null
    const switching = running === 'switch'
    return (
      <GitBar dock="bottom" className="kg-pr-dock">
        <span className="flex-1" />
        <GitButton
          primary
          busy={switching}
          disabled={running !== null && !switching}
          reason={t('sync.waiting')}
          label={t('next.action.switchTo', { base: target })}
          onClick={() =>
            void runStep(status.projectPath, { kind: 'switch', branch: target, create: false })
          }
        />
      </GitBar>
    )
  }

  if (pr.checks.state === 'failing') {
    return (
      <GitBar dock="bottom" className="kg-pr-dock">
        <span className="flex-1" />
        <GitButton primary label={t('pane.pr.letAgentFix')} onClick={onFix} />
      </GitBar>
    )
  }

  if (!readyToMerge(pr, merge.blocker)) return null
  if (nextStepOf(status, pr, null, merge.blocker).kind !== 'merge') return null

  const { options, running: merging, blocker } = merge
  const methods = options?.methods ?? []
  const currentChosenMethod = chosenMethod?.url === pr.url ? chosenMethod.method : null
  const preferred = [currentChosenMethod, savedMergeMethod(pr), options?.defaultMethod ?? null]
  const method = preferred.find((one) => one !== null && methods.includes(one)) ?? null
  const headOid = options?.headOid ?? null
  const offered = merging || (options !== null && blocker === null && method !== null)
  if (!offered) return null

  const busy = merging
  const deleteBranch = chosenDelete?.url === pr.url ? chosenDelete.value : savedDeleteBranch(pr)
  const canDeleteBranch =
    pr.crossRepository !== true &&
    pr.head !== '' &&
    pr.head !== pr.base &&
    pr.head !== status.defaultBranch
  const effectiveDelete = canDeleteBranch && deleteBranch
  const buttonLabel = method ? mergeMethodText(pr, method) : t('merge.action')

  const askMerge = (): void => {
    if (!options || !method || !headOid) return
    openGitDialog(status.projectPath, {
      kind: 'merge',
      pr,
      request: {
        url: options.url,
        headOid,
        base: options.base,
        method,
        deleteBranch: effectiveDelete,
      },
    })
  }

  return (
    <GitBar dock="bottom" className="kg-pr-dock">
      <span className="flex-1" />
      <span className="kg-pr-split">
        <GitButton
          primary
          busy={busy}
          disabled={busy || !options || !method || !headOid}
          label={buttonLabel}
          className="kg-pr-split__main"
          onClick={askMerge}
        />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="default"
                size="sm"
                disabled={busy || !method}
                aria-label={t('merge.way', { method: buttonLabel })}
                className={cn(gitButtonClass(true), 'kg-pr-split__menu')}
              />
            }
          >
            <Glyph icon={ArrowDown01Icon} size={12} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className={cn(GIT_MENU_CLASS, 'w-64')}>
            {methods.length > 0 && method && (
              <>
                <DropdownMenuRadioGroup
                  aria-label={t('merge.choose')}
                  value={method}
                  onValueChange={(value: MergeMethod) => {
                    setChosenMethod({ url: pr.url, method: value })
                    saveMergeMethod(pr, value)
                  }}
                >
                  {MERGE_METHODS.filter((one) => methods.includes(one)).map((one) => (
                    <DropdownMenuRadioItem key={one} value={one} closeOnClick data-multiline="">
                      <span className="flex min-w-0 flex-col">
                        <span>{mergeMethodText(pr, one)}</span>
                        <span className="text-small text-tertiary">{mergeMethodNote(pr, one)}</span>
                      </span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuCheckboxItem
              checked={effectiveDelete}
              disabled={!canDeleteBranch}
              title={!canDeleteBranch ? t('merge.deleteBranchForkHint') : undefined}
              onCheckedChange={(checked) => {
                const next = checked === true
                setChosenDelete({ url: pr.url, value: next })
                saveDeleteBranch(pr, next)
              }}
            >
              {t('merge.deleteBranch')}
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </GitBar>
  )
}
