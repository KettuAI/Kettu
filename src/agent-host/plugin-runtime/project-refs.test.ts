import { describe, expect, it, vi } from 'vitest'
import { buildPortableProjectIdentities, resolvePortableProjectKey } from '../portable-project-key'
import { PluginProjectRefs } from './project-refs'

function refs(repo: (folder: string) => Promise<string | null> = async () => null) {
  const projects = [
    { path: '/home/me/app', name: 'App' },
    { path: '/work/app', name: 'Work app' },
    { path: '/work/site', name: 'Site' },
  ]
  let now = 0
  const readRepoId = vi.fn(repo)
  const made = new PluginProjectRefs({
    projects: () => projects,
    find: (folder) => projects.find((project) => project.path === folder),
    scratch: (folder) => folder.startsWith('/scratch/'),
    platform: () => 'linux',
    now: () => now,
    readRepoId,
  })
  return { made, projects, readRepoId, wait: (ms: number) => (now += ms) }
}

describe('the project a plugin is told of', () => {
  it('has the key memory backends are given, a name, and never the path', async () => {
    const repo = async (folder: string) => (folder === '/work/app' ? 'github.com/me/app' : null)
    const { made, projects } = refs(repo)
    const known = await buildPortableProjectIdentities(projects, repo, 'linux')
    const given = await made.of([...projects.map((project) => project.path), null, '/scratch/1'])
    expect(given.slice(0, 3)).toEqual(
      known.map((item) => ({ projectKey: item.activeKey, projectName: item.project.name })),
    )
    // Two folders of one name are two projects.
    expect(new Set(given.slice(0, 3).map((item) => item.projectKey)).size).toBe(3)
    expect(given.slice(3)).toEqual(Array(2).fill({ projectKey: null, projectName: null }))
    expect(JSON.stringify(given)).not.toMatch(/\/home|\/work|scratch/)
  })

  it('names a folder that is no project any more by its last part alone', async () => {
    const { made } = refs()
    const gone = await made.one('/srv/private/old-one')
    expect(gone).toMatchObject({ projectName: 'old-one' })
    expect(gone.projectKey).toBeTruthy()
    expect(gone.projectKey).not.toContain('/srv')
    expect(['/home/me/app', '/srv/private/old-one'].map((at) => made.name(at))).toEqual([
      'App',
      'old-one',
    ])
  })

  it('reads each repository once however many folders are no project any more', async () => {
    const repo = async (folder: string) =>
      folder.includes('site') || folder === '/old/2/app' ? `github.com/me${folder}` : null
    const { made, projects, readRepoId } = refs(repo)
    const gone = ['/old/1/app', '/old/2/app', '/old/site', '/old/none', '/work/App']
    const given = [...(await made.of(gone)), ...(await made.of(gone))]
    expect(readRepoId).toHaveBeenCalledTimes(projects.length + gone.length)
    const alone = await Promise.all(
      gone.map((at) => {
        const target = { path: at, name: at.split('/').at(-1)! }
        return resolvePortableProjectKey(target, projects, repo, 'linux')
      }),
    )
    expect(given.map((item) => item.projectKey)).toEqual([...alone, ...alone])
  })

  it('reads the folders once, and again in the background once that is old', async () => {
    let hold = false
    const { made, projects, readRepoId, wait } = refs(() =>
      hold ? new Promise(() => {}) : Promise.resolve(null),
    )
    const first = await made.one('/work/site')
    await made.one('/home/me/app')
    expect(readRepoId).toHaveBeenCalledTimes(projects.length)
    // A drive that stopped answering keeps nobody waiting for a key known before.
    hold = true
    wait(61_000)
    expect(await made.one('/work/site')).toEqual(first)
    expect(readRepoId).toHaveBeenCalledTimes(2 * projects.length)
    hold = false
    projects[2] = { path: '/work/site', name: 'Renamed' }
    expect(await made.one('/work/site')).toMatchObject({ projectName: 'Renamed' })
  })
})
