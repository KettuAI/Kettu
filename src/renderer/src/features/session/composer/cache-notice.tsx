import {
  Alert02Icon,
  Cancel01Icon,
  Database02Icon,
  RefreshIcon,
  Timer02Icon,
} from '@hugeicons/core-free-icons'
import { motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { PendingProviderSwitch, ProviderDownNoticeState } from '@shared/agent-providers'
import { CACHE_NOTICE_MIN_TOKENS, type PromptCacheDrop } from '@shared/prompt-cache'
import { Button } from '@renderer/components/ui/button'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { tokens, usd } from '@renderer/lib/format'
import { fadeExit, glide } from '@renderer/lib/motion'
import { Glyph } from '@renderer/features/shell/glyph'

export { CACHE_NOTICE_MIN_TOKENS }

/**
 * The pop over the composer's top edge when a message is started on a prompt cache that has
 * expired: sending it reads the whole context again at full price.
 */
export function CacheNotice({
  estimate,
  used,
  onDismiss,
  onDisable,
}: {
  /** The expiry is the provider's documented minimum, not the agent's own. */
  estimate: boolean
  /** The context the message reads again. */
  used: number
  onDismiss: () => void
  /** Permanently turns off the above-composer cache expiration reminder banner. */
  onDisable?: () => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  const tokenUnit = useTokenUnit()
  return (
    <motion.div
      role="status"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={fadeExit}
      transition={glide}
      className="kettu-cache-notice"
    >
      <Glyph icon={Timer02Icon} className="mt-0.5 size-4 shrink-0 text-warning" />
      <div className="min-w-0 flex-1">
        <b>{t(estimate ? 'usage.cache.noticeLikely' : 'usage.cache.notice')}</b>
        <p>
          {t(estimate ? 'usage.cache.ifExpired' : 'usage.cache.costExpired', {
            tokens: tokens(used, tokenUnit),
          })}
        </p>
        {onDisable && (
          <div className="kettu-cache-notice__actions">
            <Button variant="ghost" size="xs" onClick={onDisable}>
              {t('usage.cache.dontShowAgain')}
            </Button>
          </div>
        )}
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t('common:actions.dismiss')}
        onClick={onDismiss}
      >
        <Glyph icon={Cancel01Icon} />
      </Button>
    </motion.div>
  )
}

/**
 * Opt-in post-turn pop over the composer's top edge when measured prompt cache hits drop sharply
 * compared to the prior comparable turn. Reuses the existing cache-notice styling and only shows
 * verifiable reasons and extra cost when backed by observed facts or confirmed model pricing.
 */
export function CacheDropNotice({
  drop,
  onDismiss,
}: {
  drop: PromptCacheDrop
  onDismiss: () => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  const tokenUnit = useTokenUnit()
  const before = Math.round(drop.baselineShare * 100)
  const after = Math.round(drop.currentShare * 100)
  const details: string[] = []
  if (drop.reason !== null) {
    details.push(t(`usage.cache.dropNotice.reasons.${drop.reason}`))
  }
  if (drop.extraCostUsd !== null) {
    details.push(t('usage.cache.dropNotice.extraCost', { cost: usd(drop.extraCostUsd) }))
  }
  return (
    <motion.div
      role="status"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={fadeExit}
      transition={glide}
      className="kettu-cache-notice"
    >
      <Glyph
        icon={drop.reason === 'expired' ? Timer02Icon : Database02Icon}
        className="mt-0.5 size-4 shrink-0 text-warning"
      />
      <div className="min-w-0 flex-1">
        <b>{t('usage.cache.dropNotice.title')}</b>
        <p className="tabular">
          {t('usage.cache.dropNotice.change', {
            before,
            after,
            cached: tokens(drop.currentCacheRead, tokenUnit),
            total: tokens(drop.currentTotalInput, tokenUnit),
          })}
        </p>
        {details.length > 0 && <p className="mt-0.5 tabular">{details.join(' · ')}</p>}
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t('common:actions.dismiss')}
        onClick={onDismiss}
      >
        <Glyph icon={Cancel01Icon} />
      </Button>
    </motion.div>
  )
}

/**
 * 跨服务商切换预约在下一轮生效时显示在输入框上方：说明同协议切换还是跨协议/边界交接，
 * 提示提示词缓存将重建，并允许在发送前随时撤销。
 */
export function ProviderSwitchNotice({
  pending,
  currentProviderName,
  onUndo,
  onDismiss,
}: {
  pending: PendingProviderSwitch
  currentProviderName: string
  onUndo: () => void
  onDismiss: () => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  const targetLabel = pending.targetModel
    ? `${pending.targetProviderName} · ${pending.targetModel}`
    : pending.targetProviderName
  let body: string
  if (pending.mode === 'same-protocol') {
    body = t('providers.switchNotice.sameProtocol')
  } else if (pending.reason === 'thinking-format') {
    body = t('providers.switchNotice.thinkingFormat', {
      target: pending.targetProviderName,
      current: currentProviderName,
    })
  } else if (pending.reason === 'protocol') {
    body = t('providers.switchNotice.protocol')
  } else {
    body = t('providers.switchNotice.officialBoundary')
  }
  return (
    <motion.div
      role="status"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={fadeExit}
      transition={glide}
      className="kettu-cache-notice kmp-switch"
    >
      <Glyph icon={RefreshIcon} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <b>{t('providers.switchNotice.title', { target: targetLabel })}</b>
        <p>{body}</p>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button variant="ghost" size="xs" onClick={onUndo}>
          {t('switchAgent.undo')}
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('common:actions.dismiss')}
          onClick={onDismiss}
        >
          <Glyph icon={Cancel01Icon} />
        </Button>
      </div>
    </motion.div>
  )
}

/**
 * 本机反代不可达时显示在输入框上方的警示气泡，提供重试连接和切换模型两个操作。
 */
export function ProviderDownNotice({
  down,
  modelName,
  retrying = false,
  onRetry,
  onSwitchModel,
  onDismiss,
}: {
  down: ProviderDownNoticeState
  modelName?: string | null
  retrying?: boolean
  onRetry: () => void
  onSwitchModel: () => void
  onDismiss: () => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  const title = t('providers.downNotice.localTitle', { provider: down.providerName })
  const target = modelName ? `${down.providerName} · ${modelName}` : down.providerName
  const body = t('providers.downNotice.localBody', { target, provider: down.providerName })
  return (
    <motion.div
      role="alert"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={fadeExit}
      transition={glide}
      className="kettu-cache-notice kmp-switch"
      data-tone="warn"
    >
      <Glyph icon={Alert02Icon} className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <b>{title}</b>
        <p>{body}</p>
        <div className="kmp-actions">
          <Button variant="ghost" size="xs" disabled={retrying} onClick={onRetry}>
            {t('common:actions.retry')}
          </Button>
          <Button variant="ghost" size="xs" onClick={onSwitchModel}>
            {t('providers.downNotice.switchModel')}
          </Button>
        </div>
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t('common:actions.dismiss')}
        onClick={onDismiss}
      >
        <Glyph icon={Cancel01Icon} />
      </Button>
    </motion.div>
  )
}

/**
 * Gemini CLI 拒绝在未信任目录切换特权权限模式时显示在输入框上方，提供一键写入
 * `trustedFolders.json` 并重连切换权限模式的入口。
 */
export function GeminiFolderTrustNotice({
  folderName,
  modeName,
  busy = false,
  onTrust,
  onDismiss,
}: {
  folderName: string
  modeName: string
  busy?: boolean
  onTrust: () => void
  onDismiss: () => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  return (
    <motion.div
      role="alert"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={fadeExit}
      transition={glide}
      className="kettu-cache-notice kmp-switch"
      data-tone="warn"
    >
      <Glyph icon={Alert02Icon} className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <b>{t('geminiTrust.title')}</b>
        <p>{t('geminiTrust.body', { folder: folderName, mode: modeName })}</p>
        <div className="kmp-actions">
          <Button variant="ghost" size="xs" disabled={busy} onClick={onTrust}>
            {busy ? t('geminiTrust.busy') : t('geminiTrust.action')}
          </Button>
        </div>
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        disabled={busy}
        aria-label={t('common:actions.dismiss')}
        onClick={onDismiss}
      >
        <Glyph icon={Cancel01Icon} />
      </Button>
    </motion.div>
  )
}
