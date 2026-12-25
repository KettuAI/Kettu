// Local folder skill pre-flight confirmation dialog (#4027, #7434) and external skill conflict
// comparison dialog.

import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  Alert02Icon,
  File01Icon,
  FolderAddIcon,
  LicenseIcon,
  Shield01Icon,
  Tag01Icon,
} from '@hugeicons/core-free-icons'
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
import { toast } from '@renderer/components/ui/toast'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { importExternalSkillAction, installSkill, type AgentChoice } from './actions'
import {
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, MarketRing, MarketStatus, Tray, TrayLine } from './market-ui'
import { homeShort } from './model'
import { skillSubject } from './tile-art'
import { ItemTile } from './tiles'
import { ValueField } from './value-field'
import { AgentsLine } from './who-shelf'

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
    <MarketDialog
      surface="install"
      width={singleFolder === null ? 'wide' : 'form'}
      open={open}
      onOpenChange={(nextOpen) => !nextOpen && !busy && onClose()}
    >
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
    </MarketDialog>
  )
}

function Checking({ children }: { children: ReactNode }) {
  return (
    <p className="mkt-reading" role="status">
      <MarketRing />
      {children}
    </p>
  )
}

/** What the user has to know before it goes in, such as a skill of the same name. */
function Clash({ children }: { children: ReactNode }) {
  return (
    <div className="k-alert" data-tone="amber" role="alert">
      <Icon icon={Alert02Icon} size={16} />
      <div className="k-alert__body">
        <b>{children}</b>
      </div>
    </div>
  )
}

