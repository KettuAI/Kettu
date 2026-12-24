import { useState } from 'react'
import {
  Copy01Icon,
  Download04Icon,
  MagicWand01Icon,
  PlayIcon,
  Tick02Icon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { GitStatus, GitTools } from '@shared/git'
import { copyOrTell } from '@renderer/lib/clipboard'
import { useGitStore } from '@renderer/stores/git'
import { executeContinueOperation } from '@renderer/stores/git-commit-actions'
import { continueCommand } from '../next-step'
import { GitNotice } from '../parts/bar'
import { GitButton } from '../parts/button'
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
