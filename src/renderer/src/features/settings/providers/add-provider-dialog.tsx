// Two-screen centered Add Provider dialog (no "Step N" copy, no agent checkboxes).
// Screen 1: flat 44-entry catalog (Partners, Common, Coding Plans, More, Run Locally) with provider & model search.
// Screen 2: fixed provider header + Change link, API key + Test (or single-address custom probe),
// k-alert on failure, 3-protocol test table, family model picker on connect, collapsible Advanced, next-step note.

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
  SecurityCheckIcon,
  Shield01Icon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { isProviderKeyQuota } from '@shared/agent-providers'
import {
  isProviderBindError,
  providerBindErrorMessageKey,
  type PendingCreatedProvider,
} from '@shared/provider-agent-bind'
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
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { Dialog } from '@renderer/components/ui/dialog'
import { PANEL } from '@renderer/features/session/entries/helpers'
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
  PARTNER_APPLY_URL,
  activePresetEndpointHint,
  balanceSpecToDraft,
  catalogGroupOf,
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
  presetBadge,
  presetConsoleName,
  presetDescription,
  presetDisplayName,
  presetRouteDisplayName,
  protocolShortName,
  resolveActivePresetRoute,
  searchCatalogPresets,
  type BalanceSpecDraft,
  type QuotaSpecDraft,
} from './helpers'
import { BalanceSpecFields, QuotaSpecFields } from './balance-fields'
import { ModelFamilyPicker } from './model-family-picker'
import { attachProviderCatalogGlide } from './providers-glide'
import { EndpointHintTooltip, ProtocolTestTable, ProviderErrorAlert } from './provider-alert'

export type AddProviderStart =
  | { kind: 'pick' }
  | { kind: 'preset'; preset: ProviderPreset }
  | { kind: 'custom' }
  | { kind: 'import'; draft: ProviderImportLink; nonce: number }

export interface AddProviderFromAgentOfficialOption {
  isNativeProviders: boolean
  defaultChecked: boolean
}

export interface AddProviderCreateOptions {
  disableOfficial?: boolean
  /** Reused when retrying binding after global provider creation already succeeded. */
  createdProvider?: { provider: ModelProvider; bound: boolean }
}

type ScreenState =
  { kind: 'pick' } | { kind: 'preset'; preset: ProviderPreset } | { kind: 'custom' }

interface ImportNoticeState {
  verifiedPreset: boolean
  isPartner: boolean
  hasKey: boolean
  hasCustomHeaders: boolean
  alreadyAdded: boolean
  currency: string | null
  unknownPresetFallback: string | null
}

type KeyState = 'empty' | 'testing' | 'error' | 'ok'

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

function buildInitialModelsFromPreset(preset: ProviderPreset): ProviderModel[] {
  return preset.models.map((m) => ({
    ...m,
    enabled: m.recommended === true,
    source: 'preset',
  }))
}

function mergeDiscoveredWithPreset(
  preset: ProviderPreset | null,
  discovered: ProviderTestResult['models'],
): ProviderModel[] {
  const byId = new Map<string, ProviderModel>()
  if (preset) {
    for (const m of buildInitialModelsFromPreset(preset)) {
      byId.set(m.id, m)
    }
  }
  const hasAnySelected = [...byId.values()].some((m) => m.enabled)
  let autoSelectRemaining = hasAnySelected ? 0 : 4
  for (const d of discovered) {
    if (byId.has(d.id)) continue
    const shouldEnable = autoSelectRemaining > 0
    if (shouldEnable) autoSelectRemaining--
    byId.set(d.id, {
      id: d.id,
      ...(d.name ? { name: d.name } : {}),
      contextWindow: d.contextWindow,
      ...(d.maxOutputTokens !== undefined ? { maxOutputTokens: d.maxOutputTokens } : {}),
      ...(d.reasoning !== undefined ? { reasoning: d.reasoning } : {}),
      ...(d.reasoningLevels ? { reasoningLevels: d.reasoningLevels } : {}),
      ...(d.protocols ? { protocols: d.protocols } : {}),
      price: null,
      enabled: shouldEnable,
      source: 'synced',
    })
  }
  return [...byId.values()]
}

