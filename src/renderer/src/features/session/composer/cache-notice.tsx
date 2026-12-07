import {
  Alert02Icon,
  Cancel01Icon,
  Database02Icon,
  GitBranchIcon,
  RefreshIcon,
  Timer02Icon,
} from '@hugeicons/core-free-icons'
import { motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type {
  PendingProviderSwitch,
  ProviderDownNoticeState,
  ServedModelRouteNotice,
} from '@shared/agent-providers'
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
}: {
  /** The expiry is the provider's documented minimum, not the agent's own. */
  estimate: boolean
  /** The context the message reads again. */
  used: number
  onDismiss: () => void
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
 * Pop over the composer when a cross-provider model switch is scheduled for the next turn:
 * explains whether it takes effect same-protocol or hands off like switching agents, notes that
 * the prompt cache rebuilds, and offers an Undo action before the turn goes out.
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
      className="kettu-cache-notice kp-switch"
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
 * Pop over the composer when a router/aggregator served a different model on the last turn,
 * letting the user pin the session to that served model.
 */
export function ProviderRouteNotice({
  route,
  onPin,
  onDismiss,
}: {
  route: ServedModelRouteNotice
  onPin: () => void
  onDismiss: () => void
}) {
  const { t } = useTranslation(['composer', 'common'])
  const body = route.reason
    ? t('providers.routeNotice.bodyWithReason', {
        reason: route.reason,
        provider: route.providerName,
        requested: route.requestedModel,
      })
    : t('providers.routeNotice.body', {
        provider: route.providerName,
        requested: route.requestedModel,
      })
  return (
    <motion.div
      role="status"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={fadeExit}
      transition={glide}
      className="kettu-cache-notice kp-switch"
    >
      <Glyph icon={GitBranchIcon} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <b>{t('providers.routeNotice.title', { model: route.servedModel })}</b>
        <p>{body}</p>
        <div className="kp-actions">
          <Button variant="ghost" size="xs" onClick={onPin}>
            {t('providers.routeNotice.pinModel')}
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
 * Warning pop over the composer when Kettu's local gateway or a local provider gateway is stopped,
 * offering Retry and Switch model actions.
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
  const title =
    down.kind === 'local-gateway'
      ? t('providers.downNotice.localTitle', { provider: down.providerName })
      : t('providers.downNotice.gatewayTitle')
  const target = modelName ? `${down.providerName} · ${modelName}` : down.providerName
  const body =
    down.kind === 'local-gateway'
      ? t('providers.downNotice.localBody', { target, provider: down.providerName })
      : t('providers.downNotice.gatewayBody', { target })
  return (
    <motion.div
      role="alert"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={fadeExit}
      transition={glide}
      className="kettu-cache-notice kp-switch"
      data-tone="warn"
    >
      <Glyph icon={Alert02Icon} className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <b>{title}</b>
        <p>{body}</p>
        <div className="kp-actions">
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
