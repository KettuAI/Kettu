// Adding an agent: which one, how it signs in and what it is called.

import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react'
import {
  Alert02Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Exchange01Icon,
  FolderOpenIcon,
  Link01Icon,
  Shield01Icon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentStatus, AgyFolderProbe } from '@shared/agent-host'
import {
  addAgentPartialFailureMessageKey,
  INITIAL_ADD_AGENT_FLOW_STATE,
  rollbackAddAgentCheckpoint,
  runAddAgentFlow,
  type AddAgentFlowState,
  type AddAgentPlan,
} from '@shared/add-agent-flow'
import { resolveProviderRoute, supportsModelProviders } from '@shared/agent-providers'
import { CODEBUDDY_SITES, KEY_ONLY_ADDED_HARNESSES, type CodebuddySite } from '@shared/agents'
import { providerModelsCleared } from '@shared/providers'
import {
  AGENT_COLORS,
  AGENT_NAME_CHARS,
  checkCustomProxyUrl,
  DEFAULT_SETTINGS,
  normalizeCustomProxyUrl,
  isAgentColor,
  type AgentColor,
  type AgentProxyMode,
  type AgentProxySettings,
} from '@shared/settings'
import { wrongBypassRanges } from '@shared/proxy-bypass'
import { redactProxyCredentials } from '@shared/proxy-text'
import { MULTI_AGENT_HARNESSES, type AgentId, type HarnessId } from '@shared/thread'
import { AgentMark, AgentTile } from '@renderer/components/agents/agent-mark'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { Icon } from '@renderer/components/affect/app-shell'
import { Dialog, DialogClose, DialogDescription, DialogTitle } from '@renderer/components/ui/dialog'
import { RadioGroup, RadioGroupItem } from '@renderer/components/ui/radio-group'
import { SheetInput } from '@renderer/components/ui/themed-field'
import { usesModelProviders } from '@renderer/features/agents/readiness'
import { errorMessage } from '@renderer/lib/host'
import { clearFirstRead } from '@renderer/features/session/new-session/prepared'
import type { AgentsStoreHook } from '@renderer/stores/agents'
import {
  setAgentOfficialDisabled,
  setAgentProviderConfig,
  useHostModelProviders,
} from '@renderer/stores/agent-providers'
import { useHostScope } from '@renderer/stores/host-scope'
import { ensureProtocolBridge } from '@renderer/stores/protocol-bridge'
import { openAgentSettings, openHarnessSettings } from '@renderer/stores/view'
import { enabledModelsCount } from './providers/helpers'
import { ProviderProblemLabel } from './providers/provider-problem'
import { providerProblemOf } from './providers/provider-problem-kind'
import { harnessVersion } from './agent-helpers'
import {
  LoadingDots,
  MiddlePath,
  PathText,
  Segmented,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from './controls'
import type { AddAgentRequest } from './add-agent-request'
import { requestAgyLoginDialog } from './antigravity-login-state'
import { Choice, DIALOG_MONO_FIELD, SettingsDialogContent, SettingsField } from './settings-dialog'
import { hasBalanceFigure } from './providers/balance-age'
import { BalanceFigure } from './providers/balance-figure'
import { type KeyValue, ApiKeyFields } from './agent-api-key'
import { sourcesLine } from './agent-sources-line'

/** How long the dialog waits for the host to list an agent it just added, before giving up. */
const ADDED_WAIT_MS = 10_000

/** Resolves once the host lists the agent, which follows the settings change that added it. */
function listed(agents: AgentsStoreHook, agentId: AgentId): Promise<void> {
  return new Promise((resolve, reject) => {
    const known = agents.getState().byId[agentId]
    if (known && known.registered !== false) return resolve()
    const timer = setTimeout(() => {
      stop()
      reject(new Error(`${agentId} did not appear`))
    }, ADDED_WAIT_MS)
    const stop = agents.subscribe((state) => {
      const status = state.byId[agentId]
      if (!status || status.registered === false) return
      clearTimeout(timer)
      stop()
      resolve()
    })
  })
}

type Login = 'terminal' | 'api-key'

export type AgyConfigMode = 'isolated' | 'shared'

function agySlugPreview(rawName: string): string {
  const slug = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `~/.kettu/agents/antigravity~${slug || 'account'}`
}

/**
 * Adding an agent: its harness, its name and accent dot, its folder (managed or existing), and
 * how it signs in. Follows the finalized B+ layout for Antigravity multi-account isolation.
 */
export function AddAgentDialog({
  open,
  onOpenChange,
  harnesses,
  preset,
  finalFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  harnesses: AgentStatus[]
  /** Fills the form in for a separate agent of a harness; null for an empty one. */
  preset: AddAgentRequest | null
  /** Takes focus on close: the dialog's autofocused field is taken for the opener otherwise. */
  finalFocus: RefObject<HTMLElement | null>
}) {
  const { api, hostId, request, useAgentsStore, useSettingsStore } = useHostScope()
  const { t } = useTranslation(['settings', 'common'])
  const [harness, setHarness] = useState<HarnessId>(harnesses[0]?.harnessId ?? 'claude-code')
  const [name, setName] = useState('')
  const [pickedColor, setPickedColor] = useState<AgentColor>('teal')
  const [colorTouched, setColorTouched] = useState(false)
  const [folder, setFolder] = useState<'default' | 'new' | 'existing'>('default')
  const [picked, setPicked] = useState<string | null>(null)
  const [login, setLogin] = useState<Login>('terminal')
  const [site, setSite] = useState<CodebuddySite>('international')
  const [key, setKey] = useState<KeyValue>({ key: '' })
  const [agyConfigMode, setAgyConfigMode] = useState<AgyConfigMode>('isolated')
  const [proxyMode, setProxyMode] = useState<AgentProxyMode>('follow')
  const [proxyUrl, setProxyUrl] = useState('')
  const [proxyNoProxy, setProxyNoProxy] = useState('')
  const [proxyTouched, setProxyTouched] = useState(false)
  const [folderProbe, setFolderProbe] = useState<AgyFolderProbe | null>(null)
  const [probingFolder, setProbingFolder] = useState(false)
  const [officialEnabled, setOfficialEnabled] = useState(true)
  const [selectedProviderIds, setSelectedProviderIds] = useState<readonly string[]>([])
  const [flowState, setFlowState] = useState<AddAgentFlowState>(INITIAL_ADD_AGENT_FLOW_STATE)
  const [busy, setBusy] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const folderProbeSeq = useRef(0)
  const activeTokenRef = useRef({ active: true })
  const flowStateRef = useRef<AddAgentFlowState>(INITIAL_ADD_AGENT_FLOW_STATE)
  const busyRef = useRef(false)
  const rollingBackRef = useRef(false)
  const hostSources = useHostModelProviders(hostId)
  const hostProviders = hostSources.providers.filter((provider) => !provider.disabled)
  const globalProxy = useSettingsStore((s) => s.settings.proxy ?? DEFAULT_SETTINGS.proxy)
  const checkpoint = flowState.checkpoint
  const hasPartialFailure = checkpoint !== null && flowState.lastErrorPhase !== null
  const creationLocked = checkpoint !== null
  const lockedIdentity = checkpoint?.identity ?? null
  const lockedHarnessStatus = useAgentsStore((s) =>
    lockedIdentity ? s.byId[lockedIdentity.harnessId] : undefined,
  )
  const createdAgentStatus = useAgentsStore((s) =>
    checkpoint ? s.byId[checkpoint.agentId] : undefined,
  )
  const canOpenCreated = Boolean(
    checkpoint && createdAgentStatus && createdAgentStatus.registered !== false,
  )
  const chosen = lockedIdentity
    ? (harnesses.find((h) => h.harnessId === lockedIdentity.harnessId) ??
      lockedHarnessStatus ??
      harnesses[0])
    : (harnesses.find((h) => h.harnessId === harness) ?? harnesses[0])
  const harnessOptions =
    chosen && !harnesses.some((h) => h.harnessId === chosen.harnessId)
      ? [chosen, ...harnesses]
      : harnesses
  const canUseDefault = lockedIdentity ? lockedIdentity.useDefault : chosen?.registered === false
  const multiple = !!chosen && MULTI_AGENT_HARNESSES.includes(chosen.harnessId)
  const selectedFolder = lockedIdentity
    ? lockedIdentity.folder
    : folder === 'default' && !canUseDefault
      ? 'new'
      : folder
  const useDefault = lockedIdentity ? lockedIdentity.useDefault : selectedFolder === 'default'
  const isAddedAgy = !useDefault && chosen?.harnessId === 'antigravity'
  const agyTooOld = isAddedAgy && !!chosen?.isolation && !chosen.isolation.supported
  const existingFolderPath = lockedIdentity ? lockedIdentity.existingFolder : picked
  const existingHasUsableToken =
    isAddedAgy &&
    selectedFolder === 'existing' &&
    existingFolderPath !== null &&
    folderProbe?.usable === true
  const trimmed = lockedIdentity
    ? lockedIdentity.name
    : useDefault
      ? (chosen?.harnessName ?? '')
      : name.trim()
  const tooLong = [...trimmed].length > AGENT_NAME_CHARS
  const supportsProviders = !!chosen && supportsModelProviders(chosen.harnessId)
  const usableSelectedProviderIds = supportsProviders
    ? hostProviders
        .filter(
          (provider) =>
            selectedProviderIds.includes(provider.id) &&
            resolveProviderRoute(chosen.harnessId, provider, null).kind !== 'unavailable',
        )
        .map((provider) => provider.id)
    : []
  const deepseekSkipApiKey =
    chosen?.harnessId === 'deepseek' && (!officialEnabled || usableSelectedProviderIds.length > 0)
  // An added agent of such a harness has no other sign-in, and picks the site its key is from.
  const keyOnly = !useDefault && !!chosen && KEY_ONLY_ADDED_HARNESSES.includes(chosen.harnessId)
  // A harness Kettu hands no key to, such as Google Antigravity, signs in on the agent's page.
  const takesKey = !!chosen?.apiKey
  const loginMode: Login = keyOnly ? 'api-key' : takesKey ? login : 'terminal'
  const showLoginField =
    !useDefault && (takesKey || keyOnly) && (!supportsProviders || officialEnabled)
  const trimmedProxyUrl = proxyUrl.trim()
  const proxyUrlIssue = proxyMode === 'custom' ? checkCustomProxyUrl(trimmedProxyUrl) : null
  const wrongRanges = wrongBypassRanges(proxyNoProxy)
  const shownProxyIssue =
    proxyUrlIssue === 'socks-credentials' || proxyUrlIssue === 'path-query-fragment'
      ? proxyUrlIssue
      : proxyTouched
        ? proxyUrlIssue
        : null
  const valid =
    !!chosen &&
    !agyTooOld &&
    trimmed.length > 0 &&
    !tooLong &&
    (useDefault || multiple) &&
    (selectedFolder !== 'existing' || existingFolderPath !== null) &&
    (useDefault ||
      !showLoginField ||
      loginMode === 'terminal' ||
      deepseekSkipApiKey ||
      key.key.trim().length > 0) &&
    (proxyMode !== 'custom' || proxyUrlIssue === null)

  const resetFormState = (): void => {
    setName('')
    setPickedColor('teal')
    setColorTouched(false)
    setFolder('default')
    setPicked(null)
    setLogin('terminal')
    setSite('international')
    setKey({ key: '' })
    setAgyConfigMode('isolated')
    setProxyMode('follow')
    setProxyUrl('')
    setProxyNoProxy('')
    setProxyTouched(false)
    setFolderProbe(null)
    setProbingFolder(false)
    setOfficialEnabled(true)
    setSelectedProviderIds([])
    setFlowState(INITIAL_ADD_AGENT_FLOW_STATE)
    setRollingBack(false)
    setError(null)
    setBusy(false)
  }

  const hostScopeKey = hostId ?? '__local__'
  const scopeKey = `${open ? 'open' : 'closed'}:${hostScopeKey}`
  const [seenScopeKey, setSeenScopeKey] = useState(`closed:${hostScopeKey}`)
  const ofPreset = useAgentsStore((s) =>
    preset ? s.order.filter((id) => s.byId[id]?.harnessId === preset.harnessId).length : 0,
  )
  if (seenScopeKey !== scopeKey) {
    setSeenScopeKey(scopeKey)
    const prevHostKey = seenScopeKey.slice(seenScopeKey.indexOf(':') + 1)
    if (!open || prevHostKey !== hostScopeKey) {
      resetFormState()
    }
    const presetHarness = harnesses.find((h) => h.harnessId === preset?.harnessId)
    if (open && presetHarness) {
      setHarness(presetHarness.harnessId)
      setName(`${presetHarness.harnessName} ${ofPreset + 1}`)
      setFolder('new')
      setAgyConfigMode('shared')
    }
  }

  useEffect(() => {
    const token = { active: true }
    activeTokenRef.current.active = false
    activeTokenRef.current = token
    flowStateRef.current = INITIAL_ADD_AGENT_FLOW_STATE
    busyRef.current = false
    rollingBackRef.current = false
    return () => {
      token.active = false
    }
  }, [open, hostId])

  const updateFlowState = (next: AddAgentFlowState): void => {
    flowStateRef.current = next
    setFlowState(next)
  }

  const runFolderProbe = (folderPath: string): void => {
    const token = activeTokenRef.current
    const seq = ++folderProbeSeq.current
    setFolderProbe(null)
    setProbingFolder(true)
    void request('agents.probeAgyFolder', { folder: folderPath })
      .then((result) => {
        if (token.active && folderProbeSeq.current === seq) setFolderProbe(result)
      })
      .catch(() => {
        if (token.active && folderProbeSeq.current === seq) setFolderProbe(null)
      })
      .finally(() => {
        if (token.active && folderProbeSeq.current === seq) setProbingFolder(false)
      })
  }

  const reset = (): void => {
    activeTokenRef.current.active = false
    activeTokenRef.current = { active: true }
    folderProbeSeq.current++
    flowStateRef.current = INITIAL_ADD_AGENT_FLOW_STATE
    busyRef.current = false
    rollingBackRef.current = false
    resetFormState()
  }

  const toggleProviderSelection = (providerId: string, nextOn: boolean): void => {
    setSelectedProviderIds((prev) => {
      const others = prev.filter((id) => id !== providerId)
      return nextOn ? [...others, providerId] : others
    })
  }

  const pick = async (): Promise<void> => {
    if (creationLocked || busyRef.current || rollingBackRef.current) return
    const token = activeTokenRef.current
    try {
      const path = await api.dialogs.chooseAgentFolder()
      if (!token.active || flowStateRef.current.checkpoint !== null) return
      if (path) {
        setPicked(path)
        setFolder('existing')
        if (chosen?.harnessId === 'antigravity') runFolderProbe(path)
      }
    } catch (e) {
      if (token.active) setError(errorMessage(e))
    }
  }

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busyRef.current || rollingBackRef.current || !chosen) return
    const token = activeTokenRef.current
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const agentProxy: AgentProxySettings | null =
        proxyMode === 'direct'
          ? { mode: 'direct' }
          : proxyMode === 'custom'
            ? {
                mode: 'custom',
                url: normalizeCustomProxyUrl(trimmedProxyUrl),
                noProxy: proxyNoProxy.trim(),
              }
            : null
      const identity = lockedIdentity ?? {
        hostId,
        harnessId: chosen.harnessId,
        useDefault,
        name: trimmed,
        folder: selectedFolder,
        existingFolder: selectedFolder === 'existing' ? picked : null,
        agySharedConfig: isAddedAgy && agyConfigMode === 'shared',
      }
      const plan: AddAgentPlan = {
        identity,
        config: {
          agentProxy,
          color: !identity.useDefault && colorTouched ? pickedColor : null,
          supportsProviders,
          selectedProviderIds: usableSelectedProviderIds,
          officialEnabled,
          codebuddySite: keyOnly ? site : null,
          apiKey:
            !identity.useDefault &&
            showLoginField &&
            loginMode === 'api-key' &&
            key.key.trim().length > 0
              ? key.key.trim()
              : null,
        },
      }
      const outcome = await runAddAgentFlow(flowStateRef.current, plan, {
        addAgent: ({ harnessId, name: agentLabel, folder: targetFolder, sharedConfig }) =>
          api.settings.addAgent(
            harnessId,
            agentLabel,
            targetFolder,
            sharedConfig !== undefined ? { sharedConfig } : undefined,
          ),
        enableDefaultAgent: (harnessId, proxy) =>
          useSettingsStore.getState().update({
            agents: { [harnessId]: { enabled: true, hidden: false } },
            ...(proxy ? { agentProxies: { [harnessId]: proxy } } : {}),
          }),
        setAgentProxy: (agentId, proxy) =>
          useSettingsStore.getState().update({
            agentProxies: { [agentId]: proxy },
          }),
        setAgentColor: (agentId, color) => api.settings.setAgentColor(agentId, color),
        waitForListed: (agentId) => listed(useAgentsStore, agentId),
        bindProviders: async (agentId, providerIds) => {
          const nextCfg = await request('agentProviders.setSelected', {
            agentId,
            selections: providerIds.map((providerId) => ({ providerId })),
          })
          setAgentProviderConfig(hostId, agentId, nextCfg)
          const needsBridge = providerIds.some((providerId) => {
            const provider = hostProviders.find((p) => p.id === providerId)
            if (!provider) return false
            const binding = nextCfg.bindings.find((b) => b.providerId === providerId) ?? null
            return resolveProviderRoute(identity.harnessId, provider, binding).kind === 'convert'
          })
          if (needsBridge) ensureProtocolBridge(hostId)
        },
        setOfficialDisabled: (agentId, disabled) =>
          setAgentOfficialDisabled(hostId, agentId, disabled),
        setCodebuddySite: (agentId, nextSite) =>
          request('agents.setCodebuddySite', { agentId, change: { site: nextSite } }),
        setApiKey: (agentId, apiKeyValue) =>
          request('agents.setApiKey', { agentId, key: apiKeyValue }),
        onCheckpoint: (nextCheckpoint) => {
          if (!token.active) return
          updateFlowState({
            checkpoint: nextCheckpoint,
            lastErrorPhase: flowStateRef.current.lastErrorPhase,
          })
        },
      })
      if (!token.active) return
      if (outcome.kind === 'completed') {
        updateFlowState(outcome.state)
        if (isAddedAgy && !existingHasUsableToken) {
          requestAgyLoginDialog(outcome.agentId)
        }
        clearFirstRead(hostId, outcome.agentId)
        busyRef.current = false
        onOpenChange(false)
        reset()
        openAgentSettings(outcome.agentId)
        return
      }
      updateFlowState(outcome.state)
      if (outcome.kind === 'create_failed') {
        setError(errorMessage(outcome.error))
      } else if (outcome.kind === 'partial_failure') {
        const messageKey = addAgentPartialFailureMessageKey(
          outcome.phase,
          usesModelProviders(chosen),
        )
        setError(t(messageKey, { error: errorMessage(outcome.error) }))
      } else {
        setError(t('agents.add.partialCreatedHint'))
      }
    } finally {
      if (token.active) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }

  const rollbackCreated = async (): Promise<void> => {
    const activeCheckpoint = flowStateRef.current.checkpoint
    if (!activeCheckpoint || busyRef.current || rollingBackRef.current) return
    const token = activeTokenRef.current
    rollingBackRef.current = true
    setRollingBack(true)
    setError(null)
    try {
      const outcome = await rollbackAddAgentCheckpoint(flowStateRef.current, {
        removeAgent: (agentId, trash) => api.settings.removeAgent(agentId, trash),
      })
      if (!token.active) return
      updateFlowState(outcome.state)
      if (outcome.kind === 'rollback_failed') {
        setError(
          t('agents.add.removeCreatedFailed', {
            name: activeCheckpoint.identity.name,
            error: errorMessage(outcome.error),
          }),
        )
      }
    } finally {
      if (token.active) {
        rollingBackRef.current = false
        setRollingBack(false)
      }
    }
  }

  const openCreatedAgent = (): void => {
    const activeCheckpoint = flowStateRef.current.checkpoint
    if (!activeCheckpoint || busyRef.current || rollingBackRef.current) return
    clearFirstRead(hostId, activeCheckpoint.agentId)
    onOpenChange(false)
    reset()
    openAgentSettings(activeCheckpoint.agentId)
  }

  const controlsBusy = busy || rollingBack
  const identityDisabled = creationLocked || controlsBusy

  const submitLabel = hasPartialFailure
    ? t('agents.add.retrySetup')
    : isAddedAgy
      ? existingHasUsableToken
        ? t('agents.add.submit')
        : t('agents.antigravity.submitAndSignIn')
      : t('agents.add.submit')

  return (
    <Dialog
      protected
      surface="secret-entry"
      open={open}
      onOpenChange={(next) => {
        if (!next && (busyRef.current || rollingBackRef.current)) return
        onOpenChange(next)
        if (!next) reset()
      }}
    >
      <SettingsDialogContent
        className="flex flex-col overflow-hidden sm:max-w-138"
        finalFocus={finalFocus}
      >
        <form className="contents" onSubmit={(event) => void submit(event)}>
          <div className="k-agy-head">
            <div className="k-agy-head__row">
              <div className="k-agy-head__lead">
                {chosen && (
                  <AgentTile
                    agent={chosen.harnessId}
                    size={36}
                    dot={useDefault ? null : pickedColor}
                  />
                )}
                <div className="k-agy-head__text">
                  <DialogTitle className="kettu-sd__title">{t('agents.add.title')}</DialogTitle>
                  <DialogDescription className="k-agy-head__desc">
                    {isAddedAgy
                      ? t('agents.antigravity.addDescription')
                      : t('agents.add.description')}
                  </DialogDescription>
                </div>
              </div>
              <DialogClose
                render={
                  <button
                    type="button"
                    className="ui-as-icon-btn"
                    disabled={controlsBusy}
                    aria-label={t('common:actions.close')}
                  />
                }
              >
                <Icon icon={Cancel01Icon} size={16} />
              </DialogClose>
            </div>
          </div>

          <div className="k-agy-body min-h-0 flex-1 overflow-y-auto">
            <div className="kettu-sd__field">
              <div className="k-agy-field-head">
                <span className="k-agy-field-head__label">{t('agents.add.harness')}</span>
              </div>
              <SettingSelect
                label={t('agents.add.harness')}
                fullWidth
                disabled={identityDisabled}
                value={chosen?.harnessId ?? harness}
                options={harnessOptions.map((h) => {
                  const ver = harnessVersion(h)
                  return {
                    value: h.harnessId,
                    label: h.harnessName,
                    icon: <AgentMark agent={h.harnessId} size={16} />,
                    meta: ver ? `v${ver}` : undefined,
                    hint:
                      h.harnessId === 'antigravity'
                        ? t('agents.antigravity.harnessMenuHint')
                        : MULTI_AGENT_HARNESSES.includes(h.harnessId)
                          ? t('agents.add.harnessMultiHint')
                          : undefined,
                  }
                })}
                onChange={(next) => {
                  if (creationLocked) return
                  setHarness(next)
                  setPicked(null)
                  setFolder('default')
                  setAgyConfigMode('isolated')
                  setFolderProbe(null)
                  if (!supportsModelProviders(next)) setOfficialEnabled(true)
                  setError(null)
                }}
              />
            </div>

            {!useDefault && (
              <div className="kettu-sd__field">
                <div className="k-agy-field-head">
                  <label htmlFor="agent-name">{t('agents.add.nameAndColor')}</label>
                  <span className="k-agy-field-head__aux">{t('agents.add.nameAndColorHint')}</span>
                </div>
                <div className="k-agy-name-row">
                  <SheetInput
                    id="agent-name"
                    value={lockedIdentity ? lockedIdentity.name : name}
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    disabled={identityDisabled}
                    placeholder={t('agents.add.namePlaceholder')}
                    aria-invalid={tooLong || undefined}
                    className="k-agy-input"
                    onChange={(event) => {
                      if (!creationLocked) setName(event.target.value)
                    }}
                  />
                  <RadioGroup
                    aria-label={t('agents.color.name')}
                    value={pickedColor}
                    disabled={controlsBusy}
                    onValueChange={(next) => {
                      if (isAgentColor(next)) {
                        setPickedColor(next)
                        setColorTouched(true)
                      }
                    }}
                    className="k-agy-swatches"
                  >
                    {AGENT_COLORS.map((option) => (
                      <RadioGroupItem
                        key={option}
                        value={option}
                        aria-label={t(`agents.color.${option}`)}
                        title={t(`agents.color.${option}`)}
                        style={{ backgroundColor: `var(--agent-${option})` }}
                        className="size-4 shadow-none data-checked:border-0 data-checked:shadow-[0_0_0_2px_var(--bg-surface),0_0_0_3.5px_var(--control-on)]"
                      />
                    ))}
                  </RadioGroup>
                </div>
                {tooLong && (
                  <span className="kettu-sd__error">
                    {t('agents.add.nameTooLong', { count: AGENT_NAME_CHARS })}
                  </span>
                )}
              </div>
            )}

            {isAddedAgy ? (
              <>
                {agyTooOld && chosen?.isolation ? (
                  <div className="k-agy-slot flex-col items-stretch gap-3" data-tone="warn">
                    <div className="k-agy-slot__lead items-start">
                      <span className="mt-0.5 text-warning">
                        <Icon icon={Alert02Icon} size={15} />
                      </span>
                      <div className="k-agy-slot__text">
                        <span className="k-agy-slot__title">
                          {t('agents.antigravity.versionTooOldTitle', {
                            version: chosen.version ?? '',
                          })}
                        </span>
                        <span className="k-agy-slot__sub">
                          {t('agents.antigravity.versionTooOld', {
                            version: chosen.version ?? '',
                            minVersion: chosen.isolation.minVersion,
                          })}
                        </span>
                      </div>
                    </div>
                    <div className="flex justify-end">
                      <SetButton
                        size="sm"
                        variant="primary"
                        onClick={() => {
                          onOpenChange(false)
                          openHarnessSettings(chosen.harnessId)
                        }}
                      >
                        {t('agents.antigravity.updateHarnessButton')}
                      </SetButton>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="kettu-sd__field">
                      <div className="k-agy-field-head">
                        <span className="k-agy-field-head__label">
                          {t('agents.antigravity.configModeLabel')}
                        </span>
                        <span className="k-agy-field-head__aux">
                          {t('agents.antigravity.configModeAux')}
                        </span>
                      </div>
                      <div
                        role="radiogroup"
                        aria-label={t('agents.antigravity.configModeLabel')}
                        className="k-agy-cards-2"
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={agyConfigMode === 'isolated'}
                          data-active={agyConfigMode === 'isolated' || undefined}
                          disabled={identityDisabled}
                          className="k-agy-card"
                          onClick={() => {
                            if (!creationLocked) setAgyConfigMode('isolated')
                          }}
                        >
                          <span className="k-agy-card__top">
                            <span className="k-agy-card__title">
                              <Icon icon={Shield01Icon} size={14} />
                              {t('agents.antigravity.configIsolatedTitle')}
                            </span>
                            <span className="k-agy-radio" aria-hidden="true" />
                          </span>
                          <span className="k-agy-card__desc">
                            {t('agents.antigravity.configIsolatedHint')}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={agyConfigMode === 'shared'}
                          data-active={agyConfigMode === 'shared' || undefined}
                          disabled={identityDisabled}
                          className="k-agy-card"
                          onClick={() => {
                            if (!creationLocked) setAgyConfigMode('shared')
                          }}
                        >
                          <span className="k-agy-card__top">
                            <span className="k-agy-card__title">
                              <Icon icon={Link01Icon} size={14} />
                              {t('agents.antigravity.configSharedTitle')}
                            </span>
                            <span className="k-agy-radio" aria-hidden="true" />
                          </span>
                          <span className="k-agy-card__desc">
                            {t('agents.antigravity.configSharedHint')}
                          </span>
                        </button>
                      </div>
                    </div>

                    <div className="kettu-sd__field">
                      <div className="k-agy-field-head">
                        <span className="k-agy-field-head__label">
                          {t('agents.antigravity.storageLabel')}
                        </span>
                        <div className="flex items-center gap-2">
                          {canUseDefault && !creationLocked && (
                            <button
                              type="button"
                              className="k-agy-link-btn"
                              disabled={identityDisabled}
                              onClick={() => {
                                if (creationLocked) return
                                setFolder('default')
                                setPicked(null)
                                setFolderProbe(null)
                              }}
                            >
                              {t('agents.add.folderDefault')}
                            </button>
                          )}
                          <button
                            type="button"
                            className="k-agy-link-btn"
                            disabled={identityDisabled}
                            onClick={() => {
                              if (creationLocked) return
                              if (selectedFolder === 'existing') {
                                setFolder('new')
                                setPicked(null)
                                setFolderProbe(null)
                              } else {
                                void pick()
                              }
                            }}
                          >
                            {selectedFolder === 'existing'
                              ? t('agents.antigravity.restoreAutoFolder')
                              : t('agents.antigravity.switchExistingFolder')}
                          </button>
                        </div>
                      </div>

                      {selectedFolder === 'existing' && existingFolderPath ? (
                        <div
                          className="k-agy-slot"
                          data-tone={folderProbe?.usable ? 'ok' : undefined}
                        >
                          <div className="k-agy-slot__lead">
                            {probingFolder ? (
                              <LoadingDots decorative className="size-3.5" />
                            ) : folderProbe?.usable ? (
                              <Icon icon={CheckmarkCircle02Icon} size={15} />
                            ) : (
                              <Icon icon={FolderOpenIcon} size={15} />
                            )}
                            <div className="k-agy-slot__text">
                              <span className="k-agy-slot__title">
                                {probingFolder
                                  ? t('agents.antigravity.folderProbing')
                                  : folderProbe?.usable
                                    ? folderProbe.email
                                      ? t('agents.antigravity.folderHasToken', {
                                          email: folderProbe.email,
                                        })
                                      : t('agents.antigravity.folderHasTokenUnknown')
                                    : t('agents.antigravity.folderEmpty')}
                              </span>
                              <span className="k-agy-slot__sub k-mono">{existingFolderPath}</span>
                            </div>
                          </div>
                          <SetButton
                            size="sm"
                            disabled={identityDisabled}
                            onClick={() => void pick()}
                          >
                            {t('agents.antigravity.changeFolder')}
                          </SetButton>
                        </div>
                      ) : (
                        <div className="k-agy-slot">
                          <div className="k-agy-slot__lead">
                            <Icon icon={FolderOpenIcon} size={15} />
                            <MiddlePath
                              path={agySlugPreview(trimmed)}
                              className="k-agy-slot__title k-mono font-normal text-secondary"
                            />
                          </div>
                          <span className="k-agy-tag">{t('agents.antigravity.autoManaged')}</span>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </>
            ) : (
              <SettingsField label={t('agents.add.folder')}>
                <RadioGroup
                  aria-label={t('agents.add.folder')}
                  value={selectedFolder}
                  disabled={identityDisabled}
                  onValueChange={(next) => {
                    if (!creationLocked) setFolder(next as typeof folder)
                  }}
                  className="kettu-sd__choices"
                >
                  {canUseDefault && (
                    <Choice
                      value="default"
                      checked={useDefault}
                      title={t('agents.add.folderDefault')}
                      description={t('agents.add.folderDefaultHint', {
                        name: chosen?.harnessName ?? '',
                      })}
                    />
                  )}
                  {multiple && (
                    <>
                      <Choice
                        value="new"
                        checked={selectedFolder === 'new'}
                        title={t('agents.add.folderNew')}
                        description={t('agents.add.folderNewHint')}
                      />
                      <Choice
                        value="existing"
                        checked={selectedFolder === 'existing'}
                        title={t('agents.add.folderExisting')}
                        description={t('agents.add.folderExistingHint')}
                        extra={
                          selectedFolder === 'existing' && (
                            <span className="k-end k-shrink">
                              {existingFolderPath && <PathText path={existingFolderPath} />}
                              <SetButton
                                icon={<Icon icon={FolderOpenIcon} size={14} />}
                                disabled={identityDisabled}
                                onClick={() => void pick()}
                              >
                                {t('agents.add.choose')}
                              </SetButton>
                            </span>
                          )
                        }
                      />
                    </>
                  )}
                </RadioGroup>
              </SettingsField>
            )}

            {supportsProviders &&
              chosen &&
              (() => {
                const isNativeProviders = usesModelProviders(chosen)
                const officialTitle = t(
                  isNativeProviders
                    ? 'agents.modelProviders.officialRow.nativeTitle'
                    : 'agents.modelProviders.officialRow.officialTitle',
                )
                const officialBadge = t(
                  isNativeProviders
                    ? 'agents.modelProviders.officialRow.nativeBadge'
                    : 'agents.modelProviders.officialRow.officialBadge',
                )
                const officialSubtitle = officialEnabled
                  ? t(
                      isNativeProviders
                        ? 'agents.add.modelSources.nativeEnabledHint'
                        : 'agents.add.modelSources.officialEnabledHint',
                    )
                  : t(
                      isNativeProviders
                        ? 'agents.modelProviders.officialRow.disabledNativeSubtitle'
                        : 'agents.modelProviders.officialRow.disabledSubtitle',
                    )
                const effectHint =
                  !officialEnabled && usableSelectedProviderIds.length > 0
                    ? t('agents.add.modelSources.effectProviderOnly', {
                        count: usableSelectedProviderIds.length,
                      })
                    : !officialEnabled
                      ? t('agents.add.modelSources.effectNone')
                      : usableSelectedProviderIds.length > 0
                        ? t('agents.add.modelSources.effectBoth', {
                            count: usableSelectedProviderIds.length,
                          })
                        : undefined
                return (
                  <SettingsField label={t('agents.add.modelSources.label')} hint={effectHint}>
                    <div className="kmp-card">
                      <div className="kmp-arow" data-off={!officialEnabled ? '' : undefined}>
                        <div className="kmp-arow__main kmp-arow__main--compact">
                          <span className="kmp-arow__mark" aria-hidden="true">
                            <AgentMark agent={chosen.harnessId} size={18} hostId={hostId} />
                          </span>
                          <b>{officialTitle}</b>
                          <span className="kmp-tag">{officialBadge}</span>
                          <span className="kmp-arow__models" title={officialSubtitle}>
                            {officialSubtitle}
                          </span>
                          <span className="kmp-arow__end">
                            <SettingSwitch
                              label={officialTitle}
                              checked={officialEnabled}
                              disabled={controlsBusy}
                              onChange={setOfficialEnabled}
                            />
                          </span>
                        </div>
                      </div>
                      {hostProviders.length === 0 ? (
                        <p className="kmp-add-sources-empty">
                          {t(
                            hostSources.loaded
                              ? 'agents.add.modelSources.emptyProvidersHint'
                              : sourcesLine(hostSources),
                          )}
                        </p>
                      ) : (
                        hostProviders.map((provider) => {
                          const route = resolveProviderRoute(chosen.harnessId, provider, null)
                          const needsConvert = route.kind === 'convert'
                          const isUnavailable = route.kind === 'unavailable'
                          const checked = usableSelectedProviderIds.includes(provider.id)
                          const enabledCount =
                            enabledModelsCount(provider.models) || provider.models.length
                          const modelsSummary =
                            provider.models.length === 0
                              ? t('agents.modelProviders.noModelsHint')
                              : providerModelsCleared(provider)
                                ? t('agents.modelProviders.noneTicked')
                                : t('agents.modelProviders.modelCount', { count: enabledCount })
                          const problem = providerProblemOf(provider)
                          return (
                            <div
                              key={provider.id}
                              className="kmp-arow shrink-0 [contain-intrinsic-size:auto_40px] [content-visibility:auto] focus-within:[content-visibility:visible] hover:[content-visibility:visible]"
                              data-unavail={isUnavailable ? '' : undefined}
                            >
                              <div className="kmp-arow__main kmp-arow__main--compact">
                                <ProviderMark
                                  id={provider.icon || provider.presetId || provider.id}
                                  name={provider.name}
                                  isLocal={provider.isLocal}
                                  size={18}
                                  boxSize={18}
                                />
                                <b>{provider.name}</b>
                                {needsConvert && (
                                  <span className="kmp-via">
                                    <Icon icon={Exchange01Icon} size={11} />
                                    {t('agents.modelProviders.convertedBadge')}
                                  </span>
                                )}
                                <span className="kmp-arow__models" title={modelsSummary}>
                                  {modelsSummary}
                                </span>
                                <span className="kmp-arow__end">
                                  {problem ? (
                                    <ProviderProblemLabel problem={problem} />
                                  ) : hasBalanceFigure(provider) ? (
                                    <BalanceFigure provider={provider} muted />
                                  ) : null}
                                  <SettingSwitch
                                    label={provider.name}
                                    checked={checked}
                                    disabled={isUnavailable || controlsBusy}
                                    onChange={(next) => toggleProviderSelection(provider.id, next)}
                                  />
                                </span>
                              </div>
                            </div>
                          )
                        })
                      )}
                    </div>
                  </SettingsField>
                )
              })()}

            {keyOnly && (
              <SettingsField label={t('agents.add.site')} hint={t('agents.add.siteHint')}>
                <SettingSelect
                  label={t('agents.add.site')}
                  fullWidth
                  disabled={controlsBusy}
                  value={site}
                  options={CODEBUDDY_SITES.map((value) => ({
                    value,
                    label: t(`agents.codebuddy.site.${value}`),
                  }))}
                  onChange={setSite}
                />
              </SettingsField>
            )}

            {showLoginField && (
              <SettingsField
                label={t('agents.add.login')}
                hint={keyOnly && t('agents.keyOnly.note', { name: chosen?.harnessName ?? '' })}
              >
                <RadioGroup
                  aria-label={t('agents.add.login')}
                  value={loginMode}
                  disabled={controlsBusy}
                  onValueChange={(next) => setLogin(next as Login)}
                  className="kettu-sd__choices"
                >
                  {!keyOnly && (
                    <Choice
                      value="terminal"
                      checked={loginMode === 'terminal'}
                      title={t('agents.add.loginTerminal')}
                      description={t('agents.add.loginTerminalHint', {
                        name: chosen?.harnessName ?? '',
                      })}
                    />
                  )}
                  <Choice
                    value="api-key"
                    checked={loginMode === 'api-key'}
                    title={t('agents.add.loginKey')}
                    description={t(
                      chosen?.harnessId === 'deepseek'
                        ? 'agents.add.loginKeyHintDeepSeek'
                        : chosen?.harnessId === 'codebuddy'
                          ? 'agents.add.loginKeyHintCodebuddy'
                          : chosen?.harnessId === 'glm'
                            ? 'agents.add.loginKeyHintGlm'
                            : 'agents.add.loginKeyHintOpenAi',
                    )}
                    extra={
                      loginMode === 'api-key' &&
                      chosen && (
                        <ApiKeyFields
                          status={chosen}
                          value={key}
                          disabled={controlsBusy}
                          onChange={setKey}
                        />
                      )
                    }
                  />
                </RadioGroup>
              </SettingsField>
            )}

            {!agyTooOld && (
              <SettingsField
                label={t('agents.proxy.name')}
                hint={
                  shownProxyIssue ? (
                    <span className="kettu-sd__error">
                      {t(
                        shownProxyIssue === 'socks-credentials'
                          ? 'agents.proxy.socksCredentials'
                          : shownProxyIssue === 'path-query-fragment'
                            ? 'agents.proxy.pathQueryFragment'
                            : 'agents.proxy.invalid',
                      )}
                    </span>
                  ) : proxyMode === 'custom' && wrongRanges.length > 0 ? (
                    <span className="kettu-sd__error">
                      {t('advanced.proxy.wrongRanges', { entries: wrongRanges.join(', ') })}
                    </span>
                  ) : proxyMode === 'follow' ? (
                    globalProxy.mode === 'custom' ? (
                      t('agents.proxy.addFollowCustomHint', {
                        url: redactProxyCredentials(globalProxy.url),
                      })
                    ) : (
                      t('agents.proxy.addFollowEnvironmentHint')
                    )
                  ) : proxyMode === 'direct' ? (
                    t('agents.proxy.addDirectHint')
                  ) : (
                    t('agents.proxy.addCustomHint')
                  )
                }
              >
                <div className="kettu-sd__stack">
                  <Segmented<AgentProxyMode>
                    label={t('agents.proxy.name')}
                    value={proxyMode}
                    disabled={controlsBusy}
                    options={[
                      { value: 'follow', label: t('agents.proxy.follow') },
                      { value: 'direct', label: t('agents.proxy.direct') },
                      { value: 'custom', label: t('agents.proxy.custom') },
                    ]}
                    onChange={(next) => {
                      setProxyMode(next)
                      setProxyTouched(false)
                    }}
                  />
                  {proxyMode === 'custom' && (
                    <>
                      <input
                        value={proxyUrl}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={controlsBusy}
                        aria-label={t('agents.proxy.url')}
                        aria-invalid={shownProxyIssue !== null || undefined}
                        placeholder="http://proxy.example.com:8080"
                        className={DIALOG_MONO_FIELD}
                        onChange={(event) => setProxyUrl(event.target.value)}
                        onBlur={() => setProxyTouched(true)}
                      />
                      <input
                        value={proxyNoProxy}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={controlsBusy}
                        aria-label={t('agents.proxy.noProxyFor')}
                        aria-invalid={wrongRanges.length > 0 || undefined}
                        placeholder="localhost, 127.0.0.1, .internal"
                        className={DIALOG_MONO_FIELD}
                        onChange={(event) => setProxyNoProxy(event.target.value)}
                      />
                    </>
                  )}
                </div>
              </SettingsField>
            )}

            {hasPartialFailure ? (
              <div
                className="k-agy-slot flex-col items-stretch gap-3"
                data-tone="warn"
                role="alert"
              >
                <div className="k-agy-slot__lead items-start">
                  <span className="mt-0.5 text-warning">
                    <Icon icon={Alert02Icon} size={15} />
                  </span>
                  <div className="k-agy-slot__text">
                    <span className="k-agy-slot__title whitespace-normal">
                      {t(
                        checkpoint.identity.useDefault
                          ? 'agents.add.partialAddedTitle'
                          : 'agents.add.partialCreatedTitle',
                        { name: checkpoint.identity.name },
                      )}
                    </span>
                    {error && <span className="k-agy-slot__sub text-danger">{error}</span>}
                    <span className="k-agy-slot__sub">{t('agents.add.partialCreatedHint')}</span>
                  </div>
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  {canOpenCreated && (
                    <SetButton
                      size="sm"
                      variant="secondary"
                      disabled={controlsBusy}
                      onClick={openCreatedAgent}
                    >
                      {t('agents.add.openCreated')}
                    </SetButton>
                  )}
                  <SetButton
                    size="sm"
                    variant="destructive"
                    loading={rollingBack}
                    disabled={busy}
                    onClick={() => void rollbackCreated()}
                  >
                    {t('agents.add.removeCreated')}
                  </SetButton>
                </div>
              </div>
            ) : (
              error && <p className="kettu-sd__error">{error}</p>
            )}
          </div>

          <div className="k-agy-foot">
            <div className="k-agy-foot__meta">
              {isAddedAgy && (
                <>
                  <Icon icon={SquareLock02Icon} size={13} />
                  <span>{t('agents.antigravity.addFooterGuarantee')}</span>
                </>
              )}
            </div>
            <div className="k-agy-foot__actions">
              <DialogClose
                render={<SetButton size="md" variant="secondary" disabled={controlsBusy} />}
              >
                {hasPartialFailure ? t('common:actions.close') : t('common:actions.cancel')}
              </DialogClose>
              <SetButton
                size="md"
                variant="primary"
                type="submit"
                loading={busy}
                disabled={(!valid && !busy) || rollingBack}
              >
                {submitLabel}
              </SetButton>
            </div>
          </div>
        </form>
      </SettingsDialogContent>
    </Dialog>
  )
}
