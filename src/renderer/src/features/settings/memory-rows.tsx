import { useState, type ReactNode } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Folder01Icon,
  PlugSocketIcon,
  RoboticIcon,
  Search01Icon,
  PuzzleIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type {
  MemoryBackendId,
  MemoryEntry,
  MemoryImportScan,
  MemoryLayer,
  MemoryLayerBackendStatus,
  MemoryOverview,
  MemoryProject,
  MemoryProvidersConfig,
  MemoryScope,
  PluginMemoryBackendInfo,
} from '@shared/memory'
import { BUILTIN_MEMORY_BACKEND_ID, MEMORY_LAYERS } from '@shared/plugin-memory'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Checkbox } from '@renderer/components/ui/checkbox'
import { Dialog, DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { MEMORY_GLYPH } from '@renderer/features/session/entries/tool-call-model'
import { basename, mediumAgo } from '@renderer/lib/format'
import { currentLocale } from '@renderer/lib/i18n'
import { memoryErrorText } from '@renderer/lib/memory-errors'
import { useNow } from '@renderer/lib/use-now'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  ALL_MEMORY_PROJECTS,
  chooseMemoryProject,
  enqueueMemoryProvidersChange,
  useMemoryProvidersQueueState,
} from '@renderer/stores/memory'
import { openSettingsItem } from '@renderer/stores/view'
import {
  ControlError,
  LoadingDots,
  Pill,
  SetButton,
  SettingSelect,
  SettingSwitch,
  Skel,
} from './controls'
import { useImportScan, useWriter, type FailedProjectRead } from './memory-data'
import { memoryItemKey, NEW_MEMORY } from './memory-items'
import {
  backendDisplayName,
  backendDotTone,
  backendInfoById,
  buildDefaultProviderChange,
  buildLayerOverrideChange,
  buildResetLayerProviderChange,
  countLayerOverrides,
  defaultProviderMutationTargets,
  formatMemoryLayerNames,
  openMemoryBackendPlugin,
  openMemoryPluginsInMarketplace,
  resolveLayerStatus,
} from './memory-providers'
import { EmptyRow, FlashMark, Notice } from './rows'
import {
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from './settings-dialog'

/** The switch: on, Kettu hands every agent its memory; off, each harness keeps its own. */
export function MemorySwitch({ enabled }: { enabled: boolean }) {
  const { t } = useTranslation('settings')
  const { request } = useHostScope()
  const [wanted, setWanted] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The host's own answer replaces the one shown meanwhile once it arrives.
  const [seen, setSeen] = useState(enabled)
  if (seen !== enabled) {
    setSeen(enabled)
    setWanted(null)
  }
  const change = async (next: boolean): Promise<void> => {
    setWanted(next)
    setBusy(true)
    setError(null)
    try {
      await request('memory.setEnabled', { enabled: next })
    } catch (failure) {
      setWanted(null)
      setError(memoryErrorText(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t('memory.switch.name')}
        checked={wanted ?? enabled}
        disabled={busy}
        onChange={(next) => void change(next)}
      />
    </>
  )
}

/** Independent switch for Bot memory (`layer: "bot"`), even when global/project memory is off. */
export function BotMemorySwitch({ enabled }: { enabled: boolean }) {
  const { t } = useTranslation('settings')
  const { request } = useHostScope()
  const [wanted, setWanted] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [seen, setSeen] = useState(enabled)
  if (seen !== enabled) {
    setSeen(enabled)
    setWanted(null)
  }
  const change = async (next: boolean): Promise<void> => {
    setWanted(next)
    setBusy(true)
    setError(null)
    try {
      await request('memory.setBotEnabled', { enabled: next })
    } catch (failure) {
      setWanted(null)
      setError(memoryErrorText(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t('memory.botSwitch.name')}
        checked={wanted ?? enabled}
        disabled={busy}
        onChange={(next) => void change(next)}
      />
    </>
  )
}

const INHERIT_VALUE = '__inherit__'

const LAYER_ICON = {
  global: UserIcon,
  project: Folder01Icon,
  bot: RoboticIcon,
} as const

function stateAnnotation(
  state: PluginMemoryBackendInfo['state'] | 'missing',
  t: TFunction<'settings'>,
): string | null {
  if (state === 'ready') return null
  if (state === 'needs_setup') return t('memory.providers.states.needsSetup')
  if (state === 'disabled') return t('memory.providers.states.disabled')
  if (state === 'missing') return t('memory.providers.states.missing')
  return t('memory.providers.states.error')
}

function backendOptionLabel(backend: PluginMemoryBackendInfo, t: TFunction<'settings'>): string {
  const note = stateAnnotation(backend.state, t)
  return note ? `${backend.name} (${note})` : backend.name
}

function layerShortName(layer: MemoryLayer, t: TFunction<'settings'>): string {
  return t(`memory.providers.layerShort.${layer}`)
}

/** Lightweight row shown under `Use memory` when no memoryBackend plugins are installed. */
export function MemoryNoPluginProviderRow() {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('memory.providers.rowName')}</b>
        <small>{t('memory.providers.noPluginsDesc')}</small>
      </span>
      <span className="ui-sg-control">
        <SetButton variant="ghost" size="sm" onClick={() => openMemoryPluginsInMarketplace(hostId)}>
          {t('memory.providers.browsePlugins')}
        </SetButton>
      </span>
    </div>
  )
}

/** Default memory provider selector + Configure plugin / More plugins action. */
export function MemoryDefaultProviderRow({
  providers,
  backends,
  onAutoExpandPerLayer,
}: {
  providers: MemoryProvidersConfig
  backends: readonly PluginMemoryBackendInfo[]
  onAutoExpandPerLayer?: () => void
}) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const queueState = useMemoryProvidersQueueState(hostId)
  const busy = queueState.busyTargets.has('default')
  const [error, setError] = useState<string | null>(null)
  const builtinLabel = t('memory.providers.builtinOption')
  const selectedPlugin = backendInfoById(backends, providers.defaultBackend)
  const locale = currentLocale()

  const options = [
    { value: BUILTIN_MEMORY_BACKEND_ID as string, label: builtinLabel },
    ...backends.map((backend) => {
      const partial = backend.layers.length < MEMORY_LAYERS.length
      const layersHint = partial
        ? t('memory.providers.supportsLayers', {
            layers: formatMemoryLayerNames(backend.layers, (l) => layerShortName(l, t), locale),
          })
        : backend.description
      return {
        value: backend.id as string,
        label: backendOptionLabel(backend, t),
        hint: layersHint,
      }
    }),
  ]
  if (
    providers.defaultBackend !== BUILTIN_MEMORY_BACKEND_ID &&
    !options.some((opt) => opt.value === providers.defaultBackend)
  ) {
    const missingLabel = `${backendDisplayName(providers.defaultBackend, backends, builtinLabel)} (${t('memory.providers.states.missing')})`
    options.push({ value: providers.defaultBackend, label: missingLabel })
  }

  const handleChange = async (value: string): Promise<void> => {
    setError(null)
    const selected = value as MemoryBackendId
    try {
      const { providers: updated, planned } = await enqueueMemoryProvidersChange(hostId, {
        targets: defaultProviderMutationTargets(selected, backends),
        fallbackBase: providers,
        plan: (base) => buildDefaultProviderChange(base, selected, backends),
        submit: (update) => request('memory.setProviders', update),
      })
      const routedPartial = planned.meta
      if (routedPartial) {
        onAutoExpandPerLayer?.()
        const layersText = formatMemoryLayerNames(
          routedPartial.layers,
          (l) => layerShortName(l, t),
          locale,
        )
        const defaultName = backendDisplayName(updated.defaultBackend, backends, builtinLabel)
        toast(
          t('memory.providers.routedPartialToast', {
            name: routedPartial.backend.name,
            layers: layersText,
            defaultName,
          }),
          undefined,
          { tone: 'info' },
        )
      }
    } catch (caught) {
      setError(memoryErrorText(caught))
    }
  }

  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>{t('memory.providers.default.label')}</b>
        <small>
          {selectedPlugin
            ? t('memory.providers.default.receives', { name: selectedPlugin.name })
            : t('memory.providers.default.hint')}
        </small>
      </span>
      <span className="ui-sg-control">
        <ControlError error={error} />
        <span className="ks-inline-actions ks-inline-actions--wrap">
          <SettingSelect
            label={t('memory.providers.default.label')}
            value={providers.defaultBackend}
            disabled={busy}
            options={options}
            onChange={(next) => void handleChange(next)}
          />
          {selectedPlugin ? (
            <SetButton
              variant="secondary"
              size="sm"
              onClick={() =>
                openMemoryBackendPlugin(providers.defaultBackend, hostId, {
                  setup: selectedPlugin.state === 'needs_setup',
                })
              }
            >
              {t('memory.providers.configurePlugin')}
            </SetButton>
          ) : (
            <SetButton
              variant="ghost"
              size="sm"
              onClick={() => openMemoryPluginsInMarketplace(hostId)}
            >
              {t('memory.providers.morePlugins')}
            </SetButton>
          )}
        </span>
      </span>
    </div>
  )
}

/** Collapsible per-layer provider override disclosure for Global, Project, and Bot layers. */
export function MemoryPerLayerProvidersRow({
  providers,
  backends,
  layers,
  expanded,
  onToggle,
}: {
  providers: MemoryProvidersConfig
  backends: readonly PluginMemoryBackendInfo[]
  layers: Record<MemoryLayer, MemoryLayerBackendStatus>
  expanded: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const queueState = useMemoryProvidersQueueState(hostId)
  const [error, setError] = useState<string | null>(null)
  const overrideCount = countLayerOverrides(providers)
  const builtinLabel = t('memory.providers.builtinOption')
  const defaultPlugin = backendInfoById(backends, providers.defaultBackend)

  const handleLayerChange = async (layer: MemoryLayer, value: string): Promise<void> => {
    setError(null)
    try {
      const nextValue = value === INHERIT_VALUE ? null : (value as MemoryBackendId)
      await enqueueMemoryProvidersChange(hostId, {
        targets: [`layer:${layer}`],
        fallbackBase: providers,
        plan: (base) => buildLayerOverrideChange(base, layer, nextValue),
        submit: (update) => request('memory.setProviders', update),
      })
    } catch (caught) {
      setError(memoryErrorText(caught))
    }
  }

  return (
    <div className="k-mem-disclosure">
      <button
        type="button"
        className="ui-sg-row k-item k-mem-disclosure__trigger"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="k-hit" aria-hidden />
        <span className="ui-sg-label">
          <b className="k-mem-disclosure__title">
            <span>{t('memory.providers.perLayer.label')}</span>
            {overrideCount > 0 && (
              <Pill>{t('memory.providers.perLayer.overrideCount', { count: overrideCount })}</Pill>
            )}
          </b>
          <small>{t('memory.providers.perLayer.hint')}</small>
        </span>
        <span className="ui-sg-control">
          <span className="k-mem-disclosure__chev" data-open={expanded || undefined} aria-hidden>
            <Icon icon={ArrowDown01Icon} size={14} />
          </span>
        </span>
      </button>
      {expanded && (
        <div className="k-mem-disclosure__body">
          {error && (
            <div className="k-mem-disclosure__error">
              <ControlError error={error} wrap />
            </div>
          )}
          {MEMORY_LAYERS.map((layer) => {
            const override = providers.layerOverrides?.[layer] ?? null
            const status = layers[layer]
            const inheritedSupported =
              providers.defaultBackend === BUILTIN_MEMORY_BACKEND_ID ||
              (defaultPlugin !== null && defaultPlugin.layers.includes(layer))
            const inheritedName = inheritedSupported
              ? backendDisplayName(providers.defaultBackend, backends, builtinLabel)
              : builtinLabel
            const compatibleBackends = backends.filter((item) => item.layers.includes(layer))
            const options = [
              {
                value: INHERIT_VALUE,
                label: t('memory.providers.followDefault', { name: inheritedName }),
              },
              {
                value: BUILTIN_MEMORY_BACKEND_ID as string,
                label: builtinLabel,
                divider: true,
              },
              ...compatibleBackends.map((backend) => ({
                value: backend.id as string,
                label: backendOptionLabel(backend, t),
                hint: backend.description,
              })),
            ]
            if (override && !options.some((opt) => opt.value === override)) {
              const installed = backendInfoById(backends, override)
              const fallbackState = installed ? status.state : 'missing'
              const note = stateAnnotation(fallbackState, t)
              const name = backendDisplayName(override, backends, builtinLabel)
              options.push({ value: override, label: note ? `${name} (${note})` : name })
            }
            const overriddenToPlugin = override !== null && override !== BUILTIN_MEMORY_BACKEND_ID
            const effectiveName = backendDisplayName(status.backendId, backends, builtinLabel)
            const hint = overriddenToPlugin
              ? t('memory.providers.syncBoundaryShort', { provider: effectiveName })
              : t(`memory.providers.perLayer.${layer}Hint`)

            return (
              <div key={layer} data-setting-row={`providers-${layer}`} className="k-mem-layer-row">
                <FlashMark id={`providers-${layer}`} />
                <span className="k-mem-layer-row__icon" aria-hidden>
                  <Icon icon={LAYER_ICON[layer]} size={14} />
                </span>
                <span className="ui-sg-label k-mem-layer-row__label">
                  <b>{t(`memory.providers.perLayer.${layer}Name`)}</b>
                  <small>{hint}</small>
                </span>
                <span className="ui-sg-control">
                  <SettingSelect
                    label={t(`memory.providers.perLayer.${layer}Name`)}
                    value={override ?? INHERIT_VALUE}
                    disabled={queueState.busyTargets.has(`layer:${layer}`)}
                    options={options}
                    onChange={(next) => void handleLayerChange(layer, next)}
                  />
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** Clickable external memory provider pill shown beside layer headings and on entry pages. */
export function LayerSourcePill({
  status,
  backends,
}: {
  status: MemoryLayerBackendStatus
  backends: readonly PluginMemoryBackendInfo[] | undefined
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  if (status.backendId === BUILTIN_MEMORY_BACKEND_ID) return null
  const name = backendDisplayName(status.backendId, backends, t('memory.providers.builtinOption'))
  const tone = backendDotTone(status.state)
  const stateLabel = stateAnnotation(status.state, t)
  const title = stateLabel ? `${name} · ${stateLabel}` : name
  return (
    <button
      type="button"
      className="k-mem-source-pill"
      title={title}
      onClick={() =>
        status.state === 'missing'
          ? openMemoryPluginsInMarketplace(hostId)
          : openMemoryBackendPlugin(status.backendId, hostId, {
              setup: status.state === 'needs_setup',
            })
      }
    >
      <span className="ks-dot" data-tone={tone} aria-hidden />
      <span>{name}</span>
      <Icon icon={ArrowUpRight01Icon} size={11} />
    </button>
  )
}

/** Non-silent centered guide card shown inside a layer whose external provider is degraded. */
export function DegradedLayerCard({
  layer,
  status,
  providers,
  backends,
}: {
  layer: MemoryLayer
  status: MemoryLayerBackendStatus
  providers: MemoryProvidersConfig
  backends: readonly PluginMemoryBackendInfo[] | undefined
}) {
  const { t } = useTranslation('settings')
  const { hostId, request } = useHostScope()
  const queueState = useMemoryProvidersQueueState(hostId)
  const busy = queueState.busyTargets.has(`layer:${layer}`)
  const [error, setError] = useState<string | null>(null)
  const name = backendDisplayName(status.backendId, backends, t('memory.providers.builtinOption'))
  const isMissing = status.state === 'missing'
  const titleKey =
    status.state === 'needs_setup'
      ? 'memory.degraded.needsSetupTitle'
      : status.state === 'disabled'
        ? 'memory.degraded.disabledTitle'
        : isMissing
          ? 'memory.degraded.missingTitle'
          : 'memory.degraded.errorTitle'
  const bodyKey =
    status.state === 'needs_setup'
      ? 'memory.degraded.needsSetupBody'
      : status.state === 'disabled'
        ? 'memory.degraded.disabledBody'
        : isMissing
          ? 'memory.degraded.missingBody'
          : 'memory.degraded.errorBody'

  const switchToBuiltin = async (): Promise<void> => {
    setError(null)
    try {
      await enqueueMemoryProvidersChange(hostId, {
        targets: [`layer:${layer}`],
        fallbackBase: providers,
        plan: (base) => buildResetLayerProviderChange(base, layer, backends),
        submit: (update) => request('memory.setProviders', update),
      })
      toast(
        t('memory.degraded.switchedBuiltinToast', {
          layer: layerShortName(layer, t),
        }),
        undefined,
        { tone: 'success' },
      )
    } catch (caught) {
      setError(memoryErrorText(caught))
    }
  }

  return (
    <div className="k-mem-degraded" role="status">
      <span className="k-mem-degraded__icon" aria-hidden>
        <Icon icon={isMissing ? PlugSocketIcon : Alert02Icon} size={18} />
      </span>
      <h4 className="k-mem-degraded__title">{t(titleKey, { provider: name })}</h4>
      <p className="k-mem-degraded__desc">{t(bodyKey, { provider: name })}</p>
      {status.state === 'error' && status.error && (
        <p className="k-mem-degraded__detail">{status.error}</p>
      )}
      {error && <ControlError error={error} wrap />}
      <div className="k-mem-degraded__actions">
        <SetButton
          variant="primary"
          size="md"
          onClick={() =>
            isMissing
              ? openMemoryPluginsInMarketplace(hostId)
              : openMemoryBackendPlugin(status.backendId, hostId, {
                  setup: status.state === 'needs_setup',
                })
          }
        >
          {isMissing
            ? t('memory.providers.browsePlugins')
            : t('memory.degraded.openPluginSettings')}
        </SetButton>
        <SetButton
          variant="secondary"
          size="md"
          loading={busy}
          onClick={() => void switchToBuiltin()}
        >
          {t('memory.degraded.switchToBuiltin')}
        </SetButton>
      </div>
    </div>
  )
}

/** An entry's row: its title and summary, optional project badge, who wrote it last and when. */
export function EntryRow({
  item,
  entry,
  project,
  onOpen,
  onSelectProject,
}: {
  item: string
  entry: MemoryEntry
  project?: MemoryProject
  onOpen?: () => void
  onSelectProject?: (projectPath: string) => void
}) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const now = useNow()
  const who = useWriter(entry, hostId)
  const projectLabel = project ? project.name || basename(project.path) : null
  return (
    <div className="ui-sg-row k-item k-mem-row">
      <button
        type="button"
        data-item-row={item}
        aria-label={entry.title}
        onClick={() => (onOpen ? onOpen() : openSettingsItem('memory', item))}
        className="k-hit"
      />
      <span className="ui-sg-label k-lines k-mem-row__text">
        <b className="k-row-title">{entry.title}</b>
        {entry.description && <small>{entry.description}</small>}
      </span>
      <span className="k-end k-mem-row__end">
        {project && projectLabel && (
          <button
            type="button"
            className="k-mem-row__project"
            title={project.path}
            aria-label={t('memory.project.filterBy', { project: projectLabel })}
            onClick={(event) => {
              event.stopPropagation()
              onSelectProject?.(project.path)
            }}
          >
            <Icon icon={Folder01Icon} size={11} />
            <span>{projectLabel}</span>
          </button>
        )}
        <span className="k-mem-row__who" title={who}>
          <WriterMark entry={entry} hostId={hostId} mono />
        </span>
        <span className="k-num">{mediumAgo(entry.updatedAt, now)}</span>
        <span className="k-chevron">
          <Icon icon={ArrowRight01Icon} size={14} />
        </span>
      </span>
    </div>
  )
}

/** Whose mark an entry carries: its agent's, a plugin's or the user's. */
export function WriterMark({
  entry,
  hostId,
  mono,
}: {
  entry: MemoryEntry
  hostId: string | null
  mono?: boolean
}) {
  const { agentId, sessionId } = entry.source
  if (agentId !== null) return <AgentMark agent={agentId} size={14} hostId={hostId} mono={mono} />
  return <Icon icon={sessionId === null ? UserIcon : PuzzleIcon} size={14} />
}

const add = (scope: MemoryScope) => openSettingsItem('memory', memoryItemKey(scope, NEW_MEMORY))

/** Add, at a layer's heading, so it stays in reach however long the list is. */
export function AddButton({ scope }: { scope: MemoryScope }) {
  const { t } = useTranslation('settings')
  return (
    <SetButton icon={<Icon icon={Add01Icon} size={14} />} onClick={() => add(scope)}>
      {t('memory.add')}
    </SetButton>
  )
}

/** Add for the all-projects overview: picks which project receives the new entry. */
export function AddProjectButton({
  projects,
  variant,
  onBeforeAdd,
}: {
  projects: MemoryProject[]
  variant?: 'primary' | 'secondary'
  onBeforeAdd?: () => void
}) {
  const { t } = useTranslation('settings')
  if (projects.length === 0) return null
  if (projects.length === 1) {
    const only = projects[0]!
    return (
      <SetButton
        variant={variant}
        icon={<Icon icon={Add01Icon} size={14} />}
        onClick={() => {
          onBeforeAdd?.()
          add({ layer: 'project', project: only.path })
        }}
      >
        {t('memory.add')}
      </SetButton>
    )
  }
  const items: MenuItem[] = [
    { label: t('memory.project.addTarget'), heading: true },
    ...projects.map((project) => ({
      label: project.name,
      icon: Folder01Icon,
      description: project.countUnknown
        ? undefined
        : t('memory.project.count', { count: project.count }),
      onSelect: () => {
        onBeforeAdd?.()
        add({ layer: 'project', project: project.path })
      },
    })),
  ]
  return (
    <Dropdown
      align="end"
      items={items}
      trigger={({ open, toggle }) => (
        <SetButton
          variant={variant}
          icon={<Icon icon={Add01Icon} size={14} />}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          {t('memory.add')}
        </SetButton>
      )}
    />
  )
}

/** Searches both layers' titles, summaries and text; indicates semantic search when available. */
export function MemorySearch({
  value,
  onChange,
  semantic,
}: {
  value: string
  onChange: (value: string) => void
  semantic?: boolean
}) {
  const { t } = useTranslation('settings')
  const placeholder = semantic
    ? t('memory.search.semanticPlaceholder')
    : t('memory.search.placeholder')
  return (
    <label className="k-mem-search">
      <Icon icon={Search01Icon} size={15} />
      <input
        type="search"
        value={value}
        autoComplete="off"
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Esc clears the search before it closes Settings.
          if (event.key === 'Escape' && value !== '') {
            event.stopPropagation()
            onChange('')
          }
        }}
      />
      {value !== '' && (
        <button
          type="button"
          className="k-mem-search__clear"
          aria-label={t('page.clearSearch')}
          onClick={() => onChange('')}
        >
          <Icon icon={Cancel01Icon} size={11} />
        </button>
      )}
      {semantic && (
        <span className="k-mem-search__badge" aria-hidden>
          {t('memory.search.semanticBadge')}
        </span>
      )}
    </label>
  )
}

/** The last row of a long layer cut short: how many more there are, all of them on a click. */
export function ShowMoreRow({ count, onClick }: { count: number; onClick: () => void }) {
  const { t } = useTranslation('settings')
  return (
    <button type="button" onClick={onClick} className="ui-sg-row k-item k-add-row k-mem-more">
      <span className="k-hit" aria-hidden />
      {t('memory.showMore', { count })}
    </button>
  )
}

/** Pagination trigger for external memory backends when `hasMore` is true. */
export function LoadMoreRow({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  const { t } = useTranslation('settings')
  return (
    <button
      type="button"
      disabled={loading}
      onClick={onClick}
      className="ui-sg-row k-item k-add-row k-mem-more"
    >
      <span className="k-hit" aria-hidden />
      {loading ? <LoadingDots decorative className="size-3" /> : t('memory.loadMore')}
    </button>
  )
}

/** Where a search finds nothing in either layer. */
export function NoMatches({ query }: { query: string }) {
  const { t } = useTranslation('settings')
  return <EmptyRow title={t('memory.search.none', { query })} />
}

/** A layer with nothing in it yet: agents note things as they work, and the user can add some. */
export function EmptyLayer({
  scope,
  projectName,
  canWrite = true,
}: {
  scope: MemoryScope
  projectName: string
  canWrite?: boolean
}) {
  const { t } = useTranslation('settings')
  const title =
    scope.layer === 'global'
      ? t('memory.empty.globalTitle')
      : scope.layer === 'bot'
        ? t('memory.empty.botTitle')
        : t('memory.empty.projectTitle', { project: projectName })
  const hint =
    scope.layer === 'global'
      ? t('memory.empty.globalHint')
      : scope.layer === 'bot'
        ? t('memory.empty.botHint')
        : t('memory.empty.projectHint')
  return (
    <EmptyRow
      title={title}
      hint={hint}
      action={
        canWrite ? (
          <SetButton
            variant="primary"
            icon={<Icon icon={Add01Icon} size={14} />}
            onClick={() => add(scope)}
          >
            {t('memory.add')}
          </SetButton>
        ) : undefined
      }
    />
  )
}

export function EmptyAllProjects({
  projects,
  canWrite = true,
  onBeforeAdd,
}: {
  projects: MemoryProject[]
  canWrite?: boolean
  onBeforeAdd?: () => void
}) {
  const { t } = useTranslation('settings')
  return (
    <EmptyRow
      title={t('memory.empty.allProjectsTitle')}
      hint={t('memory.empty.projectHint')}
      action={
        canWrite ? (
          <AddProjectButton projects={projects} variant="primary" onBeforeAdd={onBeforeAdd} />
        ) : undefined
      }
    />
  )
}

export function NoProjects() {
  const { t } = useTranslation('settings')
  return (
    <EmptyRow title={t('memory.empty.noProjectsTitle')} hint={t('memory.empty.noProjectsHint')} />
  )
}

/** Which project's memory the list shows, with an all-projects overview when any exist. */
export function ProjectPicker({ projects, value }: { projects: MemoryProject[]; value: string }) {
  const { t } = useTranslation('settings')
  const { hostId } = useHostScope()
  const totalCount = projects.reduce((sum, p) => sum + p.count, 0)
  const options = [
    ...(totalCount > 0
      ? [
          {
            value: ALL_MEMORY_PROJECTS,
            label: t('memory.project.all'),
            hint: t('memory.project.count', { count: totalCount }),
          },
        ]
      : []),
    ...projects.map((p, index) => ({
      value: p.path,
      label: p.name,
      hint: p.countUnknown ? undefined : t('memory.project.count', { count: p.count }),
      divider: totalCount > 0 && index === 0,
    })),
  ]
  return (
    <SettingSelect
      label={t('memory.project.picker')}
      value={value}
      options={options}
      onChange={(path) => chooseMemoryProject(hostId, path)}
    />
  )
}

/** An entry's row while the list is read. */
export function PendingRow() {
  return (
    <div className="ui-sg-row k-mem-row" aria-busy="true">
      <span className="ui-sg-label k-lines">
        <Skel width={160} />
        <Skel width={240} />
      </span>
    </div>
  )
}

/** The page's rows while the first read is out. */
export function MemoryPending() {
  return (
    <div className="ui-sg-card k-pending" aria-busy="true">
      <PendingRow />
      <PendingRow />
    </div>
  )
}

/** What went wrong, in a row of the list it belongs to, and Try again. */
function FailedRow({
  text,
  onRetry,
  children,
}: {
  text: string
  onRetry: () => void
  children?: ReactNode
}) {
  const { t } = useTranslation('settings')
  return (
    <div className="ui-sg-row">
      <div className="k-mem-failed">
        <ControlError error={text} wrap />
        {children}
      </div>
      <span className="ui-sg-control">
        <SetButton onClick={onRetry}>{t('memory.retry')}</SetButton>
      </span>
    </div>
  )
}

/** A list, or the next page of one, that could not be read; `stale` when an older one shows. */
export function ListFailed({
  error,
  stale,
  onRetry,
}: {
  error: string
  stale?: boolean
  onRetry: () => void
}) {
  const { t } = useTranslation('settings')
  return (
    <FailedRow
      text={t(stale ? 'memory.refreshFailed' : 'memory.loadFailed', { error })}
      onRetry={onRetry}
    />
  )
}

/** The projects an all-projects list could not read, each with why. */
export function ProjectsFailed({
  failed,
  onRetry,
}: {
  failed: readonly FailedProjectRead[]
  onRetry: () => void
}) {
  const { t } = useTranslation('settings')
  return (
    <FailedRow text={t('memory.project.failed', { count: failed.length })} onRetry={onRetry}>
      <ul className="k-mem-failed__list">
        {failed.map(({ project, error }) => (
          <li key={project.path} title={`${project.path}\n${error}`}>
            <b>{project.name || basename(project.path)}</b>
            <span>{error}</span>
          </li>
        ))}
      </ul>
    </FailedRow>
  )
}

const entryCount = (scan: MemoryImportScan): number =>
  scan.sources.reduce((sum, source) => sum + source.entries.length, 0)

/** Under the switch while the agents' own memories hold entries not imported yet. */
export function ImportNotice({
  importable,
  overview,
}: {
  importable: number
  overview?: MemoryOverview
}) {
  const { t } = useTranslation('settings')
  const scan = useImportScan(true)
  const [open, setOpen] = useState(false)
  const found = scan.value
  const title = found
    ? t('memory.import.found', {
        count: entryCount(found),
        agents: t('memory.import.agents', {
          count: new Set(found.sources.map((source) => source.agentId)).size,
        }),
      })
    : t('memory.import.foundSome', { count: importable })
  return (
    <>
      <Notice
        variant="info"
        icon={<Icon icon={MEMORY_GLYPH} size={16} />}
        title={title}
        action={<SetButton onClick={() => setOpen(true)}>{t('memory.import.button')}</SetButton>}
      >
        {t('memory.import.hint')}
      </Notice>
      <Dialog open={open} onOpenChange={setOpen}>
        <SettingsDialogContent className="sm:max-w-125">
          <ImportBody
            scan={found}
            overview={overview}
            error={scan.error}
            onRetry={scan.retry}
            onDone={() => setOpen(false)}
          />
        </SettingsDialogContent>
      </Dialog>
    </>
  )
}

/**
 * The import dialog: how many entries each agent remembers of each project, then those about the
 * user, each to put in global memory if ticked. Mounted with each opening, so nothing starts ticked.
 */
function ImportBody({
  scan,
  overview,
  error,
  onRetry,
  onDone,
}: {
  scan: MemoryImportScan | null
  overview?: MemoryOverview
  error: string | null
  onRetry: () => void
  onDone: () => void
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { request } = useHostScope()
  const [global, setGlobal] = useState<ReadonlySet<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const aboutUser = scan?.sources.flatMap((source) => source.entries.filter((e) => e.aboutUser))
  const total = scan ? entryCount(scan) : 0

  const builtinLabel = t('memory.providers.builtinOption')
  const projectStatus = resolveLayerStatus(overview, 'project')
  const globalStatus = resolveLayerStatus(overview, 'global')
  const projectProviderName = backendDisplayName(
    projectStatus.backendId,
    overview?.availableBackends,
    builtinLabel,
  )
  const globalProviderName = backendDisplayName(
    globalStatus.backendId,
    overview?.availableBackends,
    builtinLabel,
  )
  const projectWritable =
    projectStatus.state === 'ready' && (projectStatus.capabilities?.write ?? true)
  const globalWritable =
    globalStatus.state === 'ready' && (globalStatus.capabilities?.write ?? true)
  const selectedGlobalKeys = (aboutUser ?? [])
    .filter((entry) => globalWritable && global.has(entry.key))
    .map((entry) => entry.key)
  const projectTargetCount = Math.max(0, total - selectedGlobalKeys.length)
  const blockedByTarget =
    (projectTargetCount > 0 && !projectWritable) ||
    (selectedGlobalKeys.length > 0 && !globalWritable)

  const targetNote = (status: MemoryLayerBackendStatus, providerName: string): string | null => {
    if (status.state !== 'ready') {
      const reason = stateAnnotation(status.state, t) ?? t('memory.providers.states.error')
      return t('memory.import.targetUnavailable', { provider: providerName, state: reason })
    }
    if (status.capabilities?.write === false) {
      return t('memory.import.targetReadOnly', { provider: providerName })
    }
    return null
  }
  const projectBlockNote = targetNote(projectStatus, projectProviderName)
  const globalBlockNote = targetNote(globalStatus, globalProviderName)

  const run = async (): Promise<void> => {
    if (!scan || busy || blockedByTarget) return
    setBusy(true)
    setFailure(null)
    try {
      const result = await request('memory.import', {
        sources: scan.sources.map((source) => ({
          agentId: source.agentId,
          project: source.project,
        })),
        global: selectedGlobalKeys,
      })
      onDone()
      toast(
        result.skipped > 0
          ? t('memory.import.importedSkipped', {
              count: result.imported,
              skipped: result.skipped,
            })
          : t('memory.import.imported', { count: result.imported }),
        undefined,
        { tone: 'success' },
      )
    } catch (caught) {
      setFailure(memoryErrorText(caught))
      setBusy(false)
    }
  }

  return (
    <>
      <SettingsDialogHeader title={t('memory.import.title')}>
        {t('memory.import.body')}
      </SettingsDialogHeader>
      <SettingsDialogBody>
        {scan === null ? (
          error === null ? (
            <div aria-busy="true" className="flex flex-col gap-2.5">
              <Skel width="60%" />
              <Skel width="45%" />
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <ControlError error={t('memory.import.scanFailed', { error })} wrap />
              <SetButton onClick={onRetry}>{t('memory.retry')}</SetButton>
            </div>
          )
        ) : total === 0 ? (
          <p className="kettu-sd__text">{t('memory.import.nothing')}</p>
        ) : (
          <>
            <SettingsField label={t('memory.import.targetProviders')}>
              <ul className="kettu-sd__list">
                <li className="kettu-sd__row">
                  <Icon icon={Folder01Icon} size={15} />
                  <span className="ui-sg-label">
                    <b>{t('memory.providers.perLayer.projectName')}</b>
                    {projectBlockNote && <small>{projectBlockNote}</small>}
                  </span>
                  <span className="k-muted k-mem-import-target">
                    <span
                      className="ks-dot"
                      data-tone={backendDotTone(projectStatus.state)}
                      aria-hidden
                    />
                    <span>{projectProviderName}</span>
                  </span>
                </li>
                {aboutUser && aboutUser.length > 0 && (
                  <li className="kettu-sd__row">
                    <Icon icon={UserIcon} size={15} />
                    <span className="ui-sg-label">
                      <b>{t('memory.providers.perLayer.globalName')}</b>
                      {globalBlockNote && <small>{globalBlockNote}</small>}
                    </span>
                    <span className="k-muted k-mem-import-target">
                      <span
                        className="ks-dot"
                        data-tone={backendDotTone(globalStatus.state)}
                        aria-hidden
                      />
                      <span>{globalProviderName}</span>
                    </span>
                  </li>
                )}
              </ul>
            </SettingsField>
            <SettingsField label={t('memory.import.sources')}>
              <ul className="kettu-sd__list">
                {scan.sources.map((source) => (
                  <li key={`${source.agentId}\n${source.project}`} className="kettu-sd__row">
                    <AgentMark agent={source.agentId} size={16} />
                    <span className="ui-sg-label">
                      <b>
                        {t('memory.import.source', {
                          agent: source.agentName,
                          project: source.projectName,
                        })}
                      </b>
                    </span>
                    <span className="k-muted k-num">
                      {t('memory.import.entries', { count: source.entries.length })}
                    </span>
                  </li>
                ))}
              </ul>
            </SettingsField>
            {aboutUser && aboutUser.length > 0 && (
              <SettingsField
                label={t('memory.import.aboutYou')}
                hint={globalBlockNote ?? t('memory.import.aboutYouHint')}
              >
                <ul className="kettu-sd__list">
                  {aboutUser.map((entry) => (
                    <li key={entry.key} className="kettu-sd__row">
                      <span className="ui-sg-label">
                        <b>{entry.title}</b>
                        {entry.description && <small>{entry.description}</small>}
                      </span>
                      <label className="flex flex-none items-center gap-2 text-control text-secondary">
                        <Checkbox
                          checked={globalWritable && global.has(entry.key)}
                          disabled={busy || !globalWritable}
                          onCheckedChange={(on) =>
                            setGlobal((current) => {
                              const next = new Set(current)
                              if (on) next.add(entry.key)
                              else next.delete(entry.key)
                              return next
                            })
                          }
                        />
                        {t('memory.import.putGlobal')}
                      </label>
                    </li>
                  ))}
                </ul>
              </SettingsField>
            )}
          </>
        )}
        <ControlError error={failure} wrap />
      </SettingsDialogBody>
      <SettingsDialogFooter>
        <DialogClose render={<SetButton size="md" variant="ghost" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <SetButton
          size="md"
          variant="primary"
          loading={busy}
          disabled={scan === null || total === 0 || blockedByTarget}
          onClick={() => void run()}
        >
          {t('memory.import.import')}
        </SetButton>
      </SettingsDialogFooter>
    </>
  )
}
