import {
  Alert02Icon,
  Cancel01Icon,
  Database02Icon,
  RefreshIcon,
  Timer02Icon,
  UserSwitchIcon,
} from '@hugeicons/core-free-icons'
import { motion } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { PendingProviderSwitch, ProviderDownNoticeState } from '@shared/agent-providers'
import { CACHE_NOTICE_MIN_TOKENS, type PromptCacheDrop } from '@shared/prompt-cache'
import { Trans } from '@renderer/components/trans'
import { Button } from '@renderer/components/ui/button'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { tokens, usd } from '@renderer/lib/format'
import { fadeExit, glide } from '@renderer/lib/motion'
import { Glyph } from '@renderer/features/shell/glyph'
import { StateRow } from '../tray-state'
import { Notice } from './notice'

export { CACHE_NOTICE_MIN_TOKENS }

/**
 * The tray's bottom row, nearest the input, when a message is started on a prompt cache that has
 * expired: sending it reads the whole context again at full price. It is a state of the message
 * being written, so it sits in the tray beside the cache countdown instead of over the thread.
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
  /** Turns the reminder off for good, as its switch in Settings does. */
  onDisable?: () => void
}) {
  const { t } = useTranslation('composer')
  const { t: tCommon } = useTranslation('common')
  const tokenUnit = useTokenUnit()
  const amount = tokens(used, tokenUnit)
  const title = t(estimate ? 'usage.cache.noticeLikely' : 'usage.cache.notice')
  const costKey = estimate ? 'usage.cache.noticeCostLikely' : 'usage.cache.noticeCost'
  const cost = plain(t(costKey, { tokens: amount }))
  const num = { num: <b /> }
  return (
    <StateRow
      kind="cache-expired"
      tone="amber"
      live
      data-cache-notice=""
      mark={<Glyph icon={Timer02Icon} size={15} />}
      title={title}
      note={
        <>
          <span className="ks-cache-row__long">
            <Trans t={t} i18nKey={costKey} values={{ tokens: amount }} components={num} />
          </span>
          <span className="ks-cache-row__short">
            <Trans
              t={t}
              i18nKey="usage.cache.noticeCostShort"
              values={{ tokens: amount }}
              components={num}
            />
          </span>
        </>
      }
      said={cost}
      hint={`${title} · ${cost}`}
      actions={
        onDisable && [
          {
            id: 'never',
            label: t('usage.cache.dontShowAgain'),
            variant: 'ghost',
            onPress: onDisable,
            tip: t('usage.cache.dontShowAgainHint'),
            own: { className: 'ks-cache-row__disable' },
          },
        ]
      }
      close={{ label: tCommon('actions.dismiss'), onPress: onDismiss }}
    />
  )
}

/**
 * Opt-in row in the same place after a turn whose measured prompt cache hits dropped sharply
 * compared to the prior comparable turn. It only names a reason or an extra cost when observed
 * facts or confirmed model pricing back it.
 */
export function CacheDropNotice({
  drop,
  onDismiss,
}: {
  drop: PromptCacheDrop
  onDismiss: () => void
}) {
  const { t } = useTranslation('composer')
  const { t: tCommon } = useTranslation('common')
  const tokenUnit = useTokenUnit()
  const before = Math.round(drop.baselineShare * 100)
  const after = Math.round(drop.currentShare * 100)
  const parts = [
    t('usage.cache.dropNotice.change', {
      before,
      after,
      cached: tokens(drop.currentCacheRead, tokenUnit),
      total: tokens(drop.currentTotalInput, tokenUnit),
    }),
  ]
  if (drop.reason !== null) {
    parts.push(t(`usage.cache.dropNotice.reasons.${drop.reason}`))
  }
  if (drop.extraCostUsd !== null) {
    parts.push(t('usage.cache.dropNotice.extraCost', { cost: usd(drop.extraCostUsd) }))
  }
  const title = t('usage.cache.dropNotice.title')
  const note = parts.join(' · ')
  return (
    <StateRow
      kind="cache-drop"
      tone="amber"
      live
      data-cache-drop-notice=""
      mark={<Glyph icon={drop.reason === 'expired' ? Timer02Icon : Database02Icon} size={15} />}
      title={title}
      note={<span className="tabular">{note}</span>}
      said={note}
      hint={`${title} · ${note}`}
      close={{ label: tCommon('actions.dismiss'), onPress: onDismiss }}
    />
  )
}

