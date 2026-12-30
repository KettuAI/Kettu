// Settings > Browser: engine selection (built-in vs desktop extension vs Chrome 144+ direct),
// Native Messaging host registration, connected extension profile list, Chrome direct tester,
// installed Chromium browsers, and external browser safety switches.

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight01Icon,
  BookOpen01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Download04Icon,
  InformationCircleIcon,
  PuzzleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  browserExtensionDocsUrl,
  browserExtensionDownloadUrl,
  classifyExternalChromeError,
  filterRemainingInstalledBrowsers,
  type BrowserEngineMode,
  type BrowserIdleDetachMode,
  type ExternalBrowserStatus,
  type ExternalExtensionInstance,
  type ExternalExtensionPingResult,
} from '@shared/browser'
import {
  deriveBrowserExtensionUpdateOffer,
  type BrowserExtensionDownloadTarget,
} from '@shared/browser-extension-updates'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { SignInBrowserId } from '@shared/signins'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { copyOrTell } from '@renderer/lib/clipboard'
import { BrowserMark } from '@renderer/features/browser/sign-in-parts'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { errorMessage } from '@renderer/lib/host'
import {
  openBrowserExtensionUpdateDialog,
  useBrowserExtensionUpdatesStore,
} from '@renderer/stores/browser-extension-updates'
import { useHostScope } from '@renderer/stores/host-scope'
import { loadSources } from '@renderer/stores/sign-ins'
import {
  ControlError,
  LinkButton,
  Segmented,
  SetButton,
  SettingSelect,
  SettingSwitch,
} from './controls'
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
  if (/\barc\b/.test(lower)) return 'arc'
  if (lower.includes('chrome') || lower.includes('chromium')) return 'chrome'
  return null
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

