// Side-panel control surface for a session connected to desktop Chrome 144+.
// Displays live status, Kettu/shared tabs, Chrome tab picker, and tab-isolation footer.

import { useCallback, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  Cursor02Icon,
  Globe02Icon,
  Key01Icon,
  LinkSquare02Icon,
  PlusSignIcon,
  Settings02Icon,
  Tick02Icon,
  ViewOffIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  ExternalBrowserSessionState,
  ExternalChromeTabChoice,
  SessionBrowserEngine,
} from '@shared/browser'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { useBrowserStore } from '@renderer/stores/browser'
import { openSettings } from '@renderer/stores/view'
import './external-browser.css'

export function BrowserEngineSwitcher({
  engine,
  connected,
  browserName,
  profileName,
  onSwitch,
}: {
  engine: SessionBrowserEngine
  connected: boolean
  browserName: string | null
  profileName?: string | null
  onSwitch(next: SessionBrowserEngine): void
}) {
  const { t } = useTranslation('browser')
  const extLabel =
    browserName && profileName
      ? `${browserName} · ${profileName}`
      : (browserName ?? t('external.engineExtension'))
  const label =
    engine === 'extension'
      ? extLabel
      : engine === 'autoconnect'
        ? (browserName ?? t('external.engineChrome'))
        : t('external.engineBuiltin')

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t('external.switchLabel')}
            className="kp-tool app-region-no-drag gap-1.5 px-2 text-hint font-medium"
          />
        }
      >
        <PaneIcon icon={Globe02Icon} size={14} />
        <span className="max-w-36 truncate">{label}</span>
        {engine !== 'builtin' && <span className="k-ext-dot" data-live={connected || undefined} />}
        <PaneIcon icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('external.switchLabel')}</DropdownMenuLabel>
          <DropdownMenuItem
            onClick={() => {
              if (engine !== 'builtin') onSwitch('builtin')
            }}
          >
            <PaneIcon icon={Globe02Icon} size={15} />
            <span className="flex-1">{t('external.engineBuiltin')}</span>
            {engine === 'builtin' && <PaneIcon icon={Tick02Icon} size={14} />}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => {
              if (engine !== 'extension') onSwitch('extension')
            }}
          >
            <PaneIcon icon={LinkSquare02Icon} size={15} />
            <span className="flex-1 truncate">
              {engine === 'extension' ? extLabel : t('external.engineExtension')}
            </span>
            {engine === 'extension' && <PaneIcon icon={Tick02Icon} size={14} />}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => {
              if (engine !== 'autoconnect') onSwitch('autoconnect')
            }}
          >
            <PaneIcon icon={LinkSquare02Icon} size={15} />
            <span className="flex-1">{t('external.engineChrome')}</span>
            {engine === 'autoconnect' && <PaneIcon icon={Tick02Icon} size={14} />}
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => openSettings('browser')}>
          <PaneIcon icon={Settings02Icon} size={15} />
          <span>{t('external.settings')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ExternalBrowserPanel({
  sessionId,
  agentName,
  state,
  onSwitchEngine,
}: {
  sessionId: string
  agentName: string
  state: ExternalBrowserSessionState
  onSwitchEngine(next: SessionBrowserEngine): void
}) {
  const { t } = useTranslation('browser')
  const [connecting, setConnecting] = useState(false)
  const [chromeTabs, setChromeTabs] = useState<ExternalChromeTabChoice[] | null>(null)
  const [loadingTabs, setLoadingTabs] = useState(false)

  const syncExternal = useCallback(async () => {
    const next = await window.kettu.browser.externalSessionState(sessionId)
    useBrowserStore.getState().receiveExternal(next)
  }, [sessionId])

  const connectNow = async (): Promise<void> => {
    setConnecting(true)
    try {
      if (state.engine === 'extension') {
        await window.kettu.browser.externalRegisterHost()
      } else {
        await window.kettu.browser.externalTest()
      }
      await syncExternal()
    } finally {
      setConnecting(false)
    }
  }

  const loadShareableTabs = async (): Promise<void> => {
    setLoadingTabs(true)
    try {
      setChromeTabs(await window.kettu.browser.externalChromeTabs(sessionId))
    } catch {
      setChromeTabs([])
    } finally {
      setLoadingTabs(false)
    }
  }

  const shareTab = async (targetId: string): Promise<void> => {
    const next = await window.kettu.browser.externalShareTab(sessionId, targetId)
    useBrowserStore.getState().receiveExternal(next)
  }

  const revokeTab = async (targetId: string): Promise<void> => {
    const next = await window.kettu.browser.externalRevokeTab(sessionId, targetId)
    useBrowserStore.getState().receiveExternal(next)
  }

  const closeTab = async (targetId: string): Promise<void> => {
    const next = await window.kettu.browser.externalCloseTab(sessionId, targetId)
    useBrowserStore.getState().receiveExternal(next)
  }

  const focusTab = (targetId: string): void => {
    void window.kettu.browser.externalFocusTab(targetId).catch(() => {})
  }

  const ownedTabs = state.tabs.filter((tab) => tab.owner === 'agent')
  const sharedTabs = state.tabs.filter((tab) => tab.owner === 'user')
  const activeTab = state.tabs.find((tab) => tab.id === state.agentTab) ?? state.tabs[0] ?? null

  return (
    <div className="k-ext-pane">
      <div className="k-ext-pane__ctx">
        <BrowserEngineSwitcher
          engine={state.engine}
          connected={state.connected}
          browserName={state.browserName}
          profileName={state.profileName}
          onSwitch={onSwitchEngine}
        />
        <div className="flex items-center gap-1">
          <DropdownMenu
            onOpenChange={(open) => {
              if (open) void loadShareableTabs()
            }}
          >
            <DropdownMenuTrigger
              render={<Button variant="secondary" size="xs" className="app-region-no-drag gap-1" />}
            >
              <PaneIcon icon={PlusSignIcon} size={13} />
              <span>{t('external.importTabs')}</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t('external.pickTabsTitle')}</DropdownMenuLabel>
                {loadingTabs && (
                  <div className="flex items-center gap-2 px-2 py-2 text-hint text-secondary">
                    <TurnDots phase="working" />
                    <span>{t('external.connecting')}</span>
                  </div>
                )}
                {!loadingTabs && (chromeTabs?.length ?? 0) === 0 && (
                  <div className="px-2 py-2 text-hint text-secondary">
                    {t('external.pickTabsEmpty')}
                  </div>
                )}
                {!loadingTabs &&
                  chromeTabs?.map((tab) => (
                    <DropdownMenuItem
                      key={tab.targetId}
                      disabled={tab.ownedByKettu}
                      onClick={() =>
                        void (tab.alreadyShared ? revokeTab(tab.targetId) : shareTab(tab.targetId))
                      }
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-hint font-medium">{tab.title}</div>
                        <div className="truncate font-mono text-small text-tertiary">{tab.url}</div>
                      </div>
                      {(tab.alreadyShared || tab.ownedByKettu) && (
                        <PaneIcon icon={Tick02Icon} size={14} />
                      )}
                    </DropdownMenuItem>
                  ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <PanelButton label={t('external.settings')} onClick={() => openSettings('browser')}>
            <PaneIcon icon={Settings02Icon} size={15} />
          </PanelButton>
        </div>
      </div>

      <div className="k-ext-pane__body">
        {!state.connected ? (
          <div className="k-ext-card">
            <div className="k-ext-card__head">
              <PaneIcon icon={Alert02Icon} size={17} />
              <div className="min-w-0 flex-1">
                <div className="k-ext-card__title">
                  {state.engine === 'extension'
                    ? t('external.extensionOfflineTitle')
                    : t('external.offlineTitle')}
                </div>
                <div className="k-ext-card__sub">
                  {state.error ??
                    (state.engine === 'extension'
                      ? t('external.extensionOfflineHint')
                      : t('external.offlineHint'))}
                </div>
              </div>
            </div>
            <div className="k-ext-card__acts">
              <Button
                variant="default"
                size="sm"
                disabled={connecting}
                onClick={() => void connectNow()}
              >
                {connecting ? (
                  <>
                    <TurnDots phase="working" />
                    {t('external.connecting')}
                  </>
                ) : state.engine === 'extension' ? (
                  t('external.retryExtension')
                ) : (
                  t('external.testNow')
                )}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => onSwitchEngine('builtin')}>
                {t('external.switchToBuiltin')}
              </Button>
            </div>
          </div>
        ) : state.control.kind === 'agent' ? (
          <div className="k-ext-card" data-tone="agent">
            <div className="k-ext-card__head">
              <TurnDots phase="working" className="mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="k-ext-card__title">
                  {t('external.agentOperating', {
                    agent: agentName,
                    title: activeTab?.title ?? state.browserName ?? 'Chrome',
                  })}
                </div>
                <div className="k-ext-card__sub">{t('external.agentOperatingHint')}</div>
              </div>
            </div>
            <div className="k-ext-card__acts">
              {activeTab && (
                <Button variant="default" size="sm" onClick={() => focusTab(activeTab.id)}>
                  <PaneIcon icon={LinkSquare02Icon} size={14} />
                  {t('external.focusWindow')}
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void window.kettu.browser.takeOver(sessionId)}
              >
                {t('external.takeOver')}
              </Button>
            </div>
          </div>
        ) : state.control.kind === 'you' ? (
          <div className="k-ext-card" data-tone="you">
            <div className="k-ext-card__head">
              <PaneIcon icon={Cursor02Icon} size={16} />
              <div className="min-w-0 flex-1">
                <div className="k-ext-card__title">
                  {t('external.youHolding', {
                    title: activeTab?.title ?? state.browserName ?? 'Chrome',
                  })}
                </div>
                <div className="k-ext-card__sub">
                  {t('external.youHoldingHint', { agent: agentName })}
                </div>
              </div>
            </div>
            <div className="k-ext-card__acts">
              <Button
                variant="default"
                size="sm"
                onClick={() => void window.kettu.browser.handBack(sessionId)}
              >
                {t('external.handBack')}
              </Button>
              {activeTab && (
                <Button variant="secondary" size="sm" onClick={() => focusTab(activeTab.id)}>
                  {t('external.focusWindow')}
                </Button>
              )}
            </div>
          </div>
        ) : state.control.kind === 'asks' ? (
          <div className="k-ext-card" data-tone="asks">
            <div className="k-ext-card__head">
              <PaneIcon icon={Key01Icon} size={16} />
              <div className="min-w-0 flex-1">
                <div className="k-ext-card__title">
                  {t('external.asksTitle', { agent: agentName })}
                </div>
                <div className="k-ext-card__sub">{state.control.ask.reason}</div>
              </div>
            </div>
            <div className="k-ext-card__acts">
              {activeTab && (
                <Button variant="secondary" size="sm" onClick={() => focusTab(activeTab.id)}>
                  <PaneIcon icon={LinkSquare02Icon} size={14} />
                  {t('external.focusWindow')}
                </Button>
              )}
              <Button
                variant="default"
                size="sm"
                onClick={() => void window.kettu.browser.answerAsk(sessionId, 'done')}
              >
                {t('external.done')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void window.kettu.browser.answerAsk(sessionId, 'skipped')}
              >
                {t('external.skip')}
              </Button>
            </div>
          </div>
        ) : null}

        {ownedTabs.length > 0 && (
          <div>
            <div className="k-ext-sec-head">
              <span>
                {t('external.kettuTabs')} · {ownedTabs.length}
              </span>
              <span className="k-ext-sec-sub">{t('external.kettuTabsHint')}</span>
            </div>
            <div className="k-ext-list">
              {ownedTabs.map((tab) => (
                <div key={tab.id} className="k-ext-tab">
                  {state.control.kind === 'agent' && state.agentTab === tab.id ? (
                    <TurnDots phase="working" />
                  ) : (
                    <PaneIcon icon={Globe02Icon} size={15} />
                  )}
                  <div className="k-ext-tab__info">
                    <div className="k-ext-tab__title">{tab.title}</div>
                    <div className="k-ext-tab__url">{tab.url}</div>
                  </div>
                  <div className="k-ext-tab__acts">
                    <Button variant="ghost" size="xs" onClick={() => focusTab(tab.id)}>
                      {t('external.focusWindow')}
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => void closeTab(tab.id)}>
                      {t('external.closeTab')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {sharedTabs.length > 0 && (
          <div>
            <div className="k-ext-sec-head">
              <span>
                {t('external.sharedTabs')} · {sharedTabs.length}
              </span>
              <span className="k-ext-sec-sub">{t('external.sharedTabsHint')}</span>
            </div>
            <div className="k-ext-list">
              {sharedTabs.map((tab) => (
                <div key={tab.id} className="k-ext-tab">
                  <PaneIcon icon={Globe02Icon} size={15} />
                  <div className="k-ext-tab__info">
                    <div className="k-ext-tab__title">{tab.title}</div>
                    <div className="k-ext-tab__url">{tab.url}</div>
                  </div>
                  <div className="k-ext-tab__acts">
                    <Button variant="ghost" size="xs" onClick={() => focusTab(tab.id)}>
                      {t('external.focusWindow')}
                    </Button>
                    <Button variant="secondary" size="xs" onClick={() => void revokeTab(tab.id)}>
                      {t('external.revoke')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {state.connected && state.tabs.length === 0 && (
          <div className="k-ext-empty-tabs">{t('external.noTabsYet')}</div>
        )}

        {state.connected && (
          <div className="k-ext-privacy">
            <span className="k-ext-privacy__text">
              <PaneIcon icon={ViewOffIcon} size={15} />
              <span className="truncate">
                {t('external.privateHidden', { count: state.privateTabCount })}
              </span>
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
