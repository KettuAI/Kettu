// Side-panel control surface for a session connected to desktop Chrome 144+.
// Displays live status, Kettu/shared tabs, Chrome tab picker, and tab-isolation footer.

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Cursor02Icon,
  Globe02Icon,
  Key01Icon,
  LinkSquare02Icon,
  RefreshIcon,
  Settings02Icon,
  Tick02Icon,
  ViewOffIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  browserExtensionDownloadUrl,
  type ExternalBrowserSessionState,
  type ExternalExtensionInstance,
  type SessionBrowserEngine,
} from '@shared/browser'
import { Button, buttonVariants } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { BrowserMark } from '@renderer/features/browser/sign-in-parts'
import { ExternalTabPicker } from '@renderer/features/browser/external-tab-picker'
import { browserMarkId, shortBrowserName } from '@renderer/features/browser/sign-in-text'
import { useBrowserList, useBrowserListReason } from '@renderer/features/browser/use-browser-list'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { PaneEmpty, PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { useBrowserStore } from '@renderer/stores/browser'
import { loadSources } from '@renderer/stores/sign-ins'
import { openSettings } from '@renderer/stores/view'
import './external-browser.css'
import { rowGlide } from '@renderer/lib/row-glide'

const TABS_GLIDE = rowGlide('.k-ext-tab')

const readProfiles = async (): Promise<ExternalExtensionInstance[]> =>
  (await window.kettu.browser.externalStatus()).extensionInstances

export function BrowserEngineSwitcher({
  engine,
  connected,
  browserName,
  profileName,
  instanceId,
  onSwitch,
  onSelectProfile,
}: {
  engine: SessionBrowserEngine
  connected: boolean
  browserName: string | null
  profileName?: string | null
  instanceId?: string | null
  onSwitch(next: SessionBrowserEngine): void
  onSelectProfile?(instanceId: string): void
}) {
  const { t } = useTranslation('browser')
  const reasonOf = useBrowserListReason()
  const profiles = useBrowserList(readProfiles)
  const extensionInstances = profiles.items ?? []
  const menu = useRef<HTMLDivElement>(null)
  // Try again goes away once it worked; the menu keeps the keyboard.
  useEffect(() => {
    if (!profiles.failure && document.activeElement === document.body) menu.current?.focus()
  }, [profiles.failure])

  useEffect(() => {
    void loadSources().catch(() => {})
  }, [])

  const shortName = browserName ? shortBrowserName(browserName) : null
  const extLabel =
    shortName && profileName
      ? `${shortName} · ${profileName}`
      : (shortName ?? t('external.engineExtension'))
  const label =
    engine === 'extension'
      ? extLabel
      : engine === 'autoconnect'
        ? (shortName ?? t('external.engineChrome'))
        : t('external.engineBuiltin')

  const profilesReason = profiles.failure && reasonOf(profiles.failure.error)
  const labelCounts = new Map<string, number>()
  for (const inst of extensionInstances) {
    const base = `${shortBrowserName(inst.browserName)} · ${inst.profileName}`
    labelCounts.set(base, (labelCounts.get(base) ?? 0) + 1)
  }

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) profiles.read()
      }}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t('external.switchLabel')}
            className="k-ext-switcher app-region-no-drag"
          />
        }
      >
        {engine === 'builtin' ? (
          <PaneIcon icon={Globe02Icon} size={14} />
        ) : (
          <BrowserMark browser={browserMarkId(browserName)} size={15} />
        )}
        <span className="k-ext-switcher__label">{label}</span>
        {engine !== 'builtin' && <span className="k-ext-dot" data-live={connected || undefined} />}
        <PaneIcon icon={ArrowDown01Icon} size={12} className="k-ext-switcher__caret" />
      </DropdownMenuTrigger>
      <DropdownMenuContent ref={menu} align="start" className="min-w-56">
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
          {extensionInstances.length === 0 && (
            <DropdownMenuItem
              onClick={() => {
                if (engine !== 'extension') onSwitch('extension')
              }}
            >
              <BrowserMark browser={browserMarkId(browserName)} size={15} />
              <span className="flex-1 truncate">
                {engine === 'extension' ? extLabel : t('external.engineExtension')}
              </span>
              {engine === 'extension' && <PaneIcon icon={Tick02Icon} size={14} />}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onClick={() => {
              if (engine !== 'autoconnect') onSwitch('autoconnect')
            }}
          >
            <BrowserMark browser="chrome" size={15} />
            <span className="flex-1">{t('external.engineChrome')}</span>
            {engine === 'autoconnect' && <PaneIcon icon={Tick02Icon} size={14} />}
          </DropdownMenuItem>
        </DropdownMenuGroup>
        {extensionInstances.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('external.engineExtension')}</DropdownMenuLabel>
              {extensionInstances.map((inst) => {
                const baseLabel = `${shortBrowserName(inst.browserName)} · ${inst.profileName}`
                const duplicate = (labelCounts.get(baseLabel) ?? 0) > 1
                const isActive =
                  engine === 'extension' &&
                  (instanceId ? inst.instanceId === instanceId : inst.isDefault)
                return (
                  <DropdownMenuItem
                    key={inst.instanceId}
                    title={`${inst.browserName} · ${inst.profileName}`}
                    onClick={() => {
                      if (onSelectProfile) onSelectProfile(inst.instanceId)
                      else if (!isActive && engine !== 'extension') onSwitch('extension')
                    }}
                  >
                    <BrowserMark
                      browser={browserMarkId(inst.browserId ?? inst.browserName)}
                      size={15}
                    />
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="truncate">{baseLabel}</span>
                      {duplicate && (
                        <span className="k-ext-menu-id">{inst.instanceId.slice(0, 6)}</span>
                      )}
                    </span>
                    {extensionInstances.length > 1 && inst.isDefault && (
                      <span className="k-ext-menu-tag">{t('external.defaultTag')}</span>
                    )}
                    <span className="k-ext-dot" data-live="true" />
                    {isActive && <PaneIcon icon={Tick02Icon} size={14} />}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuGroup>
          </>
        )}
        {profiles.failure && (
          <>
            <DropdownMenuSeparator />
            <div role="alert" className="max-w-72 px-2 py-1 text-hint break-words">
              <p>{t('external.profilesFailed')}</p>
              {profilesReason && <p className="text-small text-secondary">{profilesReason}</p>}
            </div>
            <DropdownMenuItem closeOnClick={false} onClick={profiles.read}>
              <PaneIcon icon={RefreshIcon} size={15} />
              <span>{t('actions.tryAgain')}</span>
            </DropdownMenuItem>
          </>
        )}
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
  onSelectProfile,
}: {
  sessionId: string
  agentName: string
  state: ExternalBrowserSessionState
  onSwitchEngine(next: SessionBrowserEngine): void
  onSelectProfile?(instanceId: string): void
}) {
  const { t, i18n } = useTranslation('browser')
  const reasonOf = useBrowserListReason()
  const [connecting, setConnecting] = useState(false)
  const [revoking, setRevoking] = useState<{ sessionId: string; targetId: string } | null>(null)
  const [revokeFailure, setRevokeFailure] = useState<{
    sessionId: string
    targetId: string
    error: unknown
  } | null>(null)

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

  const shareTab = async (targetId: string): Promise<void> => {
    const next = await window.kettu.browser.externalShareTab(sessionId, targetId)
    setRevokeFailure(null)
    useBrowserStore.getState().receiveExternal(next)
  }

  const revokeTab = async (targetId: string): Promise<void> => {
    const next = await window.kettu.browser.externalRevokeTab(sessionId, targetId)
    setRevokeFailure(null)
    useBrowserStore.getState().receiveExternal(next)
  }

  const activeRevokingId = revoking?.sessionId === sessionId ? revoking.targetId : null
  const activeRevokeFailure = revokeFailure?.sessionId === sessionId ? revokeFailure : null

  const revokeSharedTab = async (targetId: string): Promise<void> => {
    if (activeRevokingId === targetId) return
    setRevoking({ sessionId, targetId })
    setRevokeFailure(null)
    try {
      await revokeTab(targetId)
    } catch (error) {
      setRevokeFailure({ sessionId, targetId, error })
    } finally {
      setRevoking((current) =>
        current?.sessionId === sessionId && current.targetId === targetId ? null : current,
      )
    }
  }

  const closeTab = async (targetId: string): Promise<void> => {
    const next = await window.kettu.browser.externalCloseTab(sessionId, targetId)
    useBrowserStore.getState().receiveExternal(next)
  }

  const closeAllTabs = async (): Promise<void> => {
    const next = await window.kettu.browser.externalCloseAllTabs(sessionId)
    useBrowserStore.getState().receiveExternal(next)
  }

  const focusTab = (targetId: string): void => {
    void window.kettu.browser.externalFocusTab(targetId).catch(() => {})
  }

  const ownedTabs = state.tabs.filter((tab) => tab.owner === 'agent')
  const sharedTabs = state.tabs.filter((tab) => tab.owner === 'user')
  const activeTab = state.tabs.find((tab) => tab.id === state.agentTab) ?? state.tabs[0] ?? null

  const revokeReason = activeRevokeFailure ? reasonOf(activeRevokeFailure.error) : null

  return (
    <div className="k-ext-pane">
      <div className="k-ext-pane__ctx">
        <BrowserEngineSwitcher
          engine={state.engine}
          connected={state.connected}
          browserName={state.browserName}
          profileName={state.profileName}
          instanceId={state.instanceId}
          onSwitch={onSwitchEngine}
          onSelectProfile={onSelectProfile}
        />
        <div className="flex items-center gap-1">
          <ExternalTabPicker
            sessionId={sessionId}
            onChoose={(tab) =>
              tab.alreadyShared ? revokeTab(tab.targetId) : shareTab(tab.targetId)
            }
          />
          <PanelButton label={t('external.settings')} onClick={() => openSettings('browser')}>
            <PaneIcon icon={Settings02Icon} size={15} />
          </PanelButton>
        </div>
      </div>

      <div className="k-ext-pane__body">
        {!state.connected ? (
          <div className="k-ext-card">
            <div className="k-ext-card__head">
              <span className="k-ext-card__icon">
                <PaneIcon icon={Alert02Icon} size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="k-ext-card__title">
                  {state.engine === 'extension'
                    ? t('external.extensionOfflineTitle')
                    : t('external.offlineTitle')}
                </div>
                <div className="k-ext-card__sub">
                  {(state.engine === 'autoconnect' ? reasonOf(state.error) : state.error) ??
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
              {state.engine === 'extension' && (
                <a
                  href={browserExtensionDownloadUrl(i18n.language)}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                >
                  <PaneIcon icon={ArrowUpRight01Icon} size={13} />
                  {t('external.downloadExtension')}
                </a>
              )}
              <Button variant="secondary" size="sm" onClick={() => onSwitchEngine('builtin')}>
                {t('external.switchToBuiltin')}
              </Button>
            </div>
          </div>
        ) : state.control.kind === 'agent' ? (
          <div className="k-ext-card" data-tone="agent">
            <div className="k-ext-card__head">
              <span className="k-ext-card__icon">
                <TurnDots phase="working" />
              </span>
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
                <PaneIcon icon={Cursor02Icon} size={14} />
                {t('external.takeOver')}
              </Button>
            </div>
          </div>
        ) : state.control.kind === 'you' ? (
          <div className="k-ext-card" data-tone="you">
            <div className="k-ext-card__head">
              <span className="k-ext-card__icon">
                <PaneIcon icon={Cursor02Icon} size={16} />
              </span>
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
                <PaneIcon icon={ArrowTurnBackwardIcon} size={14} />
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
              <span className="k-ext-card__icon">
                <PaneIcon icon={Key01Icon} size={16} />
              </span>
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
              <span className="k-ext-sec-title">
                <span className="k-ext-dot" data-tone="fox" />
                <span>
                  {t('external.kettuTabs')} · {ownedTabs.length}
                </span>
              </span>
              <div className="flex items-center gap-2">
                <span className="k-ext-sec-sub">{t('external.kettuTabsHint')}</span>
                <Button variant="ghost" size="xs" onClick={() => void closeAllTabs()}>
                  {t('external.closeAllTabs')}
                </Button>
              </div>
            </div>
            <div ref={TABS_GLIDE} className="k-ext-list">
              {ownedTabs.map((tab) => (
                <div key={tab.id} className="k-ext-tab">
                  <span className="k-ext-tab__icon">
                    {state.control.kind === 'agent' && state.agentTab === tab.id ? (
                      <TurnDots phase="working" />
                    ) : (
                      <PaneIcon icon={Globe02Icon} size={15} />
                    )}
                  </span>
                  <div className="k-ext-tab__info">
                    <div className="k-ext-tab__title">{tab.title}</div>
                    <div className="k-ext-tab__url">{tab.url}</div>
                  </div>
                  <div className="k-ext-tab__acts">
                    <PanelButton label={t('external.focusWindow')} onClick={() => focusTab(tab.id)}>
                      <PaneIcon icon={LinkSquare02Icon} size={14} />
                    </PanelButton>
                    <PanelButton
                      label={t('external.closeTab')}
                      onClick={() => void closeTab(tab.id)}
                    >
                      <PaneIcon icon={Cancel01Icon} size={14} />
                    </PanelButton>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {sharedTabs.length > 0 && (
          <div>
            <div className="k-ext-sec-head">
              <span className="k-ext-sec-title">
                <span>
                  {t('external.sharedTabs')} · {sharedTabs.length}
                </span>
              </span>
              <span className="k-ext-sec-sub">{t('external.sharedTabsHint')}</span>
            </div>
            <div ref={TABS_GLIDE} className="k-ext-list">
              {sharedTabs.map((tab) => (
                <div key={tab.id} className="k-ext-tab">
                  <span className="k-ext-tab__icon">
                    <PaneIcon icon={Globe02Icon} size={15} />
                  </span>
                  <div className="k-ext-tab__info">
                    <div className="k-ext-tab__title">{tab.title}</div>
                    <div className="k-ext-tab__url">{tab.url}</div>
                  </div>
                  <div className="k-ext-tab__acts">
                    <PanelButton label={t('external.focusWindow')} onClick={() => focusTab(tab.id)}>
                      <PaneIcon icon={LinkSquare02Icon} size={14} />
                    </PanelButton>
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={activeRevokingId === tab.id}
                      onClick={() => void revokeSharedTab(tab.id)}
                    >
                      {t('external.revoke')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeRevokeFailure && (
          <div role="alert" className="k-ext-card">
            <div className="k-ext-card__head">
              <span className="k-ext-card__icon">
                <PaneIcon icon={Alert02Icon} size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="k-ext-card__title">{t('external.revokeTabFailed')}</p>
                {revokeReason && <p className="k-ext-card__sub break-words">{revokeReason}</p>}
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0"
                disabled={activeRevokingId === activeRevokeFailure.targetId}
                onClick={() => void revokeSharedTab(activeRevokeFailure.targetId)}
              >
                {t('actions.tryAgain')}
              </Button>
            </div>
          </div>
        )}

        {state.connected && state.tabs.length === 0 && (
          <PaneEmpty
            className="flex-1"
            icon={<BrowserMark browser={browserMarkId(state.browserName)} size={22} />}
            title={
              state.browserName
                ? state.profileName
                  ? `${shortBrowserName(state.browserName)} · ${state.profileName}`
                  : shortBrowserName(state.browserName)
                : t('external.engineChrome')
            }
            text={t('external.noTabsYet')}
          />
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
