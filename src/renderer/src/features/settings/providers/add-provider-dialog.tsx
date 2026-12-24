// Adding a provider: pick one, then paste its key. Kettu connects by itself and the models it finds
// are ready to use, so everything else on the second screen can be left alone.

import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
  Key01Icon,
  Link01Icon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isProviderKeyQuota } from '@shared/agent-providers'
import {
  isProviderBindError,
  providerBindErrorMessageKey,
  type PendingCreatedProvider,
} from '@shared/provider-agent-bind'
import { SMALL_CATALOG_MODELS } from '@shared/provider-new-models'
import {
  isKettuDeepLink,
  parseProviderImportLink,
  resolveProviderImportTarget,
  summarizeImportTargetHosts,
  type ProviderImportLink,
  type ProviderImportLinkErrorReason,
} from '@shared/provider-links'
import {
  PROVIDER_MAX_NAME_CHARS,
  PROVIDER_PROTOCOLS,
  freeProviderName,
  isLocalEndpoints,
  isLoopbackUrl,
  maskKeyLast4,
  matchesEndpointMap,
  presetBaseAddress,
  providerProtocols,
  rewritePresetEndpointsBaseUrl,
  sameProviderName,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderCreateInput,
  type ProviderEndpoints,
  type ProviderErrorKind,
  type ProviderModel,
  type ProviderPreset,
  type ProviderTestInput,
  type ProviderTestResult,
} from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Dialog } from '@renderer/components/ui/dialog'
import { Spinner } from '@renderer/components/ui/spinner'
import { PANEL } from '@renderer/features/session/entries/helpers'
import { tellPasteBlocked } from '@renderer/lib/clipboard'
import { ClipboardBlocked, readClipboardText } from '@renderer/lib/clipboard-access'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, FindField, SetButton, SettingSelect } from '../controls'
import {
  DIALOG_FIELD,
  DIALOG_MONO_FIELD,
  SettingsDialogBody,
  SettingsDialogContent,
  SettingsDialogFooter,
  SettingsDialogHeader,
  SettingsField,
} from '../settings-dialog'
import {
  activePresetEndpointHint,
  balanceSpecToDraft,
  draftToBalanceSpec,
  draftToQuotaSpec,
  emptyBalanceSpecDraft,
  emptyQuotaSpecDraft,
  enabledModelsCount,
  failedEndpointsWithModels,
  formatCurrencyAmount,
  headersToRecord,
  hostOfEndpoints,
  isBalanceSpecDraftValid,
  isQuotaSpecDraftValid,
  openExternalUrl,
  consoleInText,
  presetConsoleName,
  presetDisplayName,
  presetRouteDisplayName,
  protocolShortName,
  resolveActivePresetRoute,
  searchCatalogPresets,
  type BalanceSpecDraft,
  type QuotaSpecDraft,
} from './helpers'
import { ImportNote, type ImportNoticeState } from './add-provider-import-note'
import { modelsAfterConnect, presetModels } from './add-provider-models'
import { WhereItGoes } from './add-provider-where'
import { BalanceSpecFields, QuotaSpecFields } from './balance-fields'
import { ModelFactsMenu } from './model-facts-menu'
import { ModelMakerPicker } from './model-maker-picker'
import { protocolSummary } from './protocol-summary'
import { useAgentsFor } from './provider-agents'
import { ProviderAgentsField } from './provider-agents-section'
import { ProviderCatalog, ProviderSearchResults } from './provider-catalog'
import { attachProviderCatalogGlide } from './providers-glide'
import { EndpointHintTooltip, ProtocolTestTable, ProviderErrorAlert } from './provider-alert'

export type AddProviderStart =
  | { kind: 'pick'; query?: string }
  | { kind: 'preset'; preset: ProviderPreset }
  | { kind: 'custom' }
  | { kind: 'link' }
  | { kind: 'import'; draft: ProviderImportLink; nonce: number }

export interface AddProviderFromAgentOfficialOption {
  isNativeProviders: boolean
  defaultChecked: boolean
}

export interface AddProviderCreateOptions {
  disableOfficial?: boolean
  /** Reused when retrying binding after global provider creation already succeeded. */
  createdProvider?: { provider: ModelProvider; bound: boolean }
  /** The agents to turn it on for, when it is not added from one's page. */
  agentIds?: readonly AgentId[]
}

type ScreenState =
  { kind: 'pick' } | { kind: 'preset'; preset: ProviderPreset } | { kind: 'custom' }

type KeyState = 'empty' | 'testing' | 'error' | 'ok' | 'outOfBalance'

/** How long typing has to rest before Kettu connects by itself. */
const CONNECT_AFTER_MS = 700
/** Shorter than this, a typed key is still being typed. */
const KEY_CHARS = 8

function screenOf(start: AddProviderStart): ScreenState {
  return start.kind === 'import' || start.kind === 'link' || start.kind === 'pick'
    ? { kind: 'pick' }
    : start
}

function searchOf(start: AddProviderStart): string {
  return start.kind === 'pick' ? (start.query ?? '') : ''
}

function defaultBalanceDraftForScreen(screen: ScreenState): BalanceSpecDraft {
  if (screen.kind === 'custom') {
    return { ...emptyBalanceSpecDraft(), reader: 'auto' }
  }
  if (screen.kind === 'preset') {
    if (screen.preset.balance) return balanceSpecToDraft(screen.preset.balance)
    if (!screen.preset.noBalanceApi && screen.preset.category !== 'local') {
      return { ...emptyBalanceSpecDraft(), reader: 'auto' }
    }
  }
  return emptyBalanceSpecDraft()
}

function importLinkErrorKey(reason: ProviderImportLinkErrorReason) {
  switch (reason) {
    case 'invalid_endpoint':
      return 'providers.add.importLink.errorEndpoint' as const
    case 'missing_target':
      return 'providers.add.importLink.errorMissingTarget' as const
    case 'too_long':
      return 'providers.add.importLink.errorTooLong' as const
    default:
      return 'providers.add.importLink.errorInvalid' as const
  }
}

