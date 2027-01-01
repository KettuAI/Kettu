import { describe, expect, it } from 'vitest'
import { gitHandlers, type GitHandlerDeps } from './handlers'
import type { RepositoryTarget } from './repositories'

describe('git.repositories', () => {
  it('reads only the repositories a request names, and never one the project does not have', async () => {
    const read: string[][] = []
    const git = {
      repositories: (targets: readonly RepositoryTarget[]) => {
        read.push(targets.map(({ root }) => root))
        return Promise.resolve([])
      },
    }
    const repositories = ['/p/api', '/p/web', '/added'].map((path) => ({
      path,
      name: path,
      source: 'discovered',
      git: true,
    }))
    const handlers = gitHandlers({
      platform: 'linux',
      env: { ready: () => Promise.resolve() },
      sessions: { worktreeByFolder: () => undefined },
      projects: { find: () => ({}), repositoriesOf: () => Promise.resolve(repositories) },
      gitProjectCall: (path: string, run: (g: typeof git, canonical: string) => unknown) =>
        run(git, path),
    } as unknown as GitHandlerDeps)
    const ask = (named?: string[]) =>
      handlers['git.repositories']({ projectPath: '/p', ...(named && { repositories: named }) }, {
        portId: 'port',
      } as Parameters<(typeof handlers)['git.repositories']>[1])

    await ask()
    await ask(['/added', '/p/web/', '/elsewhere'])
    expect(read).toEqual([
      ['/p/api', '/p/web', '/added'],
      ['/p/web', '/added'],
    ])
  })
})
