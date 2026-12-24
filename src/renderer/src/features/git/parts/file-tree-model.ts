// Pure tree building, single-child folder compaction, auto-collapse defaults, and flat row
// projection for Git file trees shared across Changes, PR files, and maximized views.

import type { ReactNode } from 'react'
import { changeEntryKey, type ChangedFile } from '@shared/git'

/** External check state for a file or folder: all on, none on, or mixed/partial. */
export type CheckState = 'on' | 'off' | 'mixed'

/** Start auto-collapsing large folders once a section has more than this many files. */
const AUTO_COLLAPSE_TOTAL = 30
/** A folder with at least this many descendant files starts collapsed in large trees. */
const AUTO_COLLAPSE_FOLDER_FILES = 10
/** If visible rows still exceed this after big-folder collapse, collapse multi-file top folders too. */
const AUTO_COLLAPSE_VISIBLE_TARGET = 40

export interface GitTreeFolderNode {
  kind: 'folder'
  key: string
  scope: string
  path: string
  label: string
  depth: number
  parentKey: string | null
  files: readonly ChangedFile[]
  fileCount: number
  children: readonly GitTreeNode[]
}

export interface GitTreeFileNode {
  kind: 'file'
  key: string
  scope: string
  file: ChangedFile
  depth: number
  parentKey: string | null
}

export type GitTreeNode = GitTreeFolderNode | GitTreeFileNode

export interface GitFileTreeSection {
  id: string
  title?: string
  count?: number
  headerAction?: ReactNode
  files: readonly ChangedFile[]
  mode: 'tree' | 'flat'
  /** Overrides whether checkboxes appear in this section when `selection` is provided. */
  selectable?: boolean
  /** Overrides whether line counts appear in this section. Defaults to true. */
  showCounts?: boolean
}

export type GitVisibleRow =
  | {
      kind: 'section'
      key: string
      title: string
      count?: number
      action?: ReactNode
      spacerBefore: boolean
    }
  | {
      kind: 'folder'
      key: string
      scope: string
      path: string
      label: string
      depth: number
      parentKey: string | null
      collapsed: boolean
      files: readonly ChangedFile[]
      fileCount: number
      selectable: boolean
    }
  | {
      kind: 'file'
      key: string
      entryKey: string
      scope: string
      file: ChangedFile
      depth: number
      parentKey: string | null
      inTree: boolean
      showFolder: boolean
      selectable: boolean
      showCounts: boolean
    }

interface MutableFolder {
  name: string
  path: string
  folders: Map<string, MutableFolder>
  files: ChangedFile[]
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function compareNames(a: string, b: string): number {
  const diff = collator.compare(a, b)
  if (diff !== 0) return diff
  return a < b ? -1 : a > b ? 1 : 0
}

function fileDisplayName(path: string): string {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path
  const slash = trimmed.lastIndexOf('/')
  return slash < 0 ? path : path.slice(slash + 1)
}

function createFolder(name: string, path: string): MutableFolder {
  return { name, path, folders: new Map(), files: [] }
}

/** Builds a compacted, folder-first sorted tree from repository-relative `ChangedFile` entries. */
export function buildGitFileTree(
  files: readonly ChangedFile[],
  scope = '',
): readonly GitTreeNode[] {
  const root = createFolder('', '')

  for (const file of files) {
    const trimmed = file.path.endsWith('/') ? file.path.slice(0, -1) : file.path
    const parts = trimmed.split('/')
    let current = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!
      if (!seg) continue
      let next = current.folders.get(seg)
      if (!next) {
        next = createFolder(seg, current.path ? `${current.path}/${seg}` : seg)
        current.folders.set(seg, next)
      }
      current = next
    }
    current.files.push(file)
  }

  const finalize = (
    folder: MutableFolder,
    depth: number,
    parentKey: string | null,
  ): GitTreeNode[] => {
    const sortedFolders = [...folder.folders.values()].sort((a, b) => compareNames(a.name, b.name))
    const sortedFiles = [...folder.files].sort((a, b) => {
      const byName = compareNames(fileDisplayName(a.path), fileDisplayName(b.path))
      if (byName !== 0) return byName
      return a.status < b.status ? -1 : a.status > b.status ? 1 : 0
    })

    const nodes: GitTreeNode[] = []

    for (const child of sortedFolders) {
      let cur = child
      let label = cur.name
      while (cur.files.length === 0 && cur.folders.size === 1) {
        const only = cur.folders.values().next().value!
        label = `${label}/${only.name}`
        cur = only
      }
      const key = folderKey(scope, cur.path)
      const children = finalize(cur, depth + 1, key)
      const descendantFiles: ChangedFile[] = []
      for (const item of children) {
        if (item.kind === 'folder') {
          for (const f of item.files) descendantFiles.push(f)
        } else {
          descendantFiles.push(item.file)
        }
      }
      nodes.push({
        kind: 'folder',
        key,
        scope,
        path: cur.path,
        label,
        depth,
        parentKey,
        files: descendantFiles,
        fileCount: descendantFiles.length,
        children,
      })
    }

    for (const file of sortedFiles) {
      nodes.push({
        kind: 'file',
        key: fileRowKey(scope, file),
        scope,
        file,
        depth,
        parentKey,
      })
    }

    return nodes
  }

  return finalize(root, 0, null)
}

