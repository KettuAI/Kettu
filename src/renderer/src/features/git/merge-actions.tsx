import { useState } from 'react'
import { ArrowDown01Icon, GitMergeIcon, LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isMergeRequest, MERGE_METHODS, type MergeMethod, type PullRequest } from '@shared/git'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { sessionLinkProps, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { openGitDialog } from '@renderer/stores/git'
import { mergeMethodNote, mergeMethodText, savedMergeMethod, saveMergeMethod } from './merge-method'
import { GIT_MENU_CLASS } from './parts/menu'
import type { MergeState } from './use-merge-state'

/** The line under a merge card's title that says what went wrong or what is missing, if anything. */
export function MergeNote({ state, className }: { state: MergeState; className?: string }) {
  const { t } = useTranslation('git')
  const problem = state.problem ?? state.unreadable
  if (!problem && !state.blocker) return null
  return (
    <p
      role={problem ? 'alert' : undefined}
      className={cn(
        'text-small leading-normal [overflow-wrap:anywhere]',
        problem ? 'text-danger' : 'text-secondary',
        className,
      )}
    >
      {problem ?? (state.blocker && t(`merge.blocker.${state.blocker}`))}
    </p>
  )
}

/**
 * Merge with the method beside it, while nothing is missing. The branch popover's has the pull
 * request's page next to it, which the Git pane links to below its cards.
 */
export function MergeActions({
  projectPath,
  pr,
  state,
  popover = false,
  onLeave,
}: {
  projectPath: string
  pr: PullRequest
  state: MergeState
  /** The buttons are rows the branch popover's arrow keys move through. */
  popover?: boolean
  /** A dialog or a page opens in front. */
  onLeave?: () => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const [chosen, setChosen] = useState<MergeMethod | null>(null)
  const { options, loading, running, blocker } = state
  const methods = options?.methods ?? []
  const preferred = [chosen, savedMergeMethod(pr), options?.defaultMethod ?? null]
  const method = preferred.find((one) => one !== null && methods.includes(one)) ?? null
  const headOid = options?.headOid ?? null
  const row = popover ? { 'data-git-row': '', tabIndex: -1 } : {}
  const offered = loading || running || (options !== null && blocker === null && method !== null)
  const busy = loading || running
  if (!offered && !popover) return null

  const ask = (): void => {
    if (!options || !method || !headOid) return
    onLeave?.()
    openGitDialog(projectPath, {
      kind: 'merge',
      pr,
      request: { url: options.url, headOid, base: options.base, method },
    })
  }

  return (
    <div className={cn('flex flex-wrap gap-1.5', !popover && 'mt-2.5')}>
      {offered && (
        <span className={cn('inline-flex min-w-0', popover && 'flex-auto')}>
          <Button
            {...row}
            size="sm"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={ask}
            className={cn(
              'min-w-0 flex-auto',
              methods.length > 1 && 'rounded-r-none',
              running && 'disabled:opacity-100',
            )}
          >
            {busy ? <Spinner className="size-3.5" /> : <Glyph icon={GitMergeIcon} size={14} />}
            <span className="truncate">{t('merge.action')}</span>
          </Button>
          {methods.length > 1 && method && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    {...row}
                    size="sm"
                    disabled={busy}
                    aria-label={t('merge.way', { method: mergeMethodText(pr, method) })}
                    className="-ml-px rounded-l-none border-l border-primary-foreground/20 px-1.5"
                  />
                }
              >
                <Glyph icon={ArrowDown01Icon} size={12} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={cn(GIT_MENU_CLASS, 'w-64')}>
                <DropdownMenuRadioGroup
                  aria-label={t('merge.choose')}
                  value={method}
                  onValueChange={(value: MergeMethod) => {
                    setChosen(value)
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
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </span>
      )}
      {popover && (
        <a
          {...sessionLinkProps(pr.url, sessionId, onLeave && { onOpen: onLeave })}
          {...row}
          className={buttonVariants({
            variant: offered ? 'outline' : 'default',
            size: 'sm',
            className: 'min-w-0 flex-auto',
          })}
        >
          <Glyph icon={LinkSquare02Icon} size={14} />
          <span className="truncate">
            {t(isMergeRequest(pr) ? 'pr.openOnGitLab' : 'pr.openOnGitHub')}
          </span>
        </a>
      )}
    </div>
  )
}