export function AddProviderDialog({
  open,
  start,
  presets,
  existingProviders = [],
  fromAgentId = null,
  fromAgentOfficialOption = null,
  onOpenChange,
  onTest,
  onCreate,
}: {
  open: boolean
  start: AddProviderStart
  presets: readonly ProviderPreset[]
  existingProviders?: readonly ModelProvider[]
  /** When opened from an Agent's detail page, auto-enables on that agent and shows an inline note. */
  fromAgentId?: AgentId | null
  /** Present only when opened from an agent whose official/native source is currently enabled. */
  fromAgentOfficialOption?: AddProviderFromAgentOfficialOption | null
  onOpenChange: (open: boolean) => void
  onTest: (input: ProviderTestInput) => Promise<ProviderTestResult>
  onCreate: (
    input: ProviderCreateInput,
    options?: AddProviderCreateOptions,
  ) => Promise<ModelProvider>
}) {
  const { t } = useTranslation(['settings', 'common'])
  const { hostId } = useHostScope()

  const [screen, setScreen] = useState<ScreenState>(() => screenOf(start))
  const [query, setQuery] = useState(searchOf(start))
  const [linkBarOpen, setLinkBarOpen] = useState(start.kind === 'link')
  const [linkInput, setLinkInput] = useState('')
  const [linkError, setLinkError] = useState<string | null>(null)
  const [importNotice, setImportNotice] = useState<ImportNoticeState | null>(null)
  const [apiKey, setApiKey] = useState('')
  // The name the form suggests, numbered when taken, until `editedName` holds one typed instead.
  const [suggestedName, setSuggestedName] = useState(() =>
    start.kind === 'preset' ? presetDisplayName(start.preset) : '',
  )
  const [editedName, setEditedName] = useState<string | null>(null)
  const [customAddress, setCustomAddress] = useState('')
  const [presetAddress, setPresetAddress] = useState(() =>
    start.kind === 'preset' && start.preset.category === 'local'
      ? presetBaseAddress(start.preset.endpoints)
      : '',
  )
  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(() =>
    start.kind === 'preset' ? (start.preset.routes?.[0]?.id ?? null) : null,
  )
  const [overrideEndpoints, setOverrideEndpoints] = useState<ProviderEndpoints>(() =>
    start.kind === 'preset'
      ? { ...(start.preset.routes?.[0]?.endpoints ?? start.preset.endpoints) }
      : {},
  )
  const [authKind, setAuthKind] = useState<ProviderAuthKind>(() =>
    start.kind === 'preset' ? start.preset.authKind : 'bearer',
  )
  const [headers, setHeaders] = useState<Array<{ name: string; value: string }>>([])
  const [balanceDraft, setBalanceDraft] = useState<BalanceSpecDraft>(() =>
    defaultBalanceDraftForScreen(screenOf(start)),
  )
  const [quotaDraft, setQuotaDraft] = useState<QuotaSpecDraft>(() => emptyQuotaSpecDraft())
  const [advOpen, setAdvOpen] = useState(false)
  const [interfacesOpen, setInterfacesOpen] = useState(false)

  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null)
  const [models, setModels] = useState<ProviderModel[]>(() =>
    start.kind === 'preset' ? presetModels(start.preset) : [],
  )
  const [modelsPicked, setModelsPicked] = useState(false)
  const [chosenAgents, setChosenAgents] = useState<readonly AgentId[]>([])
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [pendingBind, setPendingBind] = useState<PendingCreatedProvider | null>(null)
  const creationLocked = Boolean(pendingBind)
  const canOfferDisableOfficial = Boolean(fromAgentId && fromAgentOfficialOption)
  const [disableOfficial, setDisableOfficial] = useState(() =>
    Boolean(fromAgentId && fromAgentOfficialOption?.defaultChecked),
  )

  const keyInputRef = useRef<HTMLInputElement>(null)
  const addressInputRef = useRef<HTMLInputElement>(null)
  const linkInputRef = useRef<HTMLInputElement>(null)
  const nameFieldId = useId()
  const addressFieldId = useId()
  const keyFieldId = useId()

  const addedCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const { presetId } of existingProviders) {
      if (presetId) counts.set(presetId, (counts.get(presetId) ?? 0) + 1)
    }
    return counts
  }, [existingProviders])

  const resetForScreen = (next: ScreenState) => {
    setScreen(next)
    setImportNotice(null)
    setLinkError(null)
    setApiKey('')
    setSuggestedName(next.kind === 'preset' ? presetDisplayName(next.preset) : '')
    setEditedName(null)
    setCustomAddress('')
    setPresetAddress(
      next.kind === 'preset' && next.preset.category === 'local'
        ? presetBaseAddress(next.preset.endpoints)
        : '',
    )
    setSelectedRouteId(next.kind === 'preset' ? (next.preset.routes?.[0]?.id ?? null) : null)
    setOverrideEndpoints(
      next.kind === 'preset'
        ? { ...(next.preset.routes?.[0]?.endpoints ?? next.preset.endpoints) }
        : {},
    )
    setAuthKind(next.kind === 'preset' ? next.preset.authKind : 'bearer')
    setHeaders([])
    setBalanceDraft(defaultBalanceDraftForScreen(next))
    setQuotaDraft(emptyQuotaSpecDraft())
    setAdvOpen(false)
    setInterfacesOpen(false)
    setTesting(false)
    setTestResult(null)
    setModels(next.kind === 'preset' ? presetModels(next.preset) : [])
    setModelsPicked(false)
    setChosenAgents([])
    setSaveError(null)
    setPendingBind(null)
    setDisableOfficial(Boolean(fromAgentId && fromAgentOfficialOption?.defaultChecked))
  }

  const applyImportDraft = (draft: ProviderImportLink) => {
    const resolved = resolveProviderImportTarget(draft, presets)
    if (resolved.kind === 'unknown_preset') {
      resetForScreen({ kind: 'pick' })
      setLinkBarOpen(true)
      setLinkError(t('providers.add.importLink.errorUnknownPreset', { preset: resolved.presetId }))
      return
    }

    setLinkBarOpen(false)
    setLinkInput('')
    setLinkError(null)
    setTesting(false)
    setTestResult(null)
    setModelsPicked(false)
    setSaveError(null)
    setPendingBind(null)
    // A link carries no quota settings, so none may stay from the provider before it.
    setQuotaDraft(emptyQuotaSpecDraft())

    if (resolved.kind === 'preset') {
      const initialRoute = resolved.route ?? resolved.preset.routes?.[0] ?? null
      const initialEndpoints = initialRoute ? initialRoute.endpoints : resolved.preset.endpoints
      const headerRows = resolved.headers
        ? Object.entries(resolved.headers).map(([name, value]) => ({ name, value }))
        : []
      setScreen({ kind: 'preset', preset: resolved.preset })
      setApiKey(resolved.apiKey ?? '')
      setSuggestedName(resolved.name?.trim() || presetDisplayName(resolved.preset))
      setEditedName(null)
      setCustomAddress('')
      setPresetAddress(
        resolved.preset.category === 'local' ? presetBaseAddress(initialEndpoints) : '',
      )
      setSelectedRouteId(initialRoute?.id ?? null)
      setOverrideEndpoints({ ...initialEndpoints })
      setAuthKind(resolved.preset.authKind)
      setHeaders(headerRows)
      setBalanceDraft(defaultBalanceDraftForScreen({ kind: 'preset', preset: resolved.preset }))
      setAdvOpen(headerRows.length > 0)
      setModels(presetModels(resolved.preset))
      setImportNotice({
        verifiedPreset: true,
        isPartner: resolved.preset.category === 'partner',
        hasKey: Boolean(resolved.apiKey),
        hasCustomHeaders: headerRows.length > 0,
        alreadyAdded: addedCounts.has(resolved.preset.id),
        currency: resolved.currency ?? null,
        unknownPresetFallback: null,
      })
      return
    }

    const headerRows = resolved.headers
      ? Object.entries(resolved.headers).map(([name, value]) => ({ name, value }))
      : []
    const hasExplicitEndpoints = Object.keys(resolved.endpoints).length > 0
    const duplicateName =
      resolved.name.trim() !== '' &&
      existingProviders.some((p) => sameProviderName(p.name, resolved.name))
    setScreen({ kind: 'custom' })
    setSelectedRouteId(null)
    setSuggestedName(resolved.name)
    setEditedName(null)
    setCustomAddress(resolved.baseUrl ?? '')
    setPresetAddress('')
    setOverrideEndpoints({ ...resolved.endpoints })
    setAuthKind(resolved.authKind)
    setHeaders(headerRows)
    setBalanceDraft(
      resolved.balanceSpec
        ? balanceSpecToDraft(resolved.balanceSpec)
        : defaultBalanceDraftForScreen({ kind: 'custom' }),
    )
    setApiKey(resolved.apiKey ?? '')
    setAdvOpen(
      hasExplicitEndpoints ||
        resolved.authKind !== 'bearer' ||
        headerRows.length > 0 ||
        Boolean(resolved.balanceSpec),
    )
    setModels(
      resolved.models.map((id) => ({
        id,
        contextWindow: null,
        price: null,
        enabled: true,
        source: 'custom',
      })),
    )
    setImportNotice({
      verifiedPreset: false,
      isPartner: false,
      hasKey: Boolean(resolved.apiKey),
      hasCustomHeaders: headerRows.length > 0,
      alreadyAdded: duplicateName,
      currency: resolved.currency ?? null,
      unknownPresetFallback: resolved.unknownPresetId ?? null,
    })
  }

  const handleLinkImport = (raw: string) => {
    const parsed = parseProviderImportLink(raw)
    if (!parsed.ok) {
      setLinkBarOpen(true)
      setLinkError(t(importLinkErrorKey(parsed.reason)))
      return
    }
    applyImportDraft(parsed.draft)
  }

  // Re-initialize when the dialog opens with a new start target or host scope.
  const hostScopeKey = hostId ?? ''
  const openKey = open
    ? `${hostScopeKey}:${
        start.kind === 'preset'
          ? `preset:${start.preset.id}`
          : start.kind === 'import'
            ? `import:${start.nonce}`
            : `${start.kind}:${searchOf(start)}`
      }`
    : 'closed'
  const [seenOpenKey, setSeenOpenKey] = useState(() =>
    open && start.kind === 'import' ? '__init__' : openKey,
  )
  if (seenOpenKey !== openKey) {
    setSeenOpenKey(openKey)
    setPendingBind(null)
    setSaving(false)
    if (open) {
      setQuery(searchOf(start))
      setLinkBarOpen(start.kind === 'link')
      setLinkInput('')
      setLinkError(null)
      setDisableOfficial(Boolean(fromAgentId && fromAgentOfficialOption?.defaultChecked))
      if (start.kind === 'import') {
        applyImportDraft(start.draft)
      } else {
        resetForScreen(screenOf(start))
      }
    }
  }

  const mountedRef = useRef(true)
  const testSeqRef = useRef(0)
  const liveContextRef = useRef({ hostId, openKey })

  useLayoutEffect(() => {
    liveContextRef.current = { hostId, openKey }
    testSeqRef.current += 1
  }, [hostId, openKey, screen])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      testSeqRef.current += 1
    }
  }, [])

  // Focus key input or address input cleanly on Screen 2 entry.
  useEffect(() => {
    if (!open || screen.kind === 'pick') return
    const timer = window.setTimeout(() => {
      if (keyInputRef.current?.value) return
      if (screen.kind === 'preset' && screen.preset.category !== 'local') {
        keyInputRef.current?.focus()
      } else if (screen.kind === 'custom' && addressInputRef.current?.value.trim()) {
        keyInputRef.current?.focus()
      } else {
        addressInputRef.current?.focus()
      }
    }, 30)
    return () => window.clearTimeout(timer)
  }, [open, screen])

  useEffect(() => {
    if (!open || !linkBarOpen) return
    const timer = window.setTimeout(() => linkInputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [open, linkBarOpen])

  const effectiveEndpoints: ProviderEndpoints = useMemo(() => {
    if (screen.kind === 'preset') {
      const cleaned: ProviderEndpoints = {}
      for (const proto of PROVIDER_PROTOCOLS) {
        const val = (overrideEndpoints[proto] ?? screen.preset.endpoints[proto])?.trim()
        if (val) cleaned[proto] = val
      }
      return cleaned
    }
    if (screen.kind === 'custom') {
      const manual: ProviderEndpoints = {}
      for (const proto of PROVIDER_PROTOCOLS) {
        const val = overrideEndpoints[proto]?.trim()
        if (val) manual[proto] = val
      }
      if (Object.keys(manual).length > 0) return manual
      if (testResult?.detectedEndpoints && Object.keys(testResult.detectedEndpoints).length > 0) {
        return testResult.detectedEndpoints
      }
    }
    return {}
  }, [screen, overrideEndpoints, testResult])

  const activePresetRoute = useMemo(
    () =>
      screen.kind === 'preset'
        ? resolveActivePresetRoute(screen.preset, effectiveEndpoints, selectedRouteId)
        : null,
    [screen, effectiveEndpoints, selectedRouteId],
  )

  const isLocalPreset = screen.kind === 'preset' && screen.preset.category === 'local'
  const isLocalTarget =
    screen.kind === 'preset'
      ? isLocalPreset || isLocalEndpoints(effectiveEndpoints)
      : (customAddress.trim() !== '' && isLoopbackUrl(customAddress.trim())) ||
        isLocalEndpoints(overrideEndpoints)

  const runTest = async (overrideKey?: string, endpointsOverride?: ProviderEndpoints) => {
    if (screen.kind === 'pick' || pendingBind) return
    const keyVal = (overrideKey ?? apiKey).trim()
    const customHdrs = headersToRecord(headers)
    const targetEndpoints = endpointsOverride ?? effectiveEndpoints

    if (screen.kind === 'preset') {
      if (providerProtocols({ endpoints: targetEndpoints }).length === 0) return
      if (!isLocalTarget && !keyVal) return
    }
    if (
      screen.kind === 'custom' &&
      !customAddress.trim() &&
      providerProtocols({ endpoints: targetEndpoints }).length === 0
    ) {
      return
    }

    const testSeq = ++testSeqRef.current
    const testHostId = hostId
    setTesting(true)
    setSaveError(null)
    try {
      const testBalanceSpec =
        !isLocalTarget && isBalanceSpecDraftValid(balanceDraft)
          ? draftToBalanceSpec(balanceDraft)
          : null
      const testQuotaSpec = isQuotaSpecDraftValid(quotaDraft) ? draftToQuotaSpec(quotaDraft) : null
      let input: ProviderTestInput
      if (screen.kind === 'custom') {
        const hasManualOverrides = providerProtocols({ endpoints: overrideEndpoints }).length > 0
        input = {
          ...(hasManualOverrides
            ? { endpoints: targetEndpoints }
            : { baseUrl: customAddress.trim() }),
          authKind: keyVal
            ? authKind === 'none'
              ? 'bearer'
              : authKind
            : isLocalTarget
              ? 'none'
              : authKind,
          ...(Object.keys(customHdrs).length > 0 ? { headers: customHdrs } : {}),
          apiKey: keyVal || null,
          balanceSpec: testBalanceSpec,
          quotaSpec: testQuotaSpec,
        }
      } else {
        input = {
          presetId: screen.preset.id,
          endpoints: targetEndpoints,
          authKind: keyVal
            ? authKind === 'none'
              ? 'bearer'
              : authKind
            : isLocalTarget
              ? 'none'
              : authKind,
          ...(Object.keys(customHdrs).length > 0 ? { headers: customHdrs } : {}),
          apiKey: keyVal || null,
          balanceSpec: testBalanceSpec,
          quotaSpec: testQuotaSpec,
        }
      }
      const res = await onTest(input)
      if (
        !mountedRef.current ||
        testSeqRef.current !== testSeq ||
        liveContextRef.current.hostId !== testHostId
      ) {
        return
      }
      setTestResult(res)
      if (res.detectedBalanceSpec) {
        setBalanceDraft(balanceSpecToDraft(res.detectedBalanceSpec))
      }
      if (res.outcome === 'ok' || res.outcome === 'no_models_endpoint' || res.models.length > 0) {
        setModels((prev) => {
          if (screen.kind !== 'preset') {
            return res.models.length > 0
              ? modelsAfterConnect(null, prev, res.models, modelsPicked)
              : prev
          }
          return modelsAfterConnect(screen.preset, prev, res.models, modelsPicked)
        })
      }
    } catch (e) {
      if (
        !mountedRef.current ||
        testSeqRef.current !== testSeq ||
        liveContextRef.current.hostId !== testHostId
      ) {
        return
      }
      setTestResult({
        outcome: 'error',
        errorKind: 'error',
        isLocal: isLocalTarget,
        latencyMs: null,
        models: [],
        message: errorMessage(e),
      })
    } finally {
      if (
        mountedRef.current &&
        testSeqRef.current === testSeq &&
        liveContextRef.current.hostId === testHostId
      ) {
        setTesting(false)
      }
    }
  }

  const connectable = (() => {
    if (screen.kind === 'pick') return false
    if (screen.kind === 'preset') {
      const hasAddress = providerProtocols({ endpoints: effectiveEndpoints }).length > 0
      return hasAddress && (isLocalTarget || apiKey.trim() !== '')
    }
    return (
      customAddress.trim() !== '' || providerProtocols({ endpoints: overrideEndpoints }).length > 0
    )
  })()
  // An import link may name any address, so Kettu contacts one it does not know only when told to.
  const asksToConnect = importNotice !== null && !importNotice.verifiedPreset
  const typedKey = apiKey.trim()
  const connectsItself =
    open &&
    connectable &&
    !asksToConnect &&
    !testing &&
    !testResult &&
    !saving &&
    !creationLocked &&
    (typedKey === '' || typedKey.length >= KEY_CHARS)
  // A program on this computer needs no typing: its usual address is tried at once.
  const nothingTyped =
    screen.kind === 'preset' &&
    typedKey === '' &&
    presetAddress === presetBaseAddress(screen.preset.endpoints)
  const connectAsTyped = useEffectEvent(() => void runTest())
  useEffect(() => {
    if (!connectsItself) return
    const timer = window.setTimeout(() => connectAsTyped(), nothingTyped ? 0 : CONNECT_AFTER_MS)
    return () => window.clearTimeout(timer)
  }, [
    connectsItself,
    nothingTyped,
    apiKey,
    customAddress,
    presetAddress,
    overrideEndpoints,
    authKind,
    headers,
    balanceDraft,
    quotaDraft,
  ])

  /** What was connected no longer matches the form; a connection under way is dropped. */
  const connectionChanged = () => {
    testSeqRef.current += 1
    setTesting(false)
    setTestResult(null)
  }

  const connectOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (connectable && !testing && !testResult) void runTest()
  }

  const handlePasteKey = async () => {
    const context = liveContextRef.current
    try {
      const text = (await readClipboardText()).trim()
      // The provider may have changed meanwhile, and `runTest` here still has the one before.
      if (!text || liveContextRef.current !== context) return
      setApiKey(text)
      if (!asksToConnect) void runTest(text)
    } catch (error) {
      if (error instanceof ClipboardBlocked) tellPasteBlocked()
      keyInputRef.current?.focus()
    }
  }

  const testPassed = testResult?.outcome === 'ok'
  const testFailed = Boolean(testResult && !testPassed && !testing)

  const errorKind: ProviderErrorKind | null = (() => {
    if (!testFailed || !testResult) return null
    if (testResult.errorKind) return testResult.errorKind
    if (testResult.outcome === 'auth_error') {
      return testResult.httpStatus === 403 ? 'auth_forbidden' : 'auth_invalid'
    }
    if (testResult.outcome === 'unreachable') {
      return testResult.isLocal ? 'not_running' : 'timeout'
    }
    if (testResult.outcome === 'no_models_endpoint') return 'invalid_address'
    return 'error'
  })()

  const keyState: KeyState = testing
    ? 'testing'
    : testPassed
      ? 'ok'
      : errorKind === 'insufficient_balance'
        ? 'outOfBalance'
        : testFailed
          ? 'error'
          : 'empty'

  const name = editedName ?? freeProviderName(suggestedName, existingProviders)
  // An address of the user's own goes by its host until it is given a name.
  const hostName =
    screen.kind === 'custom' && customAddress.trim()
      ? freeProviderName(hostOfEndpoints({ chat: customAddress.trim() }), existingProviders)
      : ''
  const trimmedName = name.trim() || hostName
  // Once it is saved, or being saved, the list holds this very provider.
  const checksExisting = open && !saving && !creationLocked
  const nameTaken =
    checksExisting && trimmedName
      ? existingProviders.find((p) => sameProviderName(p.name, trimmedName))
      : undefined
  const nameError = nameTaken
    ? t('providers.add.nameTaken', { name: nameTaken.name })
    : editedName !== null && !trimmedName
      ? t('providers.add.nameRequired')
      : null

  // One of its kind goes by its own name; the name matters once there are two to tell apart.
  const needsName =
    screen.kind === 'custom' ||
    (screen.kind === 'preset' &&
      (addedCounts.has(screen.preset.id) ||
        name !== presetDisplayName(screen.preset) ||
        nameError !== null))
  const [showsName, setShowsName] = useState(needsName)
  if (checksExisting && showsName !== needsName) setShowsName(needsName)

  const sameTarget = (() => {
    const key = apiKey.trim()
    if (!checksExisting || screen.kind === 'pick' || (!key && !isLocalTarget)) return undefined
    const addresses = Object.values(effectiveEndpoints)
    if (addresses.length === 0 && screen.kind === 'custom') addresses.push(customAddress)
    return existingProviders.find(
      (p) =>
        p.key.set === Boolean(key) &&
        p.key.last4 === maskKeyLast4(key) &&
        addresses.some((address) => matchesEndpointMap(address, p.endpoints)),
    )
  })()
  const sameTargetHint = sameTarget && (
    <span className="kmp-m5-hint kmp-m5-hint--warn" role="status">
      {t(
        sameTarget.key.set ? 'providers.add.sameAddressKeyHint' : 'providers.add.sameAddressHint',
        {
          name: sameTarget.name,
        },
      )}
    </span>
  )

  const resolvedName =
    screen.kind === 'preset'
      ? trimmedName || presetDisplayName(screen.preset)
      : trimmedName || t('providers.catalog.customAddress')

  const importTargetHosts = useMemo(
    () =>
      importNotice && !importNotice.verifiedPreset
        ? summarizeImportTargetHosts(
            effectiveEndpoints,
            screen.kind === 'custom' ? customAddress.trim() || undefined : undefined,
            screen.kind === 'custom' ? balanceDraft.url.trim() || undefined : undefined,
          )
        : [],
    [importNotice, effectiveEndpoints, screen.kind, customAddress, balanceDraft.url],
  )

  const canSaveAfterTest = testPassed || errorKind === 'insufficient_balance'
  const balanceValid = isLocalTarget || isBalanceSpecDraftValid(balanceDraft)
  const quotaValid = isQuotaSpecDraftValid(quotaDraft)

  const fieldsValid = balanceValid && quotaValid && Boolean(trimmedName) && !nameTaken
  const connectionAccepted = (() => {
    if (screen.kind === 'pick') return false
    if (screen.kind === 'preset') {
      if (providerProtocols({ endpoints: effectiveEndpoints }).length === 0) return false
      return isLocalTarget || canSaveAfterTest
    }
    return canSaveAfterTest || providerProtocols({ endpoints: overrideEndpoints }).length > 0
  })()
  const canSubmit =
    !saving &&
    !testing &&
    screen.kind !== 'pick' &&
    (Boolean(pendingBind) || (fieldsValid && connectionAccepted))
  // The model list was read but no endpoint passed: the user may add it knowing that.
  const unverified =
    screen.kind === 'pick' || testing || pendingBind || connectionAccepted
      ? null
      : failedEndpointsWithModels(testResult)
  const canAddAnyway = Boolean(unverified) && fieldsValid && !saving
  const usableBy = useAgentsFor(effectiveEndpoints)
  const offeredAgents = fromAgentId === null ? usableBy : []

  const handleSave = async () => {
    if ((!canSubmit && !canAddAnyway) || screen.kind === 'pick') return
    const saveHostId = hostId
    const saveOpenKey = openKey
    setEditedName(trimmedName)
    setSaving(true)
    setSaveError(null)
    try {
      const finalEndpoints =
        providerProtocols({ endpoints: effectiveEndpoints }).length > 0
          ? effectiveEndpoints
          : (unverified?.endpoints ?? (customAddress.trim() ? { chat: customAddress.trim() } : {}))
      const trimmedKey = apiKey.trim() || null
      const finalAuth: ProviderAuthKind = trimmedKey
        ? authKind === 'none'
          ? 'bearer'
          : authKind
        : isLocalTarget
          ? 'none'
          : authKind
      const customHdrs = headersToRecord(headers)
      const finalBalanceSpec = isLocalTarget
        ? null
        : balanceDraft.reader === 'auto'
          ? testResult?.detectedBalanceSpec
            ? testResult.detectedBalanceSpec
            : testResult?.outcome === 'ok' || testResult?.outcome === 'no_models_endpoint'
              ? null
              : draftToBalanceSpec(balanceDraft)
          : draftToBalanceSpec(balanceDraft)
      const finalQuotaSpec = isQuotaSpecDraftValid(quotaDraft) ? draftToQuotaSpec(quotaDraft) : null
      const input: ProviderCreateInput =
        screen.kind === 'preset'
          ? {
              name: trimmedName,
              icon: screen.preset.icon,
              presetId: screen.preset.id,
              ...(activePresetRoute ? { routeId: activePresetRoute.id } : {}),
              endpoints: finalEndpoints,
              authKind: finalAuth,
              ...(Object.keys(customHdrs).length > 0 ? { headers: customHdrs } : {}),
              apiKey: trimmedKey,
              currency: importNotice?.currency ?? screen.preset.currency ?? null,
              balanceSpec: finalBalanceSpec,
              quotaSpec: finalQuotaSpec,
              models: models.length > 0 ? models : presetModels(screen.preset),
              ...(modelsPicked ? { modelsPicked } : {}),
            }
          : {
              name: trimmedName,
              icon: isLocalTarget ? 'local' : 'custom',
              endpoints: finalEndpoints,
              authKind: finalAuth,
              ...(Object.keys(customHdrs).length > 0 ? { headers: customHdrs } : {}),
              apiKey: trimmedKey,
              ...(importNotice?.currency ? { currency: importNotice.currency } : {}),
              balanceSpec: finalBalanceSpec,
              quotaSpec: finalQuotaSpec,
              models,
              ...(modelsPicked ? { modelsPicked } : {}),
            }
      const shouldDisableOfficial =
        canOfferDisableOfficial &&
        (Boolean(pendingBind) || testPassed || canSubmit) &&
        disableOfficial
      // Another address may have left out an agent chosen before.
      const agentIds = offeredAgents.flatMap(({ id }) => (chosenAgents.includes(id) ? [id] : []))
      const createOptions: AddProviderCreateOptions = {
        ...(canOfferDisableOfficial ? { disableOfficial: shouldDisableOfficial } : {}),
        ...(pendingBind
          ? { createdProvider: { provider: pendingBind.provider, bound: pendingBind.bound } }
          : {}),
        ...(agentIds.length > 0 ? { agentIds } : {}),
      }
      if (Object.keys(createOptions).length > 0) {
        await onCreate(input, createOptions)
      } else {
        await onCreate(input)
      }
      if (
        !mountedRef.current ||
        liveContextRef.current.hostId !== saveHostId ||
        liveContextRef.current.openKey !== saveOpenKey
      ) {
        return
      }
      setPendingBind(null)
      onOpenChange(false)
    } catch (e) {
      if (
        !mountedRef.current ||
        liveContextRef.current.hostId !== saveHostId ||
        liveContextRef.current.openKey !== saveOpenKey
      ) {
        return
      }
      if (isProviderBindError(e)) {
        setPendingBind({ provider: e.provider, bound: e.bound, phase: e.phase })
        const key = providerBindErrorMessageKey(
          e.phase,
          Boolean(fromAgentOfficialOption?.isNativeProviders),
        )
        setSaveError(
          t(key, {
            provider: e.provider.name,
            agent: fromAgentId ? agentName(fromAgentId, hostId) : '',
            error: errorMessage(e.cause),
          }),
        )
      } else {
        setSaveError(errorMessage(e))
      }
    } finally {
      if (
        mountedRef.current &&
        liveContextRef.current.hostId === saveHostId &&
        liveContextRef.current.openKey === saveOpenKey
      ) {
        setSaving(false)
      }
    }
  }

  const trimmedQuery = query.trim()
  const searchResults = useMemo(
    () => (trimmedQuery ? searchCatalogPresets(presets, trimmedQuery) : null),
    [presets, trimmedQuery],
  )

  const selectedModelCount = enabledModelsCount(models)
  const setModelsEnabled = (ids: readonly string[], enabled: boolean) => {
    if (creationLocked) return
    const chosen = new Set(ids)
    setModelsPicked(true)
    setModels((prev) => prev.map((m) => (chosen.has(m.id) ? { ...m, enabled } : m)))
  }

  const balanceText = (() => {
    const balance = testResult?.balance
    if (!balance) return null
    if (balance.unlimited) return t('providers.test.summaryKeyUnlimited')
    if (balance.total === null) return null
    const spec =
      testResult.detectedBalanceSpec ??
      draftToBalanceSpec(balanceDraft) ??
      (screen.kind === 'preset' ? screen.preset.balance : null)
    return t(
      isProviderKeyQuota(balance, spec)
        ? 'providers.test.summaryKeyQuota'
        : 'providers.test.summaryBalance',
      { amount: formatCurrencyAmount(balance.total, balance.currency) },
    )
  })()

  const tested = Boolean(testResult?.protocols) && !testing
  const interfacesShown = tested && (interfacesOpen || Boolean(unverified))

  const primarySubmitLabel = pendingBind
    ? pendingBind.phase === 'bind'
      ? t('providers.add.retryBind')
      : canOfferDisableOfficial && disableOfficial
        ? t('common:actions.retry')
        : t('common:actions.done')
    : screen.kind === 'custom' && !trimmedName
      ? t('providers.list.addShort')
      : t('providers.add.submitNamed', { name: resolvedName })

  return (
    <Dialog protected surface="secret-entry" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent
        className={
          screen.kind === 'pick' ? 'kmp-sd-center kmp-sd-catalog' : 'kmp-sd-center kmp-sd-setup'
        }
      >
        <SettingsDialogHeader title={t('providers.add.title')} />

        <SettingsDialogBody>
          {screen.kind === 'pick' ? (
            <div className="kmp-m4">
              <div className="kmp-m4-top">
                <FindField
                  value={query}
                  onChange={(next) => {
                    if (isKettuDeepLink(next)) {
                      setQuery('')
                      setLinkInput(next.trim())
                      handleLinkImport(next)
                      return
                    }
                    setQuery(next)
                  }}
                  label={t('providers.catalog.searchPlaceholder', { count: presets.length })}
                  clearLabel={t('common:actions.clear')}
                />
                {linkBarOpen && (
                  <div className="kmp-m4-link">
                    <form
                      className="kmp-m4-link__row"
                      onSubmit={(e) => {
                        e.preventDefault()
                        handleLinkImport(linkInput)
                      }}
                    >
                      <div className="ui-sg-url kmp-m4-link__input">
                        <Icon icon={Link01Icon} size={14} />
                        <input
                          ref={linkInputRef}
                          type="text"
                          spellCheck={false}
                          className="k-mono"
                          value={linkInput}
                          placeholder={t('providers.add.importLink.placeholder')}
                          onChange={(e) => {
                            setLinkInput(e.target.value)
                            if (linkError) setLinkError(null)
                          }}
                        />
                      </div>
                      <SetButton type="submit" disabled={!linkInput.trim()}>
                        {t('providers.add.importLink.action')}
                      </SetButton>
                      <button
                        type="button"
                        className="ui-as-icon-btn"
                        aria-label={t('common:actions.close')}
                        onClick={() => {
                          setLinkBarOpen(false)
                          setLinkInput('')
                          setLinkError(null)
                        }}
                      >
                        <Icon icon={Cancel01Icon} size={14} />
                      </button>
                    </form>
                    <ControlError error={linkError} wrap />
                  </div>
                )}
              </div>

              <div ref={attachProviderCatalogGlide} className="kmp-m4-list kmp-glide">
                {searchResults ? (
                  <ProviderSearchResults
                    results={searchResults}
                    query={trimmedQuery}
                    addedCounts={addedCounts}
                    onPick={(preset) => resetForScreen({ kind: 'preset', preset })}
                    onCustom={() => resetForScreen({ kind: 'custom' })}
                  />
                ) : (
                  <ProviderCatalog
                    presets={presets}
                    addedCounts={addedCounts}
                    onPick={(preset) => resetForScreen({ kind: 'preset', preset })}
                  />
                )}
              </div>
            </div>
          ) : (
            <div className="kmp-m5">
              {/* Fixed chosen provider header */}
              <div className="kmp-m5-who">
                <ProviderMark
                  id={
                    screen.kind === 'preset'
                      ? screen.preset.icon || screen.preset.id
                      : isLocalTarget
                        ? 'local'
                        : 'custom'
                  }
                  name={resolvedName}
                  iconSvg={screen.kind === 'preset' ? screen.preset.iconSvg : undefined}
                  isLocal={isLocalTarget}
                  size={36}
                  boxSize={36}
                />
                <div className="kmp-m5-who__t">
                  <b>
                    {screen.kind === 'preset'
                      ? presetDisplayName(screen.preset)
                      : t('providers.catalog.customAddress')}
                  </b>
                  {screen.kind === 'preset' ? (
                    (() => {
                      const hostText =
                        hostOfEndpoints(effectiveEndpoints) ||
                        hostOfEndpoints(screen.preset.endpoints)
                      const endpointHint = activePresetEndpointHint(
                        screen.preset,
                        Object.keys(effectiveEndpoints).length > 0
                          ? effectiveEndpoints
                          : screen.preset.endpoints,
                      )
                      return (
                        <small className="kmp-host-line">
                          <span className="k-mono kmp-host-line__text">{hostText}</span>
                          {endpointHint && <EndpointHintTooltip hint={endpointHint} />}
                        </small>
                      )
                    })()
                  ) : (
                    <small>{t('providers.catalog.customAddressHint')}</small>
                  )}
                  {screen.kind === 'preset' && !isLocalPreset && sameTargetHint}
                </div>
                <button
                  type="button"
                  className="kmp-link"
                  disabled={saving || creationLocked}
                  onClick={() => resetForScreen({ kind: 'pick' })}
                >
                  {t('providers.add.changeProvider')}
                </button>
              </div>

              {importNotice && <ImportNote notice={importNotice} targetHosts={importTargetHosts} />}

              {showsName && (
                <div className="kmp-m5-field">
                  <div className="kmp-m5-label">
                    <label htmlFor={nameFieldId}>{t('providers.add.nameLabel')}</label>
                  </div>
                  <input
                    id={nameFieldId}
                    type="text"
                    className={DIALOG_FIELD}
                    value={name}
                    maxLength={PROVIDER_MAX_NAME_CHARS}
                    disabled={creationLocked}
                    aria-invalid={nameError ? true : undefined}
                    placeholder={
                      screen.kind === 'preset'
                        ? presetDisplayName(screen.preset)
                        : hostName || t('providers.add.customNamePlaceholder')
                    }
                    onChange={(e) => setEditedName(e.target.value)}
                  />
                  <ControlError error={nameError} wrap />
                </div>
              )}

              {/* Local preset editable base address (e.g. custom port or LAN host for Magpie/Ollama) */}
              {isLocalPreset && (
                <div className="kmp-m5-field">
                  <div className="kmp-m5-label">
                    <label htmlFor={addressFieldId}>{t('providers.add.addressLabel')}</label>
                  </div>
                  <input
                    ref={addressInputRef}
                    id={addressFieldId}
                    type="url"
                    spellCheck={false}
                    className={DIALOG_MONO_FIELD}
                    value={presetAddress}
                    disabled={creationLocked}
                    placeholder={presetBaseAddress(screen.preset.endpoints)}
                    onChange={(e) => {
                      const val = e.target.value
                      setPresetAddress(val)
                      setOverrideEndpoints((prev) => ({
                        ...prev,
                        ...rewritePresetEndpointsBaseUrl(screen.preset.endpoints, val),
                      }))
                      connectionChanged()
                    }}
                    onKeyDown={connectOnEnter}
                  />
                  {sameTargetHint}
                  <span className="kmp-m5-hint">{t('providers.add.localPresetAddressHint')}</span>
                </div>
              )}

              {/* One address, whose protocols the test detects */}
              {screen.kind === 'custom' && (
                <div className="kmp-m5-field">
                  <div className="kmp-m5-label">
                    <label htmlFor={addressFieldId}>{t('providers.add.addressLabel')}</label>
                  </div>
                  <input
                    ref={addressInputRef}
                    id={addressFieldId}
                    type="url"
                    spellCheck={false}
                    className={DIALOG_MONO_FIELD}
                    value={customAddress}
                    disabled={creationLocked}
                    placeholder={t('providers.add.addressPlaceholder')}
                    onChange={(e) => {
                      setCustomAddress(e.target.value)
                      connectionChanged()
                    }}
                    onKeyDown={connectOnEnter}
                  />
                  {sameTargetHint}
                  {!sameTargetHint && !testPassed && (
                    <span className="kmp-m5-hint">{t('providers.add.addressAutoDetectHint')}</span>
                  )}
                </div>
              )}

              {/* Multi-route preset selector (e.g. China Accelerated vs CF Accelerated) */}
              {screen.kind === 'preset' &&
                screen.preset.routes &&
                screen.preset.routes.length > 1 && (
                  <div className="kmp-m5-field">
                    <div className="kmp-m5-label">
                      <label>{t('providers.add.routeLabel')}</label>
                    </div>
                    <div
                      className="kmp-routes kmp-routes--full"
                      role="group"
                      aria-label={t('providers.add.routeLabel')}
                    >
                      {screen.preset.routes.map((route) => {
                        const active = activePresetRoute?.id === route.id
                        const routeHost = hostOfEndpoints(route.endpoints)
                        return (
                          <button
                            key={route.id}
                            type="button"
                            className="kmp-routes__btn"
                            aria-pressed={active}
                            disabled={saving || creationLocked}
                            onClick={() => {
                              setSelectedRouteId(route.id)
                              const nextEndpoints = { ...route.endpoints }
                              setOverrideEndpoints(nextEndpoints)
                              connectionChanged()
                              if (testResult && apiKey.trim()) {
                                void runTest(undefined, nextEndpoints)
                              }
                            }}
                          >
                            <span>{presetRouteDisplayName(route)}</span>
                            {routeHost && <small className="k-mono">{routeHost}</small>}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

              <div className="kmp-m5-field">
                <div className="kmp-m5-label">
                  <label htmlFor={keyFieldId}>{t('providers.add.apiKeyLabel')}</label>
                  {screen.kind === 'preset' && screen.preset.keyUrl && (
                    <button
                      type="button"
                      className="kmp-link"
                      onClick={() => openExternalUrl(screen.preset.keyUrl!)}
                    >
                      {t('providers.add.createAtConsole', {
                        console: consoleInText(presetConsoleName(screen.preset)),
                      })}
                      <Icon icon={ArrowUpRight01Icon} size={12} />
                    </button>
                  )}
                </div>

                <div className="ui-sg-url kmp-m5-key" data-state={keyState}>
                  <Icon icon={Key01Icon} size={14} />
                  <input
                    ref={keyInputRef}
                    id={keyFieldId}
                    type={apiKey ? 'password' : 'text'}
                    autoComplete="new-password"
                    spellCheck={false}
                    className={apiKey ? 'k-mono' : undefined}
                    value={apiKey}
                    disabled={creationLocked}
                    aria-invalid={keyState === 'error' ? true : undefined}
                    placeholder={
                      screen.kind === 'preset' && !isLocalTarget
                        ? t('providers.add.keyPlaceholderNamed', {
                            name: presetDisplayName(screen.preset),
                          })
                        : t('providers.add.keyPlaceholderOptional')
                    }
                    onChange={(e) => {
                      setApiKey(e.target.value)
                      connectionChanged()
                    }}
                    onKeyDown={connectOnEnter}
                    onPaste={(e) => {
                      const field = e.currentTarget
                      const all = field.selectionStart === 0 && field.selectionEnd === apiKey.length
                      const pasted = e.clipboardData.getData('text').trim()
                      if (!pasted || !all || asksToConnect) return
                      if (screen.kind === 'custom' && !connectable) return
                      e.preventDefault()
                      setApiKey(pasted)
                      void runTest(pasted)
                    }}
                  />
                  {keyState === 'empty' &&
                    !creationLocked &&
                    (asksToConnect && connectable ? (
                      <button
                        type="button"
                        className="kmp-m5-key__btn"
                        onClick={() => void runTest()}
                      >
                        {t('providers.add.connect')}
                      </button>
                    ) : (
                      !apiKey && (
                        <button
                          type="button"
                          className="kmp-m5-key__btn"
                          onClick={() => void handlePasteKey()}
                        >
                          {t('providers.add.paste')}
                        </button>
                      )
                    ))}
                  {keyState === 'testing' && (
                    <span className="kmp-m5-key__st" role="status">
                      <Spinner aria-hidden className="size-3" />
                      {t('providers.add.connecting')}
                    </span>
                  )}
                  {keyState === 'error' && (
                    <span className="kmp-m5-key__st kmp-m5-key__st--err">
                      <Icon icon={Alert02Icon} size={14} />
                      {t('providers.add.notConnected')}
                    </span>
                  )}
                  {(keyState === 'ok' || keyState === 'outOfBalance') && (
                    <span className="kmp-m5-key__st kmp-m5-key__st--ok" role="status">
                      <Icon icon={CheckmarkCircle02Icon} size={14} />
                      {keyState === 'ok'
                        ? t('providers.test.statusConnected')
                        : t('providers.add.keyWorks')}
                    </span>
                  )}
                </div>

                {errorKind ? (
                  <ProviderErrorAlert
                    errorKind={errorKind}
                    adding
                    httpStatus={testResult?.httpStatus}
                    rawMessage={testResult?.message}
                    providerName={resolvedName}
                    consoleName={
                      screen.kind === 'preset' ? presetConsoleName(screen.preset) : undefined
                    }
                    consoleUrl={screen.kind === 'preset' ? screen.preset.keyUrl : undefined}
                    dashboardUrl={screen.kind === 'preset' ? screen.preset.dashboardUrl : undefined}
                    isLocal={isLocalTarget}
                    retrying={testing}
                    onRetry={() => void runTest()}
                    onEditAddress={
                      screen.kind === 'custom' || isLocalPreset
                        ? () => addressInputRef.current?.focus()
                        : () => setAdvOpen(true)
                    }
                  />
                ) : (
                  !testPassed && (
                    <p className="kmp-m5-note">
                      <Icon icon={SquareLock02Icon} size={12} />
                      {testing
                        ? t('providers.add.connectingNote')
                        : t('providers.add.keychainNote')}
                    </p>
                  )
                )}
                {tested && (
                  <div className="kmp-m5-ok">
                    <span>
                      {testPassed &&
                        [protocolSummary(t, effectiveEndpoints, testResult?.protocols), balanceText]
                          .filter(Boolean)
                          .join(' · ')}
                    </span>
                    {!unverified && (
                      <button
                        type="button"
                        className="kmp-link"
                        aria-expanded={interfacesShown}
                        onClick={() => setInterfacesOpen((shown) => !shown)}
                      >
                        {interfacesShown
                          ? t('providers.add.hideInterfaces')
                          : t('providers.add.showInterfaces')}
                      </button>
                    )}
                  </div>
                )}
                {interfacesShown && (
                  <div className="kmp-m5-interfaces">
                    <ProtocolTestTable
                      endpoints={effectiveEndpoints}
                      results={testResult?.protocols}
                      customSingleAddress={
                        screen.kind === 'custom' &&
                        providerProtocols({ endpoints: overrideEndpoints }).length === 0
                      }
                    />
                  </div>
                )}
                {unverified && (
                  <span className="kmp-m5-hint kmp-m5-hint--warn" role="status">
                    {t('providers.add.addAnywayHint', {
                      endpoints: new Intl.ListFormat(currentLocale(), {
                        type: 'conjunction',
                      }).format(unverified.protocols.map(protocolShortName)),
                    })}
                  </span>
                )}
              </div>

              {(connectionAccepted || unverified) && (
                <ProviderAgentsField
                  agents={offeredAgents}
                  chosen={chosenAgents}
                  disabled={saving}
                  onChange={setChosenAgents}
                />
              )}

              {(canSaveAfterTest || unverified) && models.length > 0 && (
                <section className="kmp-m5-sec">
                  <div className="kmp-m5-h">
                    <h3>
                      {t('providers.detail.models.group')}
                      <small>
                        {t('providers.add.modelsChosen', {
                          selected: selectedModelCount,
                          total: models.length,
                        })}
                      </small>
                    </h3>
                    <ModelFactsMenu />
                  </div>
                  <div className="kmp-m5-models">
                    <ModelMakerPicker
                      models={models}
                      adding
                      disabled={creationLocked}
                      onToggle={(id, enabled) => setModelsEnabled([id], enabled)}
                      onSetMany={setModelsEnabled}
                    />
                  </div>
                  {models.length > SMALL_CATALOG_MODELS && (
                    <span className="kmp-m5-hint">
                      {!modelsPicked &&
                        t('providers.add.startersHint', { count: selectedModelCount })}
                      {t('providers.add.restHint')}
                    </span>
                  )}
                </section>
              )}

              <Collapsible className="kmp-m5-adv-wrap" open={advOpen} onOpenChange={setAdvOpen}>
                <CollapsibleTrigger className="kmp-m5-adv">
                  <Icon icon={ArrowDown01Icon} size={12} />
                  {t('providers.add.advancedToggle')}
                  <span>
                    {screen.kind === 'custom'
                      ? t('providers.add.advancedHintCustom')
                      : t('providers.add.advancedHintPreset')}
                  </span>
                </CollapsibleTrigger>

                <CollapsibleContent className={PANEL}>
                  <div className="kmp-m5-adv-body">
                    {PROVIDER_PROTOCOLS.map((proto) => (
                      <div key={proto} className="kmp-m5-addr">
                        <span className="kmp-m5-addr__label">{protocolShortName(proto)}</span>
                        <input
                          type="url"
                          spellCheck={false}
                          className={DIALOG_MONO_FIELD}
                          value={overrideEndpoints[proto] ?? ''}
                          disabled={creationLocked}
                          placeholder={
                            screen.kind === 'preset'
                              ? (screen.preset.endpoints[proto] ?? '—')
                              : t('providers.add.optionalEndpointPlaceholder')
                          }
                          onChange={(e) => {
                            const val = e.target.value
                            setOverrideEndpoints((prev) => ({ ...prev, [proto]: val }))
                            connectionChanged()
                          }}
                        />
                      </div>
                    ))}

                    <div className="kmp-row2">
                      <SettingsField label={t('providers.add.authModeLabel')}>
                        <SettingSelect
                          label={t('providers.add.authModeLabel')}
                          value={authKind}
                          fullWidth
                          disabled={creationLocked}
                          options={[
                            { value: 'bearer', label: t('providers.add.authBearer') },
                            { value: 'x-api-key', label: t('providers.add.authXApiKey') },
                            { value: 'none', label: t('providers.add.authNone') },
                          ]}
                          onChange={(next) => {
                            setAuthKind(next)
                            connectionChanged()
                          }}
                        />
                      </SettingsField>
                      <SettingsField label={t('providers.add.extraHeadersLabel')}>
                        <button
                          type="button"
                          className="kmp-add"
                          disabled={creationLocked}
                          onClick={() => {
                            setHeaders((prev) => [...prev, { name: '', value: '' }])
                            connectionChanged()
                          }}
                        >
                          <Icon icon={Add01Icon} size={14} />
                          {t('providers.add.addHeader')}
                        </button>
                      </SettingsField>
                    </div>

                    {headers.length > 0 && (
                      <div className="kmp-headers">
                        {headers.map((h, idx) => (
                          <div key={idx} className="kmp-header-row">
                            <input
                              className={DIALOG_MONO_FIELD}
                              value={h.name}
                              disabled={creationLocked}
                              placeholder={t('providers.add.headerNamePlaceholder')}
                              onChange={(e) => {
                                setHeaders((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, name: e.target.value } : row,
                                  ),
                                )
                                connectionChanged()
                              }}
                            />
                            <input
                              className={DIALOG_MONO_FIELD}
                              value={h.value}
                              disabled={creationLocked}
                              placeholder={t('providers.add.headerValuePlaceholder')}
                              onChange={(e) => {
                                setHeaders((prev) =>
                                  prev.map((row, i) =>
                                    i === idx ? { ...row, value: e.target.value } : row,
                                  ),
                                )
                                connectionChanged()
                              }}
                            />
                            <button
                              type="button"
                              className="ui-as-icon-btn"
                              disabled={creationLocked}
                              aria-label={t('providers.add.removeEndpoint')}
                              onClick={() => {
                                setHeaders((prev) => prev.filter((_, i) => i !== idx))
                                connectionChanged()
                              }}
                            >
                              <Icon icon={Cancel01Icon} size={14} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    {!isLocalTarget && (
                      <BalanceSpecFields
                        draft={balanceDraft}
                        endpoints={effectiveEndpoints}
                        baseUrl={screen.kind === 'custom' ? customAddress : undefined}
                        presetReader={
                          screen.kind === 'preset' ? (screen.preset.balance?.reader ?? null) : null
                        }
                        onChange={(next) => {
                          if (creationLocked) return
                          setBalanceDraft(next)
                          connectionChanged()
                        }}
                      />
                    )}

                    <QuotaSpecFields
                      draft={quotaDraft}
                      endpoints={effectiveEndpoints}
                      baseUrl={screen.kind === 'custom' ? customAddress : undefined}
                      onChange={(next) => {
                        if (creationLocked) return
                        setQuotaDraft(next)
                        connectionChanged()
                      }}
                    />

                    {testResult?.quotaProbe && (
                      <p className="kmp-m5-next">
                        <Icon icon={InformationCircleIcon} size={13} />
                        {testResult.quotaProbe.ok
                          ? t('providers.add.quotaProbeOk', {
                              count: testResult.quotaProbe.cardCount,
                            })
                          : t('providers.add.quotaProbeError', {
                              error: testResult.quotaProbe.error ?? t('providers.test.failedShort'),
                            })}
                      </p>
                    )}
                  </div>
                </CollapsibleContent>
              </Collapsible>

              {canOfferDisableOfficial &&
                fromAgentId &&
                fromAgentOfficialOption &&
                (creationLocked || testPassed || canSubmit) && (
                  <label className="kmp-m5-off">
                    <Checkbox
                      checked={disableOfficial}
                      disabled={saving}
                      onCheckedChange={(checked) => setDisableOfficial(checked === true)}
                    />
                    <span className="kmp-m5-off__body">
                      <span className="kmp-m5-off__title">
                        {t(
                          fromAgentOfficialOption.isNativeProviders
                            ? 'providers.add.disableNativeTitle'
                            : 'providers.add.disableOfficialTitle',
                          { agent: agentName(fromAgentId, hostId) },
                        )}
                      </span>
                      <span className="kmp-m5-off__desc">
                        {t(
                          fromAgentOfficialOption.defaultChecked
                            ? 'providers.add.disableOfficialSignedOutDesc'
                            : fromAgentOfficialOption.isNativeProviders
                              ? 'providers.add.disableNativeDesc'
                              : 'providers.add.disableOfficialDesc',
                        )}
                      </span>
                    </span>
                  </label>
                )}

              <ControlError error={saveError} wrap />
            </div>
          )}
        </SettingsDialogBody>

        <SettingsDialogFooter
          start={
            screen.kind === 'pick' ? (
              <span className="kmp-m4-foot">
                {t('providers.catalog.footerLead')}
                <button
                  type="button"
                  className="kmp-link"
                  onClick={() => resetForScreen({ kind: 'custom' })}
                >
                  {t('providers.catalog.enterCustomAddress')}
                </button>
                {' · '}
                <button
                  type="button"
                  className="kmp-link"
                  onClick={() => {
                    setLinkBarOpen(true)
                    setLinkError(null)
                  }}
                >
                  {t('providers.catalog.importFromLink')}
                </button>
              </span>
            ) : fromAgentId && canSubmit && !creationLocked ? (
              <WhereItGoes hostId={hostId} agentId={fromAgentId} />
            ) : undefined
          }
        >
          <SetButton onClick={() => onOpenChange(false)} disabled={saving}>
            {pendingBind ? t('common:actions.close') : t('common:actions.cancel')}
          </SetButton>
          {unverified && (
            <SetButton loading={saving} disabled={!canAddAnyway} onClick={() => void handleSave()}>
              {t('providers.add.addAnyway')}
            </SetButton>
          )}
          {screen.kind !== 'pick' && (
            <SetButton
              variant="primary"
              loading={saving && !unverified}
              disabled={!canSubmit}
              onClick={() => void handleSave()}
            >
              {primarySubmitLabel}
            </SetButton>
          )}
        </SettingsDialogFooter>
      </SettingsDialogContent>
    </Dialog>
  )
}