function ToolsLine({ tools }: { tools: readonly string[] }) {
  const { t } = useTranslation('marketplace')
  return (
    <TrayLine
      icon={Shield01Icon}
      title={t('get.skillSheet.toolsTitle')}
      line={<code>{tools.join(', ')}</code>}
    />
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
  const note = problem === null ? null : t(`skills.localPreview.${NAME_NOTES[problem]}`)
  return (
    <ValueField
      id={id}
      label={t('skills.localPreview.nameLabel')}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      autoFocus={autoFocus}
      autoCapitalize="off"
      placeholder="my-skill"
      hint={note ?? t('skills.localPreview.installsAs', { name: value.trim() })}
      error={problem !== null && problem !== 'empty' ? note : undefined}
    />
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
  const { t } = useTranslation('marketplace')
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

  const name = preview?.displayName ?? preview?.name
  return (
    <form onSubmit={(event) => void submit(event)}>
      <MarketDialogHead
        tile={
          preview?.name ? (
            <ItemTile subject={skillSubject(preview.name)} />
          ) : (
            <GlyphTile icon={FolderAddIcon} />
          )
        }
        title={name ? t('get.skillSheet.title', { name }) : t('skills.localPreview.title')}
        line={<code>{homeShort(source)}</code>}
      />
      <MarketDialogBody>
        {!preview && !error && <Checking>{t('skills.localPreview.checking')}</Checking>}
        <MarketDialogError>{error}</MarketDialogError>
        {preview && (
          <>
            {preview.description && <p>{preview.description}</p>}
            {preview.needsName && (
              <SkillNameField value={givenName} onChange={setGivenName} disabled={busy} autoFocus />
            )}
            {preview.conflict && (
              <Clash>
                {t('skills.conflict.summary', {
                  name: preview.conflict.name,
                  from: preview.conflict.origin,
                })}
              </Clash>
            )}
            <Tray>
              {preview.displayName && !preview.needsName && (
                <TrayLine icon={Tag01Icon} title={t('skill.side.agentsCallIt')}>
                  <code>{preview.name}</code>
                </TrayLine>
              )}
              {preview.license && (
                <TrayLine icon={LicenseIcon} title={t('market.facts.license')}>
                  <span>{preview.license}</span>
                </TrayLine>
              )}
              {preview.allowedTools.length > 0 && <ToolsLine tools={preview.allowedTools} />}
              {!scope.forBot && (
                <AgentsLine value={agents} forSkills disabled={busy} onChange={setAgents} />
              )}
            </Tray>
            <div>
              <div className="mkt-box__label">
                {t('skills.localPreview.files', { count: preview.files.length })}
              </div>
              <Tray className="mkt-lines--scroll">
                {preview.files.map((file) => (
                  <TrayLine key={file.path} icon={File01Icon} title={<code>{file.path}</code>}>
                    <span>{bytes(file.size)}</span>
                  </TrayLine>
                ))}
              </Tray>
            </div>
          </>
        )}
      </MarketDialogBody>
      <MarketDialogFoot>
        <MarketButton disabled={busy} onClick={onClose}>
          {t('market.do.cancel')}
        </MarketButton>
        {preview?.conflict ? (
          <>
            <MarketButton
              disabled={busy || unnamed}
              onClick={(event) => void submit(event, 'rename')}
            >
              {t('skills.conflict.keepBoth')}
            </MarketButton>
            <MarketButton
              look="main"
              busy={busy}
              disabled={unnamed}
              onClick={(event) => void submit(event, 'replace')}
            >
              {t('skills.conflict.replace')}
            </MarketButton>
          </>
        ) : (
          <MarketButton look="main" type="submit" busy={busy} disabled={!preview || unnamed}>
            {t('market.do.install')}
          </MarketButton>
        )}
      </MarketDialogFoot>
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
  const { t } = useTranslation('marketplace')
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

  const stateOf = (item: LocalSkillBatchPreviewSummary['items'][number]): ReactNode => {
    const outcome = outcomesByFolder[item.folder]
    if (installingFolder === item.folder) return <MarketRing />
    if (outcome?.status === 'installed') {
      return (
        <MarketStatus tone="ok">
          {outcome.renamed
            ? t('skills.localPreview.statusRenamed', { name: outcome.installedName })
            : outcome.replaced
              ? t('skills.localPreview.statusReplaced')
              : t('skills.localPreview.statusInstalled')}
        </MarketStatus>
      )
    }
    if (outcome?.status === 'failed' || item.status === 'error') {
      return <MarketStatus tone="warn">{t('skills.localPreview.statusFailed')}</MarketStatus>
    }
    const existing = item.conflictKind === 'existing' || item.conflictKind === 'both'
    const twice = item.conflictKind === 'batch-duplicate' || item.conflictKind === 'both'
    if (!existing && !twice) return null
    return (
      <MarketStatus tone="warn">
        {t(existing ? 'skills.conflict.sameNameTag' : 'skills.localPreview.duplicateNameTag')}
      </MarketStatus>
    )
  }

  const conflictWords = () => {
    const { existingConflictCount: existing, batchDuplicateCount: duplicates } = summary!
    if (existing > 0 && duplicates > 0) {
      return t('skills.localPreview.batchConflictBoth', { existing, duplicates })
    }
    return existing > 0
      ? t('skills.localPreview.batchConflictExisting', { count: existing })
      : t('skills.localPreview.batchConflictDuplicate', { count: duplicates })
  }

  const over = hasRun && pendingItems.length === 0
  return (
    <form onSubmit={(event) => void submit(event)}>
      <MarketDialogHead
        tile={<GlyphTile icon={FolderAddIcon} />}
        title={t('skills.localPreview.batchTitle', { count: folders.length })}
        line={
          shownParent ? (
            <code>{homeShort(shownParent)}</code>
          ) : (
            t('skills.localPreview.batchSubtitle')
          )
        }
      />
      <MarketDialogBody>
        {!summary && (
          <Checking>
            {t('skills.localPreview.checkingBatch', {
              done: checkProgress.done,
              total: checkProgress.total,
            })}
          </Checking>
        )}
        {summary && (
          <>
            {errorItems.length > 0 && (
              <Clash>
                {t('skills.localPreview.batchPreviewErrors', { count: errorItems.length })}
              </Clash>
            )}
            {!hasRun && summary.hasAnyConflict && <Clash>{conflictWords()}</Clash>}
            <div>
              {readyItems.length > 0 && (
                <div className="mkt-box__label">
                  {t('skills.localPreview.batchSummary', {
                    count: readyItems.length,
                    files: summary.totalFiles,
                    size: bytes(summary.totalBytes),
                  })}
                </div>
              )}
              <Tray className="mkt-lines--scroll">
                {summary.items.map((item) => {
                  const outcome = outcomesByFolder[item.folder]
                  const label = relativeSkillFolderLabel(item.folder, parentDir)
                  const { preview } = item
                  const title = preview ? (preview.displayName ?? preview.name) : label
                  const failure = outcome?.status === 'failed' ? outcome.error : item.error
                  const facts = [
                    label !== title ? label : null,
                    preview && t('skills.localPreview.itemFiles', { count: preview.files.length }),
                    preview && bytes(item.totalBytes),
                    preview?.displayName && !preview.needsName
                      ? t('skills.localPreview.installsAs', { name: preview.name })
                      : null,
                  ].filter(Boolean)
                  return (
                    <div key={item.folder}>
                      <TrayLine
                        icon={<ItemTile subject={skillSubject(preview?.name || label)} />}
                        title={title || label}
                        line={
                          failure ? (
                            <span role="alert" data-selectable="">
                              {failure}
                            </span>
                          ) : (
                            facts.join(' · ')
                          )
                        }
                      >
                        {stateOf(item)}
                      </TrayLine>
                      {preview?.needsName && outcome?.status !== 'installed' && (
                        <div className="mkt-line-in">
                          <SkillNameField
                            value={givenNames[item.folder] ?? ''}
                            onChange={(value) =>
                              setGivenNames((prev) => ({ ...prev, [item.folder]: value }))
                            }
                            disabled={busy}
                          />
                        </div>
                      )}
                    </div>
                  )
                })}
              </Tray>
            </div>
            {(summary.uniqueAllowedTools.length > 0 ||
              (!scope.forBot && pendingItems.length > 0)) && (
              <Tray>
                {summary.uniqueAllowedTools.length > 0 && (
                  <ToolsLine tools={summary.uniqueAllowedTools} />
                )}
                {!scope.forBot && pendingItems.length > 0 && (
                  <AgentsLine value={agents} forSkills disabled={busy} onChange={setAgents} />
                )}
              </Tray>
            )}
          </>
        )}
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          installProgress && (
            <em role="status">{t('skills.localPreview.installingBatch', installProgress)}</em>
          )
        }
      >
        {over ? (
          <MarketButton look="main" onClick={onClose}>
            {t('market.do.done')}
          </MarketButton>
        ) : (
          <>
            <MarketButton disabled={busy} onClick={onClose}>
              {t(hasRun ? 'market.do.close' : 'market.do.cancel')}
            </MarketButton>
            {showConflictChoices ? (
              (['rename', 'replace'] as const).map((strategy) => (
                <MarketButton
                  key={strategy}
                  look={strategy === 'replace' ? 'main' : 'plain'}
                  busy={busy && activeAction === strategy}
                  disabled={busy || !summary || unnamed || pendingItems.length === 0}
                  onClick={(event) => void submit(event, strategy)}
                >
                  {t(
                    strategy === 'rename' ? 'skills.conflict.keepBoth' : 'skills.conflict.replace',
                  )}
                </MarketButton>
              ))
            ) : (
              <MarketButton
                look="main"
                type="submit"
                busy={busy}
                disabled={!summary || unnamed || pendingItems.length === 0}
              >
                {hasRun
                  ? t('skills.localPreview.retryFailed', { count: pendingItems.length })
                  : t('skills.localPreview.installBatch', {
                      count: summary ? pendingItems.length : folders.length,
                    })}
              </MarketButton>
            )}
          </>
        )}
      </MarketDialogFoot>
    </form>
  )
}

/** A skill of the same name is here already: both, side by side, to keep one or both. */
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
  const { t } = useTranslation('marketplace')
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
  const side = (label: string, from: string, text: string) => (
    <div>
      <div className="mkt-box__label">
        {label}
        <i>{from}</i>
      </div>
      <pre className="mkt-code" data-selectable="">
        {text}
      </pre>
    </div>
  )
  return (
    <MarketDialog
      surface="install"
      width="broad"
      open={conflict !== null}
      onOpenChange={(open) => !open && !busy && onClose()}
    >
      {conflict && (
        <>
          <MarketDialogHead
            tile={<ItemTile subject={skillSubject(conflict.incoming.name)} />}
            title={t('skills.conflict.title', { name: conflict.incoming.name })}
            line={t('skills.conflict.summary', {
              name: conflict.existing.name,
              from: conflict.existing.origin,
            })}
          />
          <MarketDialogBody>
            <div className="mkt-sides">
              {side(
                t('skills.conflict.existing'),
                conflict.existing.origin,
                conflict.existing.skillMd,
              )}
              {side(
                t('skills.conflict.incoming'),
                homeShort(conflict.incoming.path),
                conflict.incoming.skillMd,
              )}
            </div>
          </MarketDialogBody>
          <MarketDialogFoot>
            <MarketButton disabled={busy !== null} onClick={onClose}>
              {t('market.do.cancel')}
            </MarketButton>
            <MarketButton
              busy={busy === 'rename'}
              disabled={busy === 'replace'}
              onClick={() => void act('rename')}
            >
              {t('skills.conflict.keepBoth')}
            </MarketButton>
            <MarketButton
              look="main"
              busy={busy === 'replace'}
              disabled={busy === 'rename'}
              onClick={() => void act('replace')}
            >
              {t('skills.conflict.replace')}
            </MarketButton>
          </MarketDialogFoot>
        </>
      )}
    </MarketDialog>
  )
}
