// 市场页头、右上角账号名称胶囊，以及支持前缘拉伸与拖拽切换的「发现 / 已安装」分段滑块。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { Upload01Icon, UserCircleIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { reviewVersions } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { identityOf } from '@renderer/features/account/model'
import { useCloudOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { signIn, useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import { setMarketplaceTab } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { useMarketplaceScopeInfo, useMultiHostAttentionBadge } from './multi-host'
import { useCanPublishNow, usePublishedStore } from './published-hooks'

export type MarketSpace = 'discover' | 'installed' | 'you'

type SegmentSpace = 'discover' | 'installed'

/** 右上角账号胶囊：已登录时优先展示账号显示名称（含待处理橙点），未登录时展示登录入口。 */
export function AccountChip({ active, onPrefetch }: { active: boolean; onPrefetch?: () => void }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const accountStatus = useAccountStore((s) => s.status)
  const hideAccount = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const publishedStore = usePublishedStore()
  const hostAccount = publishedStore((s) => s.account)
  const published = publishedStore((s) => s.published)

  useEffect(() => {
    const state = publishedStore.getState()
    if (state.account === undefined) void state.loadAccount()
    else if (state.account && !state.published && !state.loading) void state.load()
  }, [publishedStore, hostAccount])

  const isLocalHost = hostId === null
  const identity = identityOf(accountStatus)
  const localAccount =
    isLocalHost && accountStatus?.state === 'signed-in' ? accountStatus.account : null
  const signedIn = Boolean(localAccount) || Boolean(hostAccount)

  // 有审核未通过的版本或智能体生成的待发草稿时，在胶囊末尾展示橙点提醒。
  const needsYou = (() => {
    if (!published) return false
    if (published.drafts.length > 0) return true
    const listings = published.mine?.listings ?? []
    return listings.some((listing) => reviewVersions(listing).some((v) => v.status === 'refused'))
  })()

  if (!signedIn) {
    return (
      <button
        type="button"
        className="mx-me"
        aria-current={active ? 'page' : undefined}
        onMouseEnter={onPrefetch}
        onFocus={onPrefetch}
        onClick={() => setMarketplaceTab('published')}
      >
        <span className="mx-av" data-tone="plain" aria-hidden="true">
          <Icon icon={UserCircleIcon} size={14} />
        </span>
        <span className="mx-me__label">{t('redesign.account.signIn')}</span>
      </button>
    )
  }

  // 优先展示账号显示名称，首帧即可稳定渲染，避免异步拉取发布资料后跳变成 @handle。
  const displayName =
    (isLocalHost
      ? localAccount?.name?.trim() || hostAccount?.name?.trim()
      : hostAccount?.name?.trim()) || ''
  const email = (isLocalHost ? localAccount?.email || hostAccount?.email : hostAccount?.email) || ''
  const emailPrefix = email ? email.split('@')[0]?.trim() || '' : ''
  const handle = published?.mine?.publisher?.handle?.trim() || ''
  const label = hideAccount
    ? t('redesign.account.you')
    : displayName || emailPrefix || (handle ? `@${handle}` : t('redesign.account.you'))
  const initialSource =
    displayName || emailPrefix || handle || (isLocalHost ? identity.initial || '' : '')
  const initial = (Array.from(initialSource)[0] ?? '?').toUpperCase()
  const avatar = isLocalHost && !hideAccount ? identity.avatar : null

  return (
    <button
      type="button"
      className="mx-me"
      aria-current={active ? 'page' : undefined}
      aria-label={
        needsYou
          ? t('redesign.account.openNeedsYou', { label })
          : t('redesign.account.open', { label })
      }
      onMouseEnter={onPrefetch}
      onFocus={onPrefetch}
      onClick={() => setMarketplaceTab('published')}
    >
      <span className="mx-av" data-tone={hideAccount ? 'plain' : undefined} aria-hidden="true">
        {hideAccount ? (
          <Icon icon={UserCircleIcon} size={14} />
        ) : avatar ? (
          <img src={avatar} alt="" loading="lazy" decoding="async" draggable={false} />
        ) : (
          initial
        )}
      </span>
      <span className="mx-me__label">{label}</span>
      {needsYou && <span className="mx-dot" aria-hidden="true" />}
    </button>
  )
}

/** 发现 / 已安装分段滑块：带前缘领先拉伸、按住横拖切换，以及进出个人页的原地淡隐/弹入。 */
function MarketSpaceSwitcher({
  space,
  attentionCount,
  updatesCount,
  onPrefetchInstalled,
}: {
  space: MarketSpace
  attentionCount: number
  updatesCount: number
  onPrefetchInstalled?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const badgeCount = attentionCount > 0 ? attentionCount : updatesCount
  const badgeTone: 'attention' | 'updates' | null =
    attentionCount > 0 ? 'attention' : updatesCount > 0 ? 'updates' : null
  const trackRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLSpanElement>(null)
  const discoverRef = useRef<HTMLButtonElement>(null)
  const installedRef = useRef<HTMLButtonElement>(null)
  const latestSpaceRef = useRef<MarketSpace>(space)
  const wasVisibleRef = useRef(false)
  const suppressClickRef = useRef(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    dragging: boolean
    moved: boolean
  } | null>(null)

  useLayoutEffect(() => {
    latestSpaceRef.current = space
  }, [space])

  const selectSpace = useCallback((next: SegmentSpace) => {
    if (next === latestSpaceRef.current) return
    latestSpaceRef.current = next
    setMarketplaceTab(next === 'discover' ? 'all' : 'installed')
  }, [])

  const placePill = useCallback((animate: boolean) => {
    const track = trackRef.current
    const pill = pillRef.current
    if (!track || !pill) return

    const activeSpace = latestSpaceRef.current
    const btn =
      activeSpace === 'discover'
        ? discoverRef.current
        : activeSpace === 'installed'
          ? installedRef.current
          : null

    if (!btn) {
      pill.dataset.visible = 'false'
      wasVisibleRef.current = false
      return
    }

    const trackRect = track.getBoundingClientRect()
    const btnRect = btn.getBoundingClientRect()
    if (trackRect.width <= 0 || btnRect.width <= 0) {
      pill.dataset.visible = 'false'
      wasVisibleRef.current = false
      return
    }

    // Measure with subpixel rects normalized by transform scale and actual border thickness so
    // non-integer DPI scaling (e.g. Windows 125%) never drifts left/right by an integer pixel.
    const styles = getComputedStyle(track)
    const layoutWidth = parseFloat(styles.width)
    const scaleX = layoutWidth > 0 ? trackRect.width / layoutWidth : 1
    const borderLeft = parseFloat(styles.borderLeftWidth) || 0
    const borderRight = parseFloat(styles.borderRightWidth) || 0
    const innerWidth = Math.max(0, trackRect.width / scaleX - borderLeft - borderRight)
    const targetLeft = Math.max(0, (btnRect.left - trackRect.left) / scaleX - borderLeft)
    const targetRight = Math.max(0, innerWidth - targetLeft - btnRect.width / scaleX)
    const prevLeft = parseFloat(pill.style.left)
    // 首次就位、尺寸校准或从个人页返回时先无过渡落位，再原地弹入，避免从旧位置横飞。
    const instant =
      !pill.dataset.ready || !animate || !wasVisibleRef.current || Number.isNaN(prevLeft)

    if (instant) {
      pill.dataset.instant = 'true'
      delete pill.dataset.dir
      pill.style.left = `${targetLeft}px`
      pill.style.right = `${targetRight}px`
      void pill.offsetWidth
      delete pill.dataset.instant
      pill.dataset.ready = '1'
      pill.dataset.visible = 'true'
      wasVisibleRef.current = true
      return
    }

    if (Math.abs(targetLeft - prevLeft) > 0.5) {
      pill.dataset.dir = targetLeft > prevLeft ? 'right' : 'left'
    }
    pill.style.left = `${targetLeft}px`
    pill.style.right = `${targetRight}px`
    pill.dataset.visible = 'true'
    wasVisibleRef.current = true
  }, [])

  // 空间切换或角标数字变化时同步更新滑块位置。
  useLayoutEffect(() => {
    placePill(true)
  }, [space, placePill])

  useLayoutEffect(() => {
    placePill(false)
  }, [badgeCount, placePill])

  // 监听轨道、按钮尺寸及字体就绪变化，确保缩放或角标变化后滑块始终贴合。
  useLayoutEffect(() => {
    const track = trackRef.current
    if (!track) return
    let cancelled = false
    let rafId = 0

    const scheduleSync = () => {
      cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        if (!cancelled) placePill(false)
      })
    }

    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null
    observer?.observe(track)
    if (discoverRef.current) observer?.observe(discoverRef.current)
    if (installedRef.current) observer?.observe(installedRef.current)

    void document.fonts?.ready?.then(() => {
      if (!cancelled) placePill(false)
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(rafId)
      observer?.disconnect()
    }
  }, [placePill])

  const spaceAtClientX = (clientX: number): SegmentSpace => {
    const dBtn = discoverRef.current
    const iBtn = installedRef.current
    if (!dBtn || !iBtn) return 'discover'
    const dRect = dBtn.getBoundingClientRect()
    const iRect = iBtn.getBoundingClientRect()
    const dDist = Math.abs(clientX - (dRect.left + dRect.width / 2))
    const iDist = Math.abs(clientX - (iRect.left + iRect.width / 2))
    return dDist <= iDist ? 'discover' : 'installed'
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const targetBtn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-space]')
    if (!targetBtn) return
    const targetSpace = targetBtn.dataset.space as SegmentSpace
    if (targetSpace === 'installed') onPrefetchInstalled?.()
    trackRef.current?.setAttribute('data-pressed', 'true')
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      dragging: targetSpace === latestSpaceRef.current,
      moved: false,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 忽略不支持指针捕获的环境（如测试容器）。
    }
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || event.pointerId !== drag.pointerId) return
    if (Math.abs(event.clientX - drag.startX) > 4) {
      drag.moved = true
      drag.dragging = true
    }
    if (!drag.dragging) return
    const next = spaceAtClientX(event.clientX)
    if (next === 'installed') onPrefetchInstalled?.()
    selectSpace(next)
  }

  const finishPointer = (event: ReactPointerEvent<HTMLDivElement>, commitClick: boolean) => {
    const drag = dragRef.current
    if (!drag || event.pointerId !== drag.pointerId) return
    const wasMoved = drag.moved
    dragRef.current = null
    trackRef.current?.removeAttribute('data-pressed')
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // 忽略释放指针捕获失败的情况。
    }
    if (!commitClick) return
    if (wasMoved) {
      suppressClickRef.current = true
      requestAnimationFrame(() => {
        suppressClickRef.current = false
      })
      return
    }
    const el =
      typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(event.clientX, event.clientY)
        : (event.target as Element | null)
    const targetBtn = el?.closest<HTMLButtonElement>('[data-space]')
    if (targetBtn) {
      suppressClickRef.current = true
      requestAnimationFrame(() => {
        suppressClickRef.current = false
      })
      selectSpace(targetBtn.dataset.space as SegmentSpace)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    event.preventDefault()
    const next: SegmentSpace =
      event.key === 'Home'
        ? 'discover'
        : event.key === 'End'
          ? 'installed'
          : latestSpaceRef.current === 'discover'
            ? 'installed'
            : 'discover'
    if (next === 'installed') onPrefetchInstalled?.()
    selectSpace(next)
    ;(next === 'discover' ? discoverRef.current : installedRef.current)?.focus({
      preventScroll: true,
    })
  }

  return (
    <div
      ref={trackRef}
      className="mx-seg"
      role="tablist"
      aria-label={t('page.title')}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishPointer(e, true)}
      onPointerCancel={(e) => finishPointer(e, false)}
      onKeyDown={handleKeyDown}
    >
      <span ref={pillRef} className="mx-seg__pill" aria-hidden="true" />
      <button
        ref={discoverRef}
        type="button"
        role="tab"
        className="mx-seg__btn"
        data-space="discover"
        tabIndex={space === 'installed' ? -1 : 0}
        aria-selected={space === 'discover'}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }
          selectSpace('discover')
        }}
      >
        <span>{t('v2.spaces.discover')}</span>
      </button>
      <button
        ref={installedRef}
        type="button"
        role="tab"
        className="mx-seg__btn"
        data-space="installed"
        tabIndex={space === 'installed' ? 0 : -1}
        aria-selected={space === 'installed'}
        onMouseEnter={onPrefetchInstalled}
        onFocus={onPrefetchInstalled}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false
            return
          }
          selectSpace('installed')
        }}
      >
        <span>{t('v2.spaces.installed')}</span>
        {badgeCount > 0 && badgeTone && (
          <span
            className={badgeTone === 'updates' ? 'mx-count mx-count--blue' : 'mx-count'}
            aria-label={
              badgeTone === 'attention'
                ? t('redesign.installed.needsAttentionCount', { count: badgeCount })
                : t('redesign.installed.updatesCount', { count: badgeCount })
            }
          >
            {badgeCount}
          </span>
        )}
      </button>
    </div>
  )
}

