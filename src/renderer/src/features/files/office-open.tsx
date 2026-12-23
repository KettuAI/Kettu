// The bar over an Office file in the Files pane: it says the preview is read-only and opens the
// file as a document, slides or sheet artifact linked to it, which saves back to the file. Its
// card counts what the file holds and what will be converted or left out, as the host reads it.

import { useEffect, useState } from 'react'
import { Alert02Icon, Tick02Icon, ViewIcon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import {
  OFFICE_TYPES,
  type OfficeFormat,
  type OfficeLoss,
  type OfficeSummary,
} from '@shared/artifact-office-file'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { lossItems } from '@renderer/features/artifacts/save-back'
import { errorCode, errorMessage, host, learnArtifactHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { artifactsChanged, useArtifactsStore } from '@renderer/stores/artifacts'
import { openArtifactTab } from '@renderer/stores/view'
import { nameOf } from './paths'
import './office-open.css'

export function OfficeOpenBar({
  projectPath,
  panel,
  path,
  format,
}: {
  projectPath: string
  panel: string
  /** Relative to the project. */
  path: string
  format: OfficeFormat
}) {
  const { t, i18n } = useTranslation(['files', 'common'])
  const kind = OFFICE_TYPES[format]
  const kindName = t(`office.kind.${kind}`)
  const file = nameOf(path)
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'ask' | 'sync'>('ask')
  const [busy, setBusy] = useState(false)
  const linked = useArtifactsStore((s) =>
    s.list?.find(
      (artifact) => artifact.project === projectPath && artifact.officeFile?.path === path,
    ),
  )
  const summary = useOfficeSummary(open, projectPath, path)
  const refused = summary !== 'reading' && summary !== null && 'refused' in summary
  const incomplete =
    summary !== 'reading' && summary !== null && 'lost' in summary && !!summary.lost?.length
  const rows =
    summary === 'reading'
      ? null
      : refused
        ? { keeps: [], loses: [t('office.failed', { file, reason: summary.refused })] }
        : summary
          ? summaryRows(t, i18n.language, summary)
          : {
              keeps: t(`office.keeps.${format}`, { returnObjects: true }) as readonly string[],
              loses: [t(`office.loses.${format}`)],
            }

  const openNew = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const { id } = await host('artifacts.openOfficeFile', {
        projectPath,
        path,
        sync: mode === 'sync' && !incomplete,
      })
      learnArtifactHost(id, hostOfPath(projectPath))
      artifactsChanged(hostOfPath(projectPath))
      setOpen(false)
      openArtifactTab(panel, id, { preview: false })
    } catch (error) {
      toast(
        errorCode(error) === 'unknown_method'
          ? t('office.outdated', { file })
          : t('office.failed', { file, reason: errorMessage(error) }),
        undefined,
        { tone: 'warning' },
      )
    } finally {
      setBusy(false)
    }
  }

  const mark = (size: number) => (
    <span className="kp-office__mark" data-kind={kind} style={{ width: size, height: size }}>
      <Glyph icon={KIND_ICON[kind]} size={size <= 16 ? 10 : 13} />
    </span>
  )

  return (
    <div className="kp-office">
      {format !== 'csv' && (
        <span className="kp-office__ro">
          <Glyph icon={ViewIcon} size={13} />
          {t('office.readOnly')}
        </span>
      )}
      <span className="kp-office__hint">
        {format === 'csv'
          ? t('office.hintCsv')
          : t(format === 'docx' || format === 'pptx' ? 'office.hintSelect' : 'office.hint', {
              kind: kindName,
            })}
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button size="sm" className="kp-office__open">
              {mark(16)}
              {t('office.open', { kind: kindName })}
            </Button>
          }
        />
        <PopoverContent align="end" className="kp-office__pop">
          <div className="kp-office__head">
            {mark(22)}
            <div>
              <b>{t('office.title', { file, kind: t(`office.kindTitle.${kind}`) })}</b>
              <span>{t('office.lead')}</span>
            </div>
          </div>
          {rows ? (
            <div className="kp-office__list">
              {rows.keeps.map((line) => (
                <div key={line}>
                  <Glyph icon={Tick02Icon} size={14} />
                  {line}
                </div>
              ))}
              {rows.loses.map((line) => (
                <div key={line} data-warn="">
                  <Glyph icon={Alert02Icon} size={14} />
                  {line}
                </div>
              ))}
            </div>
          ) : (
            <div
              className="kp-office__list"
              aria-busy="true"
              aria-label={t('office.count.reading')}
            >
              <Skeleton className="h-3.5 w-4/5" />
              <Skeleton className="h-3.5 w-3/5" />
              <Skeleton className="h-3.5 w-2/3" />
            </div>
          )}
          {incomplete ? (
            <p className="kp-office__already">{t('office.incomplete', { file })}</p>
          ) : (
            !refused && (
              <>
                <div className="kp-office__q">{t('office.whenSaving')}</div>
                <SegmentedControl
                  aria-label={t('office.whenSaving')}
                  variant="tray"
                  size="sm"
                  fullWidth
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: 'ask', label: t('office.ask') },
                    { value: 'sync', label: t('office.sync') },
                  ]}
                />
              </>
            )
          )}
          {linked && (
            <p className="kp-office__already">{t('office.already', { title: linked.title })}</p>
          )}
          <div className="kp-office__foot">
            {linked ? (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || refused}
                  onClick={() => void openNew()}
                >
                  {busy ? t('office.opening') : t('office.openAgain')}
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    setOpen(false)
                    openArtifactTab(panel, linked.id, { preview: false })
                  }}
                >
                  {t('office.openExisting')}
                </Button>
              </>
            ) : (
              <>
                <Button variant="outline" size="sm" onClick={() => setOpen(false)}>
                  {t('common:actions.cancel')}
                </Button>
                <Button size="sm" disabled={busy || refused} onClick={() => void openNew()}>
                  {busy ? t('office.opening') : t('office.open', { kind: kindName })}
                </Button>
              </>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}