export function folderKey(scope: string, path: string): string {
  return scope ? `folder:${scope}:${path}` : `folder:${path}`
}

export function fileRowKey(scope: string, file: Pick<ChangedFile, 'path' | 'status'>): string {
  return `file:${scope}:${file.status}:${file.path}`
}

/**
 * Picks which folders start collapsed when a tree has many files so big directories stay scannable.
 * Small trees (`<= 30` files) start completely expanded.
 */
export function defaultCollapsedFolders(
  nodes: readonly GitTreeNode[],
  totalFiles: number,
): ReadonlySet<string> {
  if (totalFiles <= AUTO_COLLAPSE_TOTAL) return EMPTY_SET
  const collapsed = new Set<string>()
  const markBig = (list: readonly GitTreeNode[]): void => {
    for (const node of list) {
      if (node.kind !== 'folder') continue
      if (node.fileCount >= AUTO_COLLAPSE_FOLDER_FILES) {
        collapsed.add(node.key)
      }
      markBig(node.children)
    }
  }
  markBig(nodes)

  const countVisible = (list: readonly GitTreeNode[]): number => {
    let total = 0
    for (const node of list) {
      total += 1
      if (node.kind === 'folder' && !collapsed.has(node.key)) {
        total += countVisible(node.children)
      }
    }
    return total
  }

  if (countVisible(nodes) > AUTO_COLLAPSE_VISIBLE_TARGET) {
    for (const node of nodes) {
      if (node.kind === 'folder' && node.fileCount >= 2) {
        collapsed.add(node.key)
      }
    }
  }
  return collapsed
}

const EMPTY_SET: ReadonlySet<string> = new Set()

/** Projects one or more sections into the flat ordered list of currently visible rows. */
export function buildVisibleRows(
  sections: readonly GitFileTreeSection[],
  collapsedOverrides: ReadonlyMap<string, boolean>,
  defaultShowCounts: boolean,
): { rows: GitVisibleRow[]; keyToIndex: Map<string, number> } {
  const rows: GitVisibleRow[] = []
  const keyToIndex = new Map<string, number>()

  let nonEmptySeen = 0
  for (const section of sections) {
    if (section.files.length === 0) continue
    const selectable = section.selectable ?? true
    const showCounts = section.showCounts ?? defaultShowCounts

    if (section.title) {
      const key = `section:${section.id}`
      keyToIndex.set(key, rows.length)
      rows.push({
        kind: 'section',
        key,
        title: section.title,
        count: section.count,
        action: section.headerAction,
        spacerBefore: nonEmptySeen > 0,
      })
    }
    nonEmptySeen += 1

    if (section.mode === 'tree') {
      const tree = buildGitFileTree(section.files, section.id)
      const defaults = defaultCollapsedFolders(tree, section.files.length)
      const visit = (nodes: readonly GitTreeNode[]): void => {
        for (const node of nodes) {
          if (node.kind === 'folder') {
            const collapsed = collapsedOverrides.get(node.key) ?? defaults.has(node.key)
            keyToIndex.set(node.key, rows.length)
            rows.push({
              kind: 'folder',
              key: node.key,
              scope: node.scope,
              path: node.path,
              label: node.label,
              depth: node.depth,
              parentKey: node.parentKey,
              collapsed,
              files: node.files,
              fileCount: node.fileCount,
              selectable,
            })
            if (!collapsed) visit(node.children)
          } else {
            keyToIndex.set(node.key, rows.length)
            rows.push({
              kind: 'file',
              key: node.key,
              entryKey: changeEntryKey(node.file),
              scope: node.scope,
              file: node.file,
              depth: node.depth,
              parentKey: node.parentKey,
              inTree: true,
              showFolder: false,
              selectable,
              showCounts,
            })
          }
        }
      }
      visit(tree)
    } else {
      for (const file of section.files) {
        const key = fileRowKey(section.id, file)
        keyToIndex.set(key, rows.length)
        rows.push({
          kind: 'file',
          key,
          entryKey: changeEntryKey(file),
          scope: section.id,
          file,
          depth: 0,
          parentKey: null,
          inTree: false,
          showFolder: true,
          selectable,
          showCounts,
        })
      }
    }
  }

  return { rows, keyToIndex }
}

/** Computes a folder's tri-state checkbox value from its descendant committable files. */
export function folderCheckState(
  files: readonly ChangedFile[],
  stateOf: (file: ChangedFile) => CheckState,
  canTick: (file: ChangedFile) => boolean = defaultCanTick,
): CheckState {
  let on = 0
  let off = 0
  for (const file of files) {
    if (!canTick(file)) continue
    const state = stateOf(file)
    if (state === 'mixed') return 'mixed'
    if (state === 'on') on += 1
    else off += 1
    if (on > 0 && off > 0) return 'mixed'
  }
  return on > 0 ? 'on' : 'off'
}

export function defaultCanTick(file: ChangedFile): boolean {
  return file.status !== 'conflicted'
}

/** Walks a built tree depth-first and returns its files in visual display order (folders first). */
export function flattenGitFileTree(nodes: readonly GitTreeNode[]): ChangedFile[] {
  const ordered: ChangedFile[] = []
  const visit = (list: readonly GitTreeNode[]): void => {
    for (const node of list) {
      if (node.kind === 'folder') visit(node.children)
      else ordered.push(node.file)
    }
  }
  visit(nodes)
  return ordered
}
