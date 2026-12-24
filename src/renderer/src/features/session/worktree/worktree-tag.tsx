import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import type { SessionWorktree } from '@shared/git'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { CopyButton } from '@renderer/features/git/copy-button'
import { Glyph } from '@renderer/features/shell/glyph'
import { hostPath } from '@renderer/lib/host-paths'
import { WORKTREE_ICON } from './worktree-icon'

/** The tooltip of a worktree's mark: its branch, then its folder. */
export function WorktreeHint({ worktree }: { worktree: Pick<SessionWorktree, 'path' | 'branch'> }) {
  const { t } = useTranslation('session')
  return (
    <span className="flex flex-col gap-0.5">
      <span>{t('worktree.inWorktree', { branch: worktree.branch })}</span>
      <span className="font-mono text-meta break-all opacity-80">{hostPath(worktree.path)}</span>
    </span>
  )
}

/** The worktree a session works in, on a tray: its mark and branch, the folder on hover. */
export function WorktreeTrayTag({
  worktree,
}: {
  worktree: Pick<SessionWorktree, 'path' | 'branch'>
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="ui-as-tray-link kettu-tray-link--branch" data-static="" />}
      >
        <Glyph icon={WORKTREE_ICON} size={13} />
        <span className="kettu-tray-link__text">{worktree.branch}</span>
      </TooltipTrigger>
      <TooltipContent>
        <WorktreeHint worktree={worktree} />
      </TooltipContent>
    </Tooltip>
  )
}

/** The worktree an agent made for its sub-agent, on the tray, with its folder to copy. */
export function AgentWorktreeTrayTag({
  worktree,
}: {
  worktree: { path: string; branch: string | null }
}) {
  const { t } = useTranslation('session')
  const path = hostPath(worktree.path)
  return (
    <span className="flex min-w-0 items-center">
      {worktree.branch ? (
        <WorktreeTrayTag worktree={{ path: worktree.path, branch: worktree.branch }} />
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={<span className="ui-as-tray-link kettu-tray-link--branch" data-static="" />}
          >
            <Glyph icon={WORKTREE_ICON} size={13} />
            <span className="kettu-tray-link__text">{t('worktree.agentWorktreeUnnamed')}</span>
          </TooltipTrigger>
          <TooltipContent>
            <span className="font-mono break-all">{path}</span>
          </TooltipContent>
        </Tooltip>
      )}
      <CopyButton text={path} label={t('worktree.copyPath')} />
    </span>
  )
}

/** On a sidebar row: the mark alone, the branch and folder on hover. */
export function WorktreeRowMark({
  worktree,
  onOpen,
  onPopupOpenChange,
}: {
  worktree: SessionWorktree
  /** The mark's tooltip opened, taking the place of the row's card. */
  onOpen: () => void
  /** Reports open/close transitions so the owning row can hold spacing without `:has()`. */
  onPopupOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation('session')
  const [mounted, setMounted] = useState(false)
  return (
    <Tooltip
      onOpenChange={(open) => {
        if (open) {
          setMounted(true)
          onOpen()
        }
        onPopupOpenChange?.(open)
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setMounted(false)
      }}
    >
      <TooltipTrigger
        delay={400}
        render={
          // As an image, its label goes into the name of the row's button around it.
          <span
            role="img"
            aria-label={t('worktree.inWorktree', { branch: worktree.branch })}
            data-kettu-slot="row-badge"
            data-worktree-mark=""
            className="inline-flex h-5 shrink-0 items-center px-[3px] text-tertiary"
          />
        }
      >
        <Glyph icon={WORKTREE_ICON} size={13} />
      </TooltipTrigger>
      {mounted && (
        <TooltipContent side="right">
          <WorktreeHint worktree={worktree} />
        </TooltipContent>
      )}
    </Tooltip>
  )
}

/** Under a sub-agent's bar: the worktree its agent made for it, the folder on hover to copy. */
export function AgentWorktreeLine({
  worktree,
}: {
  worktree: { path: string; branch: string | null }
}) {
  const { t } = useTranslation('session')
  const path = hostPath(worktree.path)
  return (
    <div className="flex min-w-0 items-center gap-1.5 px-2 pt-1 text-xs text-secondary">
      <Glyph icon={WORKTREE_ICON} size={12} className="shrink-0 text-icon" />
      <Tooltip>
        <TooltipTrigger render={<span className="min-w-0 truncate" />}>
          {worktree.branch ? (
            <Trans
              t={t}
              i18nKey="worktree.agentWorktree"
              components={{
                branch: <b className="font-mono text-code font-normal">{worktree.branch}</b>,
              }}
            />
          ) : (
            t('worktree.agentWorktreeUnnamed')
          )}
        </TooltipTrigger>
        <TooltipContent>
          <span className="font-mono break-all">{path}</span>
        </TooltipContent>
      </Tooltip>
      <CopyButton text={path} label={t('worktree.copyPath')} />
    </div>
  )
}
