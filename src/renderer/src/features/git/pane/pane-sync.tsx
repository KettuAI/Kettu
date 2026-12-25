import { useState } from 'react'
import {
  Copy01Icon,
  Download04Icon,
  MagicWand01Icon,
  PlayIcon,
  RefreshIcon,
  Tick02Icon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { GitStatus, GitTools } from '@shared/git'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { copyOrTell } from '@renderer/lib/clipboard'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { useGitStore } from '@renderer/stores/git'
import { executeContinueOperation } from '@renderer/stores/git-commit-actions'
import { continueCommand } from '../next-step'
import { GitNotice } from '../parts/bar'
import { GitButton } from '../parts/button'
import { fetchedText } from '../popover-keys'
import { pushNow, runStep } from '../steps'
import { planSync, PUSHING, stepOf } from '../sync'

/** The one line under the header for a refused push, with the way past it. */
export function RefusedPush({ status, onRebase }: { status: GitStatus; onRebase: () => void }) {
  const { t } = useTranslation('git')
  const behind = status.upstream?.behind ?? 0
  return (
    <GitNotice
      tone="bad"
      action={<GitButton primary inRow label={t('next.action.handOffRebase')} onClick={onRebase} />}
    >
      {behind > 0 ? t('pane.sync.refused', { count: behind }) : t('pane.sync.refusedUnknown')}
    </GitNotice>
  )
}

/**
 * The header's sync button: push, pull or publish, whichever moves the branch next, and nothing
 * when it is in sync. A branch that diverged goes to the agent, since a pull only fast-forwards.
 */
export function SyncButton({
  status,
  gh,
  primary,
  onRebase,
}: {
  status: GitStatus
  gh: GitTools['gh']['state'] | null
  /** No button of the page below is the light-blue one. */
  primary: boolean
  onRebase: () => void
}) {
  const { t } = useTranslation('git')
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const checkingPush = useGitStore((s) => !!s.checkingPush?.[status.projectPath])
  const { projectPath, upstream, operation, changes, head, remote } = status

  if (operation || changes.conflicted > 0) {
    if (
      changes.conflicted === 0 &&
      (operation?.kind === 'cherry-pick' || operation?.kind === 'revert')
    ) {
      const resumableKind = operation.kind
      return (
        <GitButton
          icon={PlayIcon}
          primary={primary}
          className="kg-head__brief"
          label={t('pane.operation.continue')}
          tip={t('pane.operation.continueHint')}
          busy={running === 'continueOperation'}
          disabled={running !== null && running !== 'continueOperation'}
          reason={t('sync.waiting')}
          onClick={() => void executeContinueOperation(status, resumableKind)}
        />
      )
    }
    const command = changes.conflicted === 0 ? continueCommand(status) : null
    return command && <ContinueButton key={command} command={command} primary={primary} />
  }
  if (head.detached || head.branch === null || head.oid === null) return null

  const plan = planSync(status, gh)
  const remoteName = status.push?.kind === 'remote' ? status.push.remote : (remote?.name ?? '')
  const words = {
    upstream: upstream?.name ?? remoteName,
    operation: t(`sync.step.${stepOf(status)}`),
  }
  const pushing = (running !== null && PUSHING.has(running)) || checkingPush
  const ahead = upstream?.ahead ?? 0
  const behind = upstream?.behind ?? 0
  const push = (label: string, tip: string) => (
    <GitButton
      icon={Upload04Icon}
      primary={primary}
      label={label}
      tip={tip}
      busy={pushing}
      disabled={!plan.push.enabled || running !== null}
      reason={
        plan.push.reason ? t(`hint.${plan.push.reason as PushHint}`, words) : t('sync.waiting')
      }
      onClick={() => void pushNow(projectPath, { quietRefusal: true })}
    />
  )

  if (plan.push.kind === 'publishRepo') return push(t('sync.publishRepo'), t('hint.publishRepo'))
  if (plan.hint === 'unknownRemote' || plan.hint === 'localUpstream' || plan.hint === 'otherName') {
    return push(t('sync.push'), '')
  }
  if (plan.push.kind === 'publishBranch') {
    return push(t('next.action.publishBranch'), t('pane.sync.notPublished', { remote: remoteName }))
  }
  if (ahead > 0 && behind > 0) {
    return (
      <GitButton
        icon={MagicWand01Icon}
        primary={primary}
        label={t('next.action.handOffRebase')}
        tip={t('pane.sync.diverged', { ahead, behind })}
        onClick={onRebase}
      />
    )
  }
  if (ahead > 0) {
    return push(
      t('pane.sync.push', { count: ahead }),
      t('pane.sync.toPush', { count: ahead, upstream: words.upstream }),
    )
  }
  if (behind > 0) {
    return (
      <GitButton
        icon={Download04Icon}
        primary={primary}
        label={t('next.action.pullCount', { count: behind })}
        tip={t('pane.sync.toPull', { count: behind, upstream: words.upstream })}
        busy={running === 'pull'}
        disabled={!plan.pull.enabled || running !== null}
        reason={plan.pull.reason ? t(`reason.${plan.pull.reason}`, words) : t('sync.waiting')}
        onClick={() => void runStep(projectPath, { kind: 'pull' })}
      />
    )
  }
  return null
}

/** Why a push to publish or to an odd upstream cannot run, each with a sentence of its own. */
type PushHint = 'ghMissing' | 'ghSignedOut' | 'unknownRemote' | 'localUpstream' | 'otherName'

/**
 * The maximized toolbar's connected Fetch / Pull / Push group. Always shows all three buttons,
 * derives availability from the same `planSync()` rules, turns buttons gray when idle/blocked with
 * the reason in the tooltip, replaces icons with spinners while running, and never changes width.
 */
export function MaximizedSyncGroup({
  status,
  gh,
}: {
  status: GitStatus
  gh: GitTools['gh']['state'] | null
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const running = useGitStore((s) => s.running[status.projectPath]?.kind ?? null)
  const checkingPush = useGitStore((s) => !!s.checkingPush?.[status.projectPath])
  const { projectPath, upstream, remote } = status

  const plan = planSync(status, gh)
  const remoteName = status.push?.kind === 'remote' ? status.push.remote : (remote?.name ?? '')
  const words = {
    upstream: upstream?.name ?? remoteName,
    operation: t(`sync.step.${stepOf(status)}`),
  }

  const fetching = running === 'fetch'
  const pulling = running === 'pull'
  const pushing = (running !== null && PUSHING.has(running)) || checkingPush

  const fetchDisabled = !remote || running !== null
  const fetchTip = !remote
    ? t('reason.noRemote')
    : fetching
      ? t('status.running.fetch')
      : running !== null
        ? t('sync.waiting')
        : fetchedText(status, now, t)

  const behind = upstream?.behind ?? 0
  const pullHasWork = plan.pull.enabled && plan.pull.count > 0
  const pullDisabled = !pullHasWork || running !== null
  const pullTip = pulling
    ? t('status.running.pull')
    : !pullHasWork
      ? plan.pull.reason
        ? t(`reason.${plan.pull.reason}`, words)
        : t('pane.sync.nothingToPull')
      : running !== null
        ? t('sync.waiting')
        : t('pane.sync.toPull', { count: behind, upstream: words.upstream })

  const ahead = upstream?.ahead ?? 0
  const pushCount = ahead > 0 ? ahead : plan.push.kind === 'publishBranch' ? plan.push.count : 0
  const pushDisabled = !plan.push.enabled || running !== null || checkingPush
  const pushTip = pushing
    ? t('status.running.push')
    : !plan.push.enabled
      ? plan.push.reason
        ? t(`reason.${plan.push.reason}`, words)
        : t('reason.nothingToPush')
      : running !== null
        ? t('sync.waiting')
        : plan.push.kind === 'publishRepo'
          ? t('hint.publishRepo')
          : plan.push.kind === 'publishBranch'
            ? t('pane.sync.notPublished', { remote: remoteName })
            : ahead > 0
              ? t('pane.sync.toPush', { count: ahead, upstream: words.upstream })
              : t('sync.push')

  return (
    <div role="group" aria-label={t('pane.maximized.syncGroup')} className="kg-tgrp">
      <SyncGroupButton
        icon={RefreshIcon}
        label={t('sync.fetch')}
        busy={fetching}
        disabled={fetchDisabled}
        tip={fetchTip}
        data-git-sync="fetch"
        onClick={() => void runStep(projectPath, { kind: 'fetch' }, { quietFailure: true })}
      />
      <SyncGroupButton
        icon={Download04Icon}
        label={t('sync.pull')}
        count={behind}
        reserveCount
        busy={pulling}
        disabled={pullDisabled}
        tip={pullTip}
        data-git-sync="pull"
        onClick={() => void runStep(projectPath, { kind: 'pull' })}
      />
      <SyncGroupButton
        icon={Upload04Icon}
        label={t('sync.push')}
        count={pushCount}
        reserveCount
        busy={pushing}
        disabled={pushDisabled}
        tip={pushTip}
        data-git-sync="push"
        onClick={() => void pushNow(projectPath, { quietRefusal: true })}
      />
    </div>
  )
}

function SyncGroupButton({
  icon,
  label,
  count = 0,
  reserveCount = false,
  busy,
  disabled,
  tip,
  onClick,
  ...rest
}: {
  icon: IconSvgElement
  label: string
  count?: number
  /** Reserves a fixed two-digit count slot in the hidden sizer so button widths never shift. */
  reserveCount?: boolean
  busy: boolean
  disabled: boolean
  tip: string
  onClick: () => void
  'data-git-sync': string
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="kg-tgrp__slot" />}>
        <button
          type="button"
          disabled={disabled || busy}
          aria-busy={busy || undefined}
          onClick={onClick}
          className={cn('kg-tgrp__btn', busy && 'kg-tgrp__btn--busy')}
          {...rest}
        >
          {/* Invisible sizing layer keeps width identical across idle, count, and busy states. */}
          <span aria-hidden className="kg-tgrp__sizer">
            <span className="size-3.5 shrink-0" />
            <span className="kg-tgrp__label">{label}</span>
            {reserveCount && <span className="tabular">{count > 99 ? count : 99}</span>}
          </span>
          <span className="kg-tgrp__content">
            {busy ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : (
              <Glyph icon={icon} size={14} className="shrink-0" />
            )}
            <span className="kg-tgrp__label">{label}</span>
            {count > 0 && <span className="tabular">{count}</span>}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

/** Once the conflicts are resolved, copies the command that carries the operation on. */
function ContinueButton({ command, primary }: { command: string; primary: boolean }) {
  const { t } = useTranslation('git')
  const [copied, setCopied] = useState(false)
  const label = copied ? t('timeline.copied') : t('pane.copyContinue')
  return (
    <GitButton
      icon={copied ? Tick02Icon : Copy01Icon}
      primary={primary}
      className="kg-head__brief"
      aria-label={label}
      label={label}
      tip={t('pane.continueHint', { command })}
      onClick={() =>
        void copyOrTell(command, () => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }
    />
  )
}
