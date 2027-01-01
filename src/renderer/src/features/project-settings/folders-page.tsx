import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Cancel01Icon,
  Folder01Icon,
  GitBranchIcon,
  PlusSignIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { Button } from '@renderer/components/ui/button'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { loadProjectRepositories, useGitStore } from '@renderer/stores/git'
import {
  isProjectRepository,
  needsRepositorySummaries,
  normalizeRepoPathKey,
} from '@renderer/stores/project-repos'
import { isFolderMissing, projectFolders, useProjectsStore } from '@renderer/stores/projects'
import { showRepositories } from '@renderer/stores/turn-repositories'
import { AddFolderMenu } from './add-folder-menu'
import {
  ignoreRepositoryPath,
  projectsSharing,
  removeSecondaryFolder,
  restoreRepositoryPath,
  visibleDiscoveredRepositories,
} from './folders-model'
import { ErrorLine, Folded, Group, Lead, ListCard, Page, Row, TextButton } from './parts'
import { changeIgnoredRepositories, changeProjectFolders } from './project-changes'

type Edit = (list: readonly string[]) => string[]

/** A list shown as changed at once, and as the project has it again when the change fails. */
function useListChange(
  saved: readonly string[],
  send: (edit: Edit) => Promise<void>,
): { list: readonly string[]; change: (edit: Edit) => Promise<string | null> } {
  const [shown, setShown] = useState<readonly string[] | null>(null)
  const turn = useRef(0)
  const list = shown ?? saved
  return {
    list,
    change: async (edit) => {
      const own = ++turn.current
      setShown(edit(list))
      try {
        await send(edit)
        return null
      } catch (error) {
        return errorMessage(error)
      } finally {
        if (turn.current === own) setShown(null)
      }
    },
  }
}

/** The branch checked out in each folder, by its key. */
function useBranches(project: Project): Map<string, string> {
  const summaries = useGitStore((s) => s.repositories[project.path])
  const status = useGitStore((s) => s.status)
  return useMemo(() => {
    const branches = new Map<string, string>()
    for (const [path, { repo, head }] of Object.entries(status)) {
      if (!repo) continue
      const branch = head.branch ?? (head.detached ? head.oid?.slice(0, 7) : null)
      if (branch) branches.set(normalizeRepoPathKey(path), branch)
    }
    for (const { root, branch } of summaries ?? []) {
      const key = normalizeRepoPathKey(root)
      if (branch && !branches.has(key)) branches.set(key, branch)
    }
    return branches
  }, [status, summaries])
}

