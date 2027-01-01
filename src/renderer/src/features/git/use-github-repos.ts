import { useMemo } from 'react'
import type { GitHubRepository } from '@shared/git'
import type { Project } from '@shared/agent-host'
import { useGitStore } from '@renderer/stores/git'
import { collectProjectGitHubRepos, resolveActiveRepository } from '@renderer/stores/project-repos'

export interface FolderGitHubRepos {
  /** The GitHub repositories of the folder's project, the folder's own among them. */
  repos: GitHubRepository[]
  /** The GitHub repository the folder itself is in, or null outside one. */
  currentRepo: GitHubRepository | null
}

const NONE: FolderGitHubRepos = { repos: [], currentRepo: null }

function parse(raw: string): GitHubRepository | null {
  const slash = raw.indexOf('/')
  return slash > 0 ? { owner: raw.slice(0, slash), repo: raw.slice(slash + 1) } : null
}

/**
 * The GitHub repositories a session working in `folder` can name issues and pull requests of, as
 * the Git store knows them; none for a session without a project.
 */
export function useGitHubReposOf(
  project: Project | undefined,
  folder: string | null,
): FolderGitHubRepos {
  const ownerPath = project?.path ?? null
  // A string, so the selector's answer only changes when the repositories do.
  const key = useGitStore((s) => {
    if (!folder) return ''
    const summaries = ownerPath ? s.repositories[ownerPath] : undefined
    const selectedRepo = ownerPath ? s.selectedRepo[ownerPath] : undefined
    const activeRepoRoot = resolveActiveRepository({
      project,
      summaries,
      sessionFolder: folder,
      selectedRepo,
    })
    const { repos, currentRepo } = collectProjectGitHubRepos({
      project,
      sessionFolder: folder,
      activeRepoRoot,
      statusMap: s.status,
      summaries,
    })
    const cur = currentRepo ? `${currentRepo.owner}/${currentRepo.repo}` : ''
    return `${cur}\0${repos.map((r) => `${r.owner}/${r.repo}`).join(',')}`
  })
  return useMemo(() => {
    if (!key) return NONE
    const sep = key.indexOf('\0')
    const cur = key.slice(0, sep)
    const list = key.slice(sep + 1)
    return {
      currentRepo: cur ? parse(cur) : null,
      repos: list
        ? list
            .split(',')
            .map(parse)
            .filter((item): item is GitHubRepository => item !== null)
        : [],
    }
  }, [key])
}
