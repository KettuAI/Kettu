// Resolves Kettu-managed Model Provider inheritance for imported ZCode sessions so imported
// sessions do not fail with `Select a model before sending a message` when ZCode is configured
// to run through a Kettu Model Provider or lacks a native sign-in/default model.

import { harnessOf, type AgentId } from '@shared/agents'
import type { SessionProviderView } from '@shared/thread'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'

type ZCodeImportDeps = Pick<SessionManagerDeps, 'agentProviders' | 'agents'>

/**
 * Picks the Kettu Model Provider a newly imported or previously imported ZCode session should
 * inherit when no explicit provider is recorded on the session:
 * - explicit agent default provider (`defaultSelection.kind === 'provider'`),
 * - `officialDisabled` with a bound provider, or
 * - missing native ZCode sign-in with a usable bound provider.
 */
export function resolveImportedZCodeProvider(
  deps: ZCodeImportDeps,
  agentId: AgentId,
  preferredModel?: string | null,
): SessionProviderView | null {
  if (harnessOf(agentId) !== 'zcode') return null
  const agentProviders = deps.agentProviders
  if (!agentProviders) return null
  const cfg = agentProviders.getConfig(agentId)
  if (!cfg || cfg.bindings.length === 0) return null

  const cleared = (providerId: string): boolean =>
    agentProviders.isProviderClearedSync?.(providerId) === true
  const bare = preferredModel?.trim() || ''

  const resolveFor = (providerId: string, fallbackModel: string): SessionProviderView => {
    if (bare) {
      const matched = agentProviders.resolveBoundProviderForModelSync(agentId, bare, providerId)
      if (matched && matched.providerId === providerId) return matched
      if (agentProviders.canPassThroughBareModelSync(agentId, providerId)) {
        return { providerId, model: bare }
      }
    }
    return { providerId, model: fallbackModel }
  }

  const def =
    cfg.defaultSelection?.kind === 'provider' && cleared(cfg.defaultSelection.providerId)
      ? undefined
      : cfg.defaultSelection
  if (def?.kind === 'provider') {
    const binding = cfg.bindings.find((item) => item.providerId === def.providerId)
    const model = def.model?.trim() || binding?.mainModel?.trim() || ''
    if (binding || model) {
      return resolveFor(def.providerId, model)
    }
  }

  const pickUsable = (): { providerId: string; model: string } | null =>
    agentProviders.pickUsableBindingSync(agentId) ??
    (() => {
      const offering = cfg.bindings.filter((item) => !cleared(item.providerId))
      const binding = offering.find((item) => Boolean(item.mainModel?.trim())) ?? offering[0]
      return binding
        ? { providerId: binding.providerId, model: binding.mainModel?.trim() || '' }
        : null
    })()

  if (cfg.officialDisabled === true) {
    const picked = pickUsable()
    return picked ? resolveFor(picked.providerId, picked.model) : null
  }

  if (!def) {
    const status = deps.agents.status(agentId)
    const missingNativeSignIn =
      status.signIn === 'required' ||
      status.account?.kind === 'none' ||
      (status.isDefault === false && status.signIn !== 'signed-in' && status.account === null)
    if (missingNativeSignIn) {
      const picked = pickUsable()
      return picked ? resolveFor(picked.providerId, picked.model) : null
    }
  }

  return null
}

/**
 * Applies a fallback Kettu Model Provider onto an already-imported ZCode session record that
 * lacks `record.provider` and `record.explicitOfficial`. Returns true when `record` changed.
 */
export function applyImportedZCodeProviderFallback(
  deps: ZCodeImportDeps,
  record: SessionRecord,
): boolean {
  if (harnessOf(record.agentId) !== 'zcode') return false
  if (!record.imported || record.provider || record.explicitOfficial) return false
  const preferredModel =
    (typeof record.config?.model === 'string' ? record.config.model : null) ?? record.model ?? null
  const fallback = resolveImportedZCodeProvider(deps, record.agentId, preferredModel)
  if (!fallback) return false
  record.provider = fallback
  if (fallback.model) record.model = fallback.model
  return true
}

/** Returns the preferred native ZCode model recorded on `record` when not using a Kettu provider. */
export function zcodeAttachInitialModel(
  record: Pick<SessionRecord, 'agentId' | 'provider' | 'config' | 'model'>,
): string | undefined {
  if (harnessOf(record.agentId) !== 'zcode' || record.provider) return undefined
  const fromConfig = typeof record.config?.model === 'string' ? record.config.model.trim() : ''
  return fromConfig || record.model?.trim() || undefined
}
