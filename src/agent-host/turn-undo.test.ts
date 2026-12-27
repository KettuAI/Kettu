import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { access, link, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compactDiffItem } from '@shared/diff-hunks'
import { applyPatches, threadFromSnapshot, type DiffContent, type ToolEntry } from '@shared/thread'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import { inWholeFile } from './acp/agy-tools'
import { toolContent } from './acp/mapper'
import { resultContent as claudeResultContent, toolView as claudeToolView } from './claude/tools'
import { diffHunks } from './codex/mapper'
import type { InPlaceHandle } from './files'
import { SessionMapper as PiSessionMapper } from './pi/mapper'
import { newTurnScope } from './session-updates'
import { applyTurnUndo, collectTurnFileOps, previewTurnUndo } from './turn-undo'
import { tempFolder } from './testing/temp'

const dirs: string[] = []

async function makeWorkspace(): Promise<string> {
  const dir = await tempFolder('kettu-turn-undo-')
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function tool(overrides: Partial<ToolEntry> & { id: string }): ToolEntry {
  return {
    kind: 'tool',
    title: 'Edit',
    toolKind: 'edit',
    status: 'completed',
    content: [],
    locations: [],
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

describe('turn-undo engine', () => {
  it('reverts a single-file edit and preserves CRLF line endings', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'a.ts')
    await writeFile(file, 'const a = 1\r\nconst b = 20\r\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [{ type: 'diff', path: file, oldText: 'const b = 2', newText: 'const b = 20' }],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    expect(preview.conflicts).toEqual([])
    expect(preview.affectedFiles).toHaveLength(1)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'a.ts',
      action: 'revert',
      status: 'ready',
      beforeText: 'const a = 1\nconst b = 20\n',
      afterText: 'const a = 1\nconst b = 2\n',
      editCount: 1,
    })

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied).toEqual({
      status: 'applied',
      revertedFiles: ['a.ts'],
      deletedFiles: [],
      restoredFiles: [],
    })
    expect(await readFile(file, 'utf8')).toBe('const a = 1\r\nconst b = 2\r\n')
  })

  it('reverses multiple edits to the same file in strict reverse chronological order', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'chain.ts')
    // Turn changed: v1 -> v2 -> v3
    await writeFile(file, 'export const version = "v3"\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [
          {
            type: 'diff',
            path: file,
            oldText: 'export const version = "v1"',
            newText: 'export const version = "v2"',
          },
        ],
      }),
      tool({
        id: 't2',
        content: [
          {
            type: 'diff',
            path: 'chain.ts',
            oldText: 'export const version = "v2"',
            newText: 'export const version = "v3"',
          },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'chain.ts',
      action: 'revert',
      status: 'ready',
      afterText: 'export const version = "v1"\n',
      editCount: 2,
    })

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('applied')
    expect(await readFile(file, 'utf8')).toBe('export const version = "v1"\n')
  })

  it('undoes a multi-file turn with edit, create (delete), and delete (restore) atomically', async () => {
    const root = await makeWorkspace()
    const edited = path.join(root, 'src', 'app.ts')
    const created = path.join(root, 'src', 'new.ts')
    const deleted = path.join(root, 'old', 'nested', 'gone.ts')

    await mkdir(path.join(root, 'src'), { recursive: true })
    await writeFile(edited, 'export const name = "after"\n', 'utf8')
    await writeFile(created, 'export const fresh = 2\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [
          {
            type: 'diff',
            path: edited,
            oldText: 'export const name = "before"',
            newText: 'export const name = "after"',
          },
        ],
      }),
      // Created then edited in the same turn -> undo should delete the file.
      tool({
        id: 't2',
        content: [
          { type: 'diff', path: created, oldText: null, newText: 'export const fresh = 1\n' },
        ],
      }),
      tool({
        id: 't3',
        content: [
          {
            type: 'diff',
            path: created,
            oldText: 'export const fresh = 1',
            newText: 'export const fresh = 2',
          },
        ],
      }),
      tool({
        id: 't4',
        toolKind: 'delete',
        content: [
          { type: 'diff', path: deleted, oldText: 'export const restored = true\n', newText: '' },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles.map((f) => [f.path, f.action, f.status])).toEqual([
      ['src/app.ts', 'revert', 'ready'],
      ['src/new.ts', 'delete', 'ready'],
      ['old/nested/gone.ts', 'restore', 'ready'],
    ])

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result).toEqual({
      status: 'applied',
      revertedFiles: ['src/app.ts'],
      deletedFiles: ['src/new.ts'],
      restoredFiles: ['old/nested/gone.ts'],
    })
    expect(await readFile(edited, 'utf8')).toBe('export const name = "before"\n')
    expect(await exists(created)).toBe(false)
    expect(await readFile(deleted, 'utf8')).toBe('export const restored = true\n')
  })

  it('reverses whole-file writes cleanly when a later edit touched unrelated lines', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'lines.txt')
    const beforeTurn =
      ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'L9', 'L10'].join('\n') + '\n'
    const afterTurn1 =
      ['L1', 'L2-turn1', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'L9', 'L10'].join('\n') + '\n'
    const afterTurn2 =
      ['L1', 'L2-turn1', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'L9', 'L10-turn2'].join('\n') + '\n'
    await writeFile(file, afterTurn2, 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [{ type: 'diff', path: file, oldText: beforeTurn, newText: afterTurn1 }],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('applied')
    expect(await readFile(file, 'utf8')).toBe(
      ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'L9', 'L10-turn2'].join('\n') + '\n',
    )
  })

  it('writes zero files when any file in a multi-file turn conflicts with later edits', async () => {
    const root = await makeWorkspace()
    const cleanFile = path.join(root, 'clean.ts')
    const conflictedFile = path.join(root, 'conflict.ts')
    await writeFile(cleanFile, 'export const ok = 2\n', 'utf8')
    await writeFile(conflictedFile, 'export const value = "later-edit"\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [
          {
            type: 'diff',
            path: cleanFile,
            oldText: 'export const ok = 1',
            newText: 'export const ok = 2',
          },
          {
            type: 'diff',
            path: conflictedFile,
            oldText: 'export const value = "orig"',
            newText: 'export const value = "turn1"',
          },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.conflicts).toEqual([{ path: 'conflict.ts', reason: 'content_mismatch' }])

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('conflict')
    // Zero partial writes: the clean file remains untouched on disk.
    expect(await readFile(cleanFile, 'utf8')).toBe('export const ok = 2\n')
    expect(await readFile(conflictedFile, 'utf8')).toBe('export const value = "later-edit"\n')
  })

  it('detects ambiguous matches, modified new files, and restored-path collisions as conflicts', async () => {
    const root = await makeWorkspace()
    const dupFile = path.join(root, 'dup.ts')
    const newFile = path.join(root, 'created.ts')
    const recreatedFile = path.join(root, 'deleted.ts')
    await writeFile(dupFile, 'const x = 2\nconst x = 2\n', 'utf8')
    await writeFile(newFile, 'created\nlater addition\n', 'utf8')
    await writeFile(recreatedFile, 'recreated by user\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [{ type: 'diff', path: dupFile, oldText: 'const x = 1', newText: 'const x = 2' }],
      }),
      tool({
        id: 't2',
        content: [{ type: 'diff', path: newFile, oldText: null, newText: 'created\n' }],
      }),
      tool({
        id: 't3',
        toolKind: 'delete',
        content: [{ type: 'diff', path: recreatedFile, oldText: 'old content\n', newText: '' }],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.conflicts).toEqual([
      { path: 'dup.ts', reason: 'ambiguous_match' },
      { path: 'created.ts', reason: 'modified_after_turn' },
      { path: 'deleted.ts', reason: 'file_already_exists' },
    ])
  })

  it('detects stale files modified after preview opened, writes nothing, and returns fresh re-verification', async () => {
    const root = await makeWorkspace()
    const fileA = path.join(root, 'a.ts')
    const fileB = path.join(root, 'b.ts')
    await writeFile(fileA, 'const a = 2\n', 'utf8')
    await writeFile(fileB, 'const b = 2\nconst extra = 0\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [
          { type: 'diff', path: fileA, oldText: 'const a = 1', newText: 'const a = 2' },
          { type: 'diff', path: fileB, oldText: 'const b = 1', newText: 'const b = 2' },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    // User edits fileB after preview was generated (even on an unrelated line).
    await writeFile(fileB, 'const b = 2\nconst extra = 999\n', 'utf8')

    const stale = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(stale.status).toBe('stale')
    if (stale.status !== 'stale') throw new Error('expected stale')
    expect(stale.changedPaths).toEqual(['b.ts'])
    expect(stale.preview.canApply).toBe(true)
    // Nothing was written to disk on stale detection.
    expect(await readFile(fileA, 'utf8')).toBe('const a = 2\n')
    expect(await readFile(fileB, 'utf8')).toBe('const b = 2\nconst extra = 999\n')

    // Re-confirming with the fresh digests succeeds cleanly and preserves the unrelated edit.
    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: stale.preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('applied')
    expect(await readFile(fileA, 'utf8')).toBe('const a = 1\n')
    expect(await readFile(fileB, 'utf8')).toBe('const b = 1\nconst extra = 999\n')
  })

  it('blocks unsupported or insufficient before-snapshot edits without partial writes', async () => {
    const root = await makeWorkspace()
    const clean = path.join(root, 'clean.ts')
    const bulk = path.join(root, 'bulk.ts')
    await writeFile(clean, 'const ok = 2\n', 'utf8')
    await writeFile(bulk, 'bar bar\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [{ type: 'diff', path: clean, oldText: 'const ok = 1', newText: 'const ok = 2' }],
      }),
      tool({
        id: 't2',
        toolKind: 'delete',
        locations: [{ path: path.join(root, 'no-snapshot.ts') }],
        content: [],
      }),
      tool({
        id: 't3',
        rawInput: JSON.stringify({
          file_path: bulk,
          old_string: 'foo',
          new_string: 'bar',
          replace_all: true,
        }),
        content: [{ type: 'diff', path: bulk, oldText: 'foo', newText: 'bar' }],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.conflicts).toEqual([
      { path: 'no-snapshot.ts', reason: 'missing_before_snapshot' },
      { path: 'bulk.ts', reason: 'replace_all_unsupported' },
    ])

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('conflict')
    expect(await readFile(clean, 'utf8')).toBe('const ok = 2\n')
  })

  it('rejects workspace path traversal, .git paths, and symlink escapes', async () => {
    const root = await makeWorkspace()
    const outsideDir = await makeWorkspace()
    const outsideFile = path.join(outsideDir, 'secret.txt')
    await writeFile(outsideFile, 'secret-after\n', 'utf8')

    const fileLink = path.join(root, 'link.txt')
    await symlink(outsideFile, fileLink)

    const dirLink = path.join(root, 'escaped-dir')
    await symlink(outsideDir, dirLink)

    const entries = [
      tool({
        id: 't1',
        content: [
          { type: 'diff', path: '../outside.txt', oldText: 'a', newText: 'b' },
          { type: 'diff', path: outsideFile, oldText: 'secret-before', newText: 'secret-after' },
          { type: 'diff', path: path.join(root, '.git', 'config'), oldText: 'a', newText: 'b' },
          { type: 'diff', path: fileLink, oldText: 'secret-before', newText: 'secret-after' },
          {
            type: 'diff',
            path: path.join(dirLink, 'secret.txt'),
            oldText: 'secret-before',
            newText: 'secret-after',
          },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.conflicts).toEqual([
      { path: '../outside.txt', reason: 'outside_workspace' },
      { path: outsideFile, reason: 'outside_workspace' },
      { path: path.join(root, '.git', 'config'), reason: 'outside_workspace' },
      { path: 'link.txt', reason: 'symlink_not_allowed' },
      { path: 'escaped-dir/secret.txt', reason: 'outside_workspace' },
    ])

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('conflict')
    expect(await readFile(outsideFile, 'utf8')).toBe('secret-after\n')
  })

  it('rolls back already-written files if an unexpected mid-write I/O error occurs', async () => {
    const root = await makeWorkspace()
    const first = path.join(root, 'first.ts')
    const second = path.join(root, 'second.ts')
    const created = path.join(root, 'created.ts')
    await writeFile(first, 'first-after\n', 'utf8')
    await writeFile(second, 'second-after\n', 'utf8')
    await writeFile(created, 'created-body\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [
          { type: 'diff', path: first, oldText: 'first-before', newText: 'first-after' },
          { type: 'diff', path: created, oldText: null, newText: 'created-body\n' },
          { type: 'diff', path: second, oldText: 'second-before', newText: 'second-after' },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    await expect(
      applyTurnUndo({
        workRoot: root,
        entries,
        expectedDigests: preview.fileDigests,
        platform: process.platform,
        beforeWrite: (relative) => {
          if (relative === 'second.ts') throw new Error('Simulated ENOSPC')
        },
      }),
    ).rejects.toThrow('Simulated ENOSPC')

    // Previously reverted and deleted files must be rolled back to their pre-apply contents.
    expect(await readFile(first, 'utf8')).toBe('first-after\n')
    expect(await readFile(created, 'utf8')).toBe('created-body\n')
    expect(await readFile(second, 'utf8')).toBe('second-after\n')
  })

  it('reverts, creates, and deletes across multiple workspace roots with longest-prefix attribution', async () => {
    const parent = await makeWorkspace()
    const subRepo = path.join(parent, 'kettu')
    const externalRepo = await makeWorkspace()
    await mkdir(path.join(subRepo, 'src'), { recursive: true })
    await mkdir(path.join(externalRepo, 'src'), { recursive: true })

    const subFile = path.join(subRepo, 'src', 'index.ts')
    const extFile = path.join(externalRepo, 'src', 'index.ts')
    const extCreated = path.join(externalRepo, 'src', 'new.ts')
    await writeFile(subFile, 'export const a = 2\n', 'utf8')
    await writeFile(extFile, 'export const b = 2\n', 'utf8')
    await writeFile(extCreated, 'brand new\n', 'utf8')

    const entries = [
      tool({
        id: 't-multi',
        content: [
          {
            type: 'diff',
            path: 'kettu/src/index.ts',
            oldText: 'export const a = 1',
            newText: 'export const a = 2',
          },
          {
            type: 'diff',
            path: extFile,
            oldText: 'export const b = 1',
            newText: 'export const b = 2',
          },
          { type: 'diff', path: extCreated, oldText: null, newText: 'brand new\n' },
        ],
      }),
    ]

    const preview = await previewTurnUndo({
      workRoot: parent,
      additionalRoots: [subRepo, externalRepo],
      entries,
      platform: process.platform,
    })

    expect(preview.canApply).toBe(true)
    expect(preview.conflicts).toEqual([])
    expect(preview.affectedFiles).toHaveLength(3)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'kettu/src/index.ts',
      rootPath: subRepo,
      rootName: 'kettu',
      rootRelativePath: 'src/index.ts',
      action: 'revert',
      status: 'ready',
    })
    expect(preview.affectedFiles[1]).toMatchObject({
      rootPath: externalRepo,
      rootName: path.basename(externalRepo),
      rootRelativePath: 'src/index.ts',
      action: 'revert',
      status: 'ready',
    })
    expect(preview.roots).toEqual([
      { rootPath: subRepo, rootName: 'kettu', fileCount: 1, conflictCount: 0 },
      {
        rootPath: externalRepo,
        rootName: path.basename(externalRepo),
        fileCount: 2,
        conflictCount: 0,
      },
    ])

    const applied = await applyTurnUndo({
      workRoot: parent,
      additionalRoots: [subRepo, externalRepo],
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })

    expect(applied.status).toBe('applied')
    if (applied.status === 'applied') {
      expect(applied.revertedFiles).toHaveLength(2)
      expect(applied.deletedFiles).toHaveLength(1)
      expect(applied.roots).toEqual([
        { rootPath: subRepo, rootName: 'kettu', fileCount: 1 },
        { rootPath: externalRepo, rootName: path.basename(externalRepo), fileCount: 2 },
      ])
    }
    expect(await readFile(subFile, 'utf8')).toBe('export const a = 1\n')
    expect(await readFile(extFile, 'utf8')).toBe('export const b = 1\n')
    await expect(readFile(extCreated, 'utf8')).rejects.toThrow()
  })

  it('reports root attribution on multi-root conflicts and blocks .git or unauthorized roots', async () => {
    const primary = await makeWorkspace()
    const externalRepo = await makeWorkspace()
    const unauthorized = await makeWorkspace()
    await mkdir(path.join(externalRepo, '.git'), { recursive: true })

    const primaryFile = path.join(primary, 'a.ts')
    const extConflictFile = path.join(externalRepo, 'b.ts')
    const extGitConfig = path.join(externalRepo, '.git', 'config')
    const outsiderFile = path.join(unauthorized, 'c.ts')
    await writeFile(primaryFile, 'after-a\n', 'utf8')
    await writeFile(extConflictFile, 'edited-later\n', 'utf8')
    await writeFile(extGitConfig, '[core]\n', 'utf8')
    await writeFile(outsiderFile, 'outsider-after\n', 'utf8')

    const entries = [
      tool({
        id: 't-conflict',
        content: [
          { type: 'diff', path: primaryFile, oldText: 'before-a', newText: 'after-a' },
          { type: 'diff', path: extConflictFile, oldText: 'before-b', newText: 'after-b' },
          { type: 'diff', path: extGitConfig, oldText: '[core]', newText: '[core]\nfoo=bar' },
          {
            type: 'diff',
            path: outsiderFile,
            oldText: 'outsider-before',
            newText: 'outsider-after',
          },
        ],
      }),
    ]

    const preview = await previewTurnUndo({
      workRoot: primary,
      additionalRoots: [externalRepo],
      entries,
      platform: process.platform,
    })

    expect(preview.canApply).toBe(false)
    expect(preview.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rootPath: externalRepo,
          rootName: path.basename(externalRepo),
          reason: 'content_mismatch',
        }),
        expect.objectContaining({ path: extGitConfig, reason: 'outside_workspace' }),
        expect.objectContaining({ path: outsiderFile, reason: 'outside_workspace' }),
      ]),
    )

    const result = await applyTurnUndo({
      workRoot: primary,
      additionalRoots: [externalRepo],
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('conflict')
    // All-or-nothing: primaryFile must stay untouched when externalRepo has a conflict.
    expect(await readFile(primaryFile, 'utf8')).toBe('after-a\n')
  })

  it('rolls back across roots when a mid-write I/O error fails on the second root', async () => {
    const primary = await makeWorkspace()
    const externalRepo = await makeWorkspace()
    const first = path.join(primary, 'first.ts')
    const second = path.join(externalRepo, 'second.ts')
    await writeFile(first, 'first-after\n', 'utf8')
    await writeFile(second, 'second-after\n', 'utf8')

    const entries = [
      tool({
        id: 't-rollback',
        content: [
          { type: 'diff', path: first, oldText: 'first-before', newText: 'first-after' },
          { type: 'diff', path: second, oldText: 'second-before', newText: 'second-after' },
        ],
      }),
    ]

    const preview = await previewTurnUndo({
      workRoot: primary,
      additionalRoots: [externalRepo],
      entries,
      platform: process.platform,
    })
    expect(preview.canApply).toBe(true)

    await expect(
      applyTurnUndo({
        workRoot: primary,
        additionalRoots: [externalRepo],
        entries,
        expectedDigests: preview.fileDigests,
        platform: process.platform,
        beforeWrite: (_relative, index) => {
          if (index === 1) throw new Error('Simulated cross-root I/O failure')
        },
      }),
    ).rejects.toThrow('Simulated cross-root I/O failure')

    expect(await readFile(first, 'utf8')).toBe('first-after\n')
    expect(await readFile(second, 'utf8')).toBe('second-after\n')
  })
})

