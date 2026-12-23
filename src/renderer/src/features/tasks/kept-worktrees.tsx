// The worktrees of parallel branches an ended task left on disk: why, where, and what to do.

import { Folder01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { WorktreeHold } from '@shared/git'
import type { TaskKeptWorktree, TaskView } from '@shared/workflow'
import { Button } from '@renderer/components/ui/button'
import { toast } from '@renderer/components/ui/toast'
import { copyText } from '@renderer/features/settings/remote-web-admin'
import { Glyph } from '@renderer/features/shell/glyph'
import { askRemoval, shownState } from '@renderer/features/worktrees/remove-worktree-model'
import { basename } from '@renderer/lib/format'
import { errorMessage, host, taskHost } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useTasksStore } from '@renderer/stores/tasks'

function askRemoveKept(view: TaskView, kept: TaskKeptWorktree): void {
  const at = { taskId: view.id, lane: kept.lane }
  void askRemoval({
    heading: i18n.t('tasks:kept.removeTitle', { branch: kept.branch }),
    description: i18n.t('tasks:kept.removeBody'),
    path: kept.path,
    branch: kept.branch,
    base: view.branch ?? '',
    inspect: async () => ({ ...(await host('tasks.inspectWorktree', at)), others: [] }),
    remove: async (_branch, shown) => {
      const { task, saved } = await host('tasks.removeWorktree', {
        ...at,
        expected: shownState(shown),
      })
      useTasksStore.getState().receive(task, taskHost(view.id))
      const left = task.keptWorktrees?.some((entry) => entry.lane === kept.lane)
      return {
        text: i18n.t(left ? 'tasks:kept.partlyRemoved' : 'tasks:kept.removed', {
          branch: kept.branch,
        }),
        ...(saved ? { saved } : {}),
      }
    },
  })
}

function KeptRow({ view, kept }: { view: TaskView; kept: TaskKeptWorktree }) {
  const { t } = useTranslation('tasks')
  // Only this computer's folders open in its file manager.
  const opens = taskHost(view.id) === null && !isWeb
  const several = new Set(kept.holds.map((hold) => hold.path)).size > 1
  const reason = (hold: WorktreeHold): string => {
    const why =
      hold.why === 'failed'
        ? t('kept.failed', { message: hold.message ?? '' })
        : hold.why === 'unknown'
          ? t('kept.unknown')
          : t(`kept.${hold.why}`, { count: hold.count ?? 1 })
    return several ? t('kept.inRepository', { name: basename(hold.repo), why }) : why
  }
  const open = async () => {
    try {
      if (opens) await window.kettu.shell.showItem(kept.path)
      else if (await copyText(kept.path)) toast(t('kept.pathCopied'))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  return (
    <li className="flex min-w-0 items-center gap-3">
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-mono text-code text-primary">{kept.branch}</span>
        <span className="text-hint wrap-anywhere text-secondary">
          {kept.holds.map(reason).join(t('separator'))}
        </span>
        <span className="truncate text-hint text-tertiary" title={kept.path}>
          {kept.path}
        </span>
      </div>
      <Button size="xs" variant="outline" onClick={() => void open()}>
        {t(opens ? 'kept.open' : 'kept.copyPath')}
      </Button>
      <Button size="xs" variant="destructive-outline" onClick={() => askRemoveKept(view, kept)}>
        {t('kept.remove')}
      </Button>
    </li>
  )
}

export function KeptWorktreesCard({ view }: { view: TaskView }) {
  const { t } = useTranslation('tasks')
  const kept = view.keptWorktrees ?? []
  if (kept.length === 0) return null
  return (
    <div className="shrink-0 border-b border-(--border-subtle) px-5 py-2.5">
      <div
        data-thread-column=""
        className="mx-auto flex w-full max-w-(--thread-column) flex-col gap-2 rounded-xl bg-(--thread-card) px-3.5 py-2.5 shadow-(--thread-card-shadow)"
      >
        <span className="inline-flex items-center gap-1.5 text-small font-semibold text-primary">
          <Glyph icon={Folder01Icon} size={14} />
          <span>{t('kept.title', { count: kept.length })}</span>
        </span>
        <ul className="flex max-h-48 min-w-0 flex-col gap-2 overflow-y-auto">
          {kept.map((entry) => (
            <KeptRow key={entry.lane} view={view} kept={entry} />
          ))}
        </ul>
      </div>
    </div>
  )
}
