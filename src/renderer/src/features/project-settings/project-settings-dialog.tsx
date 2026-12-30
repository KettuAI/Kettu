import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Folder01Icon,
  GitBranchIcon,
  PlugSocketIcon,
  Settings02Icon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { Dialog, DialogContent, DialogTitle } from '@renderer/components/ui/dialog'
import { useProjectWorktreeSettings } from '@renderer/features/sidebar/project-menu-model'
import { RemoveProjectDialog } from '@renderer/features/sidebar/remove-project'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { attachGlideFill, supportsFineHover } from '@renderer/lib/glide-fill'
import { hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { hostScope, HostScopeContext, LOCAL_SCOPE, useHostScope } from '@renderer/stores/host-scope'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { compactDisplayPath, isProjectRepository } from '@renderer/stores/project-repos'
import { projectFolders, useProjectsStore } from '@renderer/stores/projects'
import { FoldersPage } from './folders-page'
import { visibleDiscoveredRepositories } from './folders-model'
import { GeneralPage } from './general-page'
import { McpPage } from './mcp-page'
import { CloseContext } from './leave'
import { useProjectMcp, useProjectSkills } from './project-library'
import {
  closeProjectSettings,
  showProjectSettingsPage,
  useProjectSettings,
  type ProjectSettingsPage,
} from './project-settings-model'
import { SkillsPage } from './skills-page'
import { useWorktreeSettings } from './use-worktree-settings'
import { WorktreesPage } from './worktrees-page'
import './project-settings.css'

/**
 * Project settings: its name and folder, its linked folders, the skills and MCP servers its
 * sessions get, and its worktrees, a page each. Every change applies at once. Mounted once for the
 * window.
 */
export function ProjectSettingsDialog() {
  const shown = useProjectSettings((s) => s.shown)
  const project = useProjectsStore((s) =>
    shown ? (s.projects.find((item) => item.path === shown.path) ?? null) : null,
  )
  // What it last showed stays drawn while it closes.
  const [drawn, setDrawn] = useState<{ project: Project; page: ProjectSettingsPage } | null>(null)
  if (shown && project && (drawn?.project !== project || drawn.page !== shown.page)) {
    setDrawn({ project, page: shown.page })
  }
  const [removing, setRemoving] = useState<{ project: Project; open: boolean } | null>(null)
  // Removed, or moved to another folder, it is no longer the project this was opened for.
  const gone = shown !== null && project === null
  useEffect(() => {
    if (gone) closeProjectSettings()
  }, [gone])

  return (
    <>
      <Dialog
        open={shown !== null && project !== null}
        onOpenChange={(open) => {
          if (!open) closeProjectSettings()
        }}
      >
        <DialogContent
          size="wide"
          showCloseButton={false}
          scope="ui-as kettu-sd"
          className="kettu-ps"
          // The page's own row takes the focus, so the arrow keys and Tab start from it.
          initialFocus={() =>
            document.querySelector<HTMLElement>('.kettu-ps__nav [aria-current="page"]') ?? true
          }
        >
          {drawn && (
            <ProjectSettings
              key={drawn.project.path}
              project={drawn.project}
              page={drawn.page}
              onRemove={() => setRemoving({ project: drawn.project, open: true })}
            />
          )}
        </DialogContent>
      </Dialog>
      {removing && (
        <RemoveProjectDialog
          project={removing.project}
          open={removing.open}
          onOpenChange={(open) => setRemoving({ ...removing, open })}
        />
      )}
    </>
  )
}

function ProjectSettings(props: {
  project: Project
  page: ProjectSettingsPage
  onRemove: () => void
}) {
  const hostId = hostOfPath(props.project.path)
  return (
    <HostScopeContext value={hostId === null ? LOCAL_SCOPE : hostScope(hostId)}>
      <CloseContext value={closeProjectSettings}>
        <Pages {...props} />
      </CloseContext>
    </HostScopeContext>
  )
}

function Pages({
  project,
  page,
  onRemove,
}: {
  project: Project
  page: ProjectSettingsPage
  onRemove: () => void
}) {
  const { t } = useTranslation('sidebar')
  const hostId = hostOfPath(project.path)
  const [home, setHome] = useState<string>()
  useEffect(() => {
    let live = true
    void hostAt(hostId, 'fs.roots', undefined)
      .then(({ home }) => {
        if (live && home) setHome(onHost(hostId, home))
      })
      .catch(() => {}) // Keep the absolute path when the host is unavailable.
    return () => {
      live = false
    }
  }, [hostId])
  const displayPath = compactDisplayPath(project.path, home)
  const hasWorktrees = useProjectWorktreeSettings(project) && !project.missing
  // A paired device changes these only while the host lets it use the terminal.
  const worktreesAllowed = useTerminalAllowed(project.path) || hostId === null
  // The catalog has the marks of the servers, and what is known of the skills.
  const { useMarketplaceStore } = useHostScope()
  useEffect(() => useMarketplaceStore.getState().visit(), [useMarketplaceStore])
  const mcp = useProjectMcp(project)
  const skills = useProjectSkills(project)
  const worktrees = useWorktreeSettings(project.path, hasWorktrees)
  const folders =
    projectFolders(project).length +
    visibleDiscoveredRepositories(project, project.ignoreRepositories ?? []).length

  const pages: { id: ProjectSettingsPage; icon: IconSvgElement; count?: number }[] = [
    { id: 'general', icon: Settings02Icon },
    { id: 'folders', icon: Folder01Icon, count: folders },
    { id: 'skills', icon: SparklesIcon, count: skills.count },
    { id: 'mcp', icon: PlugSocketIcon, count: mcp.count },
    ...(hasWorktrees ? [{ id: 'worktrees' as const, icon: GitBranchIcon }] : []),
  ]
  const current = pages.some((item) => item.id === page) ? page : 'general'

  const nav = useRef<HTMLElement>(null)
  const glide = useCallback((list: HTMLDivElement | null) => {
    if (!list || !supportsFineHover()) return
    return attachGlideFill(list, {
      resolve: (target) => target.closest('button'),
      ownsFill: (item) => item.hasAttribute('aria-current'),
    })
  }, [])

  return (
    <>
      <DialogTitle className="sr-only">
        {t('projectSettings.title', { name: project.name })}
      </DialogTitle>
      <nav ref={nav} className="kettu-ps__nav" aria-label={t('projectSettings.pagesLabel')}>
        <div className="kettu-ps__who">
          <ProjectMark icon={project.icon} repo={isProjectRepository(project)} size={26} />
          <div>
            <b title={project.name}>{project.name}</b>
            <span title={hostPath(project.path)}>{displayPath}</span>
          </div>
        </div>
        <div
          ref={glide}
          className="kettu-ps__pages"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            event.preventDefault()
            const at = pages.findIndex((item) => item.id === current)
            const step = event.key === 'ArrowDown' ? 1 : -1
            const next = pages[(at + step + pages.length) % pages.length]!
            showProjectSettingsPage(next.id)
            nav.current?.querySelector<HTMLElement>(`[data-page="${next.id}"]`)?.focus()
          }}
        >
          {pages.map(({ id, icon, count }) => (
            <button
              key={id}
              type="button"
              data-page={id}
              aria-current={id === current ? 'page' : undefined}
              className="focus-ring"
              onClick={() => showProjectSettingsPage(id)}
            >
              <Glyph icon={icon} size={16} />
              <span>{t(`projectSettings.pages.${id}`)}</span>
              {count !== undefined && count > 0 && <i>{count}</i>}
            </button>
          ))}
        </div>
      </nav>
      {current === 'general' && (
        <GeneralPage
          displayPath={displayPath}
          project={project}
          worktrees={hasWorktrees ? worktrees : null}
          worktreesAllowed={worktreesAllowed}
          onRemove={onRemove}
        />
      )}
      {current === 'folders' && <FoldersPage project={project} />}
      {current === 'skills' && <SkillsPage project={project} skills={skills} />}
      {current === 'mcp' && <McpPage project={project} mcp={mcp} />}
      {current === 'worktrees' && <WorktreesPage state={worktrees} allowed={worktreesAllowed} />}
    </>
  )
}
