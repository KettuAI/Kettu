// Unified smart "+ Add" modal replacing nested kind choosers:
// 4 source tabs (GitHub Repository, Local Folder/File, MCP Server, Import from Agents)
// with automatic single/multi-package detection across plugins, themes, Skills, workflows, and MCPs.

import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Alert02Icon,
  Folder01Icon,
  InformationCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  MarketInspectGithubResult,
  MarketInspectItem,
  MarketInspectLocalResult,
} from '@shared/market-inspect'
import {
  SMART_ADD_KINDS,
  defaultSmartAddTab,
  preferredInspectKeys,
  type SmartAddKind,
  type SmartAddTab,
} from '@shared/marketplace-discover'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Textarea } from '@renderer/components/ui/textarea'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SetButton } from '@renderer/features/settings/controls'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
} from '@renderer/features/settings/settings-dialog'
import { errorMessage } from '@renderer/lib/host'
import { pageGlide } from '@renderer/lib/row-glide'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { releaseLocalItems } from './actions'
import { homeShort } from './model'
import {
  kettuPluginSubject,
  skillSubject,
  cardSubject,
  themeSubject,
  workflowSubject,
} from './tile-art'
import { ItemTile } from './tiles'

const glideItems = pageGlide('.mx-inspect-row:not(:disabled)')

export type { SmartAddKind, SmartAddTab }

export interface SmartAddDialogProps {
  open: boolean
  initialTab?: SmartAddTab
  initialKind?: SmartAddKind
  onOpenChange: (open: boolean) => void
  onInstallGithubItems: (items: MarketInspectItem[], canonicalUrl: string) => void
  onInstallLocalItems: (items: MarketInspectItem[]) => void
  onOpenMcpPaste: (initialText: string) => void
  onPickWebTheme?: () => void
  onPickWebWorkflow?: () => void
}

function InspectItemTile({ item }: { item: MarketInspectItem }) {
  if (item.kind === 'theme') {
    const bg = item.summary?.swatch?.bg
    const fg = item.summary?.swatch?.fg
    return (
      <span
        className="mx-inspect-swatch"
        style={bg || fg ? { background: bg, color: fg } : undefined}
        aria-hidden="true"
      >
        Aa
      </span>
    )
  }
  if (item.kind === 'agent-plugin') {
    return (
      <ItemTile subject={kettuPluginSubject({ name: item.slug ?? item.name })} size="compact" />
    )
  }
  if (item.kind === 'skill') {
    return <ItemTile subject={skillSubject(item.slug ?? item.name)} size="compact" />
  }
  if (item.kind === 'workflow') {
    return (
      <ItemTile
        subject={workflowSubject({ id: item.slug ?? item.name, source: 'github' })}
        size="compact"
      />
    )
  }
  if (item.kind === 'card') {
    return <ItemTile subject={cardSubject(item.slug ?? item.name)} size="compact" />
  }
  if (item.kind === 'avatar-pack') {
    return <ItemTile subject={themeSubject(item.slug ?? item.name)} size="compact" />
  }
  return (
    <ItemTile subject={{ kind: 'mcp', id: item.slug ?? item.name, brand: null }} size="compact" />
  )
}

