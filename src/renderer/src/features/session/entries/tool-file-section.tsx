import { type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ToolContent } from '@shared/thread'
import { resolveFileOpenTarget } from '@shared/turn-change-actions'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { relativePath } from '@renderer/lib/format'
import { openFile } from '@renderer/stores/files'
import { DiffCounts } from './diff-counts'
import { useDiffStats } from './use-diff-stats'

type Diff = Extract<ToolContent, { type: 'diff' }>

/** One file of a call that changed several: its name, which opens it, its counts and its diffs. */
export function ToolFileSection({
  path,
  diffs,
  projectPath,
  children,
}: {
  path: string
  diffs: readonly Diff[]
  projectPath: string
  children: ReactNode
}) {
  const { t } = useTranslation('session')
  const stats = useDiffStats(diffs)
  const shown = relativePath(path, projectPath)
  const cut = Math.max(shown.lastIndexOf('/'), shown.lastIndexOf('\\')) + 1
  // A deletion leaves no text, and there is nothing to open.
  const deleted = diffs.every((d) => d.newText === '' && !d.hunks && d.oldStart === undefined)
  const target = deleted ? null : resolveFileOpenTarget(path, projectPath)
  const name = (
    <>
      <FileTypeIcon path={path} projectPath={projectPath} className="size-4 shrink-0" />
      <span className="ks-tool-file__name" data-search-body="">
        <span className="ks-file__dir">{shown.slice(0, cut)}</span>
        {shown.slice(cut)}
      </span>
    </>
  )
  return (
    <div className="ui-tcc__section">
      <div className="ui-tcc__section-head">
        {target ? (
          <button
            type="button"
            className="ks-tool-file focus-ring"
            title={t('tool.openFile', { path: shown })}
            data-opens="pane:files"
            onClick={() => openFile(projectPath, target.path, null, { preview: true })}
          >
            {name}
          </button>
        ) : (
          <span className="ks-tool-file" title={shown}>
            {name}
          </span>
        )}
        <DiffCounts stats={stats} />
      </div>
      {children}
    </div>
  )
}
