// 本地目录添加技能预检确认弹窗（#4027）与外部技能同名冲突比对弹窗（B-2）。

import { useEffect, useState, type FormEvent } from 'react'
import { Alert02Icon, File01Icon, Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ExternalSkillConflictStrategy, LocalSkillPreview } from '@shared/marketplace'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { importExternalSkillAction, installSkill, type AgentChoice } from './actions'
import { AgentPicker } from './install'
import { homeShort } from './model'

/** 本地文件夹添加技能前的预检确认弹窗（#4027）：绝不静默直接落盘。 */
export function LocalSkillPreviewDialog({
  folder,
  onClose,
  onAdded,
}: {
  folder: string | null
  onClose: () => void
  onAdded?: () => void
}) {
  return (
    <Dialog
      protected
      surface="install"
      open={folder !== null}
      onOpenChange={(open) => !open && onClose()}
    >
      <SettingsDialogContent>
        {folder && (
          <LocalSkillPreviewBody key={folder} folder={folder} onClose={onClose} onAdded={onAdded} />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

function LocalSkillPreviewBody({
  folder,
  onClose,
  onAdded,
}: {
  folder: string
  onClose: () => void
  onAdded?: () => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const [preview, setPreview] = useState<LocalSkillPreview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [agents, setAgents] = useState<AgentChoice>('all')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    scope
      .request('market.previewLocalSkill', { path: folder })
      .then((res) => live && setPreview(res))
      .catch((err: unknown) => live && setError(errorMessage(err)))
    return () => {
      live = false
    }
  }, [scope, folder])

  const submit = async (event: FormEvent, strategy?: ExternalSkillConflictStrategy) => {
    event.preventDefault()
    if (!preview || busy) return
    setBusy(true)
    try {
      if (preview.conflict && strategy) {
        const res = await importExternalSkillAction(scope, {
          path: preview.path,
          agents,
          conflict: strategy,
        })
        if (res?.status === 'imported') {
          onAdded?.()
          onClose()
        }
      } else {
        const ok = await installSkill(
          scope,
          { kind: 'local', path: preview.path },
          agents,
          `local:${preview.path}`,
        )
        if (ok) {
          onAdded?.()
          onClose()
        }
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('skills.localPreview.title')}>
        <code className="k-mkt-mono">{homeShort(folder)}</code>
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {!preview && !error && (
          <p className="k-pub-checking" role="status">
            <TurnDots phase="working" />
            {t('skills.localPreview.checking')}
          </p>
        )}
        {error && (
          <p role="alert" className="kettu-sd__error" data-selectable="">
            {error}
          </p>
        )}
        {preview && (
          <>
            <div className="k-mkt-install">
              <b>{preview.name}</b>
              <span>{preview.description}</span>
              {preview.license && (
                <small>
                  {t('skill.facts.license')}: {preview.license}
                </small>
              )}
              {preview.allowedTools.length > 0 && (
                <div className="k-mkt-install__runs">
                  <Icon icon={Shield01Icon} size={13} />
                  <span>
                    <small>{t('skill.toolsShort')}</small>
                    <code className="k-mkt-mono">{preview.allowedTools.join(', ')}</code>
                  </span>
                </div>
              )}
            </div>
            <div>
              <span className="k-mkt-values__label">
                {t('skills.localPreview.files', { count: preview.files.length })}
              </span>
              <div className="k-v2-preview-files">
                {preview.files.map((file) => (
                  <div key={file.path} className="k-v2-preview-files__row">
                    <span className="k-v2-skill-tree__file" title={file.path}>
                      <Icon icon={File01Icon} size={12} />
                      <code className="k-mkt-mono">{file.path}</code>
                    </span>
                    <span className="k-v2-skill-tree__size">{bytes(file.size)}</span>
                  </div>
                ))}
              </div>
            </div>
            {preview.conflict && (
              <div className="k-mkt-warn" role="alert">
                <Icon icon={Alert02Icon} size={14} />
                <span>
                  {t('skills.conflict.summary', {
                    name: preview.conflict.name,
                    from: preview.conflict.origin,
                  })}
                </span>
              </div>
            )}
            <div className="kettu-sd__field">
              <span className="k-mkt-values__label">{t('install.useIn')}</span>
              <AgentPicker
                value={agents}
                onChange={setAgents}
                label={t('install.useIn')}
                forSkills
              />
            </div>
          </>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        {preview?.conflict ? (
          <>
            <SetButton
              size="md"
              variant="secondary"
              disabled={busy}
              onClick={(event) => void submit(event, 'rename')}
            >
              {t('skills.conflict.keepBoth')}
            </SetButton>
            <SetButton
              size="md"
              variant="primary"
              loading={busy}
              onClick={(event) => void submit(event, 'replace')}
            >
              {t('skills.conflict.replace')}
            </SetButton>
          </>
        ) : (
          <SetButton size="md" variant="primary" type="submit" loading={busy} disabled={!preview}>
            {t('install.submit')}
          </SetButton>
        )}
      </SettingsDialogFooter>
    </form>
  )
}

/** 外部 Agent 技能导入遇到同名冲突时的比对确认弹窗。 */
export interface SkillConflictState {
  existing: {
    id: string
    name: string
    description: string
    origin: string
    skillMd: string
  }
  incoming: {
    name: string
    description: string
    path: string
    skillMd: string
  }
}

export function SkillConflictDialog({
  conflict,
  onClose,
  onResolve,
}: {
  conflict: SkillConflictState | null
  onClose: () => void
  onResolve: (strategy: 'replace' | 'rename') => Promise<void>
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const [busy, setBusy] = useState<'replace' | 'rename' | null>(null)
  const act = async (strategy: 'replace' | 'rename') => {
    setBusy(strategy)
    try {
      await onResolve(strategy)
      onClose()
    } finally {
      setBusy(null)
    }
  }
  return (
    <Dialog
      protected
      surface="install"
      open={conflict !== null}
      onOpenChange={(open) => !open && !busy && onClose()}
    >
      <SettingsDialogContent>
        {conflict && (
          <>
            <SettingsDialogHeader
              title={t('skills.conflict.title', { name: conflict.incoming.name })}
            >
              {t('skills.conflict.summary', {
                name: conflict.existing.name,
                from: conflict.existing.origin,
              })}
            </SettingsDialogHeader>
            <SettingsDialogBody>
              <div className="k-v2-conflict-grid">
                <div className="k-v2-conflict-col">
                  <b>{t('skills.conflict.existing')}</b>
                  <small className="k-mkt-mono">{conflict.existing.origin}</small>
                  <pre className="k-mkt-mono">{conflict.existing.skillMd}</pre>
                </div>
                <div className="k-v2-conflict-col">
                  <b>{t('skills.conflict.incoming')}</b>
                  <small className="k-mkt-mono">{homeShort(conflict.incoming.path)}</small>
                  <pre className="k-mkt-mono">{conflict.incoming.skillMd}</pre>
                </div>
              </div>
            </SettingsDialogBody>
            <SettingsDialogFooter>
              <DialogClose
                render={<SetButton size="md" variant="ghost" disabled={busy !== null} />}
              >
                {t('common:actions.cancel')}
              </DialogClose>
              <SetButton
                size="md"
                variant="secondary"
                loading={busy === 'rename'}
                disabled={busy !== null && busy !== 'rename'}
                onClick={() => void act('rename')}
              >
                {t('skills.conflict.keepBoth')}
              </SetButton>
              <SetButton
                size="md"
                variant="primary"
                loading={busy === 'replace'}
                disabled={busy !== null && busy !== 'replace'}
                onClick={() => void act('replace')}
              >
                {t('skills.conflict.replace')}
              </SetButton>
            </SettingsDialogFooter>
          </>
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}
