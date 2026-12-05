// Settings > Browser: engine selection (built-in vs desktop extension vs Chrome 144+ direct),
// Native Messaging host registration, connected extension profile list, Chrome direct tester,
// installed Chromium browsers, and external browser safety switches.

import { useCallback, useEffect, useState } from 'react'
import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  InformationCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  BrowserEngineMode,
  BrowserIdleDetachMode,
  ExternalBrowserStatus,
  ExternalDesktopBrowserId,
  ExternalExtensionPingResult,
} from '@shared/browser'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { SignInBrowserId } from '@shared/signins'
import { Icon } from '@renderer/components/affect/app-shell'
import { BrowserMark } from '@renderer/features/browser/sign-in-parts'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadSources } from '@renderer/stores/sign-ins'
import { ControlError, Segmented, SetButton, SettingSelect, SettingSwitch } from './controls'
import { ItemLine, Thing } from './rows'
import { useApply } from './use-apply'
import '@renderer/features/browser/external-browser.css'

const REMOTE_DEBUGGING_URL = 'chrome://inspect/#remote-debugging'

const useBrowserSettings = () =>
  useHostScope().useSettingsStore((s) => s.settings.browser ?? DEFAULT_SETTINGS.browser)

function toSignInBrowserId(idOrName: string): SignInBrowserId | null {
  const lower = idOrName.toLowerCase()
  if (lower.includes('edge')) return 'edge'
  if (lower.includes('brave')) return 'brave'
  if (lower.includes('arc')) return 'arc'
  if (lower.includes('chrome') || lower.includes('chromium')) return 'chrome'
  return null
}

function browserIdMatches(name: string, id: ExternalDesktopBrowserId): boolean {
  const lower = name.toLowerCase()
  if (id === 'chrome') return lower.includes('chrome') && !lower.includes('chromium')
  if (id === 'edge') return lower.includes('edge')
  if (id === 'brave') return lower.includes('brave')
  if (id === 'arc') return lower.includes('arc')
  if (id === 'chromium') return lower.includes('chromium')
  return false
}

export function BrowserDefaultEngine({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useBrowserSettings().defaultEngine
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented<BrowserEngineMode>
        label={label}
        size="md"
        value={value}
        options={[
          { value: 'builtin', label: t('browser.engine.modes.builtin') },
          { value: 'extension', label: t('browser.engine.modes.extension') },
          { value: 'autoconnect', label: t('browser.engine.modes.autoconnect') },
        ]}
        onChange={(next) => apply({ browser: { defaultEngine: next } })}
      />
    </>
  )
}

