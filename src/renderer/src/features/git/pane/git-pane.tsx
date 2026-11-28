import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert02Icon, GitCompareIcon, Layers01Icon, RefreshIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { useSessionView } from '@renderer/features/session/use-thread'
import { Glyph } from '@renderer/features/shell/glyph'
import { PaneBody, PaneContext, PaneEmpty, PaneIcon } from '@renderer/features/shell/panel-button'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import {
  ghStateOf,
  loadProjectRepositories,
  refreshGitProject,
  rescanProjectRepositories,
  setGitPaneTab,
  useGitStore,
  type GitPaneTab,
} from '@renderer/stores/git'
import {
  findProjectForRepoPath,
  isSingleRootRepoProject,
  mergeRepositoryItems,
  needsRepositorySummaries,
  repoPathBasename,
  resolveActiveRepository,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { panelSession } from '@renderer/stores/view'
import { PILL } from '../pr-part'
import { BADGE } from '../pr-text'
import { useChanges } from '../use-git-data'
import { ChangesPage } from './changes-page'
import { CommitBox } from './commit-box'
import { committable } from './commit-selection'
import { CommitsPage } from './commits-page'
import { Note } from './pane-ui'
import { PaneTools, PaneTop, SyncStrip, type PaneTopRepoContext } from './pane-top'
import { PullRequestPage } from './pr-page'

/**
 * The side panel's Git pane: the repository & branch switcher, where the branch stands against its
 * remote, and three pages: working tree changes with commit box, commits and pull request.
 */
export default function GitPane({ panel, projectPath }: { panel: string; projectPath: string }) {
  const { t } = useTranslation('git')
  const projects = useProjectsStore((s) => s.projects)
  const ownerProject = useMemo(
    () => findProjectForRepoPath(projects, projectPath),
    [projects, projectPath],
  )
  const ownerPath = ownerProject?.path ?? null
  const summaries = useGitStore((s) => (ownerPath ? s.repositories[ownerPath] : undefined))
  const reposLoading = useGitStore((s) => (ownerPath ? !!s.repositoriesLoading[ownerPath] : false))
  const selectedRepo = useGitStore((s) => (ownerPath ? s.selectedRepo[ownerPath] : undefined))
  const statusMap = useGitStore((s) => s.status)

  const multiOrNonRoot = !!ownerProject && !isSingleRootRepoProject(ownerProject)
  const activeRepoRoot = useMemo(() => {
    if (!multiOrNonRoot || !ownerProject) return projectPath
    return resolveActiveRepository({
      project: ownerProject,
      summaries,
      sessionFolder: projectPath,
      selectedRepo,
    })
  }, [multiOrNonRoot, ownerProject, projectPath, summaries, selectedRepo])

  const repoItems = useMemo(() => {
    if (!multiOrNonRoot || !ownerProject) return []
    return mergeRepositoryItems(ownerProject, summaries, statusMap, projectPath)
  }, [multiOrNonRoot, ownerProject, summaries, statusMap, projectPath])

  const isWorktreeSession =
    multiOrNonRoot &&
    activeRepoRoot !== null &&
    !repoItems.some((item) => sameRepoPath(item.root, activeRepoRoot))

  const repoContext = useMemo<PaneTopRepoContext | null>(() => {
    if (!multiOrNonRoot || !ownerProject || !activeRepoRoot || isWorktreeSession) return null
    if (repoItems.length === 0) return null
    return {
      projectPath: ownerProject.path,
      activeRepoRoot,
      items: repoItems,
      interactive: repoItems.length > 1,
    }
  }, [multiOrNonRoot, ownerProject, activeRepoRoot, isWorktreeSession, repoItems])

  const status = activeRepoRoot ? statusMap[activeRepoRoot] : undefined
  const pr = useGitStore((s) => (activeRepoRoot ? (s.currentPr[activeRepoRoot] ?? null) : null))
  const gh = useGitStore((s) => ghStateOf(s, hostOfPath(activeRepoRoot ?? projectPath)))
  const tab = useGitStore((s) => s.paneTab[panel] ?? 'changes')
  const sessionId = panelSession(panel)
  const running = useSessionView(sessionId ?? '')?.status === 'running'
  const textarea = useRef<HTMLTextAreaElement>(null)
  const [rescanning, setRescanning] = useState(false)
  const repo = !!status?.repo
  const changes = useChanges(activeRepoRoot ?? projectPath, repo)

  // Load multi-repo summaries on demand when opening a multi-repo or non-repo-root project.
  const shouldLoadSummaries = !!ownerProject && needsRepositorySummaries(ownerProject)
  useEffect(() => {
    if (ownerPath && shouldLoadSummaries) {
      void loadProjectRepositories(ownerPath).catch(() => {})
    }
  }, [ownerPath, shouldLoadSummaries])

  // Opening the pane shows the active repository as it is now, not as the last watch event left it.
  useEffect(() => {
    if (activeRepoRoot) refreshGitProject(activeRepoRoot)
  }, [activeRepoRoot])

  const handOff = (text: string): void => {
    emitAppEvent({ kind: 'insert-into-composer', sessionId, text })
  }
  const files = changes.data
  const tickable = files ? committable(files).length : 0

  const handleEmptyRescan = async (): Promise<void> => {
    if (!ownerPath || rescanning) return
    setRescanning(true)
    try {
      await rescanProjectRepositories(ownerPath)
    } catch {
      // Failure is recorded in the store.
    } finally {
      setRescanning(false)
    }
  }

  const activeRepoName =
    repoContext && activeRepoRoot
      ? (repoItems.find((item) => sameRepoPath(item.root, activeRepoRoot))?.name ??
        repoPathBasename(activeRepoRoot))
      : null

  const body =
    activeRepoRoot === null ? (
      reposLoading ? (
        <Loading />
      ) : (
        <PaneEmpty
          icon={<PaneIcon icon={Layers01Icon} size={20} />}
          title={t('repos.emptyTitle')}
          text={t('repos.emptyText', {
            name: ownerProject?.name ?? repoPathBasename(projectPath),
          })}
        >
          {ownerPath && (
            <Button
              variant="outline"
              size="sm"
              disabled={rescanning}
              onClick={() => void handleEmptyRescan()}
              className="mt-3 gap-1.5"
            >
              {rescanning ? (
                <Spinner className="size-3.5" />
              ) : (
                <Glyph icon={RefreshIcon} size={13} />
              )}
              {t('repos.rescan')}
            </Button>
          )}
        </PaneEmpty>
      )
    ) : !status ? (
      <Loading />
    ) : !status.repo ? (
      <PaneEmpty
        icon={<PaneIcon icon={GitCompareIcon} size={20} />}
        title={t('pane.notRepoTitle')}
        text={t('pane.notRepoText')}
      />
    ) : null

  return (
    <LinkSessionContext value={sessionId}>
      <PaneBody data-git-pane={activeRepoRoot ?? projectPath}>
        {body || !status ? (
          <div className="kp-body">{body}</div>
        ) : (
          <Tabs
            value={tab}
            onValueChange={(next) => setGitPaneTab(panel, next as GitPaneTab)}
            className="min-h-0 flex-1 gap-0"
          >
            <PaneContext tools={<PaneTools status={status} />}>
              <TabsList variant="line" className="h-full justify-start px-0 pt-0 pb-1.25">
                <TabsTrigger value="changes" className="flex-none">
                  {t('pane.tab.changes')}
                  {tickable > 0 && <span className="text-tertiary tabular">{tickable}</span>}
                </TabsTrigger>
                <TabsTrigger value="commits" className="flex-none">
                  {t('pane.tab.commits')}
                </TabsTrigger>
                <TabsTrigger value="pr" className="flex-none">
                  {t('pane.tab.pr')}
                  {pr && (
                    <span className={cn(PILL, 'h-4 px-1.25 tabular', BADGE[pr.state])}>
                      #{pr.number}
                    </span>
                  )}
                </TabsTrigger>
              </TabsList>
            </PaneContext>
            <div className="flex min-h-0 flex-1 flex-col px-2.5 pt-2 pb-2.5">
              <PaneTop status={status} panel={panel} repo={repoContext} />
              {status.stale && (
                <div className="pb-2">
                  <Note icon={Alert02Icon} tone="warn">
                    {t('pane.stale')}
                  </Note>
                </div>
              )}
              <SyncStrip status={status} pr={pr} gh={gh} files={files} onHandOff={handOff} />
              <TabsContent value="changes" className={PAGE}>
                <ChangesPage
                  panel={panel}
                  panelProjectPath={projectPath}
                  status={status}
                  changes={changes}
                  textarea={textarea}
                />
              </TabsContent>
              <TabsContent value="commits" className={PAGE}>
                <CommitsPage status={status} panelProjectPath={projectPath} />
              </TabsContent>
              <TabsContent value="pr" className={PAGE}>
                <PullRequestPage
                  status={status}
                  pr={pr}
                  gh={gh}
                  panel={panel}
                  onHandOff={handOff}
                />
              </TabsContent>
              {tab === 'changes' && tickable > 0 && (
                <CommitBox
                  status={status}
                  files={files}
                  panel={panel}
                  textarea={textarea}
                  agentRunning={running}
                  repoName={activeRepoName}
                />
              )}
            </div>
          </Tabs>
        )}
      </PaneBody>
    </LinkSessionContext>
  )
}

const PAGE = 'flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain pt-1'

function Loading() {
  return (
    <div className="flex flex-col gap-2.5 px-3.5" aria-busy="true">
      <Skeleton className="h-7 w-44" />
      <Skeleton className="h-9 w-full" />
      <Skeleton className="h-6 w-56" />
      <Skeleton className="h-32 w-full" />
    </div>
  )
}
