import { describe, expect, it } from 'vitest'
import {
  collectRootExpandedFolders,
  expandMultiRootOpenFile,
  foldersAboveRelativePath,
  initialMultiRootExpanded,
  multiRootEntryKey,
  multiRootKey,
  normalizeWorkspaceRootKey,
  resolveMultiRootOpenFile,
  resolveMultiRootScrollTarget,
  resolveSingleRootOpenFile,
  revealMultiRootOpenFile,
  sameWorkspaceRootPath,
  type MultiRootRef,
  type MultiRootRevealState,
} from './multi-root-tree'

interface TestRow {
  kind: 'root' | 'folder' | 'file'
  key: string
  rootPath: string
  path?: string
}

/** Builds visible multi-root tree rows in the same order as `MultiRootFileTree` + `treeRows`. */
function buildVisibleMultiRootRows(
  roots: readonly MultiRootRef[],
  filesByRoot: Readonly<Record<string, readonly string[]>>,
  expanded: ReadonlySet<string>,
): TestRow[] {
  const rows: TestRow[] = []
  for (const root of roots) {
    const rKey = multiRootKey(root.path)
    rows.push({ kind: 'root', key: rKey, rootPath: root.path })
    if (!expanded.has(rKey)) continue

    const paths = filesByRoot[root.path] ?? []
    const rootExpanded = collectRootExpandedFolders(expanded, root.path)

    const folders = new Map<string, { folders: Set<string>; files: string[] }>([
      ['', { folders: new Set(), files: [] }],
    ])
    const ensureFolder = (folder: string) => {
      let entry = folders.get(folder)
      if (!entry) {
        entry = { folders: new Set(), files: [] }
        folders.set(folder, entry)
        const slash = folder.lastIndexOf('/')
        ensureFolder(slash < 0 ? '' : folder.slice(0, slash)).folders.add(folder)
      }
      return entry
    }
    for (const file of paths) {
      const slash = file.lastIndexOf('/')
      ensureFolder(slash < 0 ? '' : file.slice(0, slash)).files.push(file)
    }

    const walk = (folder: string) => {
      const entry = folders.get(folder)
      if (!entry) return
      for (const childFolder of [...entry.folders].sort()) {
        rows.push({
          kind: 'folder',
          key: multiRootEntryKey(root.path, childFolder),
          rootPath: root.path,
          path: childFolder,
        })
        if (rootExpanded.has(childFolder)) walk(childFolder)
      }
      for (const file of [...entry.files].sort()) {
        rows.push({
          kind: 'file',
          key: multiRootEntryKey(root.path, file),
          rootPath: root.path,
          path: file,
        })
      }
    }
    walk('')
  }
  return rows
}

