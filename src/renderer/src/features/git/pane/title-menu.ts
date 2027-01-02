import {
  Alert02Icon,
  ArchiveArrowDownIcon,
  ArchiveArrowUpIcon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  Comment01Icon,
  Copy01Icon,
  Delete02Icon,
  FolderLinksIcon,
  GitCompareIcon,
  LinkSquare02Icon,
  Menu01Icon,
  PlayIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { remoteHostOf, type ChangedFile, type GitStatus, type StashEntry } from '@shared/git'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { openSessionLink, useLinkSessionId } from '@renderer/features/session/open-link'
import { useTitleMenu } from '@renderer/features/shell/pane-title'
import { copyOrTell } from '@renderer/lib/clipboard'
import { shortAgo } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import {
  executeAbortOperation,
  executeContinueOperation,
} from '@renderer/stores/git-commit-actions'
import { continueCommand } from '../next-step'
import { branchName, isLinkedWorktree } from '../popover-keys'
import { runStep } from '../steps'
import { useChangesActions } from './changes-actions'
import {
  setChangesFlatView,
  setChangesGroupBySession,
  type ChangesViewPrefs,
} from './changes-view-prefs'
import { resumableKindOf } from './resumable'

/**
 * What the pane's own menu has, put into the title row's in Git's window. Draws nothing, and does
 * nothing elsewhere.
 */
export function GitTitleMenu({
  status,
  page,
  files,
  changesError,
  stashes,
  prefs,
  fetches,
  onStashDone,
  onCompareAll,
}: {
  status: GitStatus
  page: 'changes' | 'history' | 'pr'
  files: readonly ChangedFile[] | null
  changesError: string | null
  stashes: readonly StashEntry[]
  prefs: ChangesViewPrefs
  /** Fetching is here, where the title row has no button for it. */
  fetches: boolean
  onStashDone: () => void
  onCompareAll: () => void
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const sessionId = useLinkSessionId()
  const actions = useChangesActions({ status, files, changesError, onStashDone })
  const { projectPath, remote, repo, operation, changes } = status
  const hasLog = useGitStore((s) => !!s.failed[projectPath])
  const { busy, blocked } = actions

  const ofOperation = (): MenuItem[] => {
    const resumable = resumableKindOf(operation)
    if (!resumable) return []
    return [
      {
        label: t('pane.operation.continue'),
        icon: PlayIcon,
        divider: true,
        disabled: changes.conflicted > 0 || busy,
        onSelect: () => void executeContinueOperation(status, resumable),
      },
      {
        label: t('pane.operation.abort'),
        icon: Cancel01Icon,
        danger: true,
        disabled: busy,
        onSelect: () => void executeAbortOperation(status, resumable),
      },
    ]
  }

  const each = (run: (entry: StashEntry) => void): MenuItem[] =>
    stashes.map((entry) => ({
      label: entry.message,
      ...(entry.createdAt > 0 && { value: shortAgo(entry.createdAt, now) }),
      onSelect: () => run(entry),
    }))

  const ofStashes = (): MenuItem[] =>
    stashes.length === 0
      ? []
      : [
          {
            label: t('pane.changes.popStash'),
            icon: ArchiveArrowUpIcon,
            disabled: blocked || busy,
            submenu: each((entry) => void actions.applyOrPop(entry, 'stashPop')),
          },
          {
            label: t('pane.stash.applyTooltip'),
            icon: ArrowTurnBackwardIcon,
            disabled: blocked || busy,
            submenu: each((entry) => void actions.applyOrPop(entry, 'stashApply')),
          },
          {
            label: t('pane.stash.drop'),
            icon: Delete02Icon,
            disabled: busy,
            submenu: each(actions.dropStash),
          },
        ]

  const ofChanges = (): MenuItem[] => [
    {
      label: t('pane.changes.compareAll'),
      icon: GitCompareIcon,
      divider: true,
      disabled: !files || files.length === 0,
      onSelect: onCompareAll,
    },
    {
      label: t('pane.changes.flatView'),
      icon: Menu01Icon,
      checked: prefs.flat || undefined,
      onSelect: () => setChangesFlatView(!prefs.flat),
    },
    {
      label: t('pane.changes.groupBySession'),
      icon: Comment01Icon,
      checked: prefs.groupBySession || undefined,
      onSelect: () => setChangesGroupBySession(!prefs.groupBySession),
    },
    {
      label: t('pane.changes.stashCurrent'),
      icon: ArchiveArrowDownIcon,
      divider: true,
      disabled: !actions.canStash,
      onSelect: actions.stash,
    },
    ...ofStashes(),
    {
      label: t('pane.changes.discardAll'),
      icon: Delete02Icon,
      disabled: !actions.canDiscardAll,
      onSelect: actions.discardAll,
    },
  ]

  const ofRepository = (): MenuItem[] => {
    const remoteHost = remoteHostOf(remote)
    const command =
      !resumableKindOf(operation) && changes.conflicted === 0 ? continueCommand(status) : null
    const items: MenuItem[] = []
    if (fetches) {
      items.push({
        label: t('sync.fetch'),
        icon: RefreshIcon,
        disabled: !remote || busy,
        onSelect: () => void runStep(projectPath, { kind: 'fetch' }, { quietFailure: true }),
      })
    }
    if (command) {
      items.push({
        label: t('next.action.copyCommand', { command }),
        icon: Copy01Icon,
        onSelect: () => void copyOrTell(command),
      })
    }
    items.push({
      label: t('pane.copyBranch'),
      icon: Copy01Icon,
      onSelect: () => void copyOrTell(branchName(status)),
    })
    if (repo && isLinkedWorktree(status)) {
      items.push({
        label: t('pane.copyPath'),
        icon: FolderLinksIcon,
        onSelect: () => void copyOrTell(hostPath(repo.root)),
      })
    }
    if (remoteHost) {
      items.push({
        label: t(
          remoteHost.provider === 'gitlab' ? 'pane.openRepositoryGitLab' : 'pane.openRepository',
        ),
        icon: LinkSquare02Icon,
        onSelect: () => openSessionLink(remoteHost.webUrl, sessionId),
      })
    }
    if (hasLog) {
      items.push({
        label: t('failure.showLog'),
        icon: Alert02Icon,
        onSelect: () => openGitDialog(projectPath, { kind: 'log' }),
      })
    }
    return items.map((item, at) => (at === 0 ? { ...item, divider: true } : item))
  }

  useTitleMenu(() => [
    ...ofOperation(),
    ...(page === 'changes' ? ofChanges() : []),
    ...ofRepository(),
  ])
  return null
}
