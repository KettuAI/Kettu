// Provider metadata, gateway runtime state, and gateway key names for the Usage page.

import { useCallback, useEffect, useState } from 'react'
import type { GatewayStatus } from '@shared/gateway'
import type { ModelProvider } from '@shared/providers'
import type { HarnessId } from '@shared/thread'
import { useHostScope } from '@renderer/stores/host-scope'

export interface ProviderBalanceMeta {
  amount: number
  currency: string
  readAt?: number | null
}

export interface ProviderBudgetMeta {
  amount: number
  currency: string
}

export interface ProviderMeta {
  id: string
  name: string
  icon?: string | null
  local: boolean
  currency?: string | null
  balance?: ProviderBalanceMeta | null
  monthlyBudget?: ProviderBudgetMeta | null
}

export interface GatewayRuntimeInfo {
  status: 'running' | 'starting' | 'stopped' | 'error' | 'unknown'
  listenAddr: string | null
  error: string | null
  restarts: number
  retry: () => Promise<void>
}

export interface PresetDisplay {
  name: string
  mark?: HarnessId
  initials?: string
  tone?: '1' | '2' | '3' | '4' | '5' | '6' | 'ink'
  local?: boolean
}

export const PRESET_PROVIDERS: Readonly<Record<string, PresetDisplay>> = {
  anthropic: { name: 'Anthropic', mark: 'claude-code' },
  deepseek: { name: 'DeepSeek', mark: 'deepseek' },
  kimi: { name: 'Kimi', mark: 'kimi' },
  zhipu: { name: '智谱 GLM', mark: 'glm' },
  minimax: { name: 'MiniMax', mark: 'minimax' },
  bailian: { name: '阿里云百炼', mark: 'qwen' },
  gemini: { name: 'Gemini', mark: 'gemini' },
  openai: { name: 'OpenAI', initials: 'OA', tone: 'ink' },
  openrouter: { name: 'OpenRouter', initials: 'OR', tone: '1' },
  siliconflow: { name: '硅基流动', initials: 'SF', tone: '2' },
  ark: { name: '火山方舟', initials: '方舟', tone: '1' },
  mimo: { name: 'MiMo', initials: 'Mi', tone: '4' },
  magpie: { name: 'Magpie', initials: 'Mg', tone: 'ink', local: true },
}

const PROVIDER_SERIES_TOKENS = [
  'var(--series-1)',
  'var(--series-2)',
  'var(--series-3)',
  'var(--series-4)',
  'var(--series-5)',
  'var(--series-6)',
] as const

/** Stable chart series color for a provider based on its order in the provider list. */
export function providerSeriesColor(providerId: string, order: readonly string[]): string {
  const index = order.indexOf(providerId)
  const slot = index >= 0 ? index : hashString(providerId)
  return PROVIDER_SERIES_TOKENS[slot % PROVIDER_SERIES_TOKENS.length]!
}

function hashString(text: string): number {
  let h = 0
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) >>> 0
  return h
}

export function fallbackProviderMeta(id: string): ProviderMeta {
  const preset = PRESET_PROVIDERS[id.toLowerCase()]
  return {
    id,
    name: preset?.name ?? id,
    local: preset?.local ?? false,
  }
}

export function resolveProviderMeta(
  id: string,
  catalog: ReadonlyMap<string, ProviderMeta>,
): ProviderMeta {
  return catalog.get(id) ?? fallbackProviderMeta(id)
}

function mapModelProvider(provider: ModelProvider): ProviderMeta {
  const fallback = fallbackProviderMeta(provider.presetId ?? provider.id)
  return {
    id: provider.id,
    name: provider.name.trim() || fallback.name,
    icon: provider.icon || null,
    local: provider.isLocal,
    currency: provider.currency,
    balance:
      provider.balance && provider.balance.total !== null
        ? {
            amount: provider.balance.total,
            currency: provider.balance.currency,
            readAt: provider.balance.fetchedAt,
          }
        : null,
    monthlyBudget: provider.budget
      ? {
          amount: provider.budget.monthlyAmount,
          currency: provider.budget.currency,
        }
      : null,
  }
}

/**
 * Reads configured provider metadata (display name, local flag, balance, budget) from the host,
 * subscribing to live updates on the local host.
 */
export function useProvidersCatalog(): ReadonlyMap<string, ProviderMeta> {
  const { hostId, request } = useHostScope()
  const [catalog, setCatalog] = useState<ReadonlyMap<string, ProviderMeta>>(() => new Map())

  useEffect(() => {
    let active = true
    const fetchCatalog = () => {
      request('providers.list', undefined)
        .then((list) => {
          if (!active) return
          const next = new Map<string, ProviderMeta>()
          for (const item of list) next.set(item.id, mapModelProvider(item))
          setCatalog(next)
        })
        .catch(() => {
          // Older remote host without providers API; preset fallback applies.
        })
    }
    fetchCatalog()
    const unsub = hostId === null ? window.kettu?.providers?.onChanged(fetchCatalog) : undefined
    return () => {
      active = false
      unsub?.()
    }
  }, [hostId, request])

  return catalog
}

/** Reads gateway key id -> display name mapping from the host. */
export function useGatewayKeyNames(): ReadonlyMap<string, string> {
  const { hostId, request } = useHostScope()
  const [names, setNames] = useState<ReadonlyMap<string, string>>(() => new Map())

  useEffect(() => {
    let active = true
    const fetchKeys = () => {
      request('gateway.listKeys', undefined)
        .then((keys) => {
          if (!active) return
          const next = new Map<string, string>()
          for (const key of keys) next.set(key.id, key.name)
          setNames(next)
        })
        .catch(() => {})
    }
    fetchKeys()
    const unsub = hostId === null ? window.kettu?.gateway?.onKeysChanged(fetchKeys) : undefined
    return () => {
      active = false
      unsub?.()
    }
  }, [hostId, request])

  return names
}

function mapGatewayStatus(raw: GatewayStatus): Omit<GatewayRuntimeInfo, 'retry'> {
  const listenAddr =
    raw.port !== null
      ? `${raw.host || '127.0.0.1'}:${raw.port}`
      : raw.url
        ? raw.url.replace(/^https?:\/\//, '')
        : null
  return {
    status: raw.state,
    listenAddr,
    error: raw.error,
    restarts: raw.restarts,
  }
}

/**
 * Reads local gateway runtime status (`running` / `starting` / `stopped` / `error`) and listen
 * address from the host, subscribing to status updates on the local host.
 */
export function useGatewayRuntime(): GatewayRuntimeInfo {
  const { hostId, request } = useHostScope()
  const [state, setState] = useState<Omit<GatewayRuntimeInfo, 'retry'>>({
    status: 'unknown',
    listenAddr: null,
    error: null,
    restarts: 0,
  })

  useEffect(() => {
    let active = true
    request('gateway.status', undefined)
      .then((next) => {
        if (active) setState(mapGatewayStatus(next))
      })
      .catch(() => {
        // Older remote host without gateway API.
      })
    const unsub =
      hostId === null
        ? window.kettu?.gateway?.onStatus((status) => setState(mapGatewayStatus(status)))
        : undefined
    return () => {
      active = false
      unsub?.()
    }
  }, [hostId, request])

  const retry = useCallback(async () => {
    try {
      const next = await request('gateway.retry', undefined)
      setState(mapGatewayStatus(next))
    } catch {
      try {
        const next = await request('gateway.status', undefined)
        setState(mapGatewayStatus(next))
      } catch {
        // Ignore when gateway API is unavailable.
      }
    }
  }, [request])

  return { ...state, retry }
}
