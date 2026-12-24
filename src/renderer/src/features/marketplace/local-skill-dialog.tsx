// Local folder skill pre-flight confirmation dialog (#4027, #7434) and external skill conflict
// comparison dialog.

import { useEffect, useId, useMemo, useState, type FormEvent } from 'react'
import { Alert02Icon, File01Icon, Shield01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  commonParentFolder,
  previewLocalSkillBatch,
  relativeSkillFolderLabel,
  runLocalSkillBatchInstall,
  withGivenName,
  withGivenNames,
  type LocalSkillBatchItemOutcome,
  type LocalSkillBatchPreviewSummary,
  type LocalSkillBatchStrategy,
} from '@shared/local-skill-batch'
import {
  skillNameProblem,
  type ExternalSkillConflictStrategy,
  type LocalSkillPreview,
  type SkillNameProblem,
} from '@shared/marketplace'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { toast } from '@renderer/components/ui/toast'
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

/** Where each skill of a `.zip` is in it, by the folder it was unpacked to. */
type SkillSources = ReadonlyMap<string, string | undefined>

const NO_SOURCES: SkillSources = new Map()

/** Pre-flight confirmation dialog for single or batch local skill folder installs. */
export function LocalSkillPreviewDialog({
  folders,
  sources = NO_SOURCES,
  onClose,
  onAdded,
}: {
  folders: readonly string[]
  sources?: SkillSources
  onClose: () => void
  onAdded?: () => void
}) {
  const [busy, setBusy] = useState(false)
  const open = folders.length > 0
  const singleFolder = folders.length === 1 ? folders[0]! : null

  return (
    <Dialog
      protected
      surface="install"
      open={open}
      onOpenChange={(nextOpen) => !nextOpen && !busy && onClose()}
    >
      <SettingsDialogContent>
        {singleFolder !== null && (
          <LocalSkillPreviewBody
            key={singleFolder}
            folder={singleFolder}
            source={sources.get(singleFolder) ?? singleFolder}
            onClose={onClose}
            onAdded={onAdded}
            onBusyChange={setBusy}
          />
        )}
        {folders.length > 1 && (
          <LocalSkillBatchPreviewBody
            key={folders.join('\0')}
            folders={folders}
            sources={sources}
            onClose={onClose}
            onAdded={onAdded}
            onBusyChange={setBusy}
          />
        )}
      </SettingsDialogContent>
    </Dialog>
  )
}

const NAME_NOTES = {
  empty: 'nameEmpty',
  length: 'nameLength',
  characters: 'nameCharacters',
  reserved: 'nameReserved',
} as const satisfies Record<SkillNameProblem, string>

/** Asks for the name of a skill none could be made for, and says at once what is wrong with it. */
function SkillNameField({
  value,
  onChange,
  disabled,
  autoFocus,
}: {
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  autoFocus?: boolean
}) {
  const { t } = useTranslation('marketplace')
  const id = useId()
  const problem = skillNameProblem(value.trim())
  const wrong = problem !== null && problem !== 'empty'
  return (
    <div className="kettu-sd__field">
      <label className="k-mkt-values__label" htmlFor={id}>
        {t('skills.localPreview.nameLabel')}
      </label>
      <Input
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        autoFocus={autoFocus}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        className="font-mono"
        placeholder="my-skill"
        aria-invalid={wrong || undefined}
        aria-describedby={`${id}-note`}
      />
      <p id={`${id}-note`} className={wrong ? 'kettu-sd__error' : 'kettu-sd__hint'} role="status">
        {problem === null
          ? t('skills.localPreview.installsAs', { name: value.trim() })
          : t(`skills.localPreview.${NAME_NOTES[problem]}`)}
      </p>
    </div>
  )
}

