// Local desktop file open and file-manager reveal helpers with optional host-verified root scope
// enforcement. Kept free of top-level `window` imports so pure Node tests importing Bot routing
// modules never fail on missing DOM globals.

import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { toLocalDesktopPath } from './wsl-local'

/** Optional host-verified root scope enforced before opening or revealing a local reply file link. */
export interface LocalFileAccessScope {
  projectPath: string
  relativePath: string
  sessionId?: string | null
}

async function verifyLocalFileScope(scope: LocalFileAccessScope): Promise<void> {
  try {
    await host('files.stat', {
      projectPath: scope.projectPath,
      path: scope.relativePath,
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
    })
  } catch (error) {
    if (errorCode(error) === 'unknown_method') return
    throw error
  }
}

function resolveScopeWithinRoot(scope: LocalFileAccessScope): string {
  const withinRoot = toLocalDesktopPath(scope.projectPath)
  if (!withinRoot) throw new Error('Cannot resolve local root path')
  return withinRoot
}

/** Opens an existing local file in the system's default app, toasting on failure. */
export function openFileInDefaultApp(path: string, scope?: LocalFileAccessScope): void {
  const shell = typeof window !== 'undefined' ? window.kettu?.shell : undefined
  if (!shell?.openFile) return
  const run = scope
    ? verifyLocalFileScope(scope).then(() => shell.openFile(path, resolveScopeWithinRoot(scope)))
    : shell.openFile(path)
  void run.catch((failure: unknown) => toast(errorMessage(failure), undefined, { tone: 'warning' }))
}

/** Reveals a local file or folder in the system file manager, toasting on failure. */
export function showFileInManager(path: string, scope?: LocalFileAccessScope): void {
  const shell = typeof window !== 'undefined' ? window.kettu?.shell : undefined
  if (!shell?.showItem) return
  const run = scope
    ? verifyLocalFileScope(scope).then(() => shell.showItem(path, resolveScopeWithinRoot(scope)))
    : shell.showItem(path)
  void run.catch((failure: unknown) => toast(errorMessage(failure)))
}

/** Selects a file or folder outside any project in the file manager, telling when it is gone. */
export function locateOutsideFile(path: string): void {
  void window.kettu.shell
    .locateItem(path)
    .catch((failure: unknown) => toast(errorMessage(failure), undefined, { tone: 'warning' }))
}