/** 市场标题栏 + 粘滞的「发现 / 已安装」操作栏。 */
export function MarketShellHeader({
  space,
  end,
  onPublish,
  publishHintOpen,
  onPublishHintOpenChange,
  onPrefetchInstalled,
  onPrefetchYou,
}: {
  space: MarketSpace
  end?: ReactNode
  onPublish?: () => void
  publishHintOpen?: boolean
  onPublishHintOpenChange?: (open: boolean) => void
  onPrefetchInstalled?: () => void
  onPrefetchYou?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const { isMultiHost } = useMarketplaceScopeInfo()
  const hostName = useHostName()
  const cloudOff = useCloudOffHere()
  const canPublish = useCanPublishNow()
  const attention = useMultiHostAttentionBadge()
  const attentionCount = attention.needsAttention
  const updatesCount = attention.updatesCount
  const endRef = useRef<HTMLDivElement>(null)
  const calloutWrapRef = useRef<HTMLDivElement>(null)
  const prevSpaceRef = useRef<MarketSpace>(space)
  const [internalHintOpen, setInternalHintOpen] = useState(false)
  const hintOpen = publishHintOpen ?? internalHintOpen
  const setHintOpen = useCallback(
    (next: boolean) => {
      if (onPublishHintOpenChange) onPublishHintOpenChange(next)
      else setInternalHintOpen(next)
    },
    [onPublishHintOpenChange],
  )
  const pendingSignInPublishRef = useRef(false)

  // Close the signed-out callout on outside click or Escape.
  useEffect(() => {
    if (!hintOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (!calloutWrapRef.current?.contains(event.target as Node)) {
        setHintOpen(false)
      }
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setHintOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [hintOpen, setHintOpen])

  // If the user clicked "Sign in & publish", open the wizard as soon as sign-in lands.
  useEffect(() => {
    if (canPublish && pendingSignInPublishRef.current) {
      pendingSignInPublishRef.current = false
      setHintOpen(false)
      onPublish?.()
    }
  }, [canPublish, onPublish, setHintOpen])

  const handlePublishClick = () => {
    if (canPublish) {
      setHintOpen(false)
      onPublish?.()
    } else {
      setHintOpen(!hintOpen)
    }
  }

  const handleSignInAndPublish = () => {
    setHintOpen(false)
    if (hostId === null && !cloudOff) {
      pendingSignInPublishRef.current = true
      void signIn()
      return
    }
    setMarketplaceTab('published')
  }

  // 仅在跨空间切换时为顶栏右侧专属控件播放轻柔淡入，首次挂载不闪动。
  useLayoutEffect(() => {
    const prev = prevSpaceRef.current
    prevSpaceRef.current = space
    if (prev === space) return
    const el = endRef.current
    if (!el) return
    el.classList.remove('mx-bar__end--enter')
    void el.offsetWidth
    el.classList.add('mx-bar__end--enter')
  }, [space])

  return (
    <>
      <div className="mx-head">
        <div className="mx-head__left">
          <h1 className="ui-as-page-title">{t('page.title')}</h1>
          {!isMultiHost && hostId !== null && (
            <span className="mx-scope-whisper">· {hostName(hostId)}</span>
          )}
        </div>
        <div ref={calloutWrapRef} className="mx-head__right">
          {onPublish && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={Upload01Icon} size={14} />}
              aria-expanded={!canPublish ? hintOpen : undefined}
              onClick={handlePublishClick}
            >
              {t('published.publish')}
            </Button>
          )}
          <AccountChip active={space === 'you'} onPrefetch={onPrefetchYou} />
          {hintOpen && !canPublish && (
            <div
              className="mx-publish-callout"
              role="dialog"
              aria-label={t('redesign.publish.calloutTitle')}
            >
              <div className="mx-publish-callout__title">{t('redesign.publish.calloutTitle')}</div>
              <p className="mx-publish-callout__body">{t('redesign.publish.calloutBody')}</p>
              <div className="mx-publish-callout__acts">
                <Button size="sm" variant="ghost" onClick={() => setHintOpen(false)}>
                  {t('redesign.publish.calloutNotNow')}
                </Button>
                <Button size="sm" variant="primary" onClick={handleSignInAndPublish}>
                  {t('redesign.publish.calloutSignIn')}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="mx-bar">
        <MarketSpaceSwitcher
          space={space}
          attentionCount={attentionCount}
          updatesCount={updatesCount}
          onPrefetchInstalled={onPrefetchInstalled}
        />
        {end && (
          <div ref={endRef} className="mx-bar__end">
            {end}
          </div>
        )}
      </div>
    </>
  )
}
