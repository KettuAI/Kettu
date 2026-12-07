// 自建中继自带网页客户端的免账号主机发现工具：
// 仅访问页面同源的 `GET /v1` 与 `GET /v1/hosts`（携带访问密钥），并复用标准 Noise IK + 6 位确认码配对流程。

import type { Platform } from '@shared/platform'
import { isAccessKey, parseRelayLink } from '@shared/remote/own-relay'
import {
  HOSTS_FEATURE,
  decodeRelayBytes,
  encodeRelayBytes,
  hostsPath,
  parseRelayHosts,
  parseRelayInfo,
  relayInfoPath,
  relayOrigin,
} from '@shared/remote/relay'
import type {
  FetchRelayJson,
  HostedDiscoveredHost,
  HostedDiscoveredHosts,
} from '../hosted/discovery'
import type { HostedHost } from '../hosted/hosts'

const FETCH_TIMEOUT_MS = 15_000

async function fetchSameOriginJson(
  url: string,
  token?: string | null,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  const onAbort = (): void => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(url, {
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      cache: 'no-store',
      redirect: 'manual',
      signal: controller.signal,
    })
    return { status: response.status, body: await response.json().catch(() => null) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 探测同源自建中继是否宣告 `hosts` 发现能力。 */
export async function relaySupportsHosts(
  origin: string,
  fetchJson: FetchRelayJson = fetchSameOriginJson,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const { status, body } = await fetchJson(`${origin}${relayInfoPath()}`, null, signal)
    const info = status === 200 ? parseRelayInfo(body) : null
    return info !== null && info.features.includes(HOSTS_FEATURE)
  } catch {
    return false
  }
}

/**
 * 从用户输入中提取访问密钥：既支持直接粘贴 `krk_...`，也支持粘贴完整的自建中继链接
 * `https://<this-relay>#key=krk_...`；若链接指向别的中继地址则拒绝，防止密钥错发。
 */
export function extractOwnRelayKey(
  input: string,
  expectedOrigin: string,
): { ok: true; key: string } | { ok: false; reason: 'invalid' | 'other_relay' } {
  const trimmed = input.trim()
  // 先识别完整 URL 或含 `#key=` 的自建中继链接，避免被宽泛 ASCII 访问密钥校验误判为裸密钥。
  if (trimmed.includes('://') || trimmed.includes('#')) {
    const parsed = parseRelayLink(trimmed)
    if (!parsed || !parsed.key) return { ok: false, reason: 'invalid' }
    const expected = relayOrigin(expectedOrigin) ?? expectedOrigin
    const target = relayOrigin(parsed.url) ?? parsed.url
    if (target !== expected) return { ok: false, reason: 'other_relay' }
    return { ok: true, key: parsed.key }
  }
  if (isAccessKey(trimmed)) return { ok: true, key: trimmed }
  return { ok: false, reason: 'invalid' }
}

/**
 * 使用访问密钥向同源自建中继请求 `GET /v1/hosts`，过滤已配对电脑并返回可发现列表。
 * 401 返回 `signed_out`（供页面提示访问密钥无效或已重置）。
 */
export async function listOwnRelayHosts(options: {
  origin: string
  accessKey: string
  paired: readonly HostedHost[]
  fetchJson?: FetchRelayJson
  signal?: AbortSignal
}): Promise<HostedDiscoveredHosts> {
  const fetchJson = options.fetchJson ?? fetchSameOriginJson
  if (!isAccessKey(options.accessKey)) return { state: 'signed_out' }
  try {
    const { status, body } = await fetchJson(
      `${options.origin}${hostsPath()}`,
      options.accessKey,
      options.signal,
    )
    if (options.signal?.aborted) return { state: 'unavailable' }
    if (status === 401 || status === 403) return { state: 'signed_out' }
    if (status !== 200) return { state: 'unavailable' }
    const listed = parseRelayHosts(body)
    if (!listed) return { state: 'unavailable' }
    const pairedIds = new Set(options.paired.map((host) => host.relay.id))
    const pairedKeys = new Set(options.paired.map((host) => encodeRelayBytes(host.hostKey)))
    const hosts: HostedDiscoveredHost[] = []
    for (const entry of listed) {
      if (pairedIds.has(entry.id) || pairedKeys.has(entry.key)) continue
      const hostKey = decodeRelayBytes(entry.key)
      if (!hostKey) continue
      hosts.push({
        relayId: entry.id,
        hostKey,
        key: entry.key,
        name: entry.name,
        platform: entry.platform as Platform,
        relays: [options.origin],
      })
    }
    return { state: 'ok', hosts }
  } catch {
    return { state: 'unavailable' }
  }
}
