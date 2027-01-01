import { memo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AgentAccount } from '@shared/agent-host'
import { cacheExpiry, knownExpiry, shouldShowCacheDropNotice } from '@shared/prompt-cache'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AgentId, ConfigOption } from '@shared/thread'
import { useCachePhase } from '@renderer/features/prompt-cache/cache-phase'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'
import { CACHE_NOTICE_MIN_TOKENS, CacheDropNotice, CacheNotice } from './cache-notice'

/**
 * The prompt cache notices, as the tray's bottom row: an expired cache once a message is started
 * on it, or a sharp drop in measured cache hits after a turn. Neither shows while another notice
 * stands over the composer.
 */
export const ComposerCacheRow = memo(function ComposerCacheRow({
  sessionId,
  agentId,
  isSwarmWorker,
  activeRunning,
  starting,
  holdsMessage,
  hasPendingSwitch,
  mustSwitch,
  activeDelegate,
  config,
  agentAccount,
  blocked,
}: {
  sessionId: string
  agentId: AgentId
  isSwarmWorker: boolean
  activeRunning: boolean
  starting: boolean
  holdsMessage: boolean
  hasPendingSwitch: boolean
  mustSwitch: boolean
  activeDelegate: boolean
  config: readonly ConfigOption[]
  agentAccount: AgentAccount | null
  /** Another notice stands over the composer, which takes precedence. */
  blocked: boolean
}) {
  // The cache write the notice was closed for, so it stays closed until the next one expires.
  const [noticeClosedFor, setNoticeClosedFor] = useState<number | null>(null)
  const [dropClosedFor, setDropClosedFor] = useState<string | null>(null)
  const cacheExpiryNoticeEnabled = useSettingsStore(
    (s) =>
      s.settings.thread.promptCacheExpiryNotice ?? DEFAULT_SETTINGS.thread.promptCacheExpiryNotice,
  )
  const cacheDropNoticeEnabled = useSettingsStore(
    (s) => s.settings.thread.promptCacheDropNotice ?? DEFAULT_SETTINGS.thread.promptCacheDropNotice,
  )
  const canShowCacheNotices =
    !blocked &&
    !isSwarmWorker &&
    !activeRunning &&
    !starting &&
    !activeDelegate &&
    !hasPendingSwitch &&
    !mustSwitch &&
    (cacheExpiryNoticeEnabled || cacheDropNoticeEnabled)
  // Skip subscribing to usage/cacheDrop while running or when notices are disabled.
  const cacheData = useThreadsStore(
    useShallow((s) => {
      if (!canShowCacheNotices) return null
      const sess = s.replicas[sessionId]?.state?.session
      if (!sess) return null
      return {
        usage: sess.usage,
        cacheDrop: sess.cacheDrop ?? null,
      }
    }),
  )
  const cache = cacheData
    ? cacheExpiry({ agentId, config: [...config], usage: cacheData.usage }, agentAccount)
    : null
  const timed = cache?.expiresAt != null ? cache : null
  const cachePhase = useCachePhase(
    canShowCacheNotices && cacheExpiryNoticeEnabled ? knownExpiry(cache) : null,
  )
  const reread = cacheData?.usage?.used ?? 0
  const cacheNoticeShown =
    canShowCacheNotices &&
    cacheExpiryNoticeEnabled &&
    timed !== null &&
    cachePhase === 'expired' &&
    holdsMessage &&
    reread >= CACHE_NOTICE_MIN_TOKENS &&
    noticeClosedFor !== timed.lastRequestAt
  const cacheDrop = cacheData?.cacheDrop ?? null
  const cacheDropKey = cacheDrop ? `${sessionId}:${cacheDrop.at}` : null
  const cacheDropNoticeShown =
    canShowCacheNotices &&
    shouldShowCacheDropNotice({
      enabled: cacheDropNoticeEnabled,
      drop: cacheDrop,
      cacheNoticeShown,
      activeRunning,
      starting,
      pendingSwitch: hasPendingSwitch,
      mustSwitch,
      dismissedKey: dropClosedFor,
      noticeKey: cacheDropKey,
    })

  if (cacheNoticeShown && timed) {
    return (
      <CacheNotice
        estimate={timed.estimate}
        used={reread}
        onDismiss={() => setNoticeClosedFor(timed.lastRequestAt)}
        onDisable={() => {
          setNoticeClosedFor(timed.lastRequestAt)
          void useSettingsStore
            .getState()
            .update({ thread: { promptCacheExpiryNotice: false } })
            .catch(() => {})
        }}
      />
    )
  }
  if (cacheDropNoticeShown && cacheDrop && cacheDropKey) {
    return (
      <CacheDropNotice
        key={cacheDropKey}
        drop={cacheDrop}
        onDismiss={() => setDropClosedFor(cacheDropKey)}
      />
    )
  }
  return null
})