function LocalSkillPreviewBody({
  folder,
  source,
  onClose,
  onAdded,
  onBusyChange,
}: {
  folder: string
  source: string
  onClose: () => void
  onAdded?: () => void
  onBusyChange: (busy: boolean) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const [read, setRead] = useState<LocalSkillPreview | null>(null)
  const [givenName, setGivenName] = useState('')
  const kept = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const preview = useMemo(
    () => read && withGivenName(read, givenName, kept),
    [read, givenName, kept],
  )
  const unnamed = preview !== null && preview.name === ''
  const [error, setError] = useState<string | null>(null)
  const [agents, setAgents] = useState<AgentChoice>('all')
  const [busy, setBusy] = useState(false)

  useEffect(() => () => onBusyChange(false), [onBusyChange])

  useEffect(() => {
    let live = true
    scope
      .request('market.previewLocalSkill', { path: folder })
      .then((res) => live && setRead(res))
      .catch((err: unknown) => live && setError(errorMessage(err)))
    return () => {
      live = false
    }
  }, [scope, folder])

  const submit = async (event: FormEvent, strategy?: ExternalSkillConflictStrategy) => {
    event.preventDefault()
    if (!preview || unnamed || busy) return
    setBusy(true)
    onBusyChange(true)
    try {
      // Enter in the name field must not choose between the two for the user.
      if (preview.conflict && !strategy) return
      if (strategy || preview.needsName) {
        const res = await importExternalSkillAction(scope, {
          path: preview.path,
          agents,
          conflict: strategy ?? 'check',
          ...(preview.needsName ? { newName: preview.name } : {}),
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
      onBusyChange(false)
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('skills.localPreview.title')}>
        <code className="k-mkt-mono">{homeShort(source)}</code>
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
              <b>{preview.displayName ?? preview.name}</b>
              {preview.displayName && !preview.needsName && (
                <small>{t('skills.localPreview.installsAs', { name: preview.name })}</small>
              )}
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
            {preview.needsName && (
              <SkillNameField value={givenName} onChange={setGivenName} disabled={busy} autoFocus />
            )}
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
            {!scope.forBot && (
              <div className="kettu-sd__field">
                <span className="k-mkt-values__label">{t('install.useIn')}</span>
                <AgentPicker
                  value={agents}
                  onChange={setAgents}
                  label={t('install.useIn')}
                  forSkills
                />
              </div>
            )}
          </>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" disabled={busy} />}>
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
          <SetButton
            size="md"
            variant="primary"
            type="submit"
            loading={busy}
            disabled={!preview || unnamed}
          >
            {t('install.submit')}
          </SetButton>
        )}
      </SettingsDialogFooter>
    </form>
  )
}

function LocalSkillBatchPreviewBody({
  folders,
  sources,
  onClose,
  onAdded,
  onBusyChange,
}: {
  folders: readonly string[]
  sources: SkillSources
  onClose: () => void
  onAdded?: () => void
  onBusyChange: (busy: boolean) => void
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const [read, setRead] = useState<LocalSkillBatchPreviewSummary | null>(null)
  const [givenNames, setGivenNames] = useState<Record<string, string>>({})
  const kept = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const [checkProgress, setCheckProgress] = useState({ done: 0, total: folders.length })
  const [agents, setAgents] = useState<AgentChoice>('all')
  const [busy, setBusy] = useState(false)
  const [activeAction, setActiveAction] = useState<LocalSkillBatchStrategy | 'install' | null>(null)
  const [installingFolder, setInstallingFolder] = useState<string | null>(null)
  const [installProgress, setInstallProgress] = useState<{ current: number; total: number } | null>(
    null,
  )
  const [outcomesByFolder, setOutcomesByFolder] = useState<
    Record<string, LocalSkillBatchItemOutcome>
  >({})
  const [hasRun, setHasRun] = useState(false)
  // Once it has run, the skills this batch added are in the settings and would clash with it.
  const [keptBefore] = useState(kept)
  const summary = useMemo(
    () => read && withGivenNames(read, givenNames, hasRun || busy ? keptBefore : kept),
    [read, givenNames, hasRun, busy, keptBefore, kept],
  )

  useEffect(() => () => onBusyChange(false), [onBusyChange])

  useEffect(() => {
    let live = true
    void previewLocalSkillBatch(
      folders,
      (folder) => scope.request('market.previewLocalSkill', { path: folder }),
      {
        formatError: errorMessage,
        onProgress: (done, total) => {
          if (live) setCheckProgress({ done, total })
        },
      },
    ).then((result) => {
      if (live) setRead(result)
    })
    return () => {
      live = false
    }
  }, [scope, folders])

  const parentDir = useMemo(() => commonParentFolder(folders), [folders])
  const shownParent = useMemo(
    () => commonParentFolder(folders.map((folder) => sources.get(folder) ?? folder)),
    [folders, sources],
  )
  const readyItems = useMemo(() => summary?.readyItems ?? [], [summary])
  const errorItems = useMemo(() => summary?.errorItems ?? [], [summary])

  const pendingItems = useMemo(
    () => readyItems.filter((item) => outcomesByFolder[item.folder]?.status !== 'installed'),
    [readyItems, outcomesByFolder],
  )

  // Every skill has a name before any goes in, so none is left behind unnoticed.
  const unnamed = pendingItems.some((item) => item.preview?.name === '')

  const installedCountTotal = useMemo(
    () => Object.values(outcomesByFolder).filter((item) => item.status === 'installed').length,
    [outcomesByFolder],
  )

  const failedOutcomes = useMemo(
    () => Object.values(outcomesByFolder).filter((item) => item.status === 'failed'),
    [outcomesByFolder],
  )

  const hasConflictFailure = failedOutcomes.some((item) => item.reason === 'conflict')

  const previouslyInstalledNames = useMemo(() => {
    const names = new Set<string>()
    for (const outcome of Object.values(outcomesByFolder)) {
      if (outcome.status === 'installed') {
        names.add(outcome.originalName)
        names.add(outcome.installedName)
      }
    }
    return names
  }, [outcomesByFolder])

  const showConflictChoices =
    (!hasRun && (summary?.existingConflictCount ?? 0) > 0) || (hasRun && hasConflictFailure)

  const submit = async (event: FormEvent, chosenStrategy?: LocalSkillBatchStrategy) => {
    event.preventDefault()
    if (!summary || busy || unnamed || pendingItems.length === 0) return
    // Enter in a name field must not choose for the user how to settle a conflict.
    if (showConflictChoices && !chosenStrategy) return

    setBusy(true)
    onBusyChange(true)
    setActiveAction(chosenStrategy ?? 'install')
    setInstallProgress({ current: 0, total: pendingItems.length })

    try {
      const effectiveStrategy =
        chosenStrategy ??
        (!hasRun && summary.existingConflictCount === 0 && summary.batchDuplicateCount > 0
          ? 'rename'
          : undefined)

      const result = await runLocalSkillBatchInstall({
        items: pendingItems,
        agents,
        chosenStrategy: effectiveStrategy,
        previouslyInstalledOriginalNames: previouslyInstalledNames,
        importSkill: async (request) => {
          let failureMessage: string | null = null
          const res = await importExternalSkillAction(scope, request, {
            silent: true,
            silentError: true,
            onError: (message) => {
              failureMessage = message
            },
          })
          if (res === null) {
            throw new Error(failureMessage ?? t('skills.localPreview.installFailedGeneric'))
          }
          return res
        },
        formatError: errorMessage,
        formatConflictError: (name, origin) =>
          t('skills.localPreview.unexpectedConflict', { name, from: origin }),
        onItemStart: (folder, index, total) => {
          setInstallingFolder(folder)
          setInstallProgress({ current: index + 1, total })
        },
        onItemDone: (outcome) => {
          setOutcomesByFolder((prev) => ({ ...prev, [outcome.folder]: outcome }))
        },
      })

      setHasRun(true)
      if (result.installedCount > 0) {
        void scope.useMarketplaceStore.getState().loadSkills(false, true)
        onAdded?.()
      }

      const totalInstalledAfterRun = installedCountTotal + result.installedCount
      const totalFailedAfterRun = pendingItems.length - result.installedCount + errorItems.length

      if (result.failedCount === 0 && errorItems.length === 0) {
        toast(
          t('skills.localPreview.batchInstalled', { count: totalInstalledAfterRun }),
          undefined,
          { tone: 'success' },
        )
        onClose()
      } else if (totalInstalledAfterRun > 0 && totalFailedAfterRun > 0) {
        toast(
          t('skills.localPreview.batchPartial', {
            installed: totalInstalledAfterRun,
            failed: totalFailedAfterRun,
          }),
          undefined,
          { tone: 'warning' },
        )
      } else if (result.failedCount > 0) {
        toast(t('skills.localPreview.batchFailed', { count: result.failedCount }), undefined, {
          tone: 'warning',
        })
      }
    } finally {
      setInstallingFolder(null)
      setInstallProgress(null)
      setActiveAction(null)
      setBusy(false)
      onBusyChange(false)
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <SettingsDialogHeader title={t('skills.localPreview.batchTitle', { count: folders.length })}>
        {shownParent ? (
          <code className="k-mkt-mono">{homeShort(shownParent)}</code>
        ) : (
          t('skills.localPreview.batchSubtitle')
        )}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {!summary && (
          <p className="k-pub-checking" role="status">
            <TurnDots phase="working" />
            {t('skills.localPreview.checkingBatch', {
              done: checkProgress.done,
              total: checkProgress.total,
            })}
          </p>
        )}
        {summary && (
          <>
            <div className="k-v2-batch-summary">
              {readyItems.length > 0 && (
                <span className="k-mkt-values__label">
                  {t('skills.localPreview.batchSummary', {
                    count: readyItems.length,
                    files: summary.totalFiles,
                    size: bytes(summary.totalBytes),
                  })}
                </span>
              )}
              {errorItems.length > 0 && (
                <div className="k-mkt-warn" role="alert">
                  <Icon icon={Alert02Icon} size={14} />
                  <span>
                    {t('skills.localPreview.batchPreviewErrors', { count: errorItems.length })}
                  </span>
                </div>
              )}
            </div>

            <div className="k-v2-batch-skills">
              {summary.items.map((item) => {
                const outcome = outcomesByFolder[item.folder]
                const isInstalling = installingFolder === item.folder
                const label = relativeSkillFolderLabel(item.folder, parentDir)
                const title = item.preview ? (item.preview.displayName ?? item.preview.name) : label
                return (
                  <div
                    key={item.folder}
                    className="k-v2-batch-skills__row"
                    data-invalid={
                      item.status === 'error' || outcome?.status === 'failed' || undefined
                    }
                  >
                    <div className="k-v2-batch-skills__head">
                      <span className="k-v2-batch-skills__name">
                        <b>{title}</b>
                        {label !== title && <code className="k-mkt-mono">{label}</code>}
                      </span>
                      <span className="k-v2-batch-skills__tags">
                        {isInstalling && (
                          <span className="mx-tag" data-tone="blue">
                            {t('skills.localPreview.statusInstalling')}
                          </span>
                        )}
                        {!isInstalling && outcome?.status === 'installed' && (
                          <span className="mx-tag" data-tone="success">
                            {outcome.renamed
                              ? t('skills.localPreview.statusRenamed', {
                                  name: outcome.installedName,
                                })
                              : outcome.replaced
                                ? t('skills.localPreview.statusReplaced')
                                : t('skills.localPreview.statusInstalled')}
                          </span>
                        )}
                        {!isInstalling && outcome?.status === 'failed' && (
                          <span className="mx-tag" data-tone="warn">
                            {t('skills.localPreview.statusFailed')}
                          </span>
                        )}
                        {!isInstalling && !outcome && item.status === 'error' && (
                          <span className="mx-tag" data-tone="warn">
                            {t('skills.localPreview.statusFailed')}
                          </span>
                        )}
                        {!isInstalling &&
                          !outcome &&
                          item.status === 'ready' &&
                          (item.conflictKind === 'existing' || item.conflictKind === 'both') && (
                            <span className="mx-tag" data-tone="warn">
                              {t('skills.conflict.sameNameTag')}
                            </span>
                          )}
                        {!isInstalling &&
                          !outcome &&
                          item.status === 'ready' &&
                          (item.conflictKind === 'batch-duplicate' ||
                            item.conflictKind === 'both') && (
                            <span className="mx-tag" data-tone="warn">
                              {t('skills.localPreview.duplicateNameTag')}
                            </span>
                          )}
                      </span>
                    </div>
                    {item.preview && (
                      <div className="k-v2-batch-skills__meta">
                        <span>
                          {t('skills.localPreview.itemFiles', {
                            count: item.preview.files.length,
                          })}{' '}
                          · {bytes(item.totalBytes)}
                        </span>
                        {item.preview.description && (
                          <span className="k-v2-batch-skills__desc">
                            {item.preview.description}
                          </span>
                        )}
                      </div>
                    )}
                    {item.preview?.displayName && !item.preview.needsName && (
                      <div className="k-v2-batch-skills__meta">
                        <span>
                          {t('skills.localPreview.installsAs', { name: item.preview.name })}
                        </span>
                      </div>
                    )}
                    {item.preview?.needsName && outcome?.status !== 'installed' && (
                      <SkillNameField
                        value={givenNames[item.folder] ?? ''}
                        onChange={(value) =>
                          setGivenNames((prev) => ({ ...prev, [item.folder]: value }))
                        }
                        disabled={busy}
                      />
                    )}
                    {(item.error || outcome?.status === 'failed') && (
                      <p className="k-v2-batch-skills__error" role="alert" data-selectable="">
                        {outcome?.status === 'failed' ? outcome.error : item.error}
                      </p>
                    )}
                  </div>
                )
              })}
            </div>

            {summary.uniqueAllowedTools.length > 0 && (
              <div className="k-mkt-install__runs">
                <Icon icon={Shield01Icon} size={13} />
                <span>
                  <small>{t('skill.toolsShort')}</small>
                  <code className="k-mkt-mono">{summary.uniqueAllowedTools.join(', ')}</code>
                </span>
              </div>
            )}

            {!hasRun && summary.hasAnyConflict && (
              <div className="k-mkt-warn" role="alert">
                <Icon icon={Alert02Icon} size={14} />
                <span>
                  {summary.existingConflictCount > 0 && summary.batchDuplicateCount > 0
                    ? t('skills.localPreview.batchConflictBoth', {
                        existing: summary.existingConflictCount,
                        duplicates: summary.batchDuplicateCount,
                      })
                    : summary.existingConflictCount > 0
                      ? t('skills.localPreview.batchConflictExisting', {
                          count: summary.existingConflictCount,
                        })
                      : t('skills.localPreview.batchConflictDuplicate', {
                          count: summary.batchDuplicateCount,
                        })}
                </span>
              </div>
            )}

            {!scope.forBot && readyItems.length > 0 && pendingItems.length > 0 && (
              <div className="kettu-sd__field">
                <span className="k-mkt-values__label">{t('install.useIn')}</span>
                <AgentPicker
                  value={agents}
                  onChange={setAgents}
                  label={t('install.useIn')}
                  forSkills
                />
              </div>
            )}
          </>
        )}
      </SettingsDialogBody>
      <SettingsDialogFooter
        start={
          installProgress ? (
            <span className="k-v2-batch-progress" role="status">
              <TurnDots phase="working" />
              <span>
                {t('skills.localPreview.installingBatch', {
                  current: installProgress.current,
                  total: installProgress.total,
                })}
              </span>
            </span>
          ) : undefined
        }
      >
        {hasRun && pendingItems.length === 0 ? (
          <SetButton size="md" variant="primary" onClick={onClose}>
            {t('common:actions.done')}
          </SetButton>
        ) : (
          <>
            <DialogClose render={<SetButton size="md" variant="ghost" disabled={busy} />}>
              {hasRun ? t('common:actions.close') : t('common:actions.cancel')}
            </DialogClose>
            {showConflictChoices ? (
              <>
                <SetButton
                  size="md"
                  variant="secondary"
                  loading={busy && activeAction === 'rename'}
                  disabled={
                    !summary ||
                    unnamed ||
                    pendingItems.length === 0 ||
                    (busy && activeAction !== 'rename')
                  }
                  onClick={(event) => void submit(event, 'rename')}
                >
                  {t('skills.conflict.keepBoth')}
                </SetButton>
                <SetButton
                  size="md"
                  variant="primary"
                  loading={busy && activeAction === 'replace'}
                  disabled={
                    !summary ||
                    unnamed ||
                    pendingItems.length === 0 ||
                    (busy && activeAction !== 'replace')
                  }
                  onClick={(event) => void submit(event, 'replace')}
                >
                  {t('skills.conflict.replace')}
                </SetButton>
              </>
            ) : (
              <SetButton
                size="md"
                variant="primary"
                type="submit"
                loading={busy}
                disabled={!summary || unnamed || pendingItems.length === 0}
              >
                {hasRun
                  ? t('skills.localPreview.retryFailed', { count: pendingItems.length })
                  : t('skills.localPreview.installBatch', {
                      count: summary ? pendingItems.length : folders.length,
                    })}
              </SetButton>
            )}
          </>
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