function ExtensionProfileRow({
  inst,
  onSetDefault,
  onPingFailed,
  updateVersion,
  updateTarget,
}: {
  inst: ExternalExtensionInstance
  onSetDefault(instanceId: string): Promise<void>
  onPingFailed(): void
  updateVersion?: string | null
  updateTarget?: BrowserExtensionDownloadTarget
}) {
  const { t } = useTranslation('settings')
  const pingRefresh = useRefresh()
  const [ping, setPing] = useState<{ result: ExternalExtensionPingResult; seq: number } | null>(
    null,
  )

  const runPing = (): void => {
    void pingRefresh
      .run(() => window.kettu.browser.externalPingInstance(inst.instanceId))
      .then((res) => {
        setPing((prev) => ({ result: res, seq: (prev?.seq ?? 0) + 1 }))
        if (!res.ok) onPingFailed()
      })
      .catch((error: unknown) => {
        setPing((prev) => ({
          result: { ok: false, error: errorMessage(error) },
          seq: (prev?.seq ?? 0) + 1,
        }))
        onPingFailed()
      })
  }

  const turning = pingRefresh.phase === 'turning'
  const showDone = pingRefresh.phase === 'done' && ping !== null
  const buttonState = showDone ? (ping.result.ok ? 'ok' : 'err') : undefined
  const buttonIcon = showDone ? (
    <Icon icon={ping.result.ok ? Tick02Icon : Cancel01Icon} size={13} />
  ) : undefined
  const buttonLabel = showDone
    ? ping.result.ok && ping.result.latencyMs !== undefined
      ? t('browser.engine.pingOk', { ms: ping.result.latencyMs })
      : t('browser.engine.pingFailed')
    : t('browser.engine.ping')

  return (
    <div className="ui-sg-row">
      <Thing
        mark={
          <BrowserMark browser={toSignInBrowserId(inst.browserId ?? inst.browserName)} size={20} />
        }
        name={
          <span className="k-ext-row-title">
            <span className="truncate">
              {inst.browserName} · {inst.profileName}
            </span>
            {inst.isDefault && (
              <span className="k-ext-pill-badge">{t('browser.engine.defaultExternalTarget')}</span>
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
              {updateVersion && (
                <>
                  {' · '}
                  <button
                    type="button"
                    className="k-ext-inline-update-link"
                    onClick={() => openBrowserExtensionUpdateDialog(updateTarget)}
                  >
                    {t('browser.engine.inlineUpdateTo', { version: updateVersion })}
                  </button>
                </>
              )}
              {ping && (
                <>
                  {' · '}
                  <span
                    key={ping.seq}
                    className="k-ext-ping-meta"
                    data-ok={ping.result.ok ? 'true' : 'false'}
                    data-pending={turning ? 'true' : undefined}
                    data-fresh={!turning ? 'true' : undefined}
                  >
                    {ping.result.ok && ping.result.latencyMs !== undefined
                      ? t('browser.engine.pingOk', { ms: ping.result.latencyMs })
                      : t('browser.engine.pingFailed')}
                  </span>
                </>
              )}
            </span>
          </span>
        </ItemLine>
      </Thing>
      <div className="k-ext-step__acts">
        {!inst.isDefault && (
          <SetButton variant="secondary" onClick={() => void onSetDefault(inst.instanceId)}>
            {t('browser.engine.setDefault')}
          </SetButton>
        )}
        <SetButton
          variant="secondary"
          className="k-ext-test-btn"
          data-state={buttonState}
          loading={turning}
          icon={buttonIcon}
          onClick={runPing}
        >
          {buttonLabel}
        </SetButton>
      </div>
    </div>
  )
}

type ExtensionDownloadVariant = 'empty' | 'connected'

/** Official browser extension download, setup guide, and offline in-place update row. */
function ExtensionDownloadRow({
  variant,
  updateVersion,
  updateTarget,
  upToDateVersion,
}: {
  variant: ExtensionDownloadVariant
  updateVersion?: string | null
  updateTarget?: BrowserExtensionDownloadTarget
  upToDateVersion?: string | null
}) {
  const { t, i18n } = useTranslation('settings')
  const downloadUrl = browserExtensionDownloadUrl(i18n.language)
  const docsUrl = browserExtensionDocsUrl(i18n.language)
  const hasUpdate = variant === 'connected' && Boolean(updateVersion)
  const hint = hasUpdate
    ? t('browser.engine.extensionUpdateAvailableHint')
    : variant === 'connected'
      ? t('browser.engine.extensionDownloadConnectedHint')
      : t('browser.engine.extensionDownloadHint')
  return (
    <div className="ui-sg-row">
      <Thing
        mark={
          hasUpdate ? (
            <span className="k-ext-dl-icon">
              <Icon icon={PuzzleIcon} size={18} />
              <span className="k-ext-dl-icon__dot" aria-hidden="true" />
            </span>
          ) : (
            <Icon icon={PuzzleIcon} size={18} />
          )
        }
        name={
          <span className="k-ext-row-title">
            <span className="truncate">{t('browser.engine.extensionDownloadTitle')}</span>
            {hasUpdate && updateVersion ? (
              <span className="k-ext-pill-badge k-ext-pill-badge--mono">v{updateVersion}</span>
            ) : variant === 'connected' && upToDateVersion ? (
              <span className="k-ext-ver-tag">
                {t('browser.engine.extensionUpToDateVersion', { version: upToDateVersion })}
              </span>
            ) : null}
          </span>
        }
      >
        <ItemLine>{hint}</ItemLine>
      </Thing>
      <div className="k-ext-step__acts">
        <LinkButton href={docsUrl} variant="ghost" icon={<Icon icon={BookOpen01Icon} size={14} />}>
          {t('browser.engine.extensionSetupGuide')}
        </LinkButton>
        {hasUpdate && updateVersion ? (
          <SetButton
            variant="primary"
            icon={<Icon icon={Download04Icon} size={14} />}
            onClick={() => openBrowserExtensionUpdateDialog(updateTarget)}
          >
            {t('browser.engine.updateToVersion', { version: updateVersion })}
          </SetButton>
        ) : (
          <LinkButton
            href={downloadUrl}
            variant={variant === 'empty' ? 'primary' : 'secondary'}
            icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
          >
            {t('browser.engine.downloadExtension')}
          </LinkButton>
        )}
      </div>
    </div>
  )
}

export function BrowserExternalConnectionRow() {
  const { t } = useTranslation('settings')
  const mode = useBrowserSettings().defaultEngine
  const extUpdateStatus = useBrowserExtensionUpdatesStore((s) => s.status)
  const extOffer = deriveBrowserExtensionUpdateOffer(extUpdateStatus)
  const [status, setStatus] = useState<ExternalBrowserStatus | null>(null)
  const [testError, setTestError] = useState<string | null>(null)
  const probeSeq = useRef(0)
  const statusSeq = useRef(0)
  const mountedRef = useRef(true)
  const testRefresh = useRefresh()
  const registerRefresh = useRefresh()
  const recheckRefresh = useRefresh()
  const [copied, setCopied] = useState(false)

  const applyLatestStatus = useCallback((seq: number, next: ExternalBrowserStatus): void => {
    if (!mountedRef.current || statusSeq.current !== seq) return
    setStatus(next)
    setTestError(next.connected ? null : next.error)
  }, [])

  const refresh = useCallback(async () => {
    const seq = ++statusSeq.current
    try {
      const next = await window.kettu.browser.externalStatus()
      applyLatestStatus(seq, next)
    } catch {
      // Ignore transient probe failures.
    }
  }, [applyLatestStatus])

  useEffect(() => {
    mountedRef.current = true
    const mountSeq = probeSeq.current
    const initialStatusSeq = ++statusSeq.current
    void loadSources().catch(() => {})
    void window.kettu.browser
      .externalStatus()
      .then((next) => {
        if (!mountedRef.current || statusSeq.current !== initialStatusSeq) return
        setStatus(next)
        if (probeSeq.current === mountSeq) {
          setTestError(next.connected ? null : next.error)
        }
      })
      .catch(() => {})
    const reloadStatus = (): void => {
      const seq = ++statusSeq.current
      void window.kettu.browser
        .externalStatus()
        .then((next) => {
          if (!mountedRef.current || statusSeq.current !== seq) return
          setStatus(next)
          setTestError(next.connected ? null : next.error)
        })
        .catch(() => {})
    }
    const offExternal = window.kettu.browser.onExternalState(reloadStatus)
    const offExtUpdate = window.kettu.browser.onExtensionUpdateChanged(reloadStatus)
    return () => {
      mountedRef.current = false
      offExternal()
      offExtUpdate()
    }
  }, [])

  const testNow = (): void => {
    const seq = ++probeSeq.current
    const reqSeq = ++statusSeq.current
    setTestError(null)
    void testRefresh
      .run(() => window.kettu.browser.externalTest())
      .then((next) => {
        applyLatestStatus(reqSeq, next)
        if (probeSeq.current === seq) {
          setTestError(next.connected ? null : next.error)
        }
      })
      .catch((error: unknown) => {
        if (probeSeq.current === seq) {
          setTestError(errorMessage(error))
        }
      })
  }

  const disconnect = async (): Promise<void> => {
    probeSeq.current += 1
    setTestError(null)
    await window.kettu.browser.externalDisconnect()
    await refresh()
  }

  const registerHost = (): void => {
    const reqSeq = ++statusSeq.current
    void registerRefresh
      .run(() => window.kettu.browser.externalRegisterHost())
      .then((next) => applyLatestStatus(reqSeq, next))
      .catch(() => {})
  }

  const recheckStatus = (): void => {
    probeSeq.current += 1
    const reqSeq = ++statusSeq.current
    setTestError(null)
    void recheckRefresh
      .run(() => window.kettu.browser.externalStatus())
      .then((next) => applyLatestStatus(reqSeq, next))
      .catch(() => {})
  }

  const setDefaultInstance = async (instanceId: string): Promise<void> => {
    const reqSeq = ++statusSeq.current
    const next = await window.kettu.browser.externalSetDefaultInstance(instanceId)
    applyLatestStatus(reqSeq, next)
  }

  const copyUrl = (): void => {
    void copyOrTell(REMOTE_DEBUGGING_URL, () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    })
  }

  const testing = testRefresh.phase === 'turning'
  const registering = registerRefresh.phase === 'turning'
  const rechecking = recheckRefresh.phase === 'turning'
  const connected = status?.connected === true
  const readyPort = status?.port ?? null
  const errorCode = classifyExternalChromeError(testError)
  const localizedTestError = testError
    ? errorCode
      ? t(`browser.engine.errors.${errorCode}`)
      : t('browser.engine.errors.unknown', { detail: testError })
    : null
  const extInstances = status?.extensionInstances ?? []
  if (mode === 'builtin') return null
  const showExtension = mode === 'extension'
  const outdatedByInstance = new Map(
    (extUpdateStatus?.outdatedInstances ?? []).map((item) => [item.instanceId, item]),
  )
  const upToDateVersion =
    !extOffer && extUpdateStatus?.hasOfflineExtension
      ? (extUpdateStatus.latest?.version ?? null)
      : null

  // 仅列出尚未被活跃扩展实例代表的已安装浏览器，优先按结构化 browserId 归并去重。
  const remainingInstalledBrowsers = filterRemainingInstalledBrowsers(
    status?.detectedBrowsers ?? [],
    extInstances,
    showExtension,
  )

  return (
    <>
      {showExtension &&
        extInstances.map((inst) => {
          const outdated = outdatedByInstance.get(inst.instanceId)
          return (
            <ExtensionProfileRow
              key={inst.instanceId}
              inst={inst}
              onSetDefault={setDefaultInstance}
              onPingFailed={() => void refresh()}
              updateVersion={outdated && extOffer ? extOffer.version : null}
              updateTarget={outdated?.target}
            />
          )
        })}

      {showExtension && extInstances.length === 0 && (
        <>
          <ExtensionDownloadRow variant="empty" />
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
                <SetButton variant="secondary" loading={registering} onClick={registerHost}>
                  {t('browser.engine.registerHost')}
                </SetButton>
              ) : (
                <SetButton variant="secondary" loading={rechecking} onClick={recheckStatus}>
                  {t('browser.engine.recheck')}
                </SetButton>
              )}
            </div>
          </div>
        </>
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
                    <SetButton
                      size="sm"
                      variant="secondary"
                      icon={<Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />}
                      onClick={copyUrl}
                    >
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
                  <SetButton variant="primary" loading={testing} onClick={testNow}>
                    {t('browser.engine.testConnection')}
                  </SetButton>
                  {connected && (
                    <SetButton variant="secondary" onClick={() => void disconnect()}>
                      {t('browser.engine.disconnect')}
                    </SetButton>
                  )}
                </div>
              </div>
            </div>

            <div className="k-ext-banner" data-connected={connected || undefined}>
              <span className="k-ext-banner__text">
                <span className="inline-flex h-4.5 shrink-0 items-center" aria-hidden>
                  {testing ? (
                    <TurnDots phase="working" />
                  ) : connected ? (
                    <Icon icon={CheckmarkCircle02Icon} size={15} />
                  ) : (
                    <Icon icon={InformationCircleIcon} size={15} />
                  )}
                </span>
                <span className="min-w-0 leading-normal break-words">
                  {testing
                    ? t('browser.engine.testing')
                    : connected
                      ? t('browser.engine.connectedSummary', {
                          browser: status.browserName ?? 'Chrome',
                          version: status.browserVersion ?? '',
                          port: status.port ?? '',
                        })
                      : localizedTestError
                        ? localizedTestError
                        : readyPort !== null
                          ? t('browser.engine.readySummary', { port: readyPort })
                          : t('browser.engine.notReadySummary')}
                </span>
              </span>
              <SetButton
                variant="secondary"
                className="shrink-0"
                loading={rechecking}
                disabled={testing}
                onClick={recheckStatus}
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

      {showExtension && extInstances.length > 0 && (
        <ExtensionDownloadRow
          variant="connected"
          updateVersion={extOffer?.version ?? null}
          updateTarget={extOffer?.primaryTarget}
          upToDateVersion={upToDateVersion}
        />
      )}

      {showExtension && (
        <div className="k-ext-card-note">
          <span className="inline-flex h-4.5 shrink-0 items-center" aria-hidden>
            <Icon icon={InformationCircleIcon} size={14} />
          </span>
          <span className="min-w-0 leading-normal">{t('browser.engine.chromiumNote')}</span>
        </div>
      )}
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

export function BrowserAutoCloseTabs({ label }: { label: string }) {
  const checked = useBrowserSettings().autoCloseTabs
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={label}
        checked={checked}
        onChange={(next) => apply({ browser: { autoCloseTabs: next } })}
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
