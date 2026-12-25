import { execFileSync } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseDiffFromFile } from '@pierre/diffs'
import { afterEach, describe, expect, it } from 'vitest'
import { extractDiffChangeRefs, type DiffChangeRef } from '@shared/diff-change'
import { isDirectRemoteMethod, isOtherHostMethod } from '@shared/host-sessions'
import { HOST_METHODS_OPEN } from '@shared/plugin-exposure'
import { forbiddenToDevices } from '@shared/remote/allow-list'
import { HostError } from '../errors'
import { encodeAs } from '../testing/encode'
import { createExec, type Exec } from './exec'
import { readFileDiff, sha256Hex } from './details'
import { createGitService } from './service'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()
}

interface RepoFixture {
  root: string
  repo: string
  exec: Exec
  cleanup(): Promise<void>
}

async function createRepoFixture(files: Record<string, string | Buffer>): Promise<RepoFixture> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-revert-change-')))
  const repo = path.join(root, 'repo')
  await mkdir(repo, { recursive: true })
  gitSync(repo, 'init', '-q', '-b', 'main')
  gitSync(repo, 'config', 'core.autocrlf', 'false')
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content)
  }
  gitSync(repo, 'add', '-A')
  gitSync(repo, 'commit', '-q', '-m', 'Initial commit')
  const runner = createExec(() => ENV)
  return {
    root,
    repo,
    exec: runner.exec,
    async cleanup() {
      await runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

async function changesOf(
  exec: Exec,
  repo: string,
  relPath: string,
  oldPath: string | null = null,
): Promise<{
  oldVersion: string
  newVersion: string
  changes: DiffChangeRef[]
}> {
  const diff = await readFileDiff(exec, repo, relPath, oldPath, null, false)
  if (diff.oldText === null || diff.newText === null) {
    throw new Error(`Expected two-sided text diff for ${relPath}`)
  }
  const parsed = parseDiffFromFile(
    { name: oldPath ?? relPath, contents: diff.oldText },
    { name: relPath, contents: diff.newText },
  )
  const changes = extractDiffChangeRefs({
    oldLines: parsed.deletionLines,
    newLines: parsed.additionLines,
    hunks: parsed.hunks,
    isPartial: parsed.isPartial,
  })
  return {
    oldVersion: diff.oldVersion!,
    newVersion: diff.newVersion!,
    changes,
  }
}

interface ThreeChangeScenario {
  label: string
  eol: '\n' | '\r\n'
  trailingEol: boolean
  encoding: 'utf-8' | 'gb18030' | 'windows-1252'
  oldLines: string[]
  newLines: string[]
  expectedAfterRevert: [string[], string[], string[]]
}

function joinLines(lines: readonly string[], eol: '\n' | '\r\n', trailingEol: boolean): string {
  return lines.join(eol) + (trailingEol ? eol : '')
}

describe('git single-change revert & undo (#11096)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  const scenarios: ThreeChangeScenario[] = [
    {
      label: 'LF with trailing newline',
      eol: '\n',
      trailingEol: true,
      encoding: 'utf-8',
      oldLines: [
        'alpha-old',
        'keep-1',
        'keep-2',
        'keep-3',
        'middle-old',
        'keep-4',
        'keep-5',
        'keep-6',
        'omega-old',
      ],
      newLines: [
        'alpha-new',
        'alpha-extra',
        'keep-1',
        'keep-2',
        'keep-3',
        'middle-new',
        'keep-4',
        'keep-5',
        'keep-6',
        'omega-new',
      ],
      expectedAfterRevert: [
        [
          'alpha-old',
          'keep-1',
          'keep-2',
          'keep-3',
          'middle-new',
          'keep-4',
          'keep-5',
          'keep-6',
          'omega-new',
        ],
        [
          'alpha-new',
          'alpha-extra',
          'keep-1',
          'keep-2',
          'keep-3',
          'middle-old',
          'keep-4',
          'keep-5',
          'keep-6',
          'omega-new',
        ],
        [
          'alpha-new',
          'alpha-extra',
          'keep-1',
          'keep-2',
          'keep-3',
          'middle-new',
          'keep-4',
          'keep-5',
          'keep-6',
          'omega-old',
        ],
      ],
    },
    {
      label: 'LF without trailing newline',
      eol: '\n',
      trailingEol: false,
      encoding: 'utf-8',
      oldLines: ['first-old', 'k1', 'k2', 'k3', 'mid-old', 'k4', 'k5', 'k6', 'last-old'],
      newLines: ['first-new', 'k1', 'k2', 'k3', 'mid-new', 'k4', 'k5', 'k6', 'last-new'],
      expectedAfterRevert: [
        ['first-old', 'k1', 'k2', 'k3', 'mid-new', 'k4', 'k5', 'k6', 'last-new'],
        ['first-new', 'k1', 'k2', 'k3', 'mid-old', 'k4', 'k5', 'k6', 'last-new'],
        ['first-new', 'k1', 'k2', 'k3', 'mid-new', 'k4', 'k5', 'k6', 'last-old'],
      ],
    },
    {
      label: 'CRLF with trailing newline',
      eol: '\r\n',
      trailingEol: true,
      encoding: 'utf-8',
      oldLines: ['one-old', 'c1', 'c2', 'c3', 'two-old', 'c4', 'c5', 'c6', 'three-old'],
      newLines: ['one-new', 'c1', 'c2', 'c3', 'two-new', 'c4', 'c5', 'c6', 'three-new'],
      expectedAfterRevert: [
        ['one-old', 'c1', 'c2', 'c3', 'two-new', 'c4', 'c5', 'c6', 'three-new'],
        ['one-new', 'c1', 'c2', 'c3', 'two-old', 'c4', 'c5', 'c6', 'three-new'],
        ['one-new', 'c1', 'c2', 'c3', 'two-new', 'c4', 'c5', 'c6', 'three-old'],
      ],
    },
    {
      label: 'CRLF without trailing newline',
      eol: '\r\n',
      trailingEol: false,
      encoding: 'utf-8',
      oldLines: ['a-old', 's1', 's2', 's3', 'b-old', 's4', 's5', 's6', 'c-old'],
      newLines: ['a-new', 's1', 's2', 's3', 'b-new', 's4', 's5', 's6', 'c-new'],
      expectedAfterRevert: [
        ['a-old', 's1', 's2', 's3', 'b-new', 's4', 's5', 's6', 'c-new'],
        ['a-new', 's1', 's2', 's3', 'b-old', 's4', 's5', 's6', 'c-new'],
        ['a-new', 's1', 's2', 's3', 'b-new', 's4', 's5', 's6', 'c-old'],
      ],
    },
    {
      label: 'GB18030 (GBK) with CRLF',
      eol: '\r\n',
      trailingEol: true,
      encoding: 'gb18030',
      oldLines: [
        '// 第一处旧注释：初始化配置',
        'int keep1 = 1;',
        'int keep2 = 2;',
        'int keep3 = 3;',
        '// 中间旧注释：超时后返回错误',
        'int keep4 = 4;',
        'int keep5 = 5;',
        'int keep6 = 6;',
        '// 末尾旧注释：释放连接资源',
      ],
      newLines: [
        '// 第一处新注释：加载默认配置',
        'int keep1 = 1;',
        'int keep2 = 2;',
        'int keep3 = 3;',
        '// 中间新注释：超时后自动重试',
        'int keep4 = 4;',
        'int keep5 = 5;',
        'int keep6 = 6;',
        '// 末尾新注释：归还连接池资源',
      ],
      expectedAfterRevert: [
        [
          '// 第一处旧注释：初始化配置',
          'int keep1 = 1;',
          'int keep2 = 2;',
          'int keep3 = 3;',
          '// 中间新注释：超时后自动重试',
          'int keep4 = 4;',
          'int keep5 = 5;',
          'int keep6 = 6;',
          '// 末尾新注释：归还连接池资源',
        ],
        [
          '// 第一处新注释：加载默认配置',
          'int keep1 = 1;',
          'int keep2 = 2;',
          'int keep3 = 3;',
          '// 中间旧注释：超时后返回错误',
          'int keep4 = 4;',
          'int keep5 = 5;',
          'int keep6 = 6;',
          '// 末尾新注释：归还连接池资源',
        ],
        [
          '// 第一处新注释：加载默认配置',
          'int keep1 = 1;',
          'int keep2 = 2;',
          'int keep3 = 3;',
          '// 中间新注释：超时后自动重试',
          'int keep4 = 4;',
          'int keep5 = 5;',
          'int keep6 = 6;',
          '// 末尾旧注释：释放连接资源',
        ],
      ],
    },
    {
      label: 'Windows-1252 (Latin-1) without trailing newline',
      eol: '\n',
      trailingEol: false,
      encoding: 'windows-1252',
      oldLines: [
        'café résumé naïve — premier',
        'ctx1',
        'ctx2',
        'ctx3',
        'crème brûlée — milieu',
        'ctx4',
        'ctx5',
        'ctx6',
        'garçon façade — dernier',
      ],
      newLines: [
        'café résumé modifié — premier',
        'ctx1',
        'ctx2',
        'ctx3',
        'crème brûlée changée — milieu',
        'ctx4',
        'ctx5',
        'ctx6',
        'garçon façade finale — dernier',
      ],
      expectedAfterRevert: [
        [
          'café résumé naïve — premier',
          'ctx1',
          'ctx2',
          'ctx3',
          'crème brûlée changée — milieu',
          'ctx4',
          'ctx5',
          'ctx6',
          'garçon façade finale — dernier',
        ],
        [
          'café résumé modifié — premier',
          'ctx1',
          'ctx2',
          'ctx3',
          'crème brûlée — milieu',
          'ctx4',
          'ctx5',
          'ctx6',
          'garçon façade finale — dernier',
        ],
        [
          'café résumé modifié — premier',
          'ctx1',
          'ctx2',
          'ctx3',
          'crème brûlée changée — milieu',
          'ctx4',
          'ctx5',
          'ctx6',
          'garçon façade — dernier',
        ],
      ],
    },
  ]

  for (const scenario of scenarios) {
    it(`reverts and undoes first, middle, and last change with exact bytes (${scenario.label})`, async () => {
      const oldBytes = encodeAs(
        joinLines(scenario.oldLines, scenario.eol, scenario.trailingEol),
        scenario.encoding,
      )
      const newBytes = encodeAs(
        joinLines(scenario.newLines, scenario.eol, scenario.trailingEol),
        scenario.encoding,
      )
      const fixture = await createRepoFixture({ 'sample.txt': oldBytes })
      cleanups.push(() => fixture.cleanup())
      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      const filePath = path.join(fixture.repo, 'sample.txt')
      await writeFile(filePath, newBytes)

      for (const index of [0, 1, 2] as const) {
        const snapshot = await changesOf(fixture.exec, fixture.repo, 'sample.txt')
        expect(snapshot.changes).toHaveLength(3)
        expect(snapshot.oldVersion).toBe(sha256Hex(oldBytes))
        expect(snapshot.newVersion).toBe(sha256Hex(newBytes))

        const reverted = await service.revertDiffChange(fixture.repo, {
          path: 'sample.txt',
          oldPath: null,
          oldVersion: snapshot.oldVersion,
          newVersion: snapshot.newVersion,
          change: snapshot.changes[index]!,
        })

        const expectedRevertedBytes = encodeAs(
          joinLines(scenario.expectedAfterRevert[index]!, scenario.eol, scenario.trailingEol),
          scenario.encoding,
        )
        const afterRevert = await readFile(filePath)
        expect(Buffer.compare(afterRevert, expectedRevertedBytes)).toBe(0)
        expect(reverted.afterVersion).toBe(sha256Hex(expectedRevertedBytes))

        const undone = await service.undoRevertDiffChange(fixture.repo, {
          path: 'sample.txt',
          oldPath: null,
          oldVersion: snapshot.oldVersion,
          currentVersion: reverted.afterVersion,
          undoToken: reverted.undoToken,
        })

        const afterUndo = await readFile(filePath)
        expect(Buffer.compare(afterUndo, newBytes)).toBe(0)
        expect(undone.restoredVersion).toBe(sha256Hex(newBytes))
      }
    })
  }

  it('preserves UTF-8 BOM, UTF-16LE BOM, and missing final newline when reverting line 0 or last line', async () => {
    const utf8BomOld = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('first-old\nmid\nlast-old', 'utf8'),
    ])
    const utf8BomNew = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('first-new\nmid\nlast-new\nextra', 'utf8'),
    ])
    const utf16Old = encodeAs('\ufeff一旧\r\n保留\r\n二旧', 'utf-16le')
    const utf16New = encodeAs('\ufeff一新\r\n保留\r\n二新', 'utf-16le')

    const fixture = await createRepoFixture({
      'bom.txt': utf8BomOld,
      'wide.txt': utf16Old,
    })
    cleanups.push(() => fixture.cleanup())
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await writeFile(path.join(fixture.repo, 'bom.txt'), utf8BomNew)
    const bomSnap = await changesOf(fixture.exec, fixture.repo, 'bom.txt')
    expect(bomSnap.changes).toHaveLength(2)
    // Revert last change (restores missing final newline and drops extra line).
    await service.revertDiffChange(fixture.repo, {
      path: 'bom.txt',
      oldPath: null,
      oldVersion: bomSnap.oldVersion,
      newVersion: bomSnap.newVersion,
      change: bomSnap.changes[1]!,
    })
    expect(
      Buffer.compare(
        await readFile(path.join(fixture.repo, 'bom.txt')),
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from('first-new\nmid\nlast-old', 'utf8'),
        ]),
      ),
    ).toBe(0)

    // Now revert line 0 change while preserving UTF-8 BOM.
    const bomSnap2 = await changesOf(fixture.exec, fixture.repo, 'bom.txt')
    expect(bomSnap2.changes).toHaveLength(1)
    await service.revertDiffChange(fixture.repo, {
      path: 'bom.txt',
      oldPath: null,
      oldVersion: bomSnap2.oldVersion,
      newVersion: bomSnap2.newVersion,
      change: bomSnap2.changes[0]!,
    })
    expect(Buffer.compare(await readFile(path.join(fixture.repo, 'bom.txt')), utf8BomOld)).toBe(0)

    // UTF-16LE with BOM: revert change 0, verify BOM + CRLF + missing final EOL preserved, then undo.
    await writeFile(path.join(fixture.repo, 'wide.txt'), utf16New)
    const wideSnap = await changesOf(fixture.exec, fixture.repo, 'wide.txt')
    expect(wideSnap.changes).toHaveLength(2)
    const revertedWide = await service.revertDiffChange(fixture.repo, {
      path: 'wide.txt',
      oldPath: null,
      oldVersion: wideSnap.oldVersion,
      newVersion: wideSnap.newVersion,
      change: wideSnap.changes[0]!,
    })
    expect(
      Buffer.compare(
        await readFile(path.join(fixture.repo, 'wide.txt')),
        encodeAs('\ufeff一旧\r\n保留\r\n二新', 'utf-16le'),
      ),
    ).toBe(0)
    await service.undoRevertDiffChange(fixture.repo, {
      path: 'wide.txt',
      oldPath: null,
      oldVersion: wideSnap.oldVersion,
      currentVersion: revertedWide.afterVersion,
      undoToken: revertedWide.undoToken,
    })
    expect(Buffer.compare(await readFile(path.join(fixture.repo, 'wide.txt')), utf16New)).toBe(0)
  })

  it('preserves POSIX executable file mode bits across revert and undo', async () => {
    if (process.platform === 'win32') return
    const fixture = await createRepoFixture({
      'run.sh': '#!/bin/sh\necho old\n',
    })
    cleanups.push(() => fixture.cleanup())
    const scriptPath = path.join(fixture.repo, 'run.sh')
    await chmod(scriptPath, 0o755)
    gitSync(fixture.repo, 'add', 'run.sh')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Make executable')
    await writeFile(scriptPath, '#!/bin/sh\necho new\n')
    await chmod(scriptPath, 0o755)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const snap = await changesOf(fixture.exec, fixture.repo, 'run.sh')
    const reverted = await service.revertDiffChange(fixture.repo, {
      path: 'run.sh',
      oldPath: null,
      oldVersion: snap.oldVersion,
      newVersion: snap.newVersion,
      change: snap.changes[0]!,
    })
    expect((await stat(scriptPath)).mode & 0o777).toBe(0o755)

    await service.undoRevertDiffChange(fixture.repo, {
      path: 'run.sh',
      oldPath: null,
      oldVersion: snap.oldVersion,
      currentVersion: reverted.afterVersion,
      undoToken: reverted.undoToken,
    })
    expect((await stat(scriptPath)).mode & 0o777).toBe(0o755)
  })

  it('refuses stale revert or undo when disk file or HEAD changed in between', async () => {
    const fixture = await createRepoFixture({ 'a.txt': 'line1\nline2\nline3\n' })
    cleanups.push(() => fixture.cleanup())
    const filePath = path.join(fixture.repo, 'a.txt')
    await writeFile(filePath, 'line1\nline2-edited\nline3\n')
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // 1. Disk changes before revert.
    const snap1 = await changesOf(fixture.exec, fixture.repo, 'a.txt')
    await writeFile(filePath, 'line1\nline2-external\nline3\n')
    await expect(
      service.revertDiffChange(fixture.repo, {
        path: 'a.txt',
        oldPath: null,
        oldVersion: snap1.oldVersion,
        newVersion: snap1.newVersion,
        change: snap1.changes[0]!,
      }),
    ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })
    expect(await readFile(filePath, 'utf8')).toBe('line1\nline2-external\nline3\n')

    // 2. HEAD changes before revert.
    const snap2 = await changesOf(fixture.exec, fixture.repo, 'a.txt')
    await writeFile(path.join(fixture.repo, 'other.txt'), 'bump\n')
    gitSync(fixture.repo, 'add', 'other.txt')
    // Change a.txt in HEAD while keeping working-tree content identical to snap2.
    await writeFile(filePath, 'line1-head\nline2\nline3\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Advance HEAD')
    await writeFile(filePath, 'line1\nline2-external\nline3\n')

    await expect(
      service.revertDiffChange(fixture.repo, {
        path: 'a.txt',
        oldPath: null,
        oldVersion: snap2.oldVersion,
        newVersion: snap2.newVersion,
        change: snap2.changes[0]!,
      }),
    ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })
    expect(await readFile(filePath, 'utf8')).toBe('line1\nline2-external\nline3\n')

    // 3. Disk changes before undo.
    const snap3 = await changesOf(fixture.exec, fixture.repo, 'a.txt')
    const reverted = await service.revertDiffChange(fixture.repo, {
      path: 'a.txt',
      oldPath: null,
      oldVersion: snap3.oldVersion,
      newVersion: snap3.newVersion,
      change: snap3.changes[0]!,
    })
    await writeFile(filePath, 'user-kept-editing\n')
    await expect(
      service.undoRevertDiffChange(fixture.repo, {
        path: 'a.txt',
        oldPath: null,
        oldVersion: snap3.oldVersion,
        currentVersion: reverted.afterVersion,
        undoToken: reverted.undoToken,
      }),
    ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })
    expect(await readFile(filePath, 'utf8')).toBe('user-kept-editing\n')

    // 4. HEAD changes before undo.
    await writeFile(filePath, 'line1-head\nline2-changed\nline3\n')
    const snap4 = await changesOf(fixture.exec, fixture.repo, 'a.txt')
    const reverted4 = await service.revertDiffChange(fixture.repo, {
      path: 'a.txt',
      oldPath: null,
      oldVersion: snap4.oldVersion,
      newVersion: snap4.newVersion,
      change: snap4.changes[0]!,
    })
    const postRevertBytes = await readFile(filePath)
    await writeFile(filePath, 'line1-head-v2\nline2\nline3\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'HEAD moved before undo')
    await writeFile(filePath, postRevertBytes)

    await expect(
      service.undoRevertDiffChange(fixture.repo, {
        path: 'a.txt',
        oldPath: null,
        oldVersion: snap4.oldVersion,
        currentVersion: reverted4.afterVersion,
        undoToken: reverted4.undoToken,
      }),
    ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })
    expect(Buffer.compare(await readFile(filePath), postRevertBytes)).toBe(0)
  })

  it('refuses a concurrent write racing right before commit and leaves no temp file', async () => {
    const fixture = await createRepoFixture({ 'race.txt': 'a\nb\nc\n' })
    cleanups.push(() => fixture.cleanup())
    const filePath = path.join(fixture.repo, 'race.txt')
    await writeFile(filePath, 'a\nb-edited\nc\n')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const snap = await changesOf(fixture.exec, fixture.repo, 'race.txt')
    await expect(
      service.revertDiffChange(
        fixture.repo,
        {
          path: 'race.txt',
          oldPath: null,
          oldVersion: snap.oldVersion,
          newVersion: snap.newVersion,
          change: snap.changes[0]!,
        },
        {
          beforeCommit: async () => {
            await writeFile(filePath, 'a\nb-concurrent-agent\nc\n')
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })

    expect(await readFile(filePath, 'utf8')).toBe('a\nb-concurrent-agent\nc\n')
    const entries = await readdir(fixture.repo)
    expect(entries.filter((name) => name.includes('.kettu-tmp'))).toEqual([])
  })

  it('rejects symlinks, outside-repo paths, .git paths, conflicts, and nested repos/submodules', async () => {
    const fixture = await createRepoFixture({
      'real.txt': 'old\n',
      'sub/file.txt': 'old\n',
    })
    cleanups.push(() => fixture.cleanup())
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await writeFile(path.join(fixture.repo, 'real.txt'), 'new\n')
    const snap = await changesOf(fixture.exec, fixture.repo, 'real.txt')
    const validChange = snap.changes[0]!

    // Outside-repo path
    const outsideFile = path.join(fixture.root, 'outside.txt')
    await writeFile(outsideFile, 'secret\n')
    await expect(
      service.revertDiffChange(fixture.repo, {
        path: '../outside.txt',
        oldPath: null,
        oldVersion: snap.oldVersion,
        newVersion: snap.newVersion,
        change: validChange,
      }),
    ).rejects.toThrow()
    expect(await readFile(outsideFile, 'utf8')).toBe('secret\n')

    // .git internal path
    await expect(
      service.revertDiffChange(fixture.repo, {
        path: '.git/config',
        oldPath: null,
        oldVersion: snap.oldVersion,
        newVersion: snap.newVersion,
        change: validChange,
      }),
    ).rejects.toBeInstanceOf(HostError)

    // Symlink target
    if (process.platform !== 'win32') {
      await symlink(outsideFile, path.join(fixture.repo, 'link.txt'))
      await expect(
        service.revertDiffChange(fixture.repo, {
          path: 'link.txt',
          oldPath: null,
          oldVersion: snap.oldVersion,
          newVersion: snap.newVersion,
          change: validChange,
        }),
      ).rejects.toMatchObject({ code: 'invalid_params' })

      // Symlink ancestor directory
      const outsideDir = path.join(fixture.root, 'ext-dir')
      await mkdir(outsideDir, { recursive: true })
      await writeFile(path.join(outsideDir, 'x.txt'), 'ext\n')
      await symlink(outsideDir, path.join(fixture.repo, 'linked-dir'))
      await expect(
        service.revertDiffChange(fixture.repo, {
          path: 'linked-dir/x.txt',
          oldPath: null,
          oldVersion: snap.oldVersion,
          newVersion: snap.newVersion,
          change: validChange,
        }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
    }

    // Nested git repository / submodule boundary
    const nestedRepo = path.join(fixture.repo, 'nested')
    await mkdir(nestedRepo, { recursive: true })
    gitSync(nestedRepo, 'init', '-q', '-b', 'main')
    await writeFile(path.join(nestedRepo, 'inner.txt'), 'inner\n')
    await expect(
      service.revertDiffChange(fixture.repo, {
        path: 'nested',
        oldPath: null,
        oldVersion: snap.oldVersion,
        newVersion: snap.newVersion,
        change: validChange,
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(
      service.revertDiffChange(fixture.repo, {
        path: 'nested/inner.txt',
        oldPath: null,
        oldVersion: snap.oldVersion,
        newVersion: snap.newVersion,
        change: validChange,
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' })

    // Merge conflict / operation in progress
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'side')
    await writeFile(path.join(fixture.repo, 'real.txt'), 'side-branch\n')
    gitSync(fixture.repo, 'add', 'real.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Side edit')
    gitSync(fixture.repo, 'checkout', '-q', 'main')
    await writeFile(path.join(fixture.repo, 'real.txt'), 'main-branch\n')
    gitSync(fixture.repo, 'add', 'real.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Main edit')
    try {
      gitSync(fixture.repo, 'merge', 'side')
    } catch {
      // Expected conflict.
    }
    await expect(
      service.revertDiffChange(fixture.repo, {
        path: 'real.txt',
        oldPath: null,
        oldVersion: snap.oldVersion,
        newVersion: snap.newVersion,
        change: validChange,
      }),
    ).rejects.toThrow()
  })

  it('reverts and undoes a renamed file with edits against HEAD:oldPath', async () => {
    const fixture = await createRepoFixture({
      'old-name.txt': 'top-old\nctx1\nctx2\nctx3\nbottom-old\n',
    })
    cleanups.push(() => fixture.cleanup())
    gitSync(fixture.repo, 'mv', 'old-name.txt', 'new-name.txt')
    await writeFile(
      path.join(fixture.repo, 'new-name.txt'),
      'top-new\nctx1\nctx2\nctx3\nbottom-new\n',
    )

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const snap = await changesOf(fixture.exec, fixture.repo, 'new-name.txt', 'old-name.txt')
    expect(snap.changes).toHaveLength(2)

    const reverted = await service.revertDiffChange(fixture.repo, {
      path: 'new-name.txt',
      oldPath: 'old-name.txt',
      oldVersion: snap.oldVersion,
      newVersion: snap.newVersion,
      change: snap.changes[0]!,
    })
    expect(await readFile(path.join(fixture.repo, 'new-name.txt'), 'utf8')).toBe(
      'top-old\nctx1\nctx2\nctx3\nbottom-new\n',
    )

    await service.undoRevertDiffChange(fixture.repo, {
      path: 'new-name.txt',
      oldPath: 'old-name.txt',
      oldVersion: snap.oldVersion,
      currentVersion: reverted.afterVersion,
      undoToken: reverted.undoToken,
    })
    expect(await readFile(path.join(fixture.repo, 'new-name.txt'), 'utf8')).toBe(
      'top-new\nctx1\nctx2\nctx3\nbottom-new\n',
    )
  })

  it('consumes undo tokens once and expires stale tokens by clock TTL', async () => {
    let clock = 1_000_000
    const fixture = await createRepoFixture({ 'a.txt': 'old\n' })
    cleanups.push(() => fixture.cleanup())
    await writeFile(path.join(fixture.repo, 'a.txt'), 'new\n')

    const service = createGitService(
      { env: ENV, log: () => {} },
      { exec: fixture.exec, now: () => clock },
    )
    cleanups.push(() => service.dispose())

    const snap = await changesOf(fixture.exec, fixture.repo, 'a.txt')
    const reverted = await service.revertDiffChange(fixture.repo, {
      path: 'a.txt',
      oldPath: null,
      oldVersion: snap.oldVersion,
      newVersion: snap.newVersion,
      change: snap.changes[0]!,
    })

    // Wrong token rejected.
    await expect(
      service.undoRevertDiffChange(fixture.repo, {
        path: 'a.txt',
        oldPath: null,
        oldVersion: snap.oldVersion,
        currentVersion: reverted.afterVersion,
        undoToken: '0'.repeat(32),
      }),
    ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })

    // First undo succeeds.
    await service.undoRevertDiffChange(fixture.repo, {
      path: 'a.txt',
      oldPath: null,
      oldVersion: snap.oldVersion,
      currentVersion: reverted.afterVersion,
      undoToken: reverted.undoToken,
    })

    // Reusing consumed token fails even if file is reverted again manually.
    await writeFile(path.join(fixture.repo, 'a.txt'), 'old\n')
    await expect(
      service.undoRevertDiffChange(fixture.repo, {
        path: 'a.txt',
        oldPath: null,
        oldVersion: snap.oldVersion,
        currentVersion: reverted.afterVersion,
        undoToken: reverted.undoToken,
      }),
    ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })

    // Expired token rejected after TTL passes.
    await writeFile(path.join(fixture.repo, 'a.txt'), 'new\n')
    const snap2 = await changesOf(fixture.exec, fixture.repo, 'a.txt')
    const reverted2 = await service.revertDiffChange(fixture.repo, {
      path: 'a.txt',
      oldPath: null,
      oldVersion: snap2.oldVersion,
      newVersion: snap2.newVersion,
      change: snap2.changes[0]!,
    })
    clock += 120_000
    await expect(
      service.undoRevertDiffChange(fixture.repo, {
        path: 'a.txt',
        oldPath: null,
        oldVersion: snap2.oldVersion,
        currentVersion: reverted2.afterVersion,
        undoToken: reverted2.undoToken,
      }),
    ).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })
  })

  it('matches git.discardChanges permissions for paired hosts and plugin capabilities', () => {
    for (const method of ['git.revertDiffChange', 'git.undoRevertDiffChange'] as const) {
      expect(isOtherHostMethod(method)).toBe(isOtherHostMethod('git.discardChanges'))
      expect(isDirectRemoteMethod(method)).toBe(isDirectRemoteMethod('git.discardChanges'))
      expect(forbiddenToDevices(method, { projectPath: '/repo' })).toBe(
        forbiddenToDevices('git.discardChanges', { projectPath: '/repo' }),
      )
      expect(HOST_METHODS_OPEN['git.write']).toContain(method)
      expect(HOST_METHODS_OPEN['git.read']).not.toContain(method)
    }
  })
})