function mergeDiscoveredWithCustom(
  existing: readonly ProviderModel[],
  discovered: ProviderTestResult['models'],
): ProviderModel[] {
  if (existing.length === 0) return mergeDiscoveredWithPreset(null, discovered)
  const discoveredById = new Map(discovered.map((d) => [d.id, d]))
  const out: ProviderModel[] = []
  const seen = new Set<string>()

  for (const prev of existing) {
    seen.add(prev.id)
    const match = discoveredById.get(prev.id)
    if (match) {
      out.push({
        ...prev,
        ...(match.name && !prev.name ? { name: match.name } : {}),
        contextWindow: prev.contextWindow ?? match.contextWindow,
        ...(prev.maxOutputTokens === undefined && match.maxOutputTokens !== undefined
          ? { maxOutputTokens: match.maxOutputTokens }
          : {}),
        ...(prev.reasoning === undefined && match.reasoning !== undefined
          ? { reasoning: match.reasoning }
          : {}),
        ...(prev.reasoningLevels === undefined && match.reasoningLevels
          ? { reasoningLevels: match.reasoningLevels }
          : {}),
        ...(prev.protocols === undefined && match.protocols ? { protocols: match.protocols } : {}),
      })
    } else {
      out.push(prev)
    }
  }

  for (const d of discovered) {
    if (seen.has(d.id)) continue
    out.push({
      id: d.id,
      ...(d.name ? { name: d.name } : {}),
      contextWindow: d.contextWindow,
      ...(d.maxOutputTokens !== undefined ? { maxOutputTokens: d.maxOutputTokens } : {}),
      ...(d.reasoning !== undefined ? { reasoning: d.reasoning } : {}),
      ...(d.reasoningLevels ? { reasoningLevels: d.reasoningLevels } : {}),
      ...(d.protocols ? { protocols: d.protocols } : {}),
      price: null,
      enabled: false,
      source: 'synced',
    })
  }
  return out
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

  const [screen, setScreen] = useState<ScreenState>(() =>
    start.kind === 'import' ? { kind: 'pick' } : start,
  )
  const [query, setQuery] = useState('')
  const [linkBarOpen, setLinkBarOpen] = useState(false)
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
    defaultBalanceDraftForScreen(start.kind === 'import' ? { kind: 'pick' } : start),
  )
  const [quotaDraft, setQuotaDraft] = useState<QuotaSpecDraft>(() => emptyQuotaSpecDraft())
  const [advOpen, setAdvOpen] = useState(false)

  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null)
  const [models, setModels] = useState<ProviderModel[]>(() =>
    start.kind === 'preset' ? buildInitialModelsFromPreset(start.preset) : [],
  )
  const [modelsPicked, setModelsPicked] = useState(false)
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
    setAdvOpen(false)
    setTesting(false)
    setTestResult(null)
    setModels(next.kind === 'preset' ? buildInitialModelsFromPreset(next.preset) : [])
    setModelsPicked(false)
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
      setModels(buildInitialModelsFromPreset(resolved.preset))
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
            : start.kind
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
      setQuery('')
      setLinkBarOpen(false)
      setLinkInput('')
      setLinkError(null)
      setDisableOfficial(Boolean(fromAgentId && fromAgentOfficialOption?.defaultChecked))
      if (start.kind === 'import') {
        applyImportDraft(start.draft)
      } else {
        resetForScreen(start)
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
          if (screen.kind === 'preset') {
            return mergeDiscoveredWithPreset(screen.preset, res.models)
          }
          if (res.models.length > 0) {
            return mergeDiscoveredWithCustom(prev, res.models)
          }
          return prev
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

  const handlePasteKey = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim()
      if (!text) return
      setApiKey(text)
      void runTest(text)
    } catch {
      keyInputRef.current?.focus()
    }
  }

  const testPassed = testResult?.outcome === 'ok'
  const testFailed = Boolean(testResult && !testPassed && !testing)

  const keyState: KeyState = testing
    ? 'testing'
    : testPassed
      ? 'ok'
      : testFailed
        ? 'error'
        : 'empty'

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

  const name = editedName ?? freeProviderName(suggestedName, existingProviders)
  const trimmedName = name.trim()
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
      : trimmedName ||
        (customAddress.trim() ? hostOfEndpoints({ chat: customAddress.trim() }) : '') ||
        t('providers.catalog.customAddress')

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

  const handleSave = async () => {
    if ((!canSubmit && !canAddAnyway) || screen.kind === 'pick') return
    const saveHostId = hostId
    const saveOpenKey = openKey
    setEditedName(name)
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
              models: models.length > 0 ? models : buildInitialModelsFromPreset(screen.preset),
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
      const createOptions: AddProviderCreateOptions = {
        ...(canOfferDisableOfficial ? { disableOfficial: shouldDisableOfficial } : {}),
        ...(pendingBind
          ? { createdProvider: { provider: pendingBind.provider, bound: pendingBind.bound } }
          : {}),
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

  // ---- Screen 1: Catalog ----
  const catalogGroups = useMemo(() => {
    const partner = presets.filter((p) => catalogGroupOf(p) === 'partner')
    const common = presets.filter((p) => catalogGroupOf(p) === 'common')
    const codingPlan = presets.filter((p) => catalogGroupOf(p) === 'coding_plan')
    const more = presets.filter((p) => catalogGroupOf(p) === 'more')
    const local = presets.filter((p) => catalogGroupOf(p) === 'local')
    return { partner, common, codingPlan, more, local }
  }, [presets])

  const trimmedQuery = query.trim()
  const searchResults = useMemo(
    () => (trimmedQuery ? searchCatalogPresets(presets, trimmedQuery) : null),
    [presets, trimmedQuery],
  )

  const renderAdded = (preset: ProviderPreset) => {
    const count = addedCounts.get(preset.id)
    return count ? (
      <span className="kmp-cat-tile__m">{t('providers.catalog.addedCount', { count })}</span>
    ) : null
  }

  const renderTile = (preset: ProviderPreset, countLabel?: string | null) => {
    return (
      <button
        key={preset.id}
        type="button"
        className="kmp-cat-tile"
        onClick={() => resetForScreen({ kind: 'preset', preset })}
      >
        <ProviderMark
          id={preset.icon || preset.id}
          name={preset.name}
          iconSvg={preset.iconSvg}
          isLocal={preset.category === 'local'}
          size={18}
          boxSize={18}
        />
        <span className="kmp-cat-tile__n">{presetDisplayName(preset)}</span>
        {countLabel && <span className="kmp-cat-tile__m">{countLabel}</span>}
        {renderAdded(preset)}
      </button>
    )
  }

  // Connection summary line on Screen 2
  const connectionSummary = (() => {
    if (testing) {
      const count =
        screen.kind === 'custom'
          ? 3
          : Math.max(1, providerProtocols({ endpoints: effectiveEndpoints }).length)
      return <span className="kmp-sum">{t('providers.test.summaryTesting', { count })}</span>
    }
    if (testFailed) {
      return <span className="kmp-sum kmp-sum--err">{t('providers.test.summaryFailed')}</span>
    }
    if (testPassed && testResult) {
      const okCount = PROVIDER_PROTOCOLS.filter(
        (p) => testResult.protocols?.[p]?.status === 'ok',
      ).length
      const configuredCount =
        screen.kind === 'custom'
          ? okCount
          : providerProtocols({ endpoints: effectiveEndpoints }).length
      const parts: string[] = []
      if (screen.kind === 'custom') {
        parts.push(t('providers.test.summaryDetected', { count: Math.max(1, okCount) }))
      } else if (okCount >= configuredCount && okCount > 1) {
        parts.push(t('providers.test.summaryAllConnected', { count: okCount }))
      } else {
        parts.push(t('providers.test.summaryConnected', { count: Math.max(1, okCount) }))
      }
      if (models.length > 0) {
        parts.push(t('providers.test.summaryModels', { count: models.length }))
      }
      if (
        testResult.balance &&
        (testResult.balance.unlimited || testResult.balance.total !== null)
      ) {
        if (testResult.balance.unlimited) {
          parts.push(t('providers.test.summaryKeyUnlimited'))
        } else {
          const amount = formatCurrencyAmount(
            testResult.balance.total!,
            testResult.balance.currency,
          )
          const effectiveBalanceSpec =
            testResult.detectedBalanceSpec ??
            draftToBalanceSpec(balanceDraft) ??
            (screen.kind === 'preset' ? screen.preset.balance : null)
          const isKeyQuota = isProviderKeyQuota(testResult.balance, effectiveBalanceSpec)
          parts.push(
            t(isKeyQuota ? 'providers.test.summaryKeyQuota' : 'providers.test.summaryBalance', {
              amount,
            }),
          )
        }
      }
      return (
        <span className="kmp-sum kmp-sum--ok">
          <Icon icon={CheckmarkCircle02Icon} size={13} />
          {parts.join(' · ')}
        </span>
      )
    }
    return (
      <span className="kmp-sum">
        {isLocalTarget ? t('providers.test.summaryIdleLocal') : t('providers.test.summaryIdle')}
      </span>
    )
  })()

  const selectedModelCount = enabledModelsCount(models)
  const allModelsSelected = models.length > 0 && selectedModelCount === models.length

  const toggleAllModels = () => {
    if (creationLocked) return
    const nextEnabled = !allModelsSelected
    setModelsPicked(true)
    setModels((prev) => prev.map((m) => ({ ...m, enabled: nextEnabled })))
  }

  const primarySubmitLabel = pendingBind
    ? pendingBind.phase === 'bind'
      ? t('providers.add.retryBind')
      : canOfferDisableOfficial && disableOfficial
        ? t('common:actions.retry')
        : t('common:actions.done')
    : t('providers.add.submitNamed', { name: resolvedName })

  return (
    <Dialog protected surface="secret-entry" open={open} onOpenChange={onOpenChange}>
      <SettingsDialogContent
        className={
          screen.kind === 'pick' ? 'kmp-sd-center kmp-sd-catalog' : 'kmp-sd-center kmp-sd-setup'
        }
      >
        <SettingsDialogHeader title={t('providers.add.title')}>
          {screen.kind === 'pick' ? t('providers.add.catalogDesc') : undefined}
        </SettingsDialogHeader>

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
                  <>
                    {searchResults.nameMatches.length > 0 && (
                      <section className="kmp-cat-grp">
                        <h3>
                          <span>{t('providers.catalog.searchNameMatches')}</span>
                        </h3>
                        <div className="kmp-cat-grid">
                          {searchResults.nameMatches.map((p) => renderTile(p))}
                        </div>
                      </section>
                    )}

                    {searchResults.modelMatches.length > 0 && (
                      <section className="kmp-cat-grp">
                        <h3>
                          <span>
                            {t('providers.catalog.searchModelMatches', { query: trimmedQuery })}
                          </span>
                          <small>{t('providers.catalog.searchModelCountHint')}</small>
                        </h3>
                        <div className="kmp-cat-grid">
                          {searchResults.modelMatches.map(({ preset, count }) =>
                            renderTile(
                              preset,
                              count !== null
                                ? t('providers.catalog.modelCountBadge', { count })
                                : null,
                            ),
                          )}
                        </div>
                      </section>
                    )}

                    {searchResults.nameMatches.length === 0 &&
                      searchResults.modelMatches.length === 0 && (
                        <p className="kmp-cat-end">
                          {t('providers.catalog.noResults')}
                          {' · '}
                          <button
                            type="button"
                            className="kmp-link"
                            onClick={() => resetForScreen({ kind: 'custom' })}
                          >
                            {t('providers.catalog.enterCustomAddress')}
                          </button>
                        </p>
                      )}

                    {searchResults.modelMatches.length > 0 && (
                      <p className="kmp-cat-end">{t('providers.catalog.searchFootnote')}</p>
                    )}
                  </>
                ) : (
                  <>
                    {catalogGroups.partner.length > 0 && (
                      <section className="kmp-cat-grp">
                        <h3>
                          <span>{t('providers.catalog.groupPartners')}</span>
                          <small>{t('providers.catalog.groupPartnersHint')}</small>
                          <span className="kmp-cat-grp__end">
                            <button
                              type="button"
                              className="kmp-link"
                              onClick={() => openExternalUrl(PARTNER_APPLY_URL)}
                            >
                              {t('providers.catalog.becomePartner')}
                            </button>
                          </span>
                        </h3>
                        <div className="kmp-cat-ads">
                          {catalogGroups.partner.map((preset) => {
                            const badge = presetBadge(preset)
                            const description = presetDescription(preset)
                            return (
                              <button
                                key={preset.id}
                                type="button"
                                className="kmp-cat-ad"
                                onClick={() => resetForScreen({ kind: 'preset', preset })}
                              >
                                <ProviderMark
                                  id={preset.icon || preset.id}
                                  name={preset.name}
                                  iconSvg={preset.iconSvg}
                                  size={28}
                                  boxSize={28}
                                />
                                <span className="kmp-cat-ad__t">
                                  <span className="kmp-cat-ad__head">
                                    <b>{presetDisplayName(preset)}</b>
                                    {badge && <span className="kmp-cat-ad__badge">{badge}</span>}
                                  </span>
                                  {description && <small>{description}</small>}
                                </span>
                                {renderAdded(preset)}
                              </button>
                            )
                          })}
                        </div>
                      </section>
                    )}

                    {catalogGroups.common.length > 0 && (
                      <section className="kmp-cat-grp">
                        <h3>
                          <span>{t('providers.catalog.groupCommon')}</span>
                        </h3>
                        <div className="kmp-cat-grid">
                          {catalogGroups.common.map((p) => renderTile(p))}
                        </div>
                      </section>
                    )}

                    {catalogGroups.codingPlan.length > 0 && (
                      <section className="kmp-cat-grp">
                        <h3>
                          <span>{t('providers.catalog.groupCodingPlans')}</span>
                          <small>{t('providers.catalog.groupCodingPlansHint')}</small>
                        </h3>
                        <div className="kmp-cat-grid">
                          {catalogGroups.codingPlan.map((p) => renderTile(p))}
                        </div>
                      </section>
                    )}

                    {catalogGroups.more.length > 0 && (
                      <section className="kmp-cat-grp">
                        <h3>
                          <span>{t('providers.catalog.groupMore')}</span>
                          <small>
                            {t('providers.catalog.groupCount', {
                              count: catalogGroups.more.length,
                            })}
                          </small>
                        </h3>
                        <div className="kmp-cat-grid">
                          {catalogGroups.more.map((p) => renderTile(p))}
                        </div>
                      </section>
                    )}

                    {catalogGroups.local.length > 0 && (
                      <section className="kmp-cat-grp">
                        <h3>
                          <span>{t('providers.catalog.groupLocal')}</span>
                          <small>{t('providers.catalog.groupLocalHint')}</small>
                        </h3>
                        <div className="kmp-cat-grid">
                          {catalogGroups.local.map((p) => renderTile(p))}
                        </div>
                      </section>
                    )}
                  </>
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

              {/* External deep-link import status / verification banner */}
              {importNotice && (
                <div
                  className={
                    importNotice.verifiedPreset ? 'kmp-m5-import is-verified' : 'kmp-m5-import'
                  }
                  role="status"
                >
                  <Icon
                    icon={importNotice.verifiedPreset ? SecurityCheckIcon : Shield01Icon}
                    size={15}
                  />
                  <div className="kmp-m5-import__body">
                    <div className="kmp-m5-import__head">
                      <b>
                        {importNotice.verifiedPreset
                          ? importNotice.isPartner
                            ? t('providers.add.importLink.bannerTitlePartner')
                            : t('providers.add.importLink.bannerTitlePreset')
                          : t('providers.add.importLink.bannerTitle')}
                      </b>
                      {importNotice.hasKey && (
                        <span className="kmp-m5-import__tag">
                          {t('providers.add.importLink.bannerKeyPrefilled')}
                        </span>
                      )}
                    </div>
                    <p>
                      {importNotice.verifiedPreset
                        ? importNotice.isPartner
                          ? t('providers.add.importLink.bannerDescPartner')
                          : t('providers.add.importLink.bannerDescPreset')
                        : importTargetHosts.length > 0
                          ? t('providers.add.importLink.bannerDesc')
                          : t('providers.add.importLink.bannerDescNoHost')}
                    </p>
                    {!importNotice.verifiedPreset && importTargetHosts.length > 0 && (
                      <div className="kmp-m5-import__hosts">
                        <span>{t('providers.add.importLink.bannerTargetHost')}</span>
                        <code className="k-mono">{importTargetHosts.join(', ')}</code>
                      </div>
                    )}
                    {importNotice.verifiedPreset && importNotice.hasCustomHeaders && (
                      <p className="kmp-m5-import__meta">
                        {t('providers.add.importLink.bannerCustomHeadersHint')}
                      </p>
                    )}
                    {importNotice.unknownPresetFallback && (
                      <p className="kmp-m5-import__meta">
                        {t('providers.add.importLink.bannerUnknownPresetFallback', {
                          preset: importNotice.unknownPresetFallback,
                        })}
                      </p>
                    )}
                    {importNotice.alreadyAdded && (
                      <p className="kmp-m5-import__meta">
                        {t('providers.add.importLink.bannerDuplicateHint')}
                      </p>
                    )}
                  </div>
                </div>
              )}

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
                      : t('providers.add.customNamePlaceholder')
                  }
                  onChange={(e) => setEditedName(e.target.value)}
                />
                <ControlError error={nameError} wrap />
              </div>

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
                      if (testResult) setTestResult(null)
                    }}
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
                      setTestResult(null)
                    }}
                  />
                  {sameTargetHint || (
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
                            disabled={testing || saving || creationLocked}
                            onClick={() => {
                              setSelectedRouteId(route.id)
                              const nextEndpoints = { ...route.endpoints }
                              setOverrideEndpoints(nextEndpoints)
                              if (testResult && apiKey.trim()) {
                                void runTest(undefined, nextEndpoints)
                              } else if (testResult) {
                                setTestResult(null)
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

              {/* API key + same-height Test button */}
              <div className="kmp-m5-field">
                <div className="kmp-m5-label">
                  <label htmlFor={keyFieldId}>{t('providers.add.apiKeyLabel')}</label>
                  {screen.kind === 'preset' && screen.preset.keyUrl ? (
                    <button
                      type="button"
                      className="kmp-link"
                      onClick={() => openExternalUrl(screen.preset.keyUrl!)}
                    >
                      {t('providers.add.createAtConsole', {
                        console: presetConsoleName(screen.preset),
                      })}
                      <Icon icon={ArrowUpRight01Icon} size={12} />
                    </button>
                  ) : isLocalTarget || screen.kind === 'custom' ? (
                    <span className="kmp-m5-hint">{t('providers.add.localKeyOptionalHint')}</span>
                  ) : null}
                </div>

                <div className="kmp-m5-keyrow">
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
                        screen.kind === 'preset'
                          ? t('providers.add.keyPlaceholderNamed', {
                              name: presetDisplayName(screen.preset),
                            })
                          : t('providers.add.apiKeyPlaceholder')
                      }
                      onChange={(e) => {
                        setApiKey(e.target.value)
                        if (testResult) setTestResult(null)
                      }}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData('text').trim()
                        if (pasted && (screen.kind === 'preset' || customAddress.trim())) {
                          window.setTimeout(() => void runTest(pasted), 40)
                        }
                      }}
                    />
                    {keyState === 'empty' && !apiKey && !creationLocked && (
                      <button
                        type="button"
                        className="kmp-m5-key__btn"
                        onClick={() => void handlePasteKey()}
                      >
                        {t('providers.add.paste')}
                      </button>
                    )}
                    {keyState === 'error' && (
                      <span className="kmp-m5-key__st kmp-m5-key__st--err">
                        <Icon icon={Alert02Icon} size={14} />
                        {t('providers.test.statusFailed')}
                      </span>
                    )}
                    {keyState === 'ok' && (
                      <span className="kmp-m5-key__st kmp-m5-key__st--ok">
                        <Icon icon={CheckmarkCircle02Icon} size={14} />
                        {t('providers.test.statusConnected')}
                      </span>
                    )}
                  </div>

                  <SetButton
                    loading={testing}
                    disabled={
                      testing ||
                      creationLocked ||
                      (screen.kind === 'preset' &&
                        (providerProtocols({ endpoints: effectiveEndpoints }).length === 0 ||
                          (!isLocalTarget && !apiKey.trim()))) ||
                      (screen.kind === 'custom' &&
                        !customAddress.trim() &&
                        providerProtocols({ endpoints: overrideEndpoints }).length === 0)
                    }
                    onClick={() => void runTest()}
                  >
                    {testing ? t('providers.test.testingBtn') : t('providers.test.testBtn')}
                  </SetButton>
                </div>

                {errorKind ? (
                  <ProviderErrorAlert
                    errorKind={errorKind}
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
                  <p className="kmp-m5-note">
                    <Icon icon={SquareLock02Icon} size={12} />
                    {t('providers.add.keychainNote')}
                  </p>
                )}
              </div>

              {/* Per-protocol connection test table */}
              <section className="kmp-m5-sec">
                <div className="kmp-m5-h">
                  <h3>{t('providers.test.sectionTitle')}</h3>
                  {connectionSummary}
                </div>
                <ProtocolTestTable
                  endpoints={effectiveEndpoints}
                  results={testResult?.protocols}
                  testing={testing}
                  customSingleAddress={
                    screen.kind === 'custom' &&
                    providerProtocols({ endpoints: overrideEndpoints }).length === 0
                  }
                />
                {unverified && (
                  <span className="kmp-m5-hint kmp-m5-hint--warn" role="status">
                    {t('providers.add.addAnywayHint', {
                      endpoints: new Intl.ListFormat(currentLocale(), {
                        type: 'conjunction',
                      }).format(unverified.protocols.map(protocolShortName)),
                    })}
                  </span>
                )}
              </section>

              {/* Models family picker (shown once connected or models available after pass) */}
              {(canSaveAfterTest || unverified) && models.length > 0 && (
                <section className="kmp-m5-sec">
                  <div className="kmp-m5-h">
                    <h3>
                      {t('providers.detail.models.group')}
                      <small>
                        {t('providers.models.inMenuCount', {
                          selected: selectedModelCount,
                          total: models.length,
                        })}
                      </small>
                    </h3>
                    <button
                      type="button"
                      className="kmp-link"
                      disabled={creationLocked}
                      onClick={toggleAllModels}
                    >
                      {allModelsSelected
                        ? t('providers.models.deselectAll')
                        : t('providers.models.selectAll')}
                    </button>
                  </div>
                  <div
                    className={
                      models.length > 10 ? 'kmp-m5-models kmp-m5-models--big' : 'kmp-m5-models'
                    }
                  >
                    <ModelFamilyPicker
                      models={models}
                      defaultBrandKey={
                        screen.kind === 'preset' ? screen.preset.icon || screen.preset.id : null
                      }
                      compact
                      onToggleModel={(id, enabled) => {
                        if (creationLocked) return
                        setModelsPicked(true)
                        setModels((prev) => prev.map((m) => (m.id === id ? { ...m, enabled } : m)))
                      }}
                      onBatchSetEnabled={(ids, enabled) => {
                        if (creationLocked) return
                        const set = new Set(ids)
                        setModelsPicked(true)
                        setModels((prev) =>
                          prev.map((m) => (set.has(m.id) ? { ...m, enabled } : m)),
                        )
                      }}
                    />
                  </div>
                </section>
              )}

              {/* Collapsible Advanced: per-protocol endpoint overrides, authKind, custom headers */}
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
                            if (testResult) setTestResult(null)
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
                            if (testResult) setTestResult(null)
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
                            if (testResult) setTestResult(null)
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
                                if (testResult) setTestResult(null)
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
                                if (testResult) setTestResult(null)
                              }}
                            />
                            <button
                              type="button"
                              className="ui-as-icon-btn"
                              disabled={creationLocked}
                              aria-label={t('providers.add.removeEndpoint')}
                              onClick={() => {
                                setHeaders((prev) => prev.filter((_, i) => i !== idx))
                                if (testResult) setTestResult(null)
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
                          if (testResult) setTestResult(null)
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
                        if (testResult) setTestResult(null)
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

              {/* Bottom next-step note (context-aware: Settings page vs Agent page) */}
              {testPassed && (
                <p className="kmp-m5-next">
                  {fromAgentId ? (
                    <>
                      <AgentMark agent={fromAgentId} size={14} />
                      {t('providers.add.nextFromAgent', {
                        agent: agentName(fromAgentId, hostId),
                        provider: resolvedName,
                      })}
                    </>
                  ) : (
                    <>
                      <Icon icon={InformationCircleIcon} size={13} />
                      {t('providers.add.nextFromSettings')}
                    </>
                  )}
                </p>
              )}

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