export function BrowserExternalConnectionRow() {
  const { t } = useTranslation('settings')
  const mode = useBrowserSettings().defaultEngine
  const [status, setStatus] = useState<ExternalBrowserStatus | null>(null)
  const [testing, setTesting] = useState(false)
  const [registering, setRegistering] = useState(false)
  const [copied, setCopied] = useState(false)
  const [pingResult, setPingResult] = useState<Record<string, ExternalExtensionPingResult>>({})
  const [pingingId, setPingingId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      setStatus(await window.kettu.browser.externalStatus())
    } catch {
      // Ignore transient probe failures.
    }
  }, [])

  useEffect(() => {
    let active = true
    void loadSources().catch(() => {})
    void window.kettu.browser
      .externalStatus()
      .then((next) => {
        if (active) setStatus(next)
      })
      .catch(() => {})
    const off = window.kettu.browser.onExternalState(() => {
      void window.kettu.browser
        .externalStatus()
        .then((next) => {
          if (active) setStatus(next)
        })
        .catch(() => {})
    })
    return () => {
      active = false
      off()
    }
  }, [])

  const testNow = async (): Promise<void> => {
    setTesting(true)
    try {
      setStatus(await window.kettu.browser.externalTest())
    } finally {
      setTesting(false)
    }
  }

  const disconnect = async (): Promise<void> => {
    await window.kettu.browser.externalDisconnect()
    await refresh()
  }

  const registerHost = async (): Promise<void> => {
    setRegistering(true)
    try {
      setStatus(await window.kettu.browser.externalRegisterHost())
    } finally {
      setRegistering(false)
    }
  }

  const setDefaultInstance = async (instanceId: string): Promise<void> => {
    setStatus(await window.kettu.browser.externalSetDefaultInstance(instanceId))
  }

  const pingInstance = async (instanceId: string): Promise<void> => {
    setPingingId(instanceId)
    try {
      const res = await window.kettu.browser.externalPingInstance(instanceId)
      setPingResult((prev) => ({ ...prev, [instanceId]: res }))
    } finally {
      setPingingId(null)
    }
  }

  const copyUrl = (): void => {
    void navigator.clipboard?.writeText(REMOTE_DEBUGGING_URL)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  const connected = status?.connected === true
  const readyPort = status?.port ?? null
  const extInstances = status?.extensionInstances ?? []
  const showExtension = mode !== 'autoconnect'

  // Only list installed browsers not already represented by a live extension profile row.
  const remainingInstalledBrowsers = (status?.detectedBrowsers ?? []).filter((browser) => {
    if (!browser.installed) return false
    if (
      showExtension &&
      extInstances.some((inst) => browserIdMatches(inst.browserName, browser.id))
    ) {
      return false
    }
    return true
  })

  return (
    <>
      {showExtension &&
        extInstances.map((inst) => {
          const ping = pingResult[inst.instanceId]
          return (
            <div key={inst.instanceId} className="ui-sg-row">
              <Thing
                mark={<BrowserMark browser={toSignInBrowserId(inst.browserName)} size={20} />}
                name={
                  <span className="k-ext-row-title">
                    <span className="truncate">
                      {inst.browserName} · {inst.profileName}
                    </span>
                    {inst.isDefault && (
                      <span className="k-ext-pill-badge">
                        {t('browser.engine.defaultExternalTarget')}
                      </span>
                    )}
                  </span>
                }
              >
                <ItemLine>
                  <span className="k-ext-inline-meta">
                    <span className="k-ext-dot" data-live="true" />
                    <span>
                      {inst.activeTabs > 0
                        ? t('browser.engine.extensionConnectedMeta', {
                            version: inst.extensionVersion,
                            tabs: inst.activeTabs,
                          })
                        : t('browser.engine.extensionConnectedIdleMeta', {
                            version: inst.extensionVersion,
                          })}
                    </span>
                    {ping && (
                      <span className="k-ext-ping-meta" data-ok={ping.ok || undefined}>
                        ·{' '}
                        {ping.ok && ping.latencyMs !== undefined
                          ? t('browser.engine.pingOk', { ms: ping.latencyMs })
                          : t('browser.engine.pingFailed')}
                      </span>
                    )}
                  </span>
                </ItemLine>
              </Thing>
              <div className="k-ext-step__acts">
                {!inst.isDefault && (
                  <SetButton
                    size="sm"
                    variant="secondary"
                    onClick={() => void setDefaultInstance(inst.instanceId)}
                  >
                    {t('browser.engine.setDefault')}
                  </SetButton>
                )}
                <SetButton
                  size="sm"
                  variant="secondary"
                  disabled={pingingId === inst.instanceId}
                  onClick={() => void pingInstance(inst.instanceId)}
                >
                  {pingingId === inst.instanceId ? (
                    <TurnDots phase="working" />
                  ) : (
                    t('browser.engine.ping')
                  )}
                </SetButton>
              </div>
            </div>
          )
        })}

      {showExtension && extInstances.length === 0 && (
        <div className="ui-sg-row">
          <Thing
            mark={
              registering ? (
                <TurnDots phase="working" />
              ) : status?.nativeHostRegistered ? (
                <Icon icon={CheckmarkCircle02Icon} size={18} />
              ) : (
                <Icon icon={InformationCircleIcon} size={18} />
              )
            }
            name={
              status?.nativeHostRegistered
                ? t('browser.engine.nativeHostReady')
                : t('browser.engine.nativeHostMissing')
            }
          >
            <ItemLine>{t('browser.engine.extensionNotConnected')}</ItemLine>
          </Thing>
          <div className="k-ext-step__acts">
            {!status?.nativeHostRegistered ? (
              <SetButton
                size="sm"
                variant="secondary"
                disabled={registering}
                onClick={() => void registerHost()}
              >
                {registering
                  ? t('browser.engine.registeringHost')
                  : t('browser.engine.registerHost')}
              </SetButton>
            ) : (
              <SetButton size="sm" variant="secondary" onClick={() => void refresh()}>
                {t('browser.engine.recheck')}
              </SetButton>
            )}
          </div>
        </div>
      )}

      {mode === 'autoconnect' && (
        <div className="ui-sg-row k-ext-auto-wrap">
          <div className="k-ext-settings">
            <div className="k-ext-steps">
              <div className="k-ext-step">
                <span className="k-ext-step__num">1</span>
                <div className="k-ext-step__body">
                  <b>{t('browser.engine.step1Title')}</b>
                  <p>{t('browser.engine.step1Body')}</p>
                  <div className="k-ext-url-box">
                    <code>{REMOTE_DEBUGGING_URL}</code>
                    <SetButton size="sm" variant="secondary" onClick={copyUrl}>
                      <Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />
                      {copied ? t('browser.engine.copied') : t('browser.engine.copyUrl')}
                    </SetButton>
                  </div>
                </div>
              </div>

              <div className="k-ext-step">
                <span className="k-ext-step__num">2</span>
                <div className="k-ext-step__body">
                  <b>{t('browser.engine.step2Title')}</b>
                  <p>{t('browser.engine.step2Body')}</p>
                </div>
                <div className="k-ext-step__acts">
                  <SetButton
                    size="sm"
                    variant="primary"
                    disabled={testing}
                    onClick={() => void testNow()}
                  >
                    {testing ? (
                      <>
                        <TurnDots phase="working" />
                        {t('browser.engine.testing')}
                      </>
                    ) : (
                      t('browser.engine.testConnection')
                    )}
                  </SetButton>
                  {connected && (
                    <SetButton size="sm" variant="secondary" onClick={() => void disconnect()}>
                      {t('browser.engine.disconnect')}
                    </SetButton>
                  )}
                </div>
              </div>
            </div>

            <div className="k-ext-banner" data-connected={connected || undefined}>
              <span className="k-ext-banner__text">
                {testing ? (
                  <TurnDots phase="working" />
                ) : connected ? (
                  <Icon icon={CheckmarkCircle02Icon} size={15} />
                ) : (
                  <Icon icon={InformationCircleIcon} size={15} />
                )}
                <span>
                  {connected
                    ? t('browser.engine.connectedSummary', {
                        browser: status.browserName ?? 'Chrome',
                        version: status.browserVersion ?? '',
                        port: status.port ?? '',
                      })
                    : status?.error
                      ? status.error
                      : readyPort !== null
                        ? t('browser.engine.readySummary', { port: readyPort })
                        : t('browser.engine.notReadySummary')}
                </span>
              </span>
              <SetButton
                size="sm"
                variant="secondary"
                disabled={testing}
                onClick={() => void refresh()}
              >
                {t('browser.engine.recheck')}
              </SetButton>
            </div>
          </div>
        </div>
      )}

      {remainingInstalledBrowsers.map((browser) => {
        const hostRegistered = status?.nativeHostBrowsers.includes(browser.name) ?? false
        const isLive = mode === 'autoconnect' && browser.devToolsActivePortFound
        const subText =
          mode === 'autoconnect'
            ? browser.devToolsActivePortFound
              ? t('browser.engine.portReady')
              : t('browser.engine.installed')
            : hostRegistered
              ? t('browser.engine.registeredWaiting')
              : t('browser.engine.notRegisteredWaiting')
        return (
          <div key={browser.id} className="ui-sg-row">
            <Thing
              mark={<BrowserMark browser={toSignInBrowserId(browser.id)} size={20} />}
              name={browser.name}
            >
              <ItemLine>
                <span className="k-ext-inline-meta">
                  <span className="k-ext-dot" data-live={isLive || undefined} />
                  <span>{subText}</span>
                </span>
              </ItemLine>
            </Thing>
            <span className="k-ext-muted-pill" data-live={isLive || undefined}>
              {mode === 'autoconnect'
                ? browser.devToolsActivePortFound
                  ? t('browser.engine.portReady')
                  : t('browser.engine.installed')
                : t('browser.engine.notOpen')}
            </span>
          </div>
        )
      })}

      <div className="k-ext-card-note">
        <Icon icon={InformationCircleIcon} size={14} />
        <span>{t('browser.engine.chromiumNote')}</span>
      </div>
    </>
  )
}

export function BrowserIsolateTabs({ label }: { label: string }) {
  const checked = useBrowserSettings().isolateTabs
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(next) => apply({ browser: { isolateTabs: next } })}
      />
    </>
  )
}

export function BrowserAutoTakeOver({ label }: { label: string }) {
  const checked = useBrowserSettings().autoTakeOverOnInteract
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(next) => apply({ browser: { autoTakeOverOnInteract: next } })}
      />
    </>
  )
}

export function BrowserIdleDetach({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useBrowserSettings().idleDetach
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSelect<BrowserIdleDetachMode>
        label={label}
        value={value}
        options={[
          { value: 'immediate', label: t('browser.externalSafety.idleDetach.immediate') },
          { value: '60s', label: t('browser.externalSafety.idleDetach.60s') },
          { value: '5m', label: t('browser.externalSafety.idleDetach.5m') },
          { value: 'manual', label: t('browser.externalSafety.idleDetach.manual') },
        ]}
        onChange={(next) => apply({ browser: { idleDetach: next } })}
      />
    </>
  )
}