/** Why the host would not open the file. */
interface Refused {
  refused: string
}

/**
 * What the host counted in the file, read each time the card opens since the file may have
 * changed, or why it cannot be opened; null when the host could not count it, which an older host
 * cannot.
 */
function useOfficeSummary(
  open: boolean,
  projectPath: string,
  path: string,
): OfficeSummary | Refused | 'reading' | null {
  const [state, setState] = useState<{
    key: string
    summary: OfficeSummary | Refused | null
  } | null>(null)
  const key = `${projectPath}\0${path}`
  useEffect(() => {
    if (!open) return
    let current = true
    host('artifacts.officeSummary', { projectPath, path }).then(
      (summary) => current && setState({ key, summary }),
      (error: unknown) =>
        current &&
        setState({
          key,
          summary: errorCode(error) === 'invalid_params' ? { refused: errorMessage(error) } : null,
        }),
    )
    return () => {
      current = false
      setState(null)
    }
  }, [open, projectPath, path, key])
  return state?.key === key ? state.summary : 'reading'
}

type CountKey =
  | 'headings'
  | 'tables'
  | 'pictures'
  | 'slides'
  | 'sheets'
  | 'merges'
  | 'charts'
  | 'rows'
  | 'columns'
  | 'docxDropped'
  | 'docxComments'
  | 'pptxNotes'
  | 'pptxAsPictures'
  | 'pptxAsTables'
  | 'pptxDropped'
  | 'xlsxDroppedCharts'
  | 'xlsxDroppedPictures'
  | 'xlsxHidden'

/** The most lines the card gives what is left out. */
const LOSS_LINES = 5

/** The card's lines for what comes in and for what is converted or left out. */
function summaryRows(
  t: TFunction<['files', 'common']>,
  language: string,
  summary: OfficeSummary,
): { keeps: string[]; loses: string[] } {
  const list = new Intl.ListFormat(language, { type: 'conjunction' })
  const n = (key: CountKey, count: number) => t(`office.count.${key}`, { count })
  const keeps: string[] = []
  const loses: string[] = []
  const lose = (key: CountKey, count: number) => {
    if (count > 0) loses.push(n(key, count))
  }
  const leaveOut = (lost: readonly OfficeLoss[]) => {
    const items = lossItems(lost)
    // The card stays short: past a few lines, the rest share one.
    const lines = items.length > LOSS_LINES ? items.slice(0, LOSS_LINES - 1) : items
    const rest = items.slice(lines.length)
    for (const item of [...lines, ...(rest.length > 0 ? [list.format(rest)] : [])]) {
      loses.push(t('office.count.leftOut', { item }))
    }
  }
  switch (summary.format) {
    case 'docx':
      {
        const parts = (['headings', 'tables', 'pictures'] as const)
          .filter((key) => summary[key] > 0)
          .map((key) => n(key, summary[key]))
        if (parts.length > 0) keeps.push(list.format(parts))
      }
      keeps.push(t('office.count.docxText'))
      lose('docxDropped', summary.droppedPictures)
      if (summary.headers) loses.push(t('office.count.docxHeaders'))
      lose('docxComments', summary.comments)
      if (summary.changes) loses.push(t('office.count.docxChanges'))
      loses.push(t('office.count.docxStyles'))
      break
    case 'pptx':
      keeps.push(
        t('office.count.pptxKeeps', {
          items: list.format([
            n('slides', summary.slides),
            ...(summary.pictures > 0 ? [n('pictures', summary.pictures)] : []),
          ]),
        }),
      )
      if (summary.notes > 0) keeps.push(n('pptxNotes', summary.notes))
      lose('pptxAsPictures', summary.asPictures)
      lose('pptxAsTables', summary.asTables)
      lose('pptxDropped', summary.dropped)
      loses.push(t('office.count.pptxRest'))
      break
    case 'xlsx':
      keeps.push(
        t('office.count.xlsxKeeps', { sheets: n('sheets', summary.sheets) }),
        summary.merges > 0
          ? t('office.count.xlsxMerges', { merges: n('merges', summary.merges) })
          : t('office.count.xlsxLayout'),
      )
      if (summary.charts > 0) {
        keeps.push(t('office.count.xlsxCharts', { charts: n('charts', summary.charts) }))
      }
      if (summary.lost) {
        leaveOut(summary.lost)
        lose('xlsxHidden', summary.hiddenSheets ?? 0)
        loses.push(t('office.count.xlsxLooks'))
      } else {
        // An older host counts these alone.
        lose('xlsxDroppedCharts', summary.droppedCharts)
        lose('xlsxDroppedPictures', summary.droppedPictures)
        loses.push(t('office.count.xlsxRest'))
      }
      break
    case 'csv':
      keeps.push(
        t('office.count.csvKeeps', {
          rows: n('rows', summary.rows),
          columns: n('columns', summary.columns),
        }),
      )
      leaveOut(summary.lost ?? [])
      loses.push(t('office.loses.csv'))
      break
  }
  return { keeps, loses }
}
