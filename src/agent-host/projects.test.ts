import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { Projects } from './projects'
import { parseProjectsFile, type JsonFile, type ProjectsFile } from './storage'
import { tempFolder } from './testing/temp'

const PLATFORM: Platform = process.platform === 'win32' ? 'win32' : 'darwin'

function memoryFile(initial: ProjectsFile = { version: 1, projects: [] }): {
  file: JsonFile<ProjectsFile>
  current(): ProjectsFile
} {
  let state = initial
  return {
    file: {
      load: async () => state,
      save: (next: ProjectsFile) => {
        state = next
      },
      flush: async () => {},
    } as unknown as JsonFile<ProjectsFile>,
    current: () => state,
  }
}

describe('Projects 项目级自定义脚本持久化 CRUD', () => {
  it('支持添加、编辑、重排、删除与清空多个项目脚本，并经 projects.json 序列化往返保持一致', async () => {
    const root = await tempFolder('kettu-projects-scripts-')
    const projectDir = path.join(root, 'demo-app')
    await mkdir(projectDir, { recursive: true })

    const store = memoryFile()
    const projects = new Projects({ file: store.file, platform: PLATFORM })
    await projects.load()
    const added = await projects.add(projectDir)
    expect(added.scripts).toBeUndefined()

    // 1. 添加多个自定义脚本
    const created = await projects.update(projects.matchPrimary(added.path), {
      scripts: [
        { id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' },
        { id: 'test', name: 'Unit Tests', command: 'pnpm test', icon: 'test' },
      ],
    })
    expect(created.scripts).toEqual([
      { id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' },
      { id: 'test', name: 'Unit Tests', command: 'pnpm test', icon: 'test' },
    ])

    // 2. 编辑名称、命令与顺序
    const reordered = await projects.update(projects.matchPrimary(added.path), {
      scripts: [
        { id: 'test', name: 'Run Vitest', command: 'pnpm test:unit', icon: 'test' },
        { id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' },
      ],
    })
    expect(reordered.scripts).toEqual([
      { id: 'test', name: 'Run Vitest', command: 'pnpm test:unit', icon: 'test' },
      { id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' },
    ])

    // 3. 模拟进程重启：通过 parseProjectsFile 解析磁盘 JSON 后重新加载
    const parsedDisk = parseProjectsFile(
      JSON.parse(JSON.stringify(store.current())) as Record<string, unknown>,
    )
    expect(typeof parsedDisk).not.toBe('string')
    const restarted = new Projects({
      file: memoryFile(parsedDisk as ProjectsFile).file,
      platform: PLATFORM,
    })
    await restarted.load()
    expect(restarted.list()[0]?.scripts).toEqual([
      { id: 'test', name: 'Run Vitest', command: 'pnpm test:unit', icon: 'test' },
      { id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' },
    ])
    restarted.dispose()

    // 4. 删除部分脚本与清空全部脚本
    const afterDelete = await projects.update(projects.matchPrimary(added.path), {
      scripts: [{ id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' }],
    })
    expect(afterDelete.scripts).toEqual([
      { id: 'dev', name: 'Dev Server', command: 'pnpm dev', icon: 'rocket' },
    ])

    const cleared = await projects.update(projects.matchPrimary(added.path), { scripts: [] })
    expect(cleared.scripts).toBeUndefined()
    expect(store.current().projects[0]?.scripts).toBeUndefined()

    projects.dispose()
  })

  it('拒绝非法脚本更新并保持既有持久化脚本不被污染', async () => {
    const root = await tempFolder('kettu-projects-scripts-invalid-')
    const projectDir = path.join(root, 'safe-app')
    await mkdir(projectDir, { recursive: true })

    const store = memoryFile()
    const projects = new Projects({ file: store.file, platform: PLATFORM })
    await projects.load()
    const added = await projects.add(projectDir)

    await projects.update(projects.matchPrimary(added.path), {
      scripts: [{ id: 'lint', name: 'Lint', command: 'pnpm lint' }],
    })

    await expect(
      projects.update(projects.matchPrimary(added.path), {
        scripts: [{ id: 'evil', name: 'Bad', command: 'echo ok\x1b[31m' }],
      }),
    ).rejects.toThrow(/invalid/i)

    await expect(
      projects.update(projects.matchPrimary(added.path), {
        scripts: [
          { id: 'dup', name: 'A', command: 'pnpm a' },
          { id: 'dup', name: 'B', command: 'pnpm b' },
        ],
      }),
    ).rejects.toThrow(/duplicated/i)

    expect(projects.list()[0]?.scripts).toEqual([
      { id: 'lint', name: 'Lint', command: 'pnpm lint' },
    ])
    projects.dispose()
  })
})
