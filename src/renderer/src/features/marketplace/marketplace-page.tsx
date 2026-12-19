// The Marketplace on affectUI's Integrations screen: skills, MCP servers and workflows in sections
// of two columns, a bar that stays at the top with the tabs, search and Add, and a listing for
// each. It works on the window's host: the chosen one, or this computer while every host shows.

import { lazy, Suspense, useEffect, useLayoutEffect, useRef } from 'react'
import { css as integrationsCss } from '@renderer/components/affect/integrations'
import { css as generalCss } from '@renderer/components/affect/settings-general'
import { css as securityCss } from '@renderer/components/affect/settings-security'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { usePersistentStyles, type PersistentStyleSheet } from '@renderer/lib/persistent-styles'
import { HostScopeContext, loadHostThemes, scopeOfHost } from '@renderer/stores/host-scope'
import {
  returnedTo,
  type MarketplaceInstalledTab,
  type MarketplaceTab,
  type MarketplaceView,
  type SessionView,
} from '@renderer/stores/view'
import { useHostAway, useMarketplaceScope } from '@renderer/stores/window-host'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { Directory } from './directory'
import { QuickAgentsHost } from './install-dialogs'
import type { MarketSpace } from './market-shell'
import { MarketplaceScopeContext, useResolvedMarketplaceScope } from './multi-host'
import { PublishSheetHost } from './publish-sheet-host'
import './marketplace.css'
import './plugins.css'
import './redesign.css'
import './marketplace-discover.css'
import './marketplace-item.css'
import './marketplace-installed.css'
import './marketplace-computers.css'

/** 详情页懒加载：避免首次点击“市场”看目录页时同步解析所有 MCP/Workflow/Plugin 详情页代码。 */
const ListingPage = lazy(() =>
  import('./listing').then((module) => ({ default: module.ListingPage })),
)

/** Your listings 页面懒加载：只有进入个人页时才解析发布相关代码。 */
const YourListingsPage = lazy(() =>
  import('./your-listings').then((module) => ({ default: module.YourListingsPage })),
)

const MARKETPLACE_STYLES: readonly PersistentStyleSheet[] = [
  { id: 'ui-settings-general', css: generalCss },
  { id: 'ui-settings-security', css: securityCss },
  { id: 'ui-screen-integrations', css: integrationsCss },
]

/** 最多记住多少个市场页面（目录或详情）的滚动位置，按最近访问淘汰。 */
const REMEMBERED = 50

// 记录每个市场目录视图与详情页的滚动位置，供历史返回或从其他会话切回时恢复。
const pageScroll = new Map<string, number>()

function rememberScroll(key: string, top: number): void {
  pageScroll.delete(key)
  pageScroll.set(key, top)
  if (pageScroll.size > REMEMBERED) pageScroll.delete(pageScroll.keys().next().value!)
}

/** 将市场页签归类到顶层三大空间，用于判断跨空间切换。 */
function spaceOfTab(tab: MarketplaceTab): MarketSpace | 'you' {
  return tab === 'installed' ? 'installed' : tab === 'published' ? 'you' : 'discover'
}

