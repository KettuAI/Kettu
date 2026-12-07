import { describe, expect, it } from 'vitest'
import { isProjectRepository } from './project-repos'

describe('isProjectRepository', () => {
  it('在缺少 repositories 或全部为非 Git 目录时返回 false', () => {
    expect(isProjectRepository(null)).toBe(false)
    expect(isProjectRepository(undefined)).toBe(false)
    expect(isProjectRepository({})).toBe(false)
    expect(isProjectRepository({ repositories: [] })).toBe(false)
    expect(
      isProjectRepository({
        repositories: [{ path: '/tmp/empty', name: 'empty', source: 'root', git: false }],
      }),
    ).toBe(false)
  })

  it('在根目录、发现子仓库或关联目录任一为 Git 仓库时返回 true', () => {
    expect(
      isProjectRepository({
        repositories: [{ path: '/dev/app', name: 'app', source: 'root', git: true }],
      }),
    ).toBe(true)
    expect(
      isProjectRepository({
        repositories: [
          { path: '/dev/workspace', name: 'workspace', source: 'root', git: false },
          { path: '/dev/workspace/kettu', name: 'kettu', source: 'discovered', git: true },
        ],
      }),
    ).toBe(true)
    expect(
      isProjectRepository({
        repositories: [
          { path: '/dev/workspace', name: 'workspace', source: 'root', git: false },
          { path: '/dev/shared-lib', name: 'shared-lib', source: 'added', git: true },
        ],
      }),
    ).toBe(true)
  })
})
