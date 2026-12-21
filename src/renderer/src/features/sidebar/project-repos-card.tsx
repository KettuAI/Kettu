import { useMemo } from 'react'
import { Copy01Icon, Layers01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { projectPrimaryHostPath } from '@shared/project-menu'
import { openProjectRepoInGitPane } from '@renderer/features/git/pane/open-pane'
import { RepoRow } from '@renderer/features/git/pane/repo-row'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { copyWithToast } from '@renderer/lib/clipboard'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { cn } from '@renderer/lib/utils'
import { useGitStore } from '@renderer/stores/git'
import {
  compactDisplayPath,
  isProjectRepository,
  mergeRepositoryItems,
  selectHoverCardRepositories,
  statusChangedCount,
  summarizeProjectRepositories,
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
 * Compact multi-repository summary displayed in the sidebar project row end slot:
 * always visible for projects with 2+ repositories and fades out on hover for row tools.
 */
export function ProjectRepoSummaryBadge({ project }: { project: Project }) {
  const { t } = useTranslation('sidebar')
  const summaries = useGitStore((s) => s.repositories[project.path])
  // Read live status counts only for this project's known repository roots.
  const repoRoots = useMemo(
    () => (project.repositories ?? []).filter((r) => r.git && !r.missing).map((r) => r.path),
    [project.repositories],
  )
  const liveSignature = useGitStore((s) =>
    repoRoots
      .map((root) => (s.status[root]?.repo ? statusChangedCount(s.status[root]) : -1))
      .join(','),
  )

  const { repoCount, totalChanges } = useMemo(() => {
    const liveCounts = liveSignature ? liveSignature.split(',').map(Number) : []
    const summaryByRoot = new Map((summaries ?? []).map((item) => [item.root, item]))
    let changes = 0
    for (let i = 0; i < repoRoots.length; i++) {
      const root = repoRoots[i]!
      const live = liveCounts[i]
      if (live !== undefined && live >= 0) changes += live
      else changes += summaryByRoot.get(root)?.changed ?? 0
    }
    return { repoCount: repoRoots.length, totalChanges: changes }
  }, [repoRoots, summaries, liveSignature])

  if (repoCount <= 1) return null

  const label =
    totalChanges > 0
      ? t('project.repos.summaryAriaWithChanges', { repos: repoCount, changes: totalChanges })
      : t('project.repos.summaryAria', { count: repoCount })

  return (
    <span
      data-project-repo-summary=""
      aria-label={label}
      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1 py-0.5 text-hint font-medium text-(--faint) tabular"
    >
      <Glyph icon={Layers01Icon} size={12} className="shrink-0" />
      <span>{repoCount}</span>
      {totalChanges > 0 && (
        <>
          <span aria-hidden className="opacity-55">
            ·
          </span>
          <span className="inline-flex items-center gap-0.75">
            <i aria-hidden className="inline-block size-1.25 rounded-full bg-limit-warn" />
            <span>{totalChanges}</span>
          </span>
        </>
      )}
    </span>
  )
}

/**
 * Sidebar HoverCard content for multi-repository projects: lists repositories grouped by
 * "In this project" and "Added folders", prioritizing dirty/ahead/behind repositories when more
 * than 8 exist. Clicking any repository opens the Git pane directly on that repository.
 */
export function ProjectReposCard({
  project,
  open,
  folderLabel,
  bare = false,
  onClose,
}: {
  project: Project
  open: boolean
  folderLabel?: string
  /** Only the repositories, for a card that already names the project above them. */
  bare?: boolean
  onClose: () => void
}) {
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
  const summary = useMemo(() => summarizeProjectRepositories(items), [items])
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

  const rawProjectPath = projectPrimaryHostPath(project)

  return (
    <div data-project-repos-card={project.path} className="flex flex-col">
      {!bare && (
        <div className="mb-1 border-b border-subtle px-2 pt-1.5 pb-2">
          <div className="flex items-center gap-1.75 text-row font-semibold text-primary">
            <ProjectMark
              icon={project.icon}
              open={open}
              repo={isProjectRepository(project)}
              folderSize={18}
            />
            <span className="min-w-0 truncate">{project.name}</span>
          </div>
          <button
            type="button"
            data-project-repos-copy-path=""
            title={rawProjectPath}
            aria-label={`${t('sidebar:project.menu.copyPath')}: ${rawProjectPath}`}
            onClick={() => copyWithToast(rawProjectPath, t('sidebar:project.copiedPath'))}
            className="group/path -mx-1 mt-0.5 flex w-[calc(100%+0.5rem)] cursor-pointer items-center justify-between gap-1.5 rounded-lg px-1 py-0.75 text-left font-mono text-hint text-tertiary transition-colors duration-(--duration-fast) outline-none hover:bg-hover focus-visible:bg-hover"
          >
            <span className="min-w-0 flex-1 truncate">{compactDisplayPath(project.path)}</span>
            <Glyph
              icon={Copy01Icon}
              size={13}
              className="shrink-0 opacity-0 transition-opacity duration-(--duration-fast) group-hover/path:opacity-100 group-focus-visible/path:opacity-100 no-hover:opacity-100"
            />
          </button>
          <div className="mt-1.25 flex items-center gap-1.5 text-small text-secondary tabular">
            <Glyph icon={Layers01Icon} size={12} className="shrink-0 text-tertiary" />
            <span>
              {summary.totalChanges > 0
                ? t('sidebar:project.repos.headerWithChanges', {
                    repos: summary.repoCount,
                    changes: summary.totalChanges,
                  })
                : t('sidebar:project.repos.headerCount', { count: summary.repoCount })}
            </span>
          </div>
        </div>
      )}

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

      {!bare && (
        <div className="mx-1 mt-1 flex items-center justify-between gap-2 border-t border-subtle px-1 pt-1.5 pb-0.5 text-hint text-tertiary">
          <span className="min-w-0 truncate">{folderLabel ?? ''}</span>
          <span className="shrink-0">{t('sidebar:project.repos.clickToOpenGit')}</span>
        </div>
      )}
    </div>
  )
}
