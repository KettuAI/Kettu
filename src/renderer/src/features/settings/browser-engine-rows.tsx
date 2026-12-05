// Settings > Browser: engine selection (built-in vs desktop extension vs Chrome 144+ direct),
// Native Messaging host registration, connected extension profile list, Chrome direct tester,
// detected Chromium browsers, and external browser safety switches.

import { useCallback, useEffect, useState } from 'react'
import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  Globe02Icon,
  InformationCircleIcon,
  LinkSquare02Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  BrowserEngineMode,
  BrowserIdleDetachMode,
  ExternalBrowserStatus,
  ExternalExtensionPingResult,
} from '@shared/browser'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, Segmented, SetButton, SettingSelect, SettingSwitch } from './controls'
import { useApply } from './use-apply'
import '@renderer/features/browser/external-browser.css'

const REMOTE_DEBUGGING_URL = 'chrome://inspect/#remote-debugging'

const useBrowserSettings = () =>
  useHostScope().useSettingsStore((s) => s.settings.browser ?? DEFAULT_SETTINGS.browser)

export function BrowserDefaultEngine({ label }: { label: string }) {
  const { t } = useTranslation('settings')
  const value = useBrowserSettings().defaultEngine
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <Segmented<BrowserEngineMode>
        label={label}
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
    void window.kettu.browser
      .externalStatus()
      .then((next) => {
        if (active) setStatus(next)
      })
      .catch(() => {})
    return () => {
      active = false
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

  return (
    <div className="k-ext-settings">
      {showExtension && (
        <>
          {extInstances.length > 0 ? (
            <div className="k-ext-profiles">
              {extInstances.map((inst) => {
                const ping = pingResult[inst.instanceId]
                return (
                  <div key={inst.instanceId} className="k-ext-profile-row">
                    <div className="k-ext-profile-row__main">
                      <Icon icon={LinkSquare02Icon} size={16} />
                      <div className="k-ext-profile-row__info">
                        <div className="k-ext-profile-row__title">
                          <span className="truncate">
                            {inst.browserName} · {inst.profileName}
                          </span>
                          {inst.isDefault && (
                            <span className="k-ext-pill-badge">
                              {t('browser.engine.defaultExternalTarget')}
                            </span>
                          )}
                        </div>
                        <span className="k-ext-profile-row__meta">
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
                            <span>
                              ·{' '}
                              {ping.ok && ping.latencyMs !== undefined
                                ? t('browser.engine.pingOk', { ms: ping.latencyMs })
                                : t('browser.engine.pingFailed')}
                            </span>
                          )}
                        </span>
                      </div>
                    </div>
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
            </div>
          ) : (
            <div
              className="k-ext-banner"
              data-connected={status?.nativeHostRegistered || undefined}
            >
              <span className="k-ext-banner__text">
                {registering ? (
                  <TurnDots phase="working" />
                ) : status?.nativeHostRegistered ? (
                  <Icon icon={CheckmarkCircle02Icon} size={15} />
                ) : (
                  <Icon icon={InformationCircleIcon} size={15} />
                )}
                <span>
                  {status?.nativeHostRegistered
                    ? t('browser.engine.nativeHostReady', {
                        browsers: status.nativeHostBrowsers.join(', '),
                      })
                    : t('browser.engine.nativeHostMissing')}
                </span>
              </span>
              <div className="k-ext-step__acts">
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
                <SetButton size="sm" variant="secondary" onClick={() => void refresh()}>
                  {t('browser.engine.recheck')}
                </SetButton>
              </div>
            </div>
          )}

          {extInstances.length === 0 && (
            <div className="k-ext-note">
              <Icon icon={InformationCircleIcon} size={15} />
              <span>
                {t('browser.engine.extensionNotConnected')} {t('browser.engine.unpackedHint')}
              </span>
            </div>
          )}
        </>
      )}

      {mode === 'autoconnect' && (
        <>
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
        </>
      )}

      {status && status.detectedBrowsers.length > 0 && (
        <div className="k-ext-browsers" aria-label={t('browser.engine.detectedBrowsers')}>
          {status.detectedBrowsers.map((browser) => {
            const hostRegistered = status.nativeHostBrowsers.includes(browser.name)
            const live =
              mode === 'autoconnect'
                ? browser.devToolsActivePortFound
                : hostRegistered && browser.installed
            return (
              <div key={browser.id} className="k-ext-browser-row">
                <span className="k-ext-browser-row__name">
                  <Icon icon={Globe02Icon} size={15} />
                  <span>{browser.name}</span>
                </span>
                <span className="k-ext-browser-row__badge" data-live={live || undefined}>
                  <span className="k-ext-dot" data-live={live || undefined} />
                  {mode === 'autoconnect'
                    ? browser.devToolsActivePortFound
                      ? t('browser.engine.portReady')
                      : browser.installed
                        ? t('browser.engine.installed')
                        : t('browser.engine.notInstalled')
                    : hostRegistered
                      ? t('browser.engine.notOpen')
                      : browser.installed
                        ? t('browser.engine.installed')
                        : t('browser.engine.notInstalled')}
                </span>
              </div>
            )
          })}
        </div>
      )}

      <div className="k-ext-note">
        <Icon icon={InformationCircleIcon} size={14} />
        <span>{t('browser.engine.chromiumNote')}</span>
      </div>
    </div>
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