export default function MarketplacePage({
  item,
  tab,
  subtab,
  hostId,
  from,
}: {
  item: string | null
  tab: MarketplaceTab
  subtab?: MarketplaceInstalledTab
  hostId?: string | null
  from?: SessionView
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const pendingRestore = useRef<{ key: string; top: number } | null>(null)
  const space = spaceOfTab(tab)
  const scope = useMarketplaceScope(hostId)
  const scopeInfo = useResolvedMarketplaceScope(hostId)
  const prevSpace = useRef<{ scope: typeof scope; space: MarketSpace | 'you' }>({ scope, space })
  const hostAway = useHostAway(scope.hostId)
  const away = !scopeInfo.isMultiHost && hostAway !== null
  const { useMarketplaceStore } = scope

  usePersistentStyles(MARKETPLACE_STYLES)

  // Hydrate Marketplace stores for all visible online hosts in multi-host mode, or the single target host.
  const isInstalledSpace = tab === 'installed'
  const isListing = item !== null
  const onlineHostKey = scopeInfo.targetHosts
    .filter((h) => h.online)
    .map((h) => h.id ?? '')
    .join('\0')
  useEffect(() => {
    if (scopeInfo.isMultiHost) {
      for (const target of scopeInfo.targetHosts) {
        if (!target.online) continue
        const targetScope = scopeOfHost(target.id)
        const store = targetScope.useMarketplaceStore.getState()
        store.visit()
        store.visitAuxiliary({ installed: isInstalledSpace, item: isListing })
        const wf = useWorkflowsStore.getState().byHost[workflowsKey(target.id)]
        if (!wf) void useWorkflowsStore.getState().load(target.id)
        void loadHostThemes(target.id)
      }
      return
    }
    if (away) return
    const store = useMarketplaceStore.getState()
    store.visit()
    store.visitAuxiliary({ installed: isInstalledSpace, item: isListing })
    void loadHostThemes(scope.hostId)
    // onlineHostKey encodes the online target host ids stably.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    scopeInfo.isMultiHost,
    onlineHostKey,
    useMarketplaceStore,
    scope.hostId,
    away,
    isInstalledSpace,
    isListing,
  ])
  // What shows may be the host's old copy while a newer one is read behind it.
  const reading = useMarketplaceStore((s) => s.catalogLoading || s.skillsLoading)

  const scrollKey = (): string => {
    if (item) return `${scope.hostId ?? ''}|item|${item}`
    const { query, skillPublisher, pluginRuntime, pluginSort } = useMarketplaceStore.getState()
    return `${scope.hostId ?? ''}|dir|${tab}|${subtab ?? ''}|${query}|${skillPublisher}|${pluginRuntime}|${pluginSort}`
  }

  // 目录页与详情页共用同一个滚动容器：新进入页面回到顶部，通过历史返回或切回市场时恢复原滚动位置并跳过入场动画。
  useLayoutEffect(() => {
    const view = scroller.current
    if (!view) return
    const currentView: MarketplaceView = {
      kind: 'marketplace',
      ...(item ? { item } : {}),
      ...(tab !== 'all' ? { tab } : {}),
      ...(tab === 'installed' && subtab && subtab !== 'overview' ? { subtab } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    }
    const key = scrollKey()
    const restore = returnedTo(currentView)
    const savedTop = restore ? (pageScroll.get(key) ?? 0) : 0
    pendingRestore.current = null
    view.scrollTo({ top: savedTop })
    if (!restore) return
    for (const animation of view.getAnimations?.({ subtree: true }) ?? []) {
      if (animation instanceof CSSAnimation && animation.animationName === 'ui-as-rise') {
        animation.finish()
      }
    }
    if (savedTop <= 0 || view.scrollTop >= savedTop - 2) return

    // 异步内容（如技能文档或远端详情）尚未撑开高度时，在用户主动滚动前监听高度变化并补齐滚动位置。
    pendingRestore.current = { key, top: savedTop }
    const stop = () => {
      if (pendingRestore.current?.key === key) pendingRestore.current = null
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      window.clearTimeout(timer)
      view.removeEventListener('wheel', stop)
      view.removeEventListener('pointerdown', stop)
      view.removeEventListener('touchstart', stop)
      view.removeEventListener('keydown', stop)
    }
    const tryRestore = () => {
      if (pendingRestore.current?.key !== key) return
      view.scrollTo({ top: savedTop })
      if (view.scrollTop >= savedTop - 2) stop()
    }
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(tryRestore) : null
    const observeContentChildren = () => {
      if (!resizeObserver) return
      resizeObserver.observe(view)
      for (const child of view.children) {
        if (
          child instanceof HTMLElement &&
          child.tagName !== 'STYLE' &&
          !child.classList.contains('k-mkt-drag')
        ) {
          resizeObserver.observe(child)
        }
      }
    }
    observeContentChildren()
    const mutationObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            observeContentChildren()
            tryRestore()
          })
        : null
    mutationObserver?.observe(view, { childList: true })
    view.addEventListener('wheel', stop, { passive: true })
    view.addEventListener('pointerdown', stop, { passive: true })
    view.addEventListener('touchstart', stop, { passive: true })
    view.addEventListener('keydown', stop)
    const timer = window.setTimeout(stop, 1500)
    return stop
    // 仅在切换详情项或主机作用域（以及重新挂载）时执行恢复；目录内切换分类筛选不主动跳滚动条。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, scope])

  // 在目录页内跨空间（发现 / 已安装 / 个人页）切换时回到顶部，避免短页强制截断 scrollTop 导致吸顶栏砸落。
  useLayoutEffect(() => {
    const prev = prevSpace.current
    prevSpace.current = { scope, space }
    if (item !== null || prev.scope !== scope || prev.space === space) return
    const view = scroller.current
    if (!view || view.scrollTop <= 0) return
    pendingRestore.current = null
    view.scrollTo({ top: 0 })
  }, [item, scope, space])

  return (
    <HostScopeContext.Provider value={scope}>
      <AgentMarkHost.Provider value={scope.hostId}>
        <MarketplaceScopeContext.Provider value={scopeInfo}>
          <div
            ref={scroller}
            aria-busy={reading || undefined}
            className="k-mkt-scroll"
            onScroll={(event) => {
              const key = scrollKey()
              const top = event.currentTarget.scrollTop
              // 正在等待异步内容撑开以补位原滚动位置时，避免被临时较小的 scrollTop 覆写记忆值。
              const pending = pendingRestore.current
              if (pending && pending.key === key && top < pending.top - 2) return
              rememberScroll(key, top)
            }}
          >
            <div aria-hidden className="k-mkt-drag app-region-drag" />
            {item ? (
              <Suspense fallback={null}>
                <ListingPage
                  key={`${scopeInfo.isMultiHost ? 'multi' : (scope.hostId ?? 'local')}|${item}`}
                  item={item}
                  tab={tab}
                  subtab={subtab}
                  hostId={hostId}
                  from={from}
                />
              </Suspense>
            ) : tab === 'published' ? (
              <Suspense fallback={null}>
                <YourListingsPage key={scope.hostId ?? 'local'} />
              </Suspense>
            ) : (
              <Directory
                key={scopeInfo.isMultiHost ? 'multi' : (scope.hostId ?? 'local')}
                tab={tab}
                subtab={subtab ?? 'overview'}
              />
            )}
            <QuickAgentsHost />
            <PublishSheetHost />
          </div>
        </MarketplaceScopeContext.Provider>
      </AgentMarkHost.Provider>
    </HostScopeContext.Provider>
  )
}