/** A translated line without its markup tags, for a tooltip. */
function plain(text: string): string {
  return text.replace(/<\/?[a-z]+>/g, '')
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
    <Notice
      kind="switch-provider"
      place="above"
      icon={RefreshIcon}
      title={t('providers.switchNotice.title', { target: targetLabel })}
      note={body}
      buttons={[{ id: 'undo', label: t('switchAgent.undo'), onPress: onUndo }]}
      close={{ label: t('common:actions.dismiss'), onPress: onDismiss }}
    >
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
    </Notice>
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
    <Notice
      kind="provider-down"
      place="above"
      tone="warning"
      icon={Alert02Icon}
      title={title}
      note={body}
      busy={retrying}
      buttons={[
        {
          id: 'retry',
          label: t('common:actions.retry'),
          main: true,
          disabled: retrying,
          onPress: onRetry,
        },
        {
          id: 'switch-model',
          label: t('providers.downNotice.switchModel'),
          onPress: onSwitchModel,
        },
      ]}
      close={{ label: t('common:actions.dismiss'), onPress: onDismiss }}
    >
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
    </Notice>
  )
}

/**
 * Over the composer while a message waits: the account its agent shares with the Antigravity app
 * and terminal was switched outside Kettu.
 */
export function SharedAccountNotice({
  account,
  busy,
  onContinue,
  onSeparate,
}: {
  account: string
  busy: boolean
  /** Goes on with the account and sends the message. */
  onContinue: () => void
  onSeparate: () => void
}) {
  const { t } = useTranslation('composer')
  return (
    <Notice
      kind="shared-account"
      place="above"
      tone="warning"
      icon={UserSwitchIcon}
      title={t('sharedAccount.title', { account })}
      note={t('sharedAccount.body')}
      busy={busy}
      buttons={[
        {
          id: 'continue',
          label: t('sharedAccount.continue'),
          main: true,
          disabled: busy,
          onPress: onContinue,
        },
        { id: 'separate', label: t('sharedAccount.separate'), disabled: busy, onPress: onSeparate },
      ]}
    >
      <motion.div
        role="alert"
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        exit={fadeExit}
        transition={glide}
        className="kettu-cache-notice kmp-switch"
        data-tone="warn"
      >
        <Glyph icon={UserSwitchIcon} className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <b className="wrap-anywhere">{t('sharedAccount.title', { account })}</b>
          <p>{t('sharedAccount.body')}</p>
          <div className="kmp-actions">
            <Button variant="ghost" size="xs" disabled={busy} onClick={onContinue}>
              {t('sharedAccount.continue')}
            </Button>
            <Button variant="ghost" size="xs" disabled={busy} onClick={onSeparate}>
              {t('sharedAccount.separate')}
            </Button>
          </div>
        </div>
      </motion.div>
    </Notice>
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
    <Notice
      kind="folder-trust"
      place="above"
      tone="warning"
      icon={Alert02Icon}
      title={t('geminiTrust.title')}
      note={t('geminiTrust.body', { folder: folderName, mode: modeName })}
      busy={busy}
      buttons={[
        {
          id: 'trust',
          label: busy ? t('geminiTrust.busy') : t('geminiTrust.action'),
          main: true,
          disabled: busy,
          onPress: onTrust,
        },
      ]}
      close={{ label: t('common:actions.dismiss'), onPress: onDismiss, disabled: busy }}
    >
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
    </Notice>
  )
}