/** 生成用于结构化 Diff 测试的多行源文件文本（每行带唯一标识，超过压缩阈值）。 */
function buildLargeSource(lineCount: number, trailingNewline = true): string {
  const lines = Array.from(
    { length: lineCount },
    (_, i) => `export const entry_${String(i + 1).padStart(4, '0')} = ${i + 1} // payload-${i + 1}`,
  )
  return trailingNewline ? `${lines.join('\n')}\n` : lines.join('\n')
}

/** 通过 PR 1 归一化内核生成结构化 DiffContent，确保与生产协议严格一致。 */
function compactEdit(file: string, oldText: string, newText: string): DiffContent {
  return compactDiffItem(
    { type: 'diff', path: file, oldText, newText },
    { threshold: 256, maxRatio: 0.9 },
  )
}

describe('turn-undo engine structured diff hunks', () => {
  it('reverts a large single-hunk inline structured diff and preserves CRLF line endings', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'single-hunk.ts')
    const v0 = buildLargeSource(400)
    const v1 = v0.replace(
      'export const entry_0200 = 200 // payload-200',
      'export const entry_0200 = 2000 // updated-200\nexport const added_0200 = true',
    )
    const compacted = compactEdit(file, v0, v1)
    expect(compacted.oldStart).toBeDefined()
    expect(compacted.hunks).toBeUndefined()

    await writeFile(file, v1.replace(/\n/g, '\r\n'), 'utf8')
    const entries = [tool({ id: 't-single', content: [compacted] })]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'single-hunk.ts',
      action: 'revert',
      status: 'ready',
      beforeText: v1,
      afterText: v0,
    })

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('applied')
    expect(await readFile(file, 'utf8')).toBe(v0.replace(/\n/g, '\r\n'))
  })

  it('atomically reverts a multi-hunk structured diff whose outer oldText/newText are empty', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'multi-hunk.ts')
    const v0 = buildLargeSource(500)
    const v1 = v0
      .replace(
        'export const entry_0020 = 20 // payload-20',
        'export const entry_0020 = 200 // changed-top',
      )
      .replace('export const entry_0250 = 250 // payload-250\n', '')
      .replace(
        'export const entry_0480 = 480 // payload-480',
        'export const entry_0480 = 4800 // changed-bottom\nexport const extra_bottom = 1',
      )
    const compacted = compactEdit(file, v0, v1)
    expect(compacted.oldText).toBe('')
    expect(compacted.newText).toBe('')
    expect(compacted.hunks?.length).toBe(3)

    await writeFile(file, v1, 'utf8')
    const entries = [tool({ id: 't-multi', content: [compacted] })]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'multi-hunk.ts',
      action: 'revert',
      status: 'ready',
      afterText: v0,
    })

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('applied')
    expect(await readFile(file, 'utf8')).toBe(v0)
  })

  it('reverses 3 consecutive structured edits in the same turn (overlapping, adjacent, and disjoint)', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'chain-structured.ts')
    const v0 = buildLargeSource(500)
    // 第 1 次编辑：修改中部第 200 行与顶部第 10 行（多 Hunk）。
    const v1 = v0
      .replace(
        'export const entry_0010 = 10 // payload-10',
        'export const entry_0010 = 11 // step-1',
      )
      .replace(
        'export const entry_0200 = 200 // payload-200',
        'export const entry_0200 = 201 // step-1',
      )
    // 第 2 次编辑：叠加修改第 200 行并改动紧邻的第 201 行（单 Hunk）。
    const v2 = v1
      .replace('export const entry_0200 = 201 // step-1', 'export const entry_0200 = 202 // step-2')
      .replace(
        'export const entry_0201 = 201 // payload-201',
        'export const entry_0201 = 202 // adj-step-2',
      )
    // 第 3 次编辑：改动独立的尾部第 470 行并再次叠加顶部第 10 行（多 Hunk）。
    const v3 = v2
      .replace('export const entry_0010 = 11 // step-1', 'export const entry_0010 = 13 // step-3')
      .replace(
        'export const entry_0470 = 470 // payload-470',
        'export const entry_0470 = 473 // step-3',
      )

    const d1 = compactEdit(file, v0, v1)
    const d2 = compactEdit(file, v1, v2)
    const d3 = compactEdit(file, v2, v3)
    expect(d1.hunks?.length).toBe(2)
    expect(d2.oldStart).toBeDefined()
    expect(d3.hunks?.length).toBe(2)

    await writeFile(file, v3, 'utf8')
    const entries = [
      tool({ id: 't1', content: [d1] }),
      tool({ id: 't2', content: [d2] }),
      tool({ id: 't3', content: [d3] }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'chain-structured.ts',
      action: 'revert',
      status: 'ready',
      editCount: 3,
      afterText: v0,
    })

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('applied')
    expect(await readFile(file, 'utf8')).toBe(v0)
  })

  it('reverts trailing newline toggling accurately for structured diffs', async () => {
    const root = await makeWorkspace()
    const fileA = path.join(root, 'drop-eol.ts')
    const fileB = path.join(root, 'add-eol.ts')

    // 有尾换行 -> 无尾换行（同时改顶部与尾部形成多 Hunk）。
    const a0 = buildLargeSource(300, true)
    const a1 = a0
      .replace(
        'export const entry_0015 = 15 // payload-15',
        'export const entry_0015 = 150 // edited',
      )
      .slice(0, -1)
    const diffA = compactEdit(fileA, a0, a1)
    expect(diffA.hunks?.at(-1)?.atEnd).toBe(true)

    // 无尾换行 -> 有尾换行（单 Hunk 内联）。
    const b0 = buildLargeSource(300, false)
    const b1 = `${b0}\n`
    const diffB = compactEdit(fileB, b0, b1)
    expect(diffB.atEnd).toBe(true)

    await writeFile(fileA, a1, 'utf8')
    await writeFile(fileB, b1, 'utf8')

    const entries = [
      tool({ id: 't-eol-a', content: [diffA] }),
      tool({ id: 't-eol-b', content: [diffB] }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('applied')
    expect(await readFile(fileA, 'utf8')).toBe(a0)
    expect(await readFile(fileB, 'utf8')).toBe(b0)
  })

  it('reports content_mismatch and writes zero bytes when disk content diverged after a structured edit', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'diverged.ts')
    const v0 = buildLargeSource(300)
    const v1 = v0
      .replace(
        'export const entry_0030 = 30 // payload-30',
        'export const entry_0030 = 300 // edited',
      )
      .replace(
        'export const entry_0260 = 260 // payload-260',
        'export const entry_0260 = 2600 // edited',
      )
    const compacted = compactEdit(file, v0, v1)
    expect(compacted.hunks?.length).toBe(2)

    // 外部又改写了第二个 hunk 中的行。
    const externallyEdited = v1.replace(
      'export const entry_0260 = 2600 // edited',
      'export const entry_0260 = 9999 // user-override',
    )
    await writeFile(file, externallyEdited, 'utf8')

    const entries = [tool({ id: 't-mismatch', content: [compacted] })]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.conflicts).toEqual([{ path: 'diverged.ts', reason: 'content_mismatch' }])
    expect(preview.affectedFiles[0]).toMatchObject({
      status: 'conflict',
      reason: 'content_mismatch',
    })

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('conflict')
    expect(await readFile(file, 'utf8')).toBe(externallyEdited)
  })

  it('reports ambiguous_match and refuses to guess when a duplicate block appears on disk', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'ambiguous.ts')
    const v0 = buildLargeSource(300)
    const v1 = v0.replace(
      'export const entry_0150 = 150 // payload-150',
      'export const entry_0150 = 1500 // changed',
    )
    const compacted = compactEdit(file, v0, v1)
    expect(compacted.oldStart).toBeDefined()
    expect(compacted.newText.length).toBeGreaterThan(0)

    // 外部在文件末尾额外复制了一份与该 hunk 完全相同的代码块，造成两处匹配歧义。
    const duplicatedOnDisk = `${v1}${compacted.newText}`
    await writeFile(file, duplicatedOnDisk, 'utf8')

    const entries = [tool({ id: 't-ambiguous', content: [compacted] })]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.conflicts).toEqual([{ path: 'ambiguous.ts', reason: 'ambiguous_match' }])

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('conflict')
    expect(await readFile(file, 'utf8')).toBe(duplicatedOnDisk)
  })

  it('deletes a file that was created and then edited via a structured multi-hunk diff in the same turn', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'created-then-edited.ts')
    const v0 = buildLargeSource(300)
    const v1 = v0
      .replace(
        'export const entry_0010 = 10 // payload-10',
        'export const entry_0010 = 100 // edited',
      )
      .replace(
        'export const entry_0280 = 280 // payload-280',
        'export const entry_0280 = 2800 // edited',
      )
    const compacted = compactEdit(file, v0, v1)
    expect(compacted.hunks?.length).toBe(2)

    await writeFile(file, v1, 'utf8')
    const entries = [
      tool({ id: 't-create', content: [{ type: 'diff', path: file, oldText: null, newText: v0 }] }),
      tool({ id: 't-edit', content: [compacted] }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'created-then-edited.ts',
      action: 'delete',
      status: 'ready',
      afterText: null,
    })

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied).toEqual({
      status: 'applied',
      revertedFiles: [],
      deletedFiles: ['created-then-edited.ts'],
      restoredFiles: [],
    })
    expect(await exists(file)).toBe(false)
  })

  it('losslessly undoes large edits produced by agy inWholeFile and Codex/OpenCode/Pi diffHunks', async () => {
    const root = await makeWorkspace()
    const fileAgy = path.join(root, 'agy-large.ts')
    const fileCodex = path.join(root, 'codex-hunks.ts')

    const originalAgy = `${Array.from(
      { length: 650 },
      (_, i) => `export const agy_${i + 1} = ${i + 1};`,
    ).join('\n')}\n`
    const target = 'export const agy_420 = 420;'
    const replacement = 'export const agy_420 = 42000;'
    const editedAgy = originalAgy.replace(target, replacement)

    const agyUpdate = await inWholeFile(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'agy-edit',
        kind: 'edit',
        status: 'pending',
        title: 'Edit agy-large.ts',
        name: 'edit_file',
        rawInput: { Path: fileAgy, Target: target, Replacement: replacement },
        content: [{ type: 'diff', path: fileAgy, oldText: target, newText: replacement }],
      } as acp.ToolCallUpdate,
      async () => originalAgy,
    )
    const agyDiff = toolContent(agyUpdate.content![0]!) as DiffContent
    expect(agyDiff.oldStart).toBeGreaterThan(410)
    expect(agyDiff.oldText!.length + agyDiff.newText.length).toBeLessThan(1024)

    const originalCodex = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n'
    const editedCodex = 'line 1\nline TWO\nline 3\nline 4\nline 5\nline SIX\n'
    const parsedHunks = diffHunks(
      '@@ -1,3 +1,3 @@\n line 1\n-line 2\n+line TWO\n line 3\n@@ -5,2 +5,2 @@\n line 5\n-line 6\n+line SIX\n',
    )!
    expect(parsedHunks.map((h) => h.oldStart)).toEqual([1, 5])
    const codexDiffs: DiffContent[] = parsedHunks.map((h) => ({
      type: 'diff',
      path: fileCodex,
      ...h,
    }))

    await writeFile(fileAgy, editedAgy, 'utf8')
    await writeFile(fileCodex, editedCodex, 'utf8')

    const entries = [
      tool({ id: 't-agy', content: [agyDiff] }),
      tool({ id: 't-codex', content: codexDiffs }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('applied')
    expect(await readFile(fileAgy, 'utf8')).toBe(originalAgy)
    expect(await readFile(fileCodex, 'utf8')).toBe(originalCodex)
  })
})