describe('multi-root tree active file reveal (#7265)', () => {
  it('expands a collapsed attached POSIX root and ancestor folders without confusing same-named files', () => {
    const rootA = '/workspace/project-a'
    const rootB = '/workspace/project-b'
    const roots: MultiRootRef[] = [{ path: rootA }, { path: rootB }]
    const filesByRoot = {
      [rootA]: ['README.md', 'src/deep/x.ts'],
      [rootB]: ['README.md', 'src/deep/x.ts'],
    }

    // Initial state: only primary root A is expanded; attached root B is collapsed.
    let state: MultiRootRevealState = {
      expanded: initialMultiRootExpanded(new Set(), rootA, roots),
      selected: null,
      revealed: undefined,
      scrollFolderKey: null,
    }
    expect([...state.expanded]).toEqual([multiRootKey(rootA)])

    // User opens B/src/deep/x.ts from search results (encoded tab id) and clears search.
    const tabIdB = `${rootB}\0src/deep/x.ts`
    const targetB = resolveMultiRootOpenFile(rootA, tabIdB, roots)
    expect(targetB).toEqual({
      rootPath: rootB,
      relativePath: 'src/deep/x.ts',
      rootKey: `${rootB}\0`,
      entryKey: `${rootB}\0src/deep/x.ts`,
      ancestorKeys: [`${rootB}\0src`, `${rootB}\0src/deep`],
      isExternal: true,
    })

    const next = revealMultiRootOpenFile(state, tabIdB, targetB)
    expect(next.changed).toBe(true)
    expect(next.expanded.has(multiRootKey(rootA))).toBe(true)
    expect(next.expanded.has(multiRootKey(rootB))).toBe(true)
    expect(next.expanded.has(multiRootEntryKey(rootB, 'src'))).toBe(true)
    expect(next.expanded.has(multiRootEntryKey(rootB, 'src/deep'))).toBe(true)
    // Primary root A's src/deep folders stay collapsed when revealing B's file.
    expect(next.expanded.has(multiRootEntryKey(rootA, 'src'))).toBe(false)
    expect(next.selected).toBe(multiRootEntryKey(rootB, 'src/deep/x.ts'))
    state = next

    const rows = buildVisibleMultiRootRows(roots, filesByRoot, state.expanded)
    const scroll = resolveMultiRootScrollTarget(rows, targetB!.entryKey, state.scrollFolderKey)
    expect(scroll.openIndex).toBeGreaterThan(0)
    expect(scroll.scrollTo).toBe(scroll.openIndex)
    expect(rows[scroll.openIndex]).toEqual({
      kind: 'file',
      key: `${rootB}\0src/deep/x.ts`,
      rootPath: rootB,
      path: 'src/deep/x.ts',
    })

    // Switching to main-root A/src/deep/x.ts expands A's ancestors and selects A's row, not B's.
    const tabIdA = 'src/deep/x.ts'
    const targetA = resolveMultiRootOpenFile(rootA, tabIdA, roots)
    expect(targetA?.rootPath).toBe(rootA)
    expect(targetA?.isExternal).toBe(false)

    const afterA = revealMultiRootOpenFile(state, tabIdA, targetA)
    expect(afterA.changed).toBe(true)
    expect(afterA.selected).toBe(multiRootEntryKey(rootA, 'src/deep/x.ts'))
    const rowsBothExpanded = buildVisibleMultiRootRows(roots, filesByRoot, afterA.expanded)

    const scrollA = resolveMultiRootScrollTarget(
      rowsBothExpanded,
      targetA!.entryKey,
      afterA.scrollFolderKey,
    )
    const scrollB = resolveMultiRootScrollTarget(
      rowsBothExpanded,
      targetB!.entryKey,
      afterA.scrollFolderKey,
    )
    expect(scrollA.openIndex).toBeGreaterThan(0)
    expect(scrollB.openIndex).toBeGreaterThan(scrollA.openIndex)
    expect(rowsBothExpanded[scrollA.openIndex]?.rootPath).toBe(rootA)
    expect(rowsBothExpanded[scrollB.openIndex]?.rootPath).toBe(rootB)
    expect(scrollA.scrollTo).toBe(scrollA.openIndex)
  })

  it('expands and locates Windows attached roots across native, slash, casing, drive-root, and UNC paths', () => {
    const rootA = 'C:\\Users\\dev\\ProjectA'
    const rootB = 'C:\\Users\\dev\\ProjectB'
    const roots: MultiRootRef[] = [{ path: rootA }, { path: rootB }]
    const filesByRoot = {
      [rootA]: ['src/deep/x.ts'],
      [rootB]: ['src/deep/x.ts'],
    }

    const initial: MultiRootRevealState = {
      expanded: initialMultiRootExpanded(new Set(), rootA, roots),
      selected: null,
      revealed: undefined,
      scrollFolderKey: null,
    }

    // Native Windows backslash root prefix (previously skipped by `/^(?:\/|[a-z]:[\\/])/i`).
    const winTabId = `${rootB}\0src/deep/x.ts`
    const target = resolveMultiRootOpenFile(rootA, winTabId, roots)
    expect(target).toEqual({
      rootPath: rootB,
      relativePath: 'src/deep/x.ts',
      rootKey: `${rootB}\0`,
      entryKey: `${rootB}\0src/deep/x.ts`,
      ancestorKeys: [`${rootB}\0src`, `${rootB}\0src/deep`],
      isExternal: true,
    })

    const next = revealMultiRootOpenFile(initial, winTabId, target)
    expect(next.changed).toBe(true)
    const rows = buildVisibleMultiRootRows(roots, filesByRoot, next.expanded)
    const scroll = resolveMultiRootScrollTarget(rows, target!.entryKey, next.scrollFolderKey)
    expect(scroll.openIndex).toBeGreaterThan(0)
    expect(scroll.scrollTo).toBe(scroll.openIndex)
    expect(rows[scroll.openIndex]?.key).toBe(`${rootB}\0src/deep/x.ts`)

    // Mixed casing, forward slashes, trailing slash, and Windows backslash relative path still
    // normalize to the canonical root key so row lookup succeeds.
    const variantTarget = resolveMultiRootOpenFile(
      rootA,
      'c:/users/dev/projectb/\0src\\deep\\x.ts',
      roots,
    )
    expect(variantTarget?.rootPath).toBe(rootB)
    expect(variantTarget?.relativePath).toBe('src/deep/x.ts')
    expect(variantTarget?.entryKey).toBe(`${rootB}\0src/deep/x.ts`)

    // Drive-root attached folder (D:\).
    const driveRoot = 'D:\\'
    const driveTarget = resolveMultiRootOpenFile(rootA, 'd:/\0src/deep/x.ts', [
      { path: rootA },
      { path: driveRoot },
    ])
    expect(driveTarget?.rootPath).toBe(driveRoot)
    expect(driveTarget?.rootKey).toBe('D:\\\0')
    expect(driveTarget?.ancestorKeys).toEqual(['D:\\\0src', 'D:\\\0src/deep'])

    // Windows UNC attached folder (\\server\share\B).
    const uncB = '\\\\server\\share\\ProjectB'
    const uncTarget = resolveMultiRootOpenFile(
      '\\\\server\\share\\ProjectA',
      '\\\\SERVER\\Share\\projectb\\\0src\\deep\\x.ts',
      [{ path: '\\\\server\\share\\ProjectA' }, { path: uncB }],
    )
    expect(uncTarget?.rootPath).toBe(uncB)
    expect(uncTarget?.entryKey).toBe(`${uncB}\0src/deep/x.ts`)
  })

  it('reveals top-level files directly inside a collapsed attached root', () => {
    const rootA = '/repo/A'
    const rootB = '/repo/B'
    const roots: MultiRootRef[] = [{ path: rootA }, { path: rootB }]
    const tabId = `${rootB}\0README.md`
    const target = resolveMultiRootOpenFile(rootA, tabId, roots)
    expect(target?.ancestorKeys).toEqual([])

    const next = revealMultiRootOpenFile(
      {
        expanded: new Set([multiRootKey(rootA)]),
        selected: null,
        revealed: undefined,
        scrollFolderKey: null,
      },
      tabId,
      target,
    )
    expect(next.expanded.has(multiRootKey(rootB))).toBe(true)
    const rows = buildVisibleMultiRootRows(
      roots,
      { [rootA]: ['index.ts'], [rootB]: ['README.md'] },
      next.expanded,
    )
    const scroll = resolveMultiRootScrollTarget(rows, target!.entryKey, next.scrollFolderKey)
    expect(rows[scroll.openIndex]?.key).toBe(`${rootB}\0README.md`)
    expect(scroll.scrollTo).toBe(scroll.openIndex)
  })

  it('handles paired remote host roots while isolating identical inner paths on different hosts', () => {
    const host1 = '0123456789abcdef0123456789abcdef'
    const host2 = 'fedcba9876543210fedcba9876543210'
    const remoteA = `kettu-host:${host1}:/repo/A`
    const remoteB = `kettu-host:${host1}:/repo/B`
    const otherHostB = `kettu-host:${host2}:/repo/B`
    const roots: MultiRootRef[] = [{ path: remoteA }, { path: remoteB }]

    const remoteTarget = resolveMultiRootOpenFile(remoteA, `${remoteB}\0src/deep/x.ts`, roots)
    expect(remoteTarget?.rootPath).toBe(remoteB)
    expect(remoteTarget?.entryKey).toBe(`${remoteB}\0src/deep/x.ts`)

    // Same inner path on another host or local machine must not match remoteB.
    expect(resolveMultiRootOpenFile(remoteA, `${otherHostB}\0src/deep/x.ts`, roots)).toBeNull()
    expect(resolveMultiRootOpenFile(remoteA, '/repo/B\0src/deep/x.ts', roots)).toBeNull()
  })

  it('keeps prefix-sharing and nested roots completely isolated when expanding and collecting folders', () => {
    const rootApp = '/repo/app'
    const rootApp2 = '/repo/app-2'
    const rootNested = '/repo/app/sub'
    const roots: MultiRootRef[] = [{ path: rootApp }, { path: rootApp2 }, { path: rootNested }]

    const target = resolveMultiRootOpenFile(rootApp, `${rootNested}\0src/deep/x.ts`, roots)
    expect(target?.rootPath).toBe(rootNested)

    const expanded = expandMultiRootOpenFile(new Set([multiRootKey(rootApp)]), target!)
    expect([...collectRootExpandedFolders(expanded, rootApp)]).toEqual([])
    expect([...collectRootExpandedFolders(expanded, rootApp2)]).toEqual([])
    expect([...collectRootExpandedFolders(expanded, rootNested)]).toEqual(['src', 'src/deep'])
  })

  it('supports sessions whose current projectPath is a secondary folder', () => {
    const rootA = '/repo/A'
    const rootB = '/repo/B'
    const roots: MultiRootRef[] = [{ path: rootA }, { path: rootB }]

    // Plain relative tab id belongs to projectPath (B); encoded tab id reveals A.
    const selfTarget = resolveMultiRootOpenFile(rootB, 'src/deep/x.ts', roots)
    expect(selfTarget?.rootPath).toBe(rootB)
    expect(selfTarget?.isExternal).toBe(false)

    const primaryTarget = resolveMultiRootOpenFile(rootB, `${rootA}\0src/deep/x.ts`, roots)
    expect(primaryTarget?.rootPath).toBe(rootA)
    expect(primaryTarget?.isExternal).toBe(true)
  })

  it('rejects agent absolute paths, unregistered roots, and malformed tab ids without mutating expansion', () => {
    const rootA = '/repo/A'
    const rootB = '/repo/B'
    const roots: MultiRootRef[] = [{ path: rootA }, { path: rootB }]
    const hostId = '0123456789abcdef0123456789abcdef'

    for (const invalid of [
      undefined,
      '',
      '/Users/me/.claude/plans/plan.md',
      'C:\\Users\\me\\.claude\\plans\\plan.md',
      'C:/Users/me/.claude/plans/plan.md',
      '\\\\server\\share\\agent\\plan.md',
      `kettu-host:${hostId}:/home/user/.claude/plan.md`,
      '/repo/unregistered\0src/x.ts',
      '\0src/x.ts',
      `${rootB}\0`,
      `${rootB}\0/etc/passwd`,
      `${rootB}\0a\0b`,
    ]) {
      expect(resolveMultiRootOpenFile(rootA, invalid, roots)).toBeNull()
    }

    const baseExpanded = new Set([multiRootKey(rootA)])
    const baseState: MultiRootRevealState = {
      expanded: baseExpanded,
      selected: multiRootEntryKey(rootA, 'src/a.ts'),
      revealed: `multi:${multiRootEntryKey(rootA, 'src/a.ts')}`,
      scrollFolderKey: multiRootEntryKey(rootA, 'src'),
    }

    // Switching to an agent file clears pending folder scroll without changing expansion or selection.
    const agentPath = '/Users/me/.claude/plans/plan.md'
    const afterAgent = revealMultiRootOpenFile(
      baseState,
      agentPath,
      resolveMultiRootOpenFile(rootA, agentPath, roots),
    )
    expect(afterAgent.changed).toBe(true)
    expect(afterAgent.expanded).toBe(baseExpanded)
    expect(afterAgent.selected).toBe(baseState.selected)
    expect(afterAgent.scrollFolderKey).toBeNull()
  })

  it('respects manual collapse for an unchanged active file and reveals once a missing root attaches', () => {
    const rootA = '/repo/A'
    const rootB = '/repo/B'
    const rootC = '/repo/C'
    const rootsAB: MultiRootRef[] = [{ path: rootA }, { path: rootB }]
    const tabB = `${rootB}\0src/deep/x.ts`
    const targetB = resolveMultiRootOpenFile(rootA, tabB, rootsAB)

    const revealedB = revealMultiRootOpenFile(
      {
        expanded: new Set([multiRootKey(rootA)]),
        selected: null,
        revealed: undefined,
        scrollFolderKey: null,
      },
      tabB,
      targetB,
    )
    expect(revealedB.changed).toBe(true)

    // User manually collapses B while tabB stays active: re-rendering must not re-expand B.
    const afterManualCollapse: MultiRootRevealState = {
      ...revealedB,
      expanded: new Set([multiRootKey(rootA)]),
    }
    const unchanged = revealMultiRootOpenFile(afterManualCollapse, tabB, targetB)
    expect(unchanged.changed).toBe(false)
    expect(unchanged.expanded.has(multiRootKey(rootB))).toBe(false)

    // Opening a tab for folder C before C is in `roots` records `other:` and reveals once C attaches.
    const tabC = `${rootC}\0pkg/index.ts`
    const beforeAttach = revealMultiRootOpenFile(
      afterManualCollapse,
      tabC,
      resolveMultiRootOpenFile(rootA, tabC, rootsAB),
    )
    expect(beforeAttach.changed).toBe(true)
    expect(beforeAttach.expanded.has(multiRootKey(rootC))).toBe(false)

    const rootsABC: MultiRootRef[] = [...rootsAB, { path: rootC }]
    const targetC = resolveMultiRootOpenFile(rootA, tabC, rootsABC)
    const afterAttach = revealMultiRootOpenFile(beforeAttach, tabC, targetC)
    expect(afterAttach.changed).toBe(true)
    expect(afterAttach.expanded.has(multiRootKey(rootC))).toBe(true)
    expect(afterAttach.expanded.has(multiRootEntryKey(rootC, 'pkg'))).toBe(true)
    expect(afterAttach.selected).toBe(multiRootEntryKey(rootC, 'pkg/index.ts'))
  })

  it('recovers cleanly when transitioning from a single-root column to multi-root tree', () => {
    const rootA = '/repo/A'
    const rootB = '/repo/B'
    const roots: MultiRootRef[] = [{ path: rootA }, { path: rootB }]
    const tabB = `${rootB}\0src/deep/x.ts`

    // Single-root FileTree stored non-NUL folder keys and raw `revealed = tabB`.
    const expanded = initialMultiRootExpanded(new Set(['src', 'src/deep']), rootA, roots)
    expect([...expanded]).toEqual([multiRootKey(rootA)])

    const targetB = resolveMultiRootOpenFile(rootA, tabB, roots)
    const transitioned = revealMultiRootOpenFile(
      { expanded, selected: null, revealed: tabB, scrollFolderKey: null },
      tabB,
      targetB,
    )
    expect(transitioned.changed).toBe(true)
    expect(transitioned.expanded.has(multiRootKey(rootB))).toBe(true)
    expect(transitioned.expanded.has(multiRootEntryKey(rootB, 'src/deep'))).toBe(true)
    expect(transitioned.selected).toBe(multiRootEntryKey(rootB, 'src/deep/x.ts'))
  })

  it('decodes single-root open paths while rejecting external roots and agent paths', () => {
    const posixRoot = '/repo/A'
    const winRoot = 'C:\\Repo\\A'
    const hostId = '0123456789abcdef0123456789abcdef'

    expect(resolveSingleRootOpenFile(posixRoot, 'src/deep/x.ts')).toBe('src/deep/x.ts')
    expect(resolveSingleRootOpenFile(posixRoot, `${posixRoot}\0src/deep/x.ts`)).toBe(
      'src/deep/x.ts',
    )
    expect(resolveSingleRootOpenFile(posixRoot, '/repo/B\0src/deep/x.ts')).toBeNull()
    expect(resolveSingleRootOpenFile(posixRoot, '/Users/me/.claude/plan.md')).toBeNull()
    expect(resolveSingleRootOpenFile(posixRoot, `kettu-host:${hostId}:/repo/B\0x.ts`)).toBeNull()

    expect(resolveSingleRootOpenFile(winRoot, 'src\\deep\\x.ts')).toBe('src/deep/x.ts')
    expect(resolveSingleRootOpenFile(winRoot, 'c:/repo/a\0src/deep/x.ts')).toBe('src/deep/x.ts')
    expect(resolveSingleRootOpenFile(winRoot, 'C:\\Repo\\B\0src/deep/x.ts')).toBeNull()
    expect(resolveSingleRootOpenFile(winRoot, 'C:\\Users\\me\\.claude\\plan.md')).toBeNull()
    expect(resolveSingleRootOpenFile(winRoot, '\\\\server\\share\\plan.md')).toBeNull()
  })

  it('prioritizes explicit folder scroll target over active open file and falls back cleanly', () => {
    const rows = [
      { key: '/A\0' },
      { key: '/A\0src' },
      { key: '/A\0src/x.ts' },
      { key: '/B\0' },
      { key: '/B\0src' },
    ]
    expect(resolveMultiRootScrollTarget(rows, '/A\0src/x.ts', '/B\0src')).toEqual({
      openIndex: 2,
      scrollFolderIndex: 4,
      scrollTo: 4,
    })
    expect(resolveMultiRootScrollTarget(rows, '/A\0src/x.ts', null)).toEqual({
      openIndex: 2,
      scrollFolderIndex: -1,
      scrollTo: 2,
    })
    expect(resolveMultiRootScrollTarget(rows, '/B\0src/missing.ts', null)).toEqual({
      openIndex: -1,
      scrollFolderIndex: -1,
      scrollTo: null,
    })
  })

  it('normalizes workspace root keys and computes ancestor folders accurately', () => {
    expect(sameWorkspaceRootPath('C:\\Repo\\B\\', 'c:/repo/b')).toBe(true)
    expect(sameWorkspaceRootPath('/Repo/B/', '/repo/b')).toBe(false)
    expect(normalizeWorkspaceRootKey('/repo/B/')).toBe('\0/repo/B')
    expect(foldersAboveRelativePath('a/b/c/file.ts')).toEqual(['a', 'a/b', 'a/b/c'])
    expect(foldersAboveRelativePath('README.md')).toEqual([])
  })
})
