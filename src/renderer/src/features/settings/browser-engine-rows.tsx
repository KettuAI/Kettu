// Settings > Browser: engine selection (built-in vs Chrome 144+ direct vs extension),
// connection tester, detected Chromium browsers list, and external browser safety switches.

import { useCallback, useEffect, useState } from 'react'
import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  Globe02Icon,
  InformationCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  BrowserEngineMode,
  BrowserIdleDetachMode,
  ExternalBrowserStatus,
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
          { value: 'autoconnect', label: t('browser.engine.modes.autoconnect') },
          { value: 'extension', label: t('browser.engine.modes.extension') },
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
  const [copied, setCopied] = useState(false)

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

  const copyUrl = (): void => {
    void navigator.clipboard?.writeText(REMOTE_DEBUGGING_URL)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  const connected = status?.connected === true
  const readyPort = status?.port ?? null

  return (
    <div className="k-ext-settings">
      {mode === 'extension' && (
        <div className="k-ext-note">
          <Icon icon={InformationCircleIcon} size={15} />
          <span>{t('browser.engine.extensionComingSoon')}</span>
        </div>
      )}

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
        <SetButton size="sm" variant="secondary" disabled={testing} onClick={() => void refresh()}>
          {t('browser.engine.recheck')}
        </SetButton>
      </div>

      {status && status.detectedBrowsers.length > 0 && (
        <div className="k-ext-browsers" aria-label={t('browser.engine.detectedBrowsers')}>
          {status.detectedBrowsers.map((browser) => (
            <div key={browser.id} className="k-ext-browser-row">
              <span className="k-ext-browser-row__name">
                <Icon icon={Globe02Icon} size={15} />
                <span>{browser.name}</span>
              </span>
              <span
                className="k-ext-browser-row__badge"
                data-live={browser.devToolsActivePortFound || undefined}
              >
                <span
                  className="k-ext-dot"
                  data-live={browser.devToolsActivePortFound || undefined}
                />
                {browser.devToolsActivePortFound
                  ? t('browser.engine.portReady')
                  : browser.installed
                    ? t('browser.engine.installed')
                    : t('browser.engine.notInstalled')}
              </span>
            </div>
          ))}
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
