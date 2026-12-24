import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { DiffTabView } from '@shared/inline-diff-model'
import { TEXT_ENCODING_NAMES, type ShownDiffEncoding } from '@shared/text-encoding'
import { Button } from '@renderer/components/ui/button'
import { PaneEmpty } from '@renderer/features/shell/panel-button'
import { Lines, Notice } from './file-preview'

export type DiffNoticeView =
  | Exclude<DiffTabView, { kind: 'patch' | 'full' }>
  | { kind: 'whitespace' | 'empty-added' | 'empty-deleted' }

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

function Reason({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <PaneEmpty className="kp-diff-notice absolute inset-0" title={title}>
      {children}
    </PaneEmpty>
  )
}

/** What a diff that has no lines to draw says instead, in one line with one way on. */
export function DiffNotice({
  view,
  path,
  oldPath,
  listed,
  textless,
  encoding,
  onOpenFile,
  onShowWhitespace,
}: {
  view: DiffNoticeView
  path: string
  oldPath: string | null
  /** Whether the file is among the changed ones, as far as is known. */
  listed: boolean | null
  /** Neither side is a text, as for a submodule. */
  textless: boolean
  encoding?: ShownDiffEncoding
  onOpenFile?: () => void
  onShowWhitespace: () => void
}) {
  const { t } = useTranslation('files')
  const openFile: ReactNode = onOpenFile && (
    <Button variant="outline" size="sm" onClick={onOpenFile}>
      {t('diff.openFile')}
    </Button>
  )
  switch (view.kind) {
    case 'loading':
      return <Lines />
    case 'error':
      return <Notice title={t('diff.failed')} description={view.error} />
    case 'binary':
      return <Reason title={t('diff.binaryTitle')}>{openFile}</Reason>
    case 'too-large':
      return (
        <Reason
          title={t(
            view.reason === 'diff-too-large'
              ? 'diff.tooLargeDiffTitle'
              : view.reason === 'long-lines'
                ? 'diff.tooLargeLongLinesTitle'
                : 'diff.tooLargeTitle',
          )}
        >
          {openFile}
        </Reason>
      )
    case 'whitespace':
      return (
        <Reason title={t('diff.onlyWhitespace')}>
          <Button variant="outline" size="sm" onClick={onShowWhitespace}>
            {t('diff.showWhitespace')}
          </Button>
        </Reason>
      )
    case 'empty-added':
      return <Reason title={t('diff.emptyAdded')} />
    case 'empty-deleted':
      return <Reason title={t('diff.emptyDeleted')} />
    case 'same': {
      const { before, after } = encoding ?? {}
      if (before && after && before !== after) {
        return (
          <Reason
            title={t('diff.sameEncoding', {
              before: TEXT_ENCODING_NAMES[before],
              after: TEXT_ENCODING_NAMES[after],
            })}
          />
        )
      }
      if (oldPath) {
        // A file that only moved kept its name, so its folder is what tells the two apart.
        const from = nameOf(oldPath) === nameOf(path) ? oldPath : nameOf(oldPath)
        return <Reason title={t('diff.renamedSame', { name: from })} />
      }
      if (listed === false) return <Reason title={t('diff.sameTitle')} />
      return <Reason title={t(textless ? 'diff.noText' : 'diff.sameText')} />
    }
  }
}
