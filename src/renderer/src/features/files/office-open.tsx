// The bar over an Office file in the Files pane: it says the preview is read-only and opens the
// file as a document, slides or sheet artifact linked to it, which saves back to the file.

import { useState } from 'react'
import { Alert02Icon, Tick02Icon, ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { OFFICE_TYPES, type OfficeFormat } from '@shared/artifact-office-file'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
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
  const { t } = useTranslation(['files', 'common'])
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
  const keeps = t(`office.keeps.${format}`, { returnObjects: true }) as readonly string[]

  const openNew = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const { id } = await host('artifacts.openOfficeFile', {
        projectPath,
        path,
        sync: mode === 'sync',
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
          : t(format === 'docx' ? 'office.hintSelect' : 'office.hint', { kind: kindName })}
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
          <div className="kp-office__list">
            {keeps.map((line) => (
              <div key={line}>
                <Glyph icon={Tick02Icon} size={14} />
                {line}
              </div>
            ))}
            <div data-warn="">
              <Glyph icon={Alert02Icon} size={14} />
              {t(`office.loses.${format}`)}
            </div>
          </div>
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
          {linked && (
            <p className="kp-office__already">{t('office.already', { title: linked.title })}</p>
          )}
          <div className="kp-office__foot">
            {linked ? (
              <>
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void openNew()}>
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
                <Button size="sm" disabled={busy} onClick={() => void openNew()}>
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
