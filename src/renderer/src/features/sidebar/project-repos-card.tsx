import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { openProjectRepoInGitPane } from '@renderer/features/git/pane/open-pane'
import { RepoRow } from '@renderer/features/git/pane/repo-row'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { cn } from '@renderer/lib/utils'
import { useGitStore } from '@renderer/stores/git'
import {
  mergeRepositoryItems,
  selectHoverCardRepositories,
  type MergedRepositoryItem,
} from '@renderer/stores/project-repos'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { sessionFolder } from '@renderer/lib/session-folder'

const REPO_CARD_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest('[data-repo-row]')
    if (row) return row.matches('[aria-disabled="true"]') ? null : row
    return undefined
  },
  followFocus: true,
}

function attachRepoCardGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, REPO_CARD_GLIDE)
}

/**
 * The repositories in the hover card of a multi-repository project, grouped by
 * "In this project" and "Added folders", prioritizing dirty/ahead/behind repositories when more
 * than 8 exist. Clicking any repository opens the Git pane directly on that repository.
 */
export function ProjectReposCard({ project, onClose }: { project: Project; onClose: () => void }) {
  const { t } = useTranslation(['sidebar', 'git'])
  const summaries = useGitStore((s) => s.repositories[project.path])
  const statusMap = useGitStore((s) => s.status)
  const activeSessionId = useViewStore((s) => (s.main.kind === 'session' ? s.main.sessionId : null))
  const activeSessionFolder = useSessionsStore((s) => {
    const summary = activeSessionId ? s.byId[activeSessionId] : undefined
    return summary ? sessionFolder(summary) : null
  })

  const items = useMemo(
    () => mergeRepositoryItems(project, summaries, statusMap, activeSessionFolder),
    [project, summaries, statusMap, activeSessionFolder],
  )
  const { shown, hiddenCleanCount } = useMemo(() => selectHoverCardRepositories(items), [items])
  const hasAddedGroup = useMemo(() => shown.some((item) => item.source === 'added'), [shown])
  const inProject = useMemo(
    () => shown.filter((item) => item.source === 'root' || item.source === 'discovered'),
    [shown],
  )
  const added = useMemo(() => shown.filter((item) => item.source === 'added'), [shown])

  const handleSelect = (item: MergedRepositoryItem): void => {
    onClose()
    openProjectRepoInGitPane(project, item.root)
  }

  return (
    <div data-project-repos-card={project.path} className="flex flex-col">
      <div
        ref={attachRepoCardGlide}
        className="relative isolate max-h-74 overflow-x-hidden overflow-y-auto overscroll-contain [--glide-fill-bg:var(--bg-selected)]"
      >
        {hasAddedGroup ? (
          <>
            {inProject.length > 0 && (
              <>
                <div className="flex h-5.5 items-center px-2 text-caption font-semibold text-tertiary">
                  {t('git:repos.inThisProject')}
                </div>
                {inProject.map((item) => (
                  <RepoRow key={item.root} item={item} showCheck={false} onSelect={handleSelect} />
                ))}
              </>
            )}
            {added.length > 0 && (
              <>
                <div
                  className={cn(
                    'flex h-5.5 items-center px-2 text-caption font-semibold text-tertiary',
                    inProject.length > 0 && 'mx-1 mt-1 h-6.5 border-t border-subtle px-1 pt-1.5',
                  )}
                >
                  {t('git:repos.addedFolders')}
                </div>
                {added.map((item) => (
                  <RepoRow key={item.root} item={item} showCheck={false} onSelect={handleSelect} />
                ))}
              </>
            )}
          </>
        ) : (
          inProject.map((item) => (
            <RepoRow key={item.root} item={item} showCheck={false} onSelect={handleSelect} />
          ))
        )}
        {hiddenCleanCount > 0 && (
          <div className="px-2 py-1.25 text-hint text-tertiary">
            {t('sidebar:project.repos.moreClean', { count: hiddenCleanCount })}
          </div>
        )}
      </div>
    </div>
  )
}
