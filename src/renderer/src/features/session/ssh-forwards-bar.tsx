// 会话内活跃 SSH 端口转发隧道紧凑管理条（挂载于 ComposerTray 内，无活跃隧道时不占位）。
// 支持桌面本机一键在内置浏览器打开预览、配对远端主机/Web 复制地址与一键断开，兼容多条隧道展开。

import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Copy01Icon,
  Globe02Icon,
  Link01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SshPortForward } from '@shared/ssh-vault'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useOtherHost } from '@renderer/stores/hosts'
import { useHostSshState } from '@renderer/stores/ssh-vault'
import { openLinkIn } from './open-link'
import {
  canOpenForwardInBuiltInBrowser,
  formatForwardMapping,
  formatForwardRemoteTarget,
  forwardsForSession,
} from './ssh-forwards-model'
import { glideTrayRows } from './tray-glide'

export interface SshForwardsBarProps {
  sessionId: string
  hostId: string | null
  open: boolean
  onOpenChange(open: boolean): void
}

export const SshForwardsBar = memo(function SshForwardsBar({
  sessionId,
  hostId,
  open,
  onOpenChange,
}: SshForwardsBarProps) {
  const { t } = useTranslation('session')
  const { forwards: hostForwards } = useHostSshState(hostId)
  const otherHost = useOtherHost(hostId)
  const forwards = useMemo(
    () => forwardsForSession(hostForwards, sessionId),
    [hostForwards, sessionId],
  )
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [stoppingAll, setStoppingAll] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canPreview = canOpenForwardInBuiltInBrowser(hostId, isWeb)
  const canExpand = forwards.length > 1
  const shownOpen = open && canExpand

  // 隧道减少到 1 条或清空时自动收起弹出层，避免托盘状态滞留。
  useEffect(() => {
    if (open && !canExpand) onOpenChange(false)
  }, [open, canExpand, onOpenChange])

  const openForward = useCallback(
    (forward: SshPortForward) => {
      setError(null)
      if (canPreview) {
        openLinkIn(forward.previewUrl, 'session', sessionId)
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(forward.previewUrl).then(
          () => toast(t('ssh.forwards.copiedToast', { url: forward.previewUrl })),
          (caught: unknown) => setError(errorMessage(caught)),
        )
      } else {
        toast(forward.previewUrl)
      }
    },
    [canPreview, sessionId, t],
  )

  const stopOne = useCallback(
    async (forward: SshPortForward) => {
      if (stoppingIds.has(forward.id)) return
      setError(null)
      setStoppingIds((prev) => new Set(prev).add(forward.id))
      try {
        await hostAt(hostId, 'ssh.stopForward', { id: forward.id })
      } catch (caught) {
        setError(errorMessage(caught))
      } finally {
        setStoppingIds((prev) => {
          const next = new Set(prev)
          next.delete(forward.id)
          return next
        })
      }
    },
    [hostId, stoppingIds],
  )

  const stopAll = useCallback(async () => {
    if (stoppingAll) return
    setError(null)
    setStoppingAll(true)
    try {
      await hostAt(hostId, 'ssh.stopForward', { sessionId })
      onOpenChange(false)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setStoppingAll(false)
    }
  }, [hostId, onOpenChange, sessionId, stoppingAll])

  if (forwards.length === 0) return null

  const primary = forwards[0]!
  const remoteHostName = otherHost?.name ?? null
  const remoteLoopbackHint = !canPreview
    ? remoteHostName
      ? t('ssh.forwards.remoteHostHint', { host: remoteHostName })
      : t('ssh.forwards.localLoopbackOnly')
    : null

  if (!shownOpen) {
    const busy = stoppingIds.has(primary.id)
    const mappingTitle = remoteLoopbackHint
      ? `${formatForwardMapping(primary)} · ${remoteLoopbackHint}`
      : formatForwardMapping(primary)

    return (
      <div
        className="ks-tray__section"
        data-section="ssh-forwards"
        role="region"
        aria-label={t('ssh.forwards.regionLabel')}
      >
        <div className="ks-row" data-tone="neutral">
          <span className="ks-row__mark ks-row__mark--ssh-forward" aria-hidden>
            <HugeiconsIcon icon={Link01Icon} strokeWidth={1.9} className="size-3.75" />
          </span>
          <span className="ks-row__text" title={mappingTitle}>
            {forwards.length === 1 ? (
              <>
                <b>{primary.serverAlias}</b>
                <span className="ks-ssh-fwd__map">
                  {' '}
                  {formatForwardRemoteTarget(primary)} → {primary.localHost}:{primary.localPort}
                </span>
              </>
            ) : (
              <>
                <b>{t('ssh.forwards.countLabel', { count: forwards.length })}</b>
                <i aria-hidden>·</i>
                <span className="ks-row__sub ks-ssh-fwd__map">
                  {primary.serverAlias} {formatForwardRemoteTarget(primary)} → :{primary.localPort}
                </span>
              </>
            )}
            {error && (
              <>
                <i aria-hidden>·</i>
                <span role="alert" className="ks-row__error">
                  {error}
                </span>
              </>
            )}
          </span>
          <div className="ks-row__end">
            <button
              type="button"
              className="ks-tray-btn ks-tray-btn--ssh-open"
              title={remoteLoopbackHint ?? primary.previewUrl}
              onClick={() => openForward(primary)}
            >
              <HugeiconsIcon
                icon={canPreview ? Globe02Icon : Copy01Icon}
                strokeWidth={1.9}
                className="size-3"
                aria-hidden
              />
              {canPreview ? t('ssh.forwards.open') : t('ssh.forwards.copyUrl')}
            </button>
            {forwards.length === 1 ? (
              <button
                type="button"
                className="ks-tray-btn ks-tray-btn--danger"
                disabled={busy}
                onClick={() => void stopOne(primary)}
              >
                <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} className="size-3" aria-hidden />
                {t('ssh.forwards.disconnect')}
              </button>
            ) : (
              <button
                type="button"
                className="ks-more"
                aria-expanded={false}
                onClick={() => onOpenChange(true)}
              >
                {t('ssh.forwards.showAll')}
                <HugeiconsIcon
                  icon={ArrowUp01Icon}
                  strokeWidth={2}
                  className="size-3"
                  aria-hidden
                />
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      className="ks-tray__section"
      data-section="ssh-forwards"
      role="group"
      aria-label={t('ssh.forwards.regionLabel')}
    >
      <div className="ks-row ks-row--head">
        <span className="ks-row__mark ks-row__mark--ssh-forward" aria-hidden>
          <HugeiconsIcon icon={Link01Icon} strokeWidth={1.9} className="size-3.75" />
        </span>
        <span className="ks-row__text">
          <b>{t('ssh.forwards.countLabel', { count: forwards.length })}</b>
          {error ? (
            <>
              <i aria-hidden>·</i>
              <span role="alert" className="ks-row__error">
                {error}
              </span>
            </>
          ) : remoteLoopbackHint ? (
            <>
              <i aria-hidden>·</i>
              <span className="ks-row__sub">{remoteLoopbackHint}</span>
            </>
          ) : null}
        </span>
        <div className="ks-row__end">
          <button
            type="button"
            className="ks-tray-btn ks-tray-btn--danger"
            disabled={stoppingAll}
            onClick={() => void stopAll()}
          >
            {t('ssh.forwards.disconnectAll')}
          </button>
          <button
            type="button"
            className="ks-more"
            aria-expanded
            data-tray-collapse=""
            onClick={() => onOpenChange(false)}
          >
            {t('ssh.forwards.hide')}
            <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={2} className="size-3" aria-hidden />
          </button>
        </div>
      </div>

      <div ref={glideTrayRows} className="ks-ssh-forwards-list" role="list">
        {forwards.map((forward) => {
          const busy = stoppingIds.has(forward.id) || stoppingAll
          return (
            <div
              key={forward.id}
              role="listitem"
              className="ks-row"
              data-item=""
              data-forward-id={forward.id}
            >
              <span className="ks-row__mark ks-row__mark--ssh-forward" aria-hidden>
                <span className="ks-ssh-fwd__dot" />
              </span>
              <span className="ks-row__text" title={formatForwardMapping(forward)}>
                <b>{forward.serverAlias}</b>
                <span className="ks-ssh-fwd__map">
                  {' '}
                  {formatForwardRemoteTarget(forward)} → {forward.localHost}:{forward.localPort}
                </span>
              </span>
              <div className="ks-row__end">
                <button
                  type="button"
                  className="ks-tray-btn ks-tray-btn--ssh-open"
                  title={remoteLoopbackHint ?? forward.previewUrl}
                  onClick={() => openForward(forward)}
                >
                  <HugeiconsIcon
                    icon={canPreview ? Globe02Icon : Copy01Icon}
                    strokeWidth={1.9}
                    className="size-3"
                    aria-hidden
                  />
                  {canPreview ? t('ssh.forwards.open') : t('ssh.forwards.copyUrl')}
                </button>
                <button
                  type="button"
                  className="ks-tray-btn ks-tray-btn--danger"
                  disabled={busy}
                  onClick={() => void stopOne(forward)}
                >
                  <HugeiconsIcon
                    icon={Cancel01Icon}
                    strokeWidth={2}
                    className="size-3"
                    aria-hidden
                  />
                  {t('ssh.forwards.disconnect')}
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
})