function InspectRow({
  item,
  checked,
  selectable,
  devHint,
  onToggle,
}: {
  item: MarketInspectItem
  checked: boolean
  selectable: boolean
  devHint?: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('marketplace')
  const kindBadge = (() => {
    if (item.kind === 'agent-plugin') {
      if (devHint) return t('redesign.smartAdd.kindPluginDev')
      return item.summary?.script ? t('redesign.smartAdd.kindPluginScript') : t('kind.plugin')
    }
    if (item.kind === 'theme') {
      return item.summary?.format === 2 ? t('redesign.smartAdd.kindThemeV2') : t('kind.theme')
    }
    if (item.kind === 'skill') return t('kind.skill')
    if (item.kind === 'workflow') return t('kind.workflow')
    if (item.kind === 'avatar-pack') return t('kind.avatarPack')
    if (item.kind === 'card') return t('kind.card')
    return t('kind.mcp')
  })()

  const summaryBits: string[] = []
  if (item.subpath) summaryBits.push(item.subpath)
  else if (item.localPath) summaryBits.push(homeShort(item.unpackedFrom ?? item.localPath))

  if (item.valid && item.installName) {
    summaryBits.push(t('skills.localPreview.installsAs', { name: item.installName }))
  }

  const problem = item.valid ? null : item.problem
  if (problem) {
    // Shown in full under the row instead.
  } else if (item.kind === 'agent-plugin' && item.summary) {
    if (item.summary.tools) {
      summaryBits.push(t('redesign.smartAdd.summaryTools', { count: item.summary.tools }))
    }
    if (item.summary.views) {
      summaryBits.push(t('redesign.smartAdd.summaryViews', { count: item.summary.views }))
    }
    if (item.summary.permissions && item.summary.permissions.length > 0) {
      summaryBits.push(
        t('redesign.smartAdd.summaryPerms', { count: item.summary.permissions.length }),
      )
    }
    if (devHint) {
      summaryBits.push(t('redesign.smartAdd.devHint'))
    }
  } else if (item.kind === 'theme' && item.summary) {
    if (item.summary.modes?.length === 2) {
      summaryBits.push(t('themes.modesBoth'))
    } else if (item.summary.modes?.[0]) {
      summaryBits.push(t(`themes.modeOnly.${item.summary.modes[0]}`))
    }
    if (item.summary.options) {
      summaryBits.push(t('redesign.smartAdd.summaryOptions', { count: item.summary.options }))
    }
    if (item.summary.hasFonts) {
      summaryBits.push(t('redesign.smartAdd.summaryFonts'))
    }
  } else if (item.kind === 'workflow' && item.summary) {
    if (item.summary.steps) {
      summaryBits.push(t('redesign.smartAdd.summarySteps', { count: item.summary.steps }))
    }
    if (item.summary.waits) {
      summaryBits.push(t('redesign.smartAdd.summaryWaits', { count: item.summary.waits }))
    }
  } else if (item.description) {
    summaryBits.push(item.description)
  }

  return (
    <>
      <button
        type="button"
        className="mx-inspect-row"
        data-invalid={!item.valid || undefined}
        disabled={!selectable || !item.valid}
        onClick={onToggle}
      >
        {selectable && (
          <span
            className="mx-chk"
            data-checked={checked && item.valid ? 'true' : undefined}
            aria-hidden="true"
          >
            {checked && item.valid && <Icon icon={Tick02Icon} size={11} />}
          </span>
        )}
        <InspectItemTile item={item} />
        <span className="mx-inspect-row__body">
          <span className="mx-inspect-row__title">
            <b>{item.name}</b>
            <span className="mx-tag" data-tone={item.kind === 'agent-plugin' ? 'blue' : undefined}>
              {kindBadge}
            </span>
            {item.version && <span className="mx-tag mx-mono">v{item.version}</span>}
          </span>
          <span className="mx-inspect-row__sub">{summaryBits.join(' · ')}</span>
        </span>
        {!selectable && item.valid && (
          <span className="mx-tag" data-tone="success">
            {t('redesign.smartAdd.manifestValid')}
          </span>
        )}
        {!item.valid && (
          <span className="mx-tag" data-tone="warn">
            <Icon icon={Alert02Icon} size={12} />
            {t('redesign.smartAdd.invalid')}
          </span>
        )}
      </button>
      {problem && (
        <p className="mx-inspect-problem" role="alert" data-selectable="">
          {problem}
        </p>
      )}
    </>
  )
}

export function SmartAddDialog(props: SmartAddDialogProps) {
  return (
    <Dialog protected surface="install" open={props.open} onOpenChange={props.onOpenChange}>
      <SettingsDialogContent className="mx-smart-add-dialog">
        {props.open && <SmartAddBody {...props} />}
      </SettingsDialogContent>
    </Dialog>
  )
}

function SmartAddBody({
  initialTab,
  initialKind = 'auto',
  onOpenChange,
  onInstallGithubItems,
  onInstallLocalItems,
  onOpenMcpPaste,
  onPickWebTheme,
  onPickWebWorkflow,
}: SmartAddDialogProps) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const [kind, setKind] = useState<SmartAddKind>(initialKind)
  const [tab, setTab] = useState<SmartAddTab>(initialTab ?? defaultSmartAddTab(initialKind))

  const selectKind = (next: SmartAddKind) => {
    setKind(next)
    if (next !== 'auto') setTab(defaultSmartAddTab(next))
  }

  // GitHub scan state (bound to the trimmed input and sequence number that started the scan)
  const [githubInput, setGithubInput] = useState('')
  const githubInputRef = useRef('')
  const githubScanSeq = useRef(0)
  const [githubScanning, setGithubScanning] = useState(false)
  const [githubError, setGithubError] = useState<string | null>(null)
  const [githubScan, setGithubScan] = useState<{
    input: string
    result: MarketInspectGithubResult
  } | null>(null)
  const [githubSelected, setGithubSelected] = useState<Set<string>>(() => new Set())

  // Local inspection state
  const localScanSeq = useRef(0)
  const [localScanning, setLocalScanning] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [localResult, setLocalResult] = useState<MarketInspectLocalResult | null>(null)
  const [localSelected, setLocalSelected] = useState<Set<string>>(() => new Set())
  // What the last check unpacked, until it is handed on to be installed.
  const unpacked = useRef<readonly MarketInspectItem[]>([])
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      releaseLocalItems(scope, unpacked.current)
      unpacked.current = []
    }
  }, [scope])

  // MCP paste state
  const [mcpText, setMcpText] = useState('')

  const close = () => onOpenChange(false)

  const handleGithubInputChange = (next: string) => {
    const prevTrimmed = githubInputRef.current.trim()
    githubInputRef.current = next
    setGithubInput(next)
    if (next.trim() !== prevTrimmed) {
      githubScanSeq.current += 1
      setGithubScanning(false)
      setGithubError(null)
      setGithubScan(null)
      setGithubSelected(new Set())
    }
  }

  const scanGithub = async (event?: FormEvent) => {
    event?.preventDefault()
    const trimmed = githubInputRef.current.trim()
    if (!trimmed || githubScanning) return
    const seq = ++githubScanSeq.current
    setGithubScanning(true)
    setGithubError(null)
    setGithubScan(null)
    setGithubSelected(new Set())
    try {
      const inspected = await scope.request('market.inspectGithub', { url: trimmed })
      if (
        !live.current ||
        seq !== githubScanSeq.current ||
        trimmed !== githubInputRef.current.trim()
      ) {
        return
      }
      setGithubScan({ input: trimmed, result: inspected })
      setGithubSelected(new Set(preferredInspectKeys(inspected.items, kind, false)))
      if (inspected.items.length === 0) {
        setGithubError(t('marketplace:redesign.smartAdd.githubEmpty'))
      }
    } catch (error) {
      if (
        !live.current ||
        seq !== githubScanSeq.current ||
        trimmed !== githubInputRef.current.trim()
      ) {
        return
      }
      setGithubError(errorMessage(error))
    } finally {
      if (live.current && seq === githubScanSeq.current) {
        setGithubScanning(false)
      }
    }
  }

  const inspectLocalTarget = async (targetPath: string) => {
    const seq = ++localScanSeq.current
    setLocalScanning(true)
    setLocalError(null)
    setLocalResult(null)
    setLocalSelected(new Set())
    releaseLocalItems(scope, unpacked.current)
    unpacked.current = []
    try {
      const inspected = await scope.request('market.inspectLocal', { path: targetPath })
      if (!live.current || seq !== localScanSeq.current) {
        releaseLocalItems(scope, inspected.items)
        return
      }
      unpacked.current = inspected.items
      setLocalResult(inspected)
      setLocalSelected(new Set(preferredInspectKeys(inspected.items, kind, true)))
      if (inspected.items.length === 0) {
        setLocalError(inspected.problem ?? t('marketplace:redesign.smartAdd.localEmpty'))
      }
    } catch (error) {
      if (!live.current || seq !== localScanSeq.current) return
      setLocalError(errorMessage(error))
    } finally {
      if (live.current && seq === localScanSeq.current) {
        setLocalScanning(false)
      }
    }
  }

  const pickLocalFolder = async () => {
    try {
      const picked = await scope.api.dialogs.openProject()
      if (picked && live.current) void inspectLocalTarget(picked)
    } catch (error) {
      if (live.current) setLocalError(errorMessage(error))
    }
  }

  const pickLocalFile = async () => {
    try {
      const picked = await scope.api.dialogs.chooseExtensionFile()
      if (picked && live.current) void inspectLocalTarget(picked)
    } catch (error) {
      if (live.current) setLocalError(errorMessage(error))
    }
  }

  const toggleKey = (set: Set<string>, setter: (next: Set<string>) => void, key: string) => {
    const next = new Set(set)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setter(next)
  }

  const currentGithubTrimmed = githubInput.trim()
  const githubResult =
    githubScan && githubScan.input === currentGithubTrimmed ? githubScan.result : null
  const githubValidItems = githubResult?.items.filter((item) => item.valid) ?? []
  const githubChosenItems = githubValidItems.filter((item) => githubSelected.has(item.key))
  const localValidItems = localResult?.items.filter((item) => item.valid) ?? []
  const localChosenItems = localValidItems.filter((item) => localSelected.has(item.key))

  const allGithubSelected =
    githubValidItems.length > 0 && githubChosenItems.length === githubValidItems.length
  const allLocalSelected =
    localValidItems.length > 0 && localChosenItems.length === localValidItems.length

  const canSubmit =
    tab === 'github'
      ? githubResult !== null && githubChosenItems.length > 0
      : tab === 'local'
        ? localChosenItems.length > 0
        : mcpText.trim().length > 0

  const submitLabel =
    tab === 'github'
      ? githubChosenItems.length > 0
        ? t('marketplace:redesign.smartAdd.continueCount', { count: githubChosenItems.length })
        : t('marketplace:redesign.smartAdd.selectAtLeastOne')
      : tab === 'local'
        ? localChosenItems.length > 0
          ? t('marketplace:redesign.smartAdd.continueCount', { count: localChosenItems.length })
          : t('marketplace:redesign.smartAdd.selectAtLeastOne')
        : t('marketplace:redesign.smartAdd.parseMcp')

  const handleSubmit = () => {
    if (!canSubmit) return
    if (tab === 'github') {
      if (!githubScan || githubScan.input !== githubInputRef.current.trim()) return
      close()
      onInstallGithubItems(githubChosenItems, githubScan.result.canonicalUrl)
      return
    }
    if (tab === 'local') {
      unpacked.current = []
      close()
      onInstallLocalItems(localChosenItems)
      return
    }
    const raw = mcpText.trim()
    close()
    onOpenMcpPaste(raw)
  }

  const tabs: { id: SmartAddTab; title: string }[] = [
    { id: 'github', title: t('marketplace:v5.add.tabGithub') },
    { id: 'local', title: t('marketplace:v5.add.tabLocal') },
    { id: 'mcp', title: t('marketplace:v5.add.tabMcp') },
  ]

  const localDesktop = !isWeb && scope.hostId === null
  const headerSubtitle =
    kind === 'auto'
      ? t('marketplace:v5.add.subtitle')
      : t('marketplace:v5.add.subtitleForKind', {
          kind: t(`marketplace:v5.add.kinds.${kind}`),
        })

  return (
    <>
      <SettingsDialogHeader title={t('marketplace:v5.add.title')}>
        {headerSubtitle}
      </SettingsDialogHeader>

      <SettingsDialogBody className="mx-smart-add-body">
        <div className="mx-smart-kinds" role="group" aria-label={t('marketplace:v5.add.kindLabel')}>
          {SMART_ADD_KINDS.map((item) => (
            <button
              key={item}
              type="button"
              className="mx-smart-kind"
              aria-pressed={kind === item}
              onClick={() => selectKind(item)}
            >
              {t(`marketplace:v5.add.kinds.${item}`)}
            </button>
          ))}
        </div>

        <div className="mx-smart-tabs" role="tablist" aria-label={t('marketplace:add.button')}>
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className="mx-source-tab"
              data-active={tab === item.id || undefined}
              onClick={() => setTab(item.id)}
            >
              <b>{item.title}</b>
            </button>
          ))}
        </div>

        {tab === 'github' && (
          <div className="mx-smart-panel">
            <form onSubmit={(event) => void scanGithub(event)}>
              <label className="mx-field__label" htmlFor="mx-smart-gh-input">
                {t('marketplace:redesign.smartAdd.githubLabel')}
              </label>
              <div className="mx-url-row">
                <Input
                  id="mx-smart-gh-input"
                  autoFocus
                  spellCheck={false}
                  className="font-mono"
                  placeholder={t('marketplace:redesign.smartAdd.githubPlaceholder')}
                  value={githubInput}
                  onChange={(event) => handleGithubInputChange(event.target.value)}
                />
                <SetButton
                  size="md"
                  variant="secondary"
                  type="submit"
                  loading={githubScanning}
                  disabled={!githubInput.trim() || githubScanning}
                >
                  {t('marketplace:redesign.smartAdd.scanRepo')}
                </SetButton>
              </div>
              <p className="mx-inline-hint">{t('marketplace:redesign.smartAdd.githubHint')}</p>
            </form>

            {githubScanning && (
              <p className="mx-scanning-row" role="status">
                <TurnDots phase="working" />
                <span>{t('marketplace:redesign.smartAdd.scanning')}</span>
              </p>
            )}

            {githubError && (
              <p className="k-mkt-error" role="alert" data-selectable="">
                {githubError}
              </p>
            )}

            {githubResult && githubResult.items.length > 0 && (
              <>
                <div className="mx-inspect-head">
                  <span>
                    <b>
                      {t('marketplace:redesign.smartAdd.foundCount', {
                        count: githubResult.items.length,
                      })}
                    </b>
                    {(githubResult.ref || githubResult.commit) && (
                      <small className="mx-mono">
                        {[
                          githubResult.ref,
                          githubResult.commit ? githubResult.commit.slice(0, 7) : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </small>
                    )}
                  </span>
                  {githubValidItems.length > 1 && (
                    <button
                      type="button"
                      className="mx-text-link"
                      onClick={() =>
                        setGithubSelected(
                          allGithubSelected
                            ? new Set()
                            : new Set(githubValidItems.map((item) => item.key)),
                        )
                      }
                    >
                      {allGithubSelected
                        ? t('marketplace:redesign.smartAdd.deselectAll')
                        : t('marketplace:redesign.smartAdd.selectAll')}
                    </button>
                  )}
                </div>

                <div ref={glideItems} className="mx-inspect-list">
                  {githubResult.items.map((item) => (
                    <InspectRow
                      key={item.key}
                      item={item}
                      selectable={githubResult.items.length > 1}
                      checked={githubSelected.has(item.key)}
                      onToggle={() => toggleKey(githubSelected, setGithubSelected, item.key)}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {tab === 'local' && (
          <div className="mx-smart-panel">
            <div className="mx-drop-zone">
              <Icon icon={Folder01Icon} size={22} />
              <div className="mx-drop-zone__title">
                {t('marketplace:redesign.smartAdd.localTitle')}
              </div>
              <p className="mx-drop-zone__sub">{t('marketplace:redesign.smartAdd.localHint')}</p>
              <div className="mx-drop-zone__acts">
                {!isWeb ? (
                  <>
                    <SetButton
                      size="sm"
                      variant="primary"
                      loading={localScanning}
                      onClick={() => void pickLocalFolder()}
                    >
                      {t('marketplace:redesign.smartAdd.chooseFolder')}
                    </SetButton>
                    {localDesktop && (
                      <SetButton
                        size="sm"
                        variant="secondary"
                        disabled={localScanning}
                        onClick={() => void pickLocalFile()}
                      >
                        {t('marketplace:redesign.smartAdd.chooseFile')}
                      </SetButton>
                    )}
                  </>
                ) : (
                  <>
                    {onPickWebTheme && (
                      <SetButton
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          close()
                          onPickWebTheme()
                        }}
                      >
                        {t('marketplace:add.themeFile')}
                      </SetButton>
                    )}
                    {onPickWebWorkflow && (
                      <SetButton
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          close()
                          onPickWebWorkflow()
                        }}
                      >
                        {t('marketplace:add.workflowFile')}
                      </SetButton>
                    )}
                  </>
                )}
              </div>
            </div>

            {localScanning && (
              <p className="mx-scanning-row" role="status">
                <TurnDots phase="working" />
                <span>{t('marketplace:redesign.smartAdd.scanningLocal')}</span>
              </p>
            )}

            {localError && (
              <p className="k-mkt-error" role="alert" data-selectable="">
                {localError}
              </p>
            )}

            {localResult && localResult.items.length > 0 && (
              <>
                {localResult.items.length > 1 && (
                  <div className="mx-inspect-head">
                    <span>
                      <b>
                        {t('marketplace:redesign.smartAdd.foundCount', {
                          count: localResult.items.length,
                        })}
                      </b>
                      <small className="mx-mono">{homeShort(localResult.path)}</small>
                    </span>
                    {localValidItems.length > 1 && (
                      <button
                        type="button"
                        className="mx-text-link"
                        onClick={() =>
                          setLocalSelected(
                            allLocalSelected
                              ? new Set()
                              : new Set(localValidItems.map((item) => item.key)),
                          )
                        }
                      >
                        {allLocalSelected
                          ? t('marketplace:redesign.smartAdd.deselectAll')
                          : t('marketplace:redesign.smartAdd.selectAll')}
                      </button>
                    )}
                  </div>
                )}
                <div ref={glideItems} className="mx-inspect-list">
                  {localResult.items.map((item) => (
                    <InspectRow
                      key={item.key}
                      item={item}
                      selectable={localResult.items.length > 1}
                      checked={localSelected.has(item.key)}
                      devHint={item.kind === 'agent-plugin' && !item.isFile}
                      onToggle={() => toggleKey(localSelected, setLocalSelected, item.key)}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {tab === 'mcp' && (
          <div className="mx-smart-panel">
            <label className="mx-field__label" htmlFor="mx-smart-mcp-input">
              {t('marketplace:redesign.smartAdd.mcpLabel')}
            </label>
            <Textarea
              id="mx-smart-mcp-input"
              autoFocus
              rows={3}
              spellCheck={false}
              className="font-mono"
              placeholder={t('marketplace:mcp.pastePlaceholder')}
              value={mcpText}
              onChange={(event) => setMcpText(event.target.value)}
            />
            <p className="mx-inline-hint">{t('marketplace:redesign.smartAdd.mcpHint')}</p>
          </div>
        )}

        <p className="mx-add-note">
          <Icon icon={InformationCircleIcon} size={15} />
          <span>
            <b>{t('marketplace:v5.add.agentSkillsTitle')}</b>
            <small>{t('marketplace:v5.add.agentSkillsBody')}</small>
          </span>
        </p>
      </SettingsDialogBody>

      <SettingsDialogFooter
        start={
          <span className="mx-smart-foot-hint">
            {t('marketplace:redesign.smartAdd.safetyFootnote')}
          </span>
        }
      >
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton size="md" variant="primary" disabled={!canSubmit} onClick={handleSubmit}>
          {submitLabel}
        </SetButton>
      </SettingsDialogFooter>
    </>
  )
}