export function FoldersPage({ project }: { project: Project }) {
  const { t } = useTranslation('sidebar')
  const projects = useProjectsStore((s) => s.projects)
  const branches = useBranches(project)
  useEffect(() => showRepositories(project.path), [project.path])
  const saved = useMemo(() => projectFolders(project), [project])
  const folders = useListChange(saved, (edit) => changeProjectFolders(project.path, edit))
  const ignored = useListChange(project.ignoreRepositories ?? [], (edit) =>
    changeIgnoredRepositories(project.path, edit),
  )
  const [folderError, setFolderError] = useState<string | null>(null)
  const [foundError, setFoundError] = useState<string | null>(null)
  const [fresh, setFresh] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const found = useMemo(
    () => visibleDiscoveredRepositories(project, ignored.list),
    [project, ignored.list],
  )
  const added = folders.list.filter((folder) => folder !== project.path)
  const mainName = basename(hostPath(project.path))

  const branchOf = (path: string) => {
    const branch = branches.get(normalizeRepoPathKey(path))
    return branch && <span className="kettu-ps__branch">{branch}</span>
  }
  const isRepository = (path: string) =>
    (project.repositories ?? []).some(
      (repo) => repo.git && normalizeRepoPathKey(repo.path) === normalizeRepoPathKey(path),
    )

  const changeFolders = async (edit: Edit) => {
    setFolderError(null)
    const error = await folders.change(edit)
    if (error) setFolderError(t('projectSettings.failed', { error }))
  }
  const changeIgnored = async (edit: Edit) => {
    setFoundError(null)
    const error = await ignored.change(edit)
    if (error) setFoundError(t('projectSettings.failed', { error }))
  }
  const rescan = async () => {
    if (scanning) return
    setScanning(true)
    setFoundError(null)
    try {
      const scanned = await useProjectsStore.getState().rescan(project.path)
      if (needsRepositorySummaries(scanned)) {
        await loadProjectRepositories(project.path, { force: true }).catch(() => {})
      }
    } catch (error) {
      setFoundError(errorMessage(error))
    } finally {
      setScanning(false)
    }
  }

  return (
    <Page
      title={t('projectSettings.pages.folders')}
      action={
        <AddFolderMenu
          project={project}
          folders={folders.list}
          onAdd={(path) => {
            setFresh(path)
            void changeFolders((list) => (list.includes(path) ? [...list] : [...list, path]))
          }}
          trigger={
            <Button type="button" variant="outline" size="md" className="mr-1 pl-2.25">
              <Glyph icon={PlusSignIcon} size={14} />
              {t('projectSettings.folders.add')}
            </Button>
          }
        />
      }
    >
      <Lead>{t('projectSettings.folders.lead')}</Lead>
      <ListCard>
        <Row
          data-source-folder={project.path}
          title={hostPath(project.path)}
          icon={<ProjectMark icon={project.icon} repo={isProjectRepository(project)} size={18} />}
          name={mainName}
          tone={project.missing ? 'danger' : undefined}
          note={t(project.missing ? 'projectSettings.missing' : 'projectSettings.folders.main')}
          end={branchOf(project.path)}
        />
        {added.map((folder) => {
          const name = basename(hostPath(folder))
          const missing = isFolderMissing(project, folder)
          const [shared] = projectsSharing(folder, project, projects)
          return (
            <Row
              key={folder}
              data-source-folder={folder}
              data-fresh={folder === fresh ? '' : undefined}
              title={hostPath(folder)}
              icon={
                shared?.own ? (
                  <ProjectMark
                    icon={shared.project.icon}
                    repo={isProjectRepository(shared.project)}
                    size={18}
                  />
                ) : (
                  <Glyph icon={isRepository(folder) ? GitBranchIcon : Folder01Icon} size={16} />
                )
              }
              name={name}
              tone={missing ? 'danger' : undefined}
              note={
                missing
                  ? t('projectSettings.missing')
                  : shared?.own
                    ? t('projectSettings.folders.isProject')
                    : shared && t('projectSettings.folders.alsoIn', { name: shared.project.name })
              }
              action={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="text-tertiary hover:text-primary"
                  aria-label={t('projectSettings.folders.drop', { name })}
                  title={t('projectSettings.folders.drop', { name })}
                  onClick={() =>
                    void changeFolders((list) => removeSecondaryFolder(list, project.path, folder))
                  }
                >
                  <Glyph icon={Cancel01Icon} size={14} />
                </Button>
              }
              end={branchOf(folder)}
            />
          )
        })}
      </ListCard>
      {folderError && <ErrorLine>{folderError}</ErrorLine>}

      <Group
        title={t(
          found.length > 0 ? 'projectSettings.folders.found' : 'projectSettings.folders.foundNone',
          {
            name: mainName,
          },
        )}
        count={found.length > 0 ? found.length : undefined}
        actions={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="text-tertiary hover:text-primary"
            disabled={scanning}
            aria-label={t('projectSettings.folders.rescan')}
            title={t('projectSettings.folders.rescan')}
            onClick={() => void rescan()}
          >
            <Glyph icon={RefreshIcon} size={14} className={cn(scanning && 'animate-spin')} />
          </Button>
        }
      >
        {found.length > 0 && (
          <ListCard>
            {found.map(({ repo, relativePath }) => (
              <Row
                key={repo.path}
                data-discovered-repo={relativePath}
                title={hostPath(repo.path)}
                icon={<Glyph icon={GitBranchIcon} size={16} />}
                name={repo.name}
                note={relativePath === repo.name ? undefined : relativePath}
                action={
                  <TextButton
                    aria-label={t('projectSettings.folders.ignoreNamed', { name: repo.name })}
                    onClick={() =>
                      void changeIgnored((list) =>
                        ignoreRepositoryPath(list, relativePath, project.path),
                      )
                    }
                  >
                    {t('projectSettings.folders.ignore')}
                  </TextButton>
                }
                end={branchOf(repo.path)}
              />
            ))}
          </ListCard>
        )}
      </Group>
      {foundError && <ErrorLine>{foundError}</ErrorLine>}
      {ignored.list.length > 0 && (
        <Folded label={t('projectSettings.folders.ignored')} count={ignored.list.length}>
          {ignored.list.map((relativePath) => {
            const name = basename(relativePath)
            return (
              <Row
                key={relativePath}
                off
                data-ignored-repo={relativePath}
                title={relativePath}
                icon={<Glyph icon={GitBranchIcon} size={16} />}
                name={name}
                note={relativePath === name ? undefined : relativePath}
                end={
                  <TextButton
                    aria-label={t('projectSettings.folders.restoreNamed', { name })}
                    onClick={() =>
                      void changeIgnored((list) =>
                        restoreRepositoryPath(list, relativePath, project.path),
                      )
                    }
                  >
                    {t('projectSettings.folders.restore')}
                  </TextButton>
                }
              />
            )
          })}
        </Folded>
      )}
    </Page>
  )
}