describe('turn-undo engine TOCTOU digest revalidation (#6333)', () => {
  it('aborts replacement and returns stale when the target file mutates after diffFileDigests', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'edited.ts')
    await writeFile(file, 'after-turn\n', 'utf8')

    const entries = [
      tool({
        id: 't-edit',
        content: [{ type: 'diff', path: file, oldText: 'before-turn\n', newText: 'after-turn\n' }],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
      beforeWrite: (relative) => {
        if (relative === 'edited.ts') {
          writeFileSync(file, 'concurrent-newer-edit\n', 'utf8')
        }
      },
    })

    expect(result.status).toBe('stale')
    if (result.status !== 'stale') throw new Error('expected stale result')
    expect(result.changedPaths).toEqual(['edited.ts'])
    expect(result.preview.canApply).toBe(false)
    expect(await readFile(file, 'utf8')).toBe('concurrent-newer-edit\n')
  })

  it('aborts deletion and returns stale when a created file mutates after diffFileDigests', async () => {
    const root = await makeWorkspace()
    const created = path.join(root, 'created.ts')
    await writeFile(created, 'created-in-turn\n', 'utf8')

    const entries = [
      tool({
        id: 't-create',
        content: [{ type: 'diff', path: created, oldText: null, newText: 'created-in-turn\n' }],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
      beforeWrite: (relative) => {
        if (relative === 'created.ts') {
          writeFileSync(created, 'created-in-turn\nuser-appended\n', 'utf8')
        }
      },
    })

    expect(result.status).toBe('stale')
    if (result.status !== 'stale') throw new Error('expected stale result')
    expect(result.changedPaths).toEqual(['created.ts'])
    expect(result.preview.canApply).toBe(false)
    expect(await readFile(created, 'utf8')).toBe('created-in-turn\nuser-appended\n')
  })

  it('aborts restore and returns stale when a file appears at the deleted path mid-undo', async () => {
    const root = await makeWorkspace()
    const deleted = path.join(root, 'deleted.ts')

    const entries = [
      tool({
        id: 't-delete',
        toolKind: 'delete',
        content: [
          { type: 'diff', path: deleted, oldText: 'original-before-delete\n', newText: '' },
        ],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
      beforeWrite: (relative) => {
        if (relative === 'deleted.ts') {
          writeFileSync(deleted, 'newly-created-concurrently\n', 'utf8')
        }
      },
    })

    expect(result.status).toBe('stale')
    if (result.status !== 'stale') throw new Error('expected stale result')
    expect(result.changedPaths).toEqual(['deleted.ts'])
    expect(await readFile(deleted, 'utf8')).toBe('newly-created-concurrently\n')
  })

  it('rolls back earlier applied writes when a later file mutates mid-undo, preserving newer concurrent edits', async () => {
    const root = await makeWorkspace()
    const first = path.join(root, 'first.ts')
    const secondCreated = path.join(root, 'second.ts')
    const third = path.join(root, 'third.ts')
    await writeFile(first, 'first-after\n', 'utf8')
    await writeFile(secondCreated, 'second-created\n', 'utf8')
    await writeFile(third, 'third-after\n', 'utf8')

    const entries = [
      tool({
        id: 't-multi',
        content: [
          { type: 'diff', path: first, oldText: 'first-before\n', newText: 'first-after\n' },
          { type: 'diff', path: secondCreated, oldText: null, newText: 'second-created\n' },
          { type: 'diff', path: third, oldText: 'third-before\n', newText: 'third-after\n' },
        ],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
      beforeWrite: (relative) => {
        if (relative === 'third.ts') {
          writeFileSync(third, 'third-concurrent-edit\n', 'utf8')
        }
      },
    })

    expect(result.status).toBe('stale')
    if (result.status !== 'stale') throw new Error('expected stale result')
    expect(result.changedPaths).toEqual(['third.ts'])
    // Earlier applied files are rolled back cleanly; third.ts retains its concurrent edit.
    expect(await readFile(first, 'utf8')).toBe('first-after\n')
    expect(await readFile(secondCreated, 'utf8')).toBe('second-created\n')
    expect(await readFile(third, 'utf8')).toBe('third-concurrent-edit\n')
  })

  it('does not clobber unexpected external edits written to an already-reverted file during rollback', async () => {
    const root = await makeWorkspace()
    const first = path.join(root, 'first.ts')
    const second = path.join(root, 'second.ts')
    await writeFile(first, 'first-after\n', 'utf8')
    await writeFile(second, 'second-after\n', 'utf8')

    const entries = [
      tool({
        id: 't-conflict-rollback',
        content: [
          { type: 'diff', path: first, oldText: 'first-before\n', newText: 'first-after\n' },
          { type: 'diff', path: second, oldText: 'second-before\n', newText: 'second-after\n' },
        ],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
      beforeWrite: (relative) => {
        if (relative === 'second.ts') {
          // Simulate an external writer mutating both the already-reverted file and the next target.
          writeFileSync(first, 'first-external-newer\n', 'utf8')
          writeFileSync(second, 'second-external-newer\n', 'utf8')
        }
      },
    })

    expect(result.status).toBe('stale')
    if (result.status !== 'stale') throw new Error('expected stale result')
    expect(result.changedPaths).toEqual(['first.ts', 'second.ts'])
    expect(await readFile(first, 'utf8')).toBe('first-external-newer\n')
    expect(await readFile(second, 'utf8')).toBe('second-external-newer\n')
  })
})

function errno(code: string, syscall: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: ${syscall}`) as NodeJS.ErrnoException
  error.code = code
  error.syscall = syscall
  return error
}

function wrapRealHandle(handle: InPlaceHandle, overrides: Partial<InPlaceHandle>): InPlaceHandle {
  return {
    stat: () => handle.stat(),
    read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
    write: (buffer, offset, length, position) => handle.write(buffer, offset, length, position),
    truncate: (len) => handle.truncate(len),
    sync: () => handle.sync(),
    ...overrides,
  }
}

describe('turn-undo engine in-place writes (#7597)', () => {
  it('completes chunked short writes (3+3+2) across hardlinks without pre-truncating and preserves inode', async () => {
    const root = await makeWorkspace()
    const pathA = path.join(root, 'a.ts')
    const pathB = path.join(root, 'b.ts')
    await writeFile(pathA, 'old', 'utf8')
    await link(pathA, pathB)

    const beforeStatA = await stat(pathA)
    const beforeStatB = await stat(pathB)
    expect(beforeStatA.ino).toBe(beforeStatB.ino)
    expect(beforeStatA.nlink).toBe(2)

    const entries = [
      tool({
        id: 't-short-write',
        content: [{ type: 'diff', path: pathA, oldText: 'abcdefgh', newText: 'old' }],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const events: string[] = []
    const chunksWritten: number[] = []
    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
      wrapInPlaceHandle: (raw) =>
        wrapRealHandle(raw, {
          write: async (buffer, offset, length, position) => {
            const written = await raw.write(buffer, offset, Math.min(length, 3), position)
            chunksWritten.push(written.bytesWritten)
            events.push(`write:${written.bytesWritten}@${position}`)
            return written
          },
          truncate: async (len) => {
            events.push(`truncate:${len}`)
            await raw.truncate(len)
          },
          sync: async () => {
            events.push('sync')
            await raw.sync()
          },
        }),
    })

    expect(result).toEqual({
      status: 'applied',
      revertedFiles: ['a.ts'],
      deletedFiles: [],
      restoredFiles: [],
    })
    expect(chunksWritten).toEqual([3, 3, 2])
    expect(events).toEqual(['write:3@0', 'write:3@3', 'write:2@6', 'truncate:8', 'sync'])
    expect(await readFile(pathA, 'utf8')).toBe('abcdefgh')
    expect(await readFile(pathB, 'utf8')).toBe('abcdefgh')

    const afterStatA = await stat(pathA)
    const afterStatB = await stat(pathB)
    expect(afterStatA.ino).toBe(beforeStatA.ino)
    expect(afterStatB.ino).toBe(beforeStatA.ino)
    expect(afterStatA.nlink).toBe(2)
  })

  it('handles long-to-short, non-empty-to-empty, and empty-to-non-empty chunked overwrites across hardlinks', async () => {
    const root = await makeWorkspace()
    const pathA = path.join(root, 'resize-a.ts')
    const pathB = path.join(root, 'resize-b.ts')
    await writeFile(pathA, 'abcdefgh\n', 'utf8')
    await link(pathA, pathB)
    const originalIno = (await stat(pathA)).ino

    // 1. Long -> short (1-byte short writes, then old tail truncated cleanly).
    const shrinkEntries = [
      tool({
        id: 't-shrink',
        content: [{ type: 'diff', path: pathA, oldText: 'xy\n', newText: 'abcdefgh\n' }],
      }),
    ]
    const shrinkPreview = await previewTurnUndo({
      workRoot: root,
      entries: shrinkEntries,
      platform: process.platform,
    })
    const shrinkChunks: number[] = []
    const shrinkResult = await applyTurnUndo({
      workRoot: root,
      entries: shrinkEntries,
      expectedDigests: shrinkPreview.fileDigests,
      platform: process.platform,
      wrapInPlaceHandle: (raw) =>
        wrapRealHandle(raw, {
          write: async (buffer, offset, length, position) => {
            const written = await raw.write(buffer, offset, Math.min(length, 1), position)
            shrinkChunks.push(written.bytesWritten)
            return written
          },
        }),
    })
    expect(shrinkResult.status).toBe('applied')
    expect(shrinkChunks).toEqual([1, 1, 1])
    expect(await readFile(pathA, 'utf8')).toBe('xy\n')
    expect(await readFile(pathB, 'utf8')).toBe('xy\n')
    expect((await stat(pathA)).ino).toBe(originalIno)
    expect((await stat(pathB)).ino).toBe(originalIno)

    // 2. Non-empty -> empty.
    const emptyEntries = [
      tool({
        id: 't-empty',
        content: [{ type: 'diff', path: pathA, oldText: '', newText: 'xy\n' }],
      }),
    ]
    const emptyPreview = await previewTurnUndo({
      workRoot: root,
      entries: emptyEntries,
      platform: process.platform,
    })
    const emptyEvents: string[] = []
    const emptyResult = await applyTurnUndo({
      workRoot: root,
      entries: emptyEntries,
      expectedDigests: emptyPreview.fileDigests,
      platform: process.platform,
      wrapInPlaceHandle: (raw) =>
        wrapRealHandle(raw, {
          write: async (buffer, offset, length, position) => {
            emptyEvents.push(`write:${length}`)
            return raw.write(buffer, offset, length, position)
          },
          truncate: async (len) => {
            emptyEvents.push(`truncate:${len}`)
            await raw.truncate(len)
          },
          sync: async () => {
            emptyEvents.push('sync')
            await raw.sync()
          },
        }),
    })
    expect(emptyResult.status).toBe('applied')
    expect(emptyEvents).toEqual(['truncate:0', 'sync'])
    expect(await readFile(pathA, 'utf8')).toBe('')
    expect(await readFile(pathB, 'utf8')).toBe('')
    expect((await stat(pathA)).ino).toBe(originalIno)

    // 3. Empty -> non-empty (chunked growth).
    const growEntries = [
      tool({
        id: 't-grow',
        content: [{ type: 'diff', path: pathA, oldText: 'restored-body\n', newText: '' }],
      }),
    ]
    const growPreview = await previewTurnUndo({
      workRoot: root,
      entries: growEntries,
      platform: process.platform,
    })
    const growChunks: number[] = []
    const growResult = await applyTurnUndo({
      workRoot: root,
      entries: growEntries,
      expectedDigests: growPreview.fileDigests,
      platform: process.platform,
      wrapInPlaceHandle: (raw) =>
        wrapRealHandle(raw, {
          write: async (buffer, offset, length, position) => {
            const written = await raw.write(buffer, offset, Math.min(length, 4), position)
            growChunks.push(written.bytesWritten)
            return written
          },
        }),
    })
    expect(growResult.status).toBe('applied')
    expect(growChunks).toEqual([4, 4, 4, 2])
    expect(await readFile(pathA, 'utf8')).toBe('restored-body\n')
    expect(await readFile(pathB, 'utf8')).toBe('restored-body\n')
    expect((await stat(pathA)).ino).toBe(originalIno)
    expect((await stat(pathB)).ino).toBe(originalIno)
  })

  it('rejects zero-progress and out-of-range bytesWritten and restores original content across hardlinks', async () => {
    const root = await makeWorkspace()
    const pathA = path.join(root, 'zero-a.ts')
    const pathB = path.join(root, 'zero-b.ts')
    await writeFile(pathA, 'original-data', 'utf8')
    await link(pathA, pathB)
    const originalIno = (await stat(pathA)).ino

    const entries = [
      tool({
        id: 't-zero',
        content: [{ type: 'diff', path: pathA, oldText: 'abcdefgh', newText: 'original-data' }],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    // 1. Permanent zero-progress from the first write: original content is never pre-truncated.
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries,
        expectedDigests: preview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw) =>
          wrapRealHandle(raw, {
            write: async () => ({ bytesWritten: 0 }),
          }),
      }),
    ).rejects.toThrow(/no progress/i)
    expect(await readFile(pathA, 'utf8')).toBe('original-data')
    expect(await readFile(pathB, 'utf8')).toBe('original-data')
    expect((await stat(pathA)).ino).toBe(originalIno)
    expect((await stat(pathB)).ino).toBe(originalIno)

    // 2. Partial write (3 bytes) followed by a one-shot zero-progress call: rollback restores original.
    let zeroCall = 0
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries,
        expectedDigests: preview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw) =>
          wrapRealHandle(raw, {
            write: async (buffer, offset, length, position) => {
              zeroCall++
              if (zeroCall === 2) return { bytesWritten: 0 }
              return raw.write(buffer, offset, Math.min(length, 3), position)
            },
          }),
      }),
    ).rejects.toThrow(/no progress/i)
    expect(await readFile(pathA, 'utf8')).toBe('original-data')
    expect(await readFile(pathB, 'utf8')).toBe('original-data')
    expect((await stat(pathA)).ino).toBe(originalIno)

    // 3. Out-of-range bytesWritten after partial write: rejects and rolls back cleanly.
    for (const bad of [-1, 99, Number.NaN]) {
      let rangeCall = 0
      await expect(
        applyTurnUndo({
          workRoot: root,
          entries,
          expectedDigests: preview.fileDigests,
          platform: process.platform,
          wrapInPlaceHandle: (raw) =>
            wrapRealHandle(raw, {
              write: async (buffer, offset, length, position) => {
                rangeCall++
                if (rangeCall === 2) return { bytesWritten: bad }
                return raw.write(buffer, offset, Math.min(length, 3), position)
              },
            }),
        }),
      ).rejects.toThrow(/invalid bytesWritten/i)
      expect(await readFile(pathA, 'utf8')).toBe('original-data')
      expect(await readFile(pathB, 'utf8')).toBe('original-data')
      expect((await stat(pathA)).ino).toBe(originalIno)
    }
  })

  it('rolls back failing in-place file and earlier applied hardlinked files on mid-write error without masking error', async () => {
    const root = await makeWorkspace()
    const firstA = path.join(root, 'first-a.ts')
    const firstB = path.join(root, 'first-b.ts')
    const secondA = path.join(root, 'second-a.ts')
    const secondB = path.join(root, 'second-b.ts')
    await writeFile(firstA, 'first-after\n', 'utf8')
    await link(firstA, firstB)
    await writeFile(secondA, 'second-after-original\n', 'utf8')
    await link(secondA, secondB)

    const firstIno = (await stat(firstA)).ino
    const secondIno = (await stat(secondA)).ino

    const entries = [
      tool({
        id: 't-multi-inplace',
        content: [
          { type: 'diff', path: firstA, oldText: 'first-before\n', newText: 'first-after\n' },
          {
            type: 'diff',
            path: secondA,
            oldText: 'second-before\n',
            newText: 'second-after-original\n',
          },
        ],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    const enospc = errno('ENOSPC', 'write')
    let secondCalls = 0
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries,
        expectedDigests: preview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw, targetPath) =>
          wrapRealHandle(raw, {
            write: async (buffer, offset, length, position) => {
              if (path.basename(targetPath) === 'second-a.ts') {
                secondCalls++
                if (secondCalls === 2) throw enospc
              }
              return raw.write(buffer, offset, Math.min(length, 3), position)
            },
          }),
      }),
    ).rejects.toBe(enospc)

    // Both the failing in-place file (never added to applied[]) and the earlier applied file roll back.
    expect(await readFile(firstA, 'utf8')).toBe('first-after\n')
    expect(await readFile(firstB, 'utf8')).toBe('first-after\n')
    expect(await readFile(secondA, 'utf8')).toBe('second-after-original\n')
    expect(await readFile(secondB, 'utf8')).toBe('second-after-original\n')
    expect((await stat(firstA)).ino).toBe(firstIno)
    expect((await stat(firstB)).ino).toBe(firstIno)
    expect((await stat(secondA)).ino).toBe(secondIno)
    expect((await stat(secondB)).ino).toBe(secondIno)

    // Retrying with the original preview digests succeeds once the transient fault clears.
    const retried = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
      wrapInPlaceHandle: (raw) =>
        wrapRealHandle(raw, {
          write: (buffer, offset, length, position) =>
            raw.write(buffer, offset, Math.min(length, 3), position),
        }),
    })
    expect(retried.status).toBe('applied')
    expect(await readFile(firstA, 'utf8')).toBe('first-before\n')
    expect(await readFile(firstB, 'utf8')).toBe('first-before\n')
    expect(await readFile(secondA, 'utf8')).toBe('second-before\n')
    expect(await readFile(secondB, 'utf8')).toBe('second-before\n')

    // When rollback itself fails, the original write error is still rethrown without being masked.
    const reverseEntries = [
      tool({
        id: 't-persistent-fault',
        content: [
          { type: 'diff', path: secondA, oldText: 'next-version\n', newText: 'second-before\n' },
        ],
      }),
    ]
    const reversePreview = await previewTurnUndo({
      workRoot: root,
      entries: reverseEntries,
      platform: process.platform,
    })
    const saveError = errno('ENOSPC', 'write')
    const rollbackError = errno('EIO', 'write')
    let failCalls = 0
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries: reverseEntries,
        expectedDigests: reversePreview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw) =>
          wrapRealHandle(raw, {
            write: async (buffer, offset, length, position) => {
              failCalls++
              if (failCalls === 1) return raw.write(buffer, offset, Math.min(length, 3), position)
              if (failCalls === 2) throw saveError
              throw rollbackError
            },
          }),
      }),
    ).rejects.toBe(saveError)
  })

  it('rolls back shorter, growing, truncate-fault, empty-origin, and size-mismatch failures across hardlinks', async () => {
    const root = await makeWorkspace()

    // 1. Shorter overwrite failing on sync after truncate(2) restores full 8-byte original.
    const shortA = path.join(root, 'sync-short-a.ts')
    const shortB = path.join(root, 'sync-short-b.ts')
    await writeFile(shortA, 'abcdefgh', 'utf8')
    await link(shortA, shortB)
    const shortEntries = [
      tool({
        id: 't-sync-short',
        content: [{ type: 'diff', path: shortA, oldText: 'xy', newText: 'abcdefgh' }],
      }),
    ]
    const shortPreview = await previewTurnUndo({
      workRoot: root,
      entries: shortEntries,
      platform: process.platform,
    })
    const syncError = errno('EIO', 'fsync')
    let failedSyncOnce = false
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries: shortEntries,
        expectedDigests: shortPreview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw) =>
          wrapRealHandle(raw, {
            sync: async () => {
              if (!failedSyncOnce) {
                failedSyncOnce = true
                throw syncError
              }
              await raw.sync()
            },
          }),
      }),
    ).rejects.toBe(syncError)
    expect(await readFile(shortA, 'utf8')).toBe('abcdefgh')
    expect(await readFile(shortB, 'utf8')).toBe('abcdefgh')

    // 2. Growing overwrite failing on sync restores original shorter content and trims excess bytes.
    const growA = path.join(root, 'sync-grow-a.ts')
    const growB = path.join(root, 'sync-grow-b.ts')
    await writeFile(growA, 'tiny', 'utf8')
    await link(growA, growB)
    const growEntries = [
      tool({
        id: 't-sync-grow',
        content: [{ type: 'diff', path: growA, oldText: 'much-longer-payload', newText: 'tiny' }],
      }),
    ]
    const growPreview = await previewTurnUndo({
      workRoot: root,
      entries: growEntries,
      platform: process.platform,
    })
    failedSyncOnce = false
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries: growEntries,
        expectedDigests: growPreview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw) =>
          wrapRealHandle(raw, {
            sync: async () => {
              if (!failedSyncOnce) {
                failedSyncOnce = true
                throw syncError
              }
              await raw.sync()
            },
          }),
      }),
    ).rejects.toBe(syncError)
    expect(await readFile(growA, 'utf8')).toBe('tiny')
    expect(await readFile(growB, 'utf8')).toBe('tiny')

    // 3. Truncate failure after shorter write still restores original content without needing truncate.
    const truncA = path.join(root, 'trunc-a.ts')
    const truncB = path.join(root, 'trunc-b.ts')
    await writeFile(truncA, 'abcdefgh', 'utf8')
    await link(truncA, truncB)
    const truncEntries = [
      tool({
        id: 't-trunc-fault',
        content: [{ type: 'diff', path: truncA, oldText: 'xy', newText: 'abcdefgh' }],
      }),
    ]
    const truncPreview = await previewTurnUndo({
      workRoot: root,
      entries: truncEntries,
      platform: process.platform,
    })
    const truncateErr = errno('EIO', 'ftruncate')
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries: truncEntries,
        expectedDigests: truncPreview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw) =>
          wrapRealHandle(raw, {
            truncate: async () => {
              throw truncateErr
            },
          }),
      }),
    ).rejects.toBe(truncateErr)
    expect(await readFile(truncA, 'utf8')).toBe('abcdefgh')
    expect(await readFile(truncB, 'utf8')).toBe('abcdefgh')

    // 4. Empty-origin file failing mid-write rolls back cleanly to 0 bytes.
    const emptyA = path.join(root, 'empty-a.ts')
    const emptyB = path.join(root, 'empty-b.ts')
    await writeFile(emptyA, '', 'utf8')
    await link(emptyA, emptyB)
    const emptyEntries = [
      tool({
        id: 't-empty-fail',
        content: [{ type: 'diff', path: emptyA, oldText: 'abcdefgh', newText: '' }],
      }),
    ]
    const emptyPreview = await previewTurnUndo({
      workRoot: root,
      entries: emptyEntries,
      platform: process.platform,
    })
    const writeErr = errno('EIO', 'write')
    let emptyCalls = 0
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries: emptyEntries,
        expectedDigests: emptyPreview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw) =>
          wrapRealHandle(raw, {
            write: async (buffer, offset, length, position) => {
              emptyCalls++
              if (emptyCalls === 2) throw writeErr
              return raw.write(buffer, offset, Math.min(length, 3), position)
            },
          }),
      }),
    ).rejects.toBe(writeErr)
    expect(await readFile(emptyA, 'utf8')).toBe('')
    expect(await readFile(emptyB, 'utf8')).toBe('')

    // 5. Post-sync on-disk size mismatch fails and rolls back original content.
    const mismatchA = path.join(root, 'mismatch-a.ts')
    const mismatchB = path.join(root, 'mismatch-b.ts')
    await writeFile(mismatchA, 'original', 'utf8')
    await link(mismatchA, mismatchB)
    const mismatchEntries = [
      tool({
        id: 't-mismatch',
        content: [{ type: 'diff', path: mismatchA, oldText: 'abcdefgh', newText: 'original' }],
      }),
    ]
    const mismatchPreview = await previewTurnUndo({
      workRoot: root,
      entries: mismatchEntries,
      platform: process.platform,
    })
    let statCalls = 0
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries: mismatchEntries,
        expectedDigests: mismatchPreview.fileDigests,
        platform: process.platform,
        wrapInPlaceHandle: (raw) =>
          wrapRealHandle(raw, {
            stat: async () => {
              statCalls++
              const info = await raw.stat()
              // 1st stat captures backup; 2nd stat verifies synced size.
              if (statCalls === 2) return { size: 3 }
              return info
            },
          }),
      }),
    ).rejects.toThrow(/size mismatch/i)
    expect(await readFile(mismatchA, 'utf8')).toBe('original')
    expect(await readFile(mismatchB, 'utf8')).toBe('original')
  })

  it('bounds backup memory when target grows past maxBytes before in-place open and restores overwritten prefix on error', async () => {
    const root = await makeWorkspace()
    const bigA = path.join(root, 'big-a.ts')
    const bigB = path.join(root, 'big-b.ts')
    await writeFile(bigA, 'after-turn', 'utf8')
    await link(bigA, bigB)

    const entries = [
      tool({
        id: 't-oversized',
        content: [{ type: 'diff', path: bigA, oldText: 'old', newText: 'after-turn' }],
      }),
    ]
    const preview = await previewTurnUndo({
      workRoot: root,
      entries,
      platform: process.platform,
      maxBytes: 16,
    })
    expect(preview.canApply).toBe(true)

    const oversized = '0123456789abcdefghijklmnopqrstuvwxyzABCD'
    const ioError = errno('EIO', 'write')
    let readBytesTotal = 0
    let writeCalls = 0
    await expect(
      applyTurnUndo({
        workRoot: root,
        entries,
        expectedDigests: preview.fileDigests,
        platform: process.platform,
        maxBytes: 16,
        wrapInPlaceHandle: (raw) => {
          // Simulate concurrent external growth past maxBytes right before the in-place backup read.
          writeFileSync(bigA, oversized, 'utf8')
          return wrapRealHandle(raw, {
            read: async (buffer, offset, length, position) => {
              const result = await raw.read(buffer, offset, length, position)
              readBytesTotal += result.bytesRead
              return result
            },
            write: async (buffer, offset, length, position) => {
              writeCalls++
              if (writeCalls === 2) throw ioError
              return raw.write(buffer, offset, Math.min(length, 1), position)
            },
          })
        },
      }),
    ).rejects.toBe(ioError)

    // Only the 3-byte overwritten prefix was buffered, never the full 40-byte file.
    expect(readBytesTotal).toBe(3)
    expect(await readFile(bigA, 'utf8')).toBe(oversized)
    expect(await readFile(bigB, 'utf8')).toBe(oversized)
  })
})

describe('turn-undo engine non-diff edit planning (#7768)', () => {
  it('blocks undo when a non-diff edit precedes a diff edit on the same file', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'same.ts')
    await writeFile(file, 'export const v = 3\n', 'utf8')

    const entries = [
      tool({
        id: 't-nondiff',
        toolKind: 'edit',
        locations: [{ path: file }],
        content: [],
      }),
      tool({
        id: 't-diff',
        toolKind: 'edit',
        content: [
          {
            type: 'diff',
            path: 'same.ts',
            oldText: 'export const v = 2',
            newText: 'export const v = 3',
          },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.affectedFiles).toHaveLength(1)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'same.ts',
      action: 'revert',
      status: 'unsupported',
      reason: 'missing_before_snapshot',
      beforeText: 'export const v = 3\n',
      afterText: null,
      editCount: 2,
    })
    expect(preview.conflicts).toEqual([{ path: 'same.ts', reason: 'missing_before_snapshot' }])

    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('conflict')
    expect(await readFile(file, 'utf8')).toBe('export const v = 3\n')

    // Even if disk content diverged later, the file still reports the permanent missing-snapshot limitation.
    await writeFile(file, 'export const v = 4\n', 'utf8')
    const laterPreview = await previewTurnUndo({
      workRoot: root,
      entries,
      platform: process.platform,
    })
    expect(laterPreview.canApply).toBe(false)
    expect(laterPreview.affectedFiles[0]).toMatchObject({
      path: 'same.ts',
      action: 'revert',
      status: 'unsupported',
      reason: 'missing_before_snapshot',
    })
    expect(laterPreview.conflicts).toEqual([{ path: 'same.ts', reason: 'missing_before_snapshot' }])
  })

  it('blocks undo across files when a turn mixes diff edits and non-diff edits in either order', async () => {
    const root = await makeWorkspace()
    const fileA = path.join(root, 'a.ts')
    const fileB = path.join(root, 'b.ts')
    await writeFile(fileA, 'export const a = 2\n', 'utf8')
    await writeFile(fileB, 'export const b = 2\n', 'utf8')

    const diffEntry = tool({
      id: 't-diff-a',
      toolKind: 'edit',
      content: [
        { type: 'diff', path: fileA, oldText: 'export const a = 1', newText: 'export const a = 2' },
      ],
    })
    const nonDiffEntry = tool({
      id: 't-nondiff-b',
      toolKind: 'edit',
      locations: [{ path: fileB }],
      content: [],
    })

    // Order 1: diff edit on A, then non-diff edit on B.
    const diffFirst = await previewTurnUndo({
      workRoot: root,
      entries: [diffEntry, nonDiffEntry],
      platform: process.platform,
    })
    expect(diffFirst.canApply).toBe(false)
    expect(diffFirst.affectedFiles.map((f) => [f.path, f.status, f.reason])).toEqual([
      ['a.ts', 'ready', undefined],
      ['b.ts', 'unsupported', 'missing_before_snapshot'],
    ])
    expect(diffFirst.conflicts).toEqual([{ path: 'b.ts', reason: 'missing_before_snapshot' }])

    const applyDiffFirst = await applyTurnUndo({
      workRoot: root,
      entries: [diffEntry, nonDiffEntry],
      expectedDigests: diffFirst.fileDigests,
      platform: process.platform,
    })
    expect(applyDiffFirst.status).toBe('conflict')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 2\n')
    expect(await readFile(fileB, 'utf8')).toBe('export const b = 2\n')

    // Order 2: non-diff edit on B, then diff edit on A.
    const nonDiffFirst = await previewTurnUndo({
      workRoot: root,
      entries: [nonDiffEntry, diffEntry],
      platform: process.platform,
    })
    expect(nonDiffFirst.canApply).toBe(false)
    expect(nonDiffFirst.affectedFiles.map((f) => [f.path, f.status, f.reason])).toEqual([
      ['b.ts', 'unsupported', 'missing_before_snapshot'],
      ['a.ts', 'ready', undefined],
    ])
    expect(nonDiffFirst.conflicts).toEqual([{ path: 'b.ts', reason: 'missing_before_snapshot' }])

    const applyNonDiffFirst = await applyTurnUndo({
      workRoot: root,
      entries: [nonDiffEntry, diffEntry],
      expectedDigests: nonDiffFirst.fileDigests,
      platform: process.platform,
    })
    expect(applyNonDiffFirst.status).toBe('conflict')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 2\n')
    expect(await readFile(fileB, 'utf8')).toBe('export const b = 2\n')
  })

  it('records pure non-diff edits as unsupported and deduplicates repeated locations per entry', async () => {
    const root = await makeWorkspace()
    const notebook = path.join(root, 'analysis.ipynb')
    await writeFile(notebook, '{"cells":[]}\n', 'utf8')

    const entries = [
      tool({
        id: 't-notebook',
        toolKind: 'edit',
        locations: [
          { path: notebook, line: 1 },
          { path: 'analysis.ipynb', line: 10 },
        ],
        content: [],
      }),
    ]

    const collected = collectTurnFileOps(entries, root, process.platform)
    expect(collected).toHaveLength(1)
    expect(collected[0]?.ops).toEqual([{ kind: 'unsupported', reason: 'missing_before_snapshot' }])

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.affectedFiles).toHaveLength(1)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'analysis.ipynb',
      action: 'revert',
      status: 'unsupported',
      reason: 'missing_before_snapshot',
      editCount: 1,
    })
    expect(preview.conflicts).toEqual([
      { path: 'analysis.ipynb', reason: 'missing_before_snapshot' },
    ])

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('conflict')
    expect(await readFile(notebook, 'utf8')).toBe('{"cells":[]}\n')
  })

  it('preserves chronological action inference when a non-diff edit precedes create or delete diffs', async () => {
    const root = await makeWorkspace()
    const overwritten = path.join(root, 'overwritten.ts')
    const removed = path.join(root, 'removed.ts')
    await writeFile(overwritten, 'rewritten\n', 'utf8')

    const entries = [
      tool({
        id: 't-nondiff-1',
        toolKind: 'edit',
        locations: [{ path: overwritten }],
        content: [],
      }),
      tool({
        id: 't-write-1',
        toolKind: 'edit',
        content: [{ type: 'diff', path: overwritten, oldText: null, newText: 'rewritten\n' }],
      }),
      tool({
        id: 't-nondiff-2',
        toolKind: 'edit',
        locations: [{ path: removed }],
        content: [],
      }),
      tool({
        id: 't-delete-2',
        toolKind: 'delete',
        content: [{ type: 'diff', path: removed, oldText: 'before-delete\n', newText: '' }],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.affectedFiles.map((f) => [f.path, f.action, f.status, f.reason])).toEqual([
      ['overwritten.ts', 'revert', 'unsupported', 'missing_before_snapshot'],
      ['removed.ts', 'restore', 'unsupported', 'missing_before_snapshot'],
    ])
  })

  it('ignores non-completed non-diff edits and attributes multi-root or out-of-workspace non-diff edits', async () => {
    const primary = await makeWorkspace()
    const externalRepo = await makeWorkspace()
    const fileA = path.join(primary, 'a.ts')
    const extB = path.join(externalRepo, 'b.ts')
    await writeFile(fileA, 'export const a = 2\n', 'utf8')
    await writeFile(extB, 'export const b = 2\n', 'utf8')

    // Failed non-diff edit should not block a clean diff edit.
    const failedEntries = [
      tool({
        id: 't-failed',
        toolKind: 'edit',
        status: 'failed',
        locations: [{ path: extB }],
        content: [],
      }),
      tool({
        id: 't-clean',
        toolKind: 'edit',
        content: [
          {
            type: 'diff',
            path: fileA,
            oldText: 'export const a = 1',
            newText: 'export const a = 2',
          },
        ],
      }),
    ]
    const cleanPreview = await previewTurnUndo({
      workRoot: primary,
      additionalRoots: [externalRepo],
      entries: failedEntries,
      platform: process.platform,
    })
    expect(cleanPreview.canApply).toBe(true)
    expect(cleanPreview.affectedFiles.map((f) => f.path)).toEqual(['a.ts'])

    // Completed non-diff edit in an external root plus an outside-workspace path both block undo.
    const mixedEntries = [
      tool({
        id: 't-ext-nondiff',
        toolKind: 'edit',
        locations: [{ path: extB }, { path: '../outside.ts' }],
        content: [],
      }),
      tool({
        id: 't-clean-2',
        toolKind: 'edit',
        content: [
          {
            type: 'diff',
            path: fileA,
            oldText: 'export const a = 1',
            newText: 'export const a = 2',
          },
        ],
      }),
    ]
    const mixedPreview = await previewTurnUndo({
      workRoot: primary,
      additionalRoots: [externalRepo],
      entries: mixedEntries,
      platform: process.platform,
    })
    expect(mixedPreview.canApply).toBe(false)
    expect(mixedPreview.conflicts).toEqual([
      {
        path: `${path.basename(externalRepo)}/b.ts`,
        rootPath: externalRepo,
        rootName: path.basename(externalRepo),
        reason: 'missing_before_snapshot',
      },
      { path: '../outside.ts', reason: 'outside_workspace' },
    ])
    expect(mixedPreview.roots).toEqual([
      {
        rootPath: externalRepo,
        rootName: path.basename(externalRepo),
        fileCount: 1,
        conflictCount: 1,
      },
      {
        rootPath: primary,
        rootName: path.basename(primary),
        fileCount: 1,
        conflictCount: 0,
      },
    ])

    const applied = await applyTurnUndo({
      workRoot: primary,
      additionalRoots: [externalRepo],
      entries: mixedEntries,
      expectedDigests: mixedPreview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('conflict')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 2\n')
    expect(await readFile(extB, 'utf8')).toBe('export const b = 2\n')
  })
})

function runPiWriteEntry(
  cwd: string,
  filePath: string,
  content: string,
  before: string | null | undefined,
): ToolEntry {
  const mapper = new PiSessionMapper(cwd)
  let thread = threadFromSnapshot({
    session: {
      id: 's1',
      agentId: 'pi',
      acpSessionId: 'p1',
      title: 'Pi',
      projectPath: cwd,
      status: 'running',
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const scope = newTurnScope()
  let seq = 0
  const ctx = () => ({
    thread,
    replaying: false,
    cancelling: false,
    scope,
    now: 1,
    nextId: () => `e:${++seq}`,
    sessionIdFor: () => null,
  })
  const events = [
    {
      type: 'tool_execution_start',
      toolCallId: 'call_w1',
      toolName: 'write',
      args: { path: filePath, content },
    },
    {
      type: 'tool_execution_end',
      toolCallId: 'call_w1',
      toolName: 'write',
      result: { content: [{ type: 'text', text: 'ok' }] },
      isError: false,
    },
  ] as const
  for (const event of events) {
    const out = mapper.event(event as never, ctx(), before)
    if (out && out.patches.length > 0) thread = applyPatches(thread, out.patches)
  }
  const entry = thread.order.map((id) => thread.byId[id]!).find((e) => e.kind === 'tool')
  if (!entry || entry.kind !== 'tool') throw new Error('Expected Pi write tool entry')
  return entry
}

describe('turn-undo byte-exact preservation and safe write handling', () => {
  it('preserves exact CRLF bytes when an edit inserts an LF line and when restoring a deleted CRLF file', async () => {
    const root = await makeWorkspace()
    const edited = path.join(root, 'crlf.txt')
    const deleted = path.join(root, 'run.bat')
    const editedBefore = Buffer.from('a\r\nb\r\nc\r\n', 'utf8')
    const deletedBefore = Buffer.from('@echo off\r\necho hi\r\n', 'utf8')

    // Turn added one LF line into a CRLF file and deleted a CRLF batch file.
    await writeFile(edited, Buffer.from('a\r\nb\r\nadded\nc\r\n', 'utf8'))

    const entries = [
      tool({
        id: 't-crlf-edit',
        content: [{ type: 'diff', path: edited, oldText: 'b\nc', newText: 'b\nadded\nc' }],
      }),
      tool({
        id: 't-crlf-delete',
        toolKind: 'delete',
        content: [
          { type: 'diff', path: deleted, oldText: '@echo off\r\necho hi\r\n', newText: '' },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('applied')
    expect((await readFile(edited)).equals(editedBefore)).toBe(true)
    expect((await readFile(deleted)).equals(deletedBefore)).toBe(true)
  })

  it('preserves exact bytes for mixed CRLF/LF line endings and bare CR characters inside lines', async () => {
    const root = await makeWorkspace()
    const mixed = path.join(root, 'mixed.txt')
    const bareCr = path.join(root, 'progress.py')
    const mixedBefore = Buffer.from('one\r\ntwo\nthree\r\nfour\r\n', 'utf8')
    const bareCrBefore = Buffer.from('progress = "10%\r100%"\nkeep\nline\n', 'utf8')

    await writeFile(mixed, Buffer.from('one\r\nTWO\nthree\r\nfour\r\n', 'utf8'))
    await writeFile(bareCr, Buffer.from('progress = "10%\r100%"\nchanged\nline\n', 'utf8'))

    const entries = [
      tool({
        id: 't-mixed',
        content: [
          {
            type: 'diff',
            path: mixed,
            oldText: 'one\ntwo\nthree\nfour\n',
            newText: 'one\nTWO\nthree\nfour\n',
          },
        ],
      }),
      tool({
        id: 't-bare-cr',
        content: [{ type: 'diff', path: bareCr, oldText: 'keep', newText: 'changed' }],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('applied')
    expect((await readFile(mixed)).equals(mixedBefore)).toBe(true)
    expect((await readFile(bareCr)).equals(bareCrBefore)).toBe(true)
  })

  it('preserves exact bytes for files without a trailing newline', async () => {
    const root = await makeWorkspace()
    const crlfNoEof = path.join(root, 'no-eof-crlf.txt')
    const mixedNoEof = path.join(root, 'no-eof-mixed.txt')
    const crlfBefore = Buffer.from('alpha\r\nbeta', 'utf8')
    const mixedBefore = Buffer.from('one\r\ntwo\nthree', 'utf8')

    // Turn added a trailing LF to the first file and edited the last line of the second.
    await writeFile(crlfNoEof, Buffer.from('alpha\r\nbeta\n', 'utf8'))
    await writeFile(mixedNoEof, Buffer.from('one\r\ntwo\nTHREE', 'utf8'))

    const entries = [
      tool({
        id: 't-no-eof-1',
        content: [
          { type: 'diff', path: crlfNoEof, oldText: 'alpha\nbeta', newText: 'alpha\nbeta\n' },
        ],
      }),
      tool({
        id: 't-no-eof-2',
        content: [{ type: 'diff', path: mixedNoEof, oldText: 'two\nthree', newText: 'two\nTHREE' }],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    const result = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('applied')
    expect((await readFile(crlfNoEof)).equals(crlfBefore)).toBe(true)
    expect((await readFile(mixedNoEof)).equals(mixedBefore)).toBe(true)
  })

  it('never deletes an existing > 1 MiB file when Pi write had no before snapshot', async () => {
    const root = await makeWorkspace()
    const bigFile = path.join(root, 'fixtures.json')
    const bigBefore = Buffer.alloc(1024 * 1024 + 1, 0x61) // 1 MiB + 1 byte of 'a'
    await writeFile(bigFile, bigBefore)

    // Pi readBefore returns undefined for > 1 MiB files; write then replaced it with small text.
    const written = 'replacement text\n'
    const entry = runPiWriteEntry(root, bigFile, written, undefined)
    await writeFile(bigFile, Buffer.from(written, 'utf8'))

    const preview = await previewTurnUndo({
      workRoot: root,
      entries: [entry],
      platform: process.platform,
    })
    expect(preview.canApply).toBe(false)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'fixtures.json',
      status: 'unsupported',
      reason: 'missing_before_snapshot',
    })
    expect(preview.affectedFiles[0]!.action).not.toBe('delete')
    expect(preview.conflicts).toEqual([
      { path: 'fixtures.json', reason: 'missing_before_snapshot' },
    ])

    const result = await applyTurnUndo({
      workRoot: root,
      entries: [entry],
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('conflict')
    expect(await exists(bigFile)).toBe(true)
    expect((await readFile(bigFile)).equals(Buffer.from(written, 'utf8'))).toBe(true)

    // And when the > 1 MiB file itself remains on disk, undo refuses with too_large and leaves bytes identical.
    await writeFile(bigFile, bigBefore)
    const bigPreview = await previewTurnUndo({
      workRoot: root,
      entries: [entry],
      platform: process.platform,
    })
    expect(bigPreview.canApply).toBe(false)
    expect(bigPreview.conflicts).toEqual([{ path: 'fixtures.json', reason: 'too_large' }])
    expect((await readFile(bigFile)).equals(bigBefore)).toBe(true)
  })

  it('never deletes or corrupts a binary file on disk or after an unknown-before Pi write', async () => {
    const root = await makeWorkspace()
    const binFile = path.join(root, 'asset.bin')
    const binBefore = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe,
    ])
    await writeFile(binFile, binBefore)

    // Case 1: binary file still on disk -> blocked as binary_or_unreadable, bytes untouched.
    const editEntry = tool({
      id: 't-bin',
      content: [{ type: 'diff', path: binFile, oldText: 'old', newText: 'new' }],
    })
    const binPreview = await previewTurnUndo({
      workRoot: root,
      entries: [editEntry],
      platform: process.platform,
    })
    expect(binPreview.canApply).toBe(false)
    expect(binPreview.conflicts).toEqual([{ path: 'asset.bin', reason: 'binary_or_unreadable' }])
    const binApply = await applyTurnUndo({
      workRoot: root,
      entries: [editEntry],
      expectedDigests: binPreview.fileDigests,
      platform: process.platform,
    })
    expect(binApply.status).toBe('conflict')
    expect((await readFile(binFile)).equals(binBefore)).toBe(true)

    // Case 2: binary file overwritten by Pi write (readBefore -> undefined) -> never deleted.
    const written = 'overwritten with text\n'
    const writeEntry = runPiWriteEntry(root, binFile, written, undefined)
    await writeFile(binFile, Buffer.from(written, 'utf8'))
    const overwritePreview = await previewTurnUndo({
      workRoot: root,
      entries: [writeEntry],
      platform: process.platform,
    })
    expect(overwritePreview.canApply).toBe(false)
    expect(overwritePreview.affectedFiles[0]!.action).not.toBe('delete')
    expect(overwritePreview.conflicts).toEqual([
      { path: 'asset.bin', reason: 'missing_before_snapshot' },
    ])
    const overwriteApply = await applyTurnUndo({
      workRoot: root,
      entries: [writeEntry],
      expectedDigests: overwritePreview.fileDigests,
      platform: process.platform,
    })
    expect(overwriteApply.status).toBe('conflict')
    expect(await exists(binFile)).toBe(true)
    expect((await readFile(binFile)).equals(Buffer.from(written, 'utf8'))).toBe(true)
  })

  it('treats an unchanged Pi write to an existing file as a no-op and keeps exact bytes', async () => {
    const root = await makeWorkspace()
    const settingsFile = path.join(root, 'local.settings.json')
    const rawContent = '{\r\n  "theme": "dark"\r\n}\r\n'
    const beforeBytes = Buffer.from(rawContent, 'utf8')
    await writeFile(settingsFile, beforeBytes)

    const entry = runPiWriteEntry(root, settingsFile, rawContent, rawContent)
    const preview = await previewTurnUndo({
      workRoot: root,
      entries: [entry],
      platform: process.platform,
    })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'local.settings.json',
      action: 'revert',
      status: 'ready',
    })

    const result = await applyTurnUndo({
      workRoot: root,
      entries: [entry],
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result).toEqual({
      status: 'applied',
      revertedFiles: [],
      deletedFiles: [],
      restoredFiles: [],
    })
    expect(await exists(settingsFile)).toBe(true)
    expect((await readFile(settingsFile)).equals(beforeBytes)).toBe(true)
  })

  it('restores original CRLF bytes when Pi write overwrites a CRLF file with LF text', async () => {
    const root = await makeWorkspace()
    const file = path.join(root, 'windows.ini')
    const rawBefore = '[app]\r\nmode=dev\r\n'
    const beforeBytes = Buffer.from(rawBefore, 'utf8')
    const rawAfter = '[app]\nmode=dev\n'
    await writeFile(file, Buffer.from(rawAfter, 'utf8'))

    const entry = runPiWriteEntry(root, file, rawAfter, rawBefore)
    const preview = await previewTurnUndo({
      workRoot: root,
      entries: [entry],
      platform: process.platform,
    })
    expect(preview.canApply).toBe(true)
    const result = await applyTurnUndo({
      workRoot: root,
      entries: [entry],
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result.status).toBe('applied')
    expect((await readFile(file)).equals(beforeBytes)).toBe(true)
  })

  it('still deletes a Pi write when readBefore confirmed the file did not exist (before === null)', async () => {
    const root = await makeWorkspace()
    const created = path.join(root, 'created.txt')
    const written = 'created in this turn\n'
    await writeFile(created, Buffer.from(written, 'utf8'))

    const entry = runPiWriteEntry(root, created, written, null)
    const preview = await previewTurnUndo({
      workRoot: root,
      entries: [entry],
      platform: process.platform,
    })
    expect(preview.canApply).toBe(true)
    expect(preview.affectedFiles[0]).toMatchObject({
      path: 'created.txt',
      action: 'delete',
      status: 'ready',
    })
    const result = await applyTurnUndo({
      workRoot: root,
      entries: [entry],
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(result).toEqual({
      status: 'applied',
      revertedFiles: [],
      deletedFiles: ['created.txt'],
      restoredFiles: [],
    })
    expect(await exists(created)).toBe(false)
  })

  it('blocks deletion for Claude Write without creation confirmation and restores CRLF originalFile', async () => {
    const root = await makeWorkspace()
    const unconfirmed = path.join(root, 'existing.txt')
    const confirmedNew = path.join(root, 'new.txt')
    const updatedCrlf = path.join(root, 'config.ini')

    const existingBytes = Buffer.from('new body\n', 'utf8')
    await writeFile(unconfirmed, existingBytes)
    await writeFile(confirmedNew, Buffer.from('hello\n', 'utf8'))
    await writeFile(updatedCrlf, Buffer.from('a=2\nb=2\n', 'utf8'))

    // 1. Missing structured result -> stays beforeUnknown: true -> never deletes.
    const view1 = claudeToolView('Write', { file_path: unconfirmed, content: 'new body\n' }, root)
    const res1 = claudeResultContent(
      'Write',
      { type: 'tool_result', tool_use_id: 'w1', content: 'ok' },
      undefined,
      view1.content,
    )
    const entry1 = tool({ id: 't-cl-1', content: res1 ?? view1.content })
    const preview1 = await previewTurnUndo({
      workRoot: root,
      entries: [entry1],
      platform: process.platform,
    })
    expect(preview1.canApply).toBe(false)
    expect(preview1.affectedFiles[0]!.action).not.toBe('delete')
    expect(preview1.conflicts).toEqual([
      { path: 'existing.txt', reason: 'missing_before_snapshot' },
    ])
    const apply1 = await applyTurnUndo({
      workRoot: root,
      entries: [entry1],
      expectedDigests: preview1.fileDigests,
      platform: process.platform,
    })
    expect(apply1.status).toBe('conflict')
    expect(await exists(unconfirmed)).toBe(true)
    expect((await readFile(unconfirmed)).equals(existingBytes)).toBe(true)

    // 2. Structured { type: 'create' } -> confirmed create -> undo deletes cleanly.
    const view2 = claudeToolView('Write', { file_path: confirmedNew, content: 'hello\n' }, root)
    const res2 = claudeResultContent(
      'Write',
      { type: 'tool_result', tool_use_id: 'w2', content: 'File created.' },
      { type: 'create', filePath: confirmedNew, originalFile: null },
      view2.content,
    )
    const entry2 = tool({ id: 't-cl-2', content: res2 ?? view2.content })
    const preview2 = await previewTurnUndo({
      workRoot: root,
      entries: [entry2],
      platform: process.platform,
    })
    expect(preview2.canApply).toBe(true)
    expect(preview2.affectedFiles[0]).toMatchObject({ path: 'new.txt', action: 'delete' })
    const apply2 = await applyTurnUndo({
      workRoot: root,
      entries: [entry2],
      expectedDigests: preview2.fileDigests,
      platform: process.platform,
    })
    expect(apply2.status).toBe('applied')
    expect(await exists(confirmedNew)).toBe(false)

    // 3. Structured { originalFile: 'a=1\r\nb=2\r\n' } -> restores exact CRLF bytes.
    const view3 = claudeToolView('Write', { file_path: updatedCrlf, content: 'a=2\nb=2\n' }, root)
    const res3 = claudeResultContent(
      'Write',
      { type: 'tool_result', tool_use_id: 'w3', content: 'File updated.' },
      { type: 'update', filePath: updatedCrlf, originalFile: 'a=1\r\nb=2\r\n' },
      view3.content,
    )
    const entry3 = tool({ id: 't-cl-3', content: res3 ?? view3.content })
    const preview3 = await previewTurnUndo({
      workRoot: root,
      entries: [entry3],
      platform: process.platform,
    })
    expect(preview3.canApply).toBe(true)
    const apply3 = await applyTurnUndo({
      workRoot: root,
      entries: [entry3],
      expectedDigests: preview3.fileDigests,
      platform: process.platform,
    })
    expect(apply3.status).toBe('applied')
    expect((await readFile(updatedCrlf)).equals(Buffer.from('a=1\r\nb=2\r\n', 'utf8'))).toBe(true)
  })
})

describe('turn-undo live Git working-tree verification (#11353)', () => {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
    LC_ALL: 'C',
  }

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()
  }

  async function initRepo(files: Record<string, string>): Promise<string> {
    const root = await makeWorkspace()
    git(root, 'init')
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel)
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, content, 'utf8')
    }
    git(root, 'add', '--all')
    git(root, 'commit', '-m', 'initial')
    return root
  }

  it('blocks preview and apply when turn edits are already committed in Git', async () => {
    const root = await initRepo({ 'a.ts': 'export const a = 1\n', 'b.ts': 'export const b = 1\n' })
    const fileA = path.join(root, 'a.ts')
    const fileB = path.join(root, 'b.ts')
    await writeFile(fileA, 'export const a = 2\n', 'utf8')
    await writeFile(fileB, 'export const b = 2\n', 'utf8')
    git(root, 'add', 'a.ts', 'b.ts')
    git(root, 'commit', '-m', 'commit turn')

    const entries = [
      tool({
        id: 't1',
        content: [
          {
            type: 'diff',
            path: fileA,
            oldText: 'export const a = 1',
            newText: 'export const a = 2',
          },
          {
            type: 'diff',
            path: fileB,
            oldText: 'export const b = 1',
            newText: 'export const b = 2',
          },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.conflicts).toEqual([
      { path: 'a.ts', reason: 'already_committed' },
      { path: 'b.ts', reason: 'already_committed' },
    ])

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('conflict')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 2\n')
    expect(await readFile(fileB, 'utf8')).toBe('export const b = 2\n')
  })

  it('blocks whole-turn undo without writing either file when only one file was committed', async () => {
    const root = await initRepo({ 'a.ts': 'export const a = 1\n', 'b.ts': 'export const b = 1\n' })
    const fileA = path.join(root, 'a.ts')
    const fileB = path.join(root, 'b.ts')
    await writeFile(fileA, 'export const a = 2\n', 'utf8')
    await writeFile(fileB, 'export const b = 2\n', 'utf8')
    git(root, 'add', 'a.ts')
    git(root, 'commit', '-m', 'commit A only')

    const entries = [
      tool({
        id: 't1',
        content: [
          {
            type: 'diff',
            path: fileA,
            oldText: 'export const a = 1',
            newText: 'export const a = 2',
          },
          {
            type: 'diff',
            path: fileB,
            oldText: 'export const b = 1',
            newText: 'export const b = 2',
          },
        ],
      }),
    ]

    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(false)
    expect(preview.affectedFiles.find((f) => f.path === 'a.ts')).toMatchObject({
      status: 'conflict',
      reason: 'already_committed',
    })
    expect(preview.affectedFiles.find((f) => f.path === 'b.ts')).toMatchObject({
      status: 'ready',
    })

    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('conflict')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 2\n')
    expect(await readFile(fileB, 'utf8')).toBe('export const b = 2\n')
  })

  it('rechecks Git state on confirm and mid-apply rollback when files are committed after preview', async () => {
    const root = await initRepo({ 'a.ts': 'export const a = 1\n', 'b.ts': 'export const b = 1\n' })
    const fileA = path.join(root, 'a.ts')
    const fileB = path.join(root, 'b.ts')
    await writeFile(fileA, 'export const a = 2\n', 'utf8')
    await writeFile(fileB, 'export const b = 2\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [
          {
            type: 'diff',
            path: fileA,
            oldText: 'export const a = 1',
            newText: 'export const a = 2',
          },
          {
            type: 'diff',
            path: fileB,
            oldText: 'export const b = 1',
            newText: 'export const b = 2',
          },
        ],
      }),
    ]

    // 1. Preview passes while both files are dirty.
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)

    // 2. User commits a.ts externally without changing disk bytes; confirm must reject cleanly.
    git(root, 'add', 'a.ts')
    git(root, 'commit', '-m', 'commit after preview')
    const afterCommit = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(afterCommit.status).toBe('conflict')
    if (afterCommit.status === 'conflict') {
      expect(afterCommit.preview.conflicts).toEqual([{ path: 'a.ts', reason: 'already_committed' }])
    }
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 2\n')
    expect(await readFile(fileB, 'utf8')).toBe('export const b = 2\n')

    // 3. Mid-apply TOCTOU race: commit b.ts after a.ts is written -> rolls back a.ts too.
    const root2 = await initRepo({ 'a.ts': 'export const a = 1\n', 'b.ts': 'export const b = 1\n' })
    const fileA2 = path.join(root2, 'a.ts')
    const fileB2 = path.join(root2, 'b.ts')
    await writeFile(fileA2, 'export const a = 2\n', 'utf8')
    await writeFile(fileB2, 'export const b = 2\n', 'utf8')
    const entries2 = [
      tool({
        id: 't2',
        content: [
          {
            type: 'diff',
            path: fileA2,
            oldText: 'export const a = 1',
            newText: 'export const a = 2',
          },
          {
            type: 'diff',
            path: fileB2,
            oldText: 'export const b = 1',
            newText: 'export const b = 2',
          },
        ],
      }),
    ]
    const preview2 = await previewTurnUndo({
      workRoot: root2,
      entries: entries2,
      platform: process.platform,
    })
    expect(preview2.canApply).toBe(true)
    const raced = await applyTurnUndo({
      workRoot: root2,
      entries: entries2,
      expectedDigests: preview2.fileDigests,
      platform: process.platform,
      beforeWrite: (relative) => {
        if (relative === 'b.ts') {
          git(root2, 'add', 'b.ts')
          git(root2, 'commit', '-m', 'mid-apply commit b')
        }
      },
    })
    expect(raced.status).toBe('conflict')
    expect(await readFile(fileA2, 'utf8')).toBe('export const a = 2\n')
    expect(await readFile(fileB2, 'utf8')).toBe('export const b = 2\n')
  })

  it('allows undo for staged, untracked, gitignored, literal-glob, unborn, and worktree dirty files, and blocks committed deletions', async () => {
    const root = await initRepo({
      '.gitignore': 'ignored_dir/\n*.log\n',
      'staged.ts': 'const s = 1\n',
      'src/[id]/page.ts': 'const p = 1\n',
      'gone.ts': 'const g = 1\n',
    })
    const stagedFile = path.join(root, 'staged.ts')
    const globFile = path.join(root, 'src/[id]/page.ts')
    const untrackedFile = path.join(root, 'brand-new.ts')
    const ignoredFile = path.join(root, 'ignored_dir/cache.txt')
    const goneFile = path.join(root, 'gone.ts')

    await writeFile(stagedFile, 'const s = 2\n', 'utf8')
    git(root, 'add', 'staged.ts') // staged but NOT committed
    await writeFile(globFile, 'const p = 2\n', 'utf8')
    await writeFile(untrackedFile, 'export const fresh = true\n', 'utf8')
    await mkdir(path.dirname(ignoredFile), { recursive: true })
    await writeFile(ignoredFile, 'temp\n', 'utf8')

    const entries = [
      tool({
        id: 't1',
        content: [
          { type: 'diff', path: stagedFile, oldText: 'const s = 1', newText: 'const s = 2' },
          { type: 'diff', path: globFile, oldText: 'const p = 1', newText: 'const p = 2' },
          {
            type: 'diff',
            path: untrackedFile,
            oldText: null,
            newText: 'export const fresh = true\n',
          },
          { type: 'diff', path: ignoredFile, oldText: null, newText: 'temp\n' },
        ],
      }),
    ]
    const preview = await previewTurnUndo({ workRoot: root, entries, platform: process.platform })
    expect(preview.canApply).toBe(true)
    const applied = await applyTurnUndo({
      workRoot: root,
      entries,
      expectedDigests: preview.fileDigests,
      platform: process.platform,
    })
    expect(applied.status).toBe('applied')
    expect(await readFile(stagedFile, 'utf8')).toBe('const s = 1\n')
    expect(await readFile(globFile, 'utf8')).toBe('const p = 1\n')
    expect(await exists(untrackedFile)).toBe(false)
    expect(await exists(ignoredFile)).toBe(false)

    // Committed deletion must be blocked rather than resurrecting the deleted file.
    await rm(goneFile)
    git(root, 'add', 'gone.ts')
    git(root, 'commit', '-m', 'remove gone.ts')
    const deleteEntry = [
      tool({
        id: 't-del',
        toolKind: 'delete',
        content: [{ type: 'diff', path: goneFile, oldText: 'const g = 1\n', newText: '' }],
      }),
    ]
    const delPreview = await previewTurnUndo({
      workRoot: root,
      entries: deleteEntry,
      platform: process.platform,
    })
    expect(delPreview.canApply).toBe(false)
    expect(delPreview.conflicts).toEqual([{ path: 'gone.ts', reason: 'already_committed' }])

    // Unborn repo (0 commits) allows undo cleanly.
    const unborn = await makeWorkspace()
    git(unborn, 'init')
    const unbornFile = path.join(unborn, 'hello.ts')
    await writeFile(unbornFile, 'export const hi = 1\n', 'utf8')
    const unbornEntries = [
      tool({
        id: 't-unborn',
        content: [
          { type: 'diff', path: unbornFile, oldText: null, newText: 'export const hi = 1\n' },
        ],
      }),
    ]
    const unbornPreview = await previewTurnUndo({
      workRoot: unborn,
      entries: unbornEntries,
      platform: process.platform,
    })
    expect(unbornPreview.canApply).toBe(true)

    // Linked git worktree checks its own working tree/index independently from main repo.
    const wtRoot = path.join(await makeWorkspace(), 'wt')
    git(root, 'worktree', 'add', '-b', 'wt-branch', wtRoot)
    const wtFile = path.join(wtRoot, 'staged.ts')
    await writeFile(wtFile, 'const s = 9\n', 'utf8')
    const wtEntries = [
      tool({
        id: 't-wt',
        content: [{ type: 'diff', path: wtFile, oldText: 'const s = 1', newText: 'const s = 9' }],
      }),
    ]
    expect(
      (await previewTurnUndo({ workRoot: wtRoot, entries: wtEntries, platform: process.platform }))
        .canApply,
    ).toBe(true)
    git(wtRoot, 'add', 'staged.ts')
    git(wtRoot, 'commit', '-m', 'commit in worktree')
    const wtCommitted = await previewTurnUndo({
      workRoot: wtRoot,
      entries: wtEntries,
      platform: process.platform,
    })
    expect(wtCommitted.canApply).toBe(false)
    expect(wtCommitted.conflicts).toEqual([{ path: 'staged.ts', reason: 'already_committed' }])
  })
})
