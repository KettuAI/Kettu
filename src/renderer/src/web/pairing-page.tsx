import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  CancelCircleIcon,
  ComputerIcon,
  RefreshIcon,
  Shield01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { PairingPayload } from '@shared/remote/pairing'
import { DEFAULT_SHORT_PAIRING_BASE } from '@shared/remote/short-pairing'
import type { PairProgress } from '@shared/remote/pair'
import { BrandIcon } from '@renderer/components/brand'
import { SystemLogo } from '@renderer/components/system-logo'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { Button } from '@renderer/components/ui/button'
import { Field, FieldError, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { cn } from '@renderer/lib/utils'
import {
  canRetryDiscoveryFailure,
  platformDisplayName,
  platformLogoName,
  type DiscoveryPairProgress,
  type HostedDiscoveredHost,
  type HostedDiscoveredHosts,
} from './hosted/discovery'
import {
  initialPairingState,
  linkPairingCopyKeys,
  PairingController,
  pairingLocationKey,
  shortCodeRedeemerFor,
  type ActiveDiscoveryPairing,
  type DiscoveryPairController,
  type PairingStateSnapshot,
} from './pairing-controller'
import { RefreshCacheButton, RefreshCacheFooter } from './refresh-cache-action'

export type { ActiveDiscoveryPairing, DiscoveryPairController }

export type PairingNotice = 'removed' | null

/** Account-backed computer discovery and one-click pairing for the hosted web client. */
export interface HostedAccountDiscovery {
  list(signal?: AbortSignal): Promise<HostedDiscoveredHosts>
  pair(
    host: HostedDiscoveredHost,
    progress: (state: DiscoveryPairProgress) => void,
  ): DiscoveryPairController
}

/** What the hosted client adds to the page: who is signed in, discovery, and a way back. */
export interface HostedPairing {
  email: string
  onSwitchAccount(): void
  /** Back to the host shown before, when there is one. */
  onBack: (() => void) | null
  /** Account service origin used to redeem 8-character short pairing codes. */
  accountBase?: string
  /** Lists online computers of the signed-in account and pairs without a link. */
  discovery?: HostedAccountDiscovery
}

/** 自建中继网页客户端的免账号发现配置：通过输入当前中继的访问密钥列出在线电脑并一键配对。 */
export interface OwnRelayPairing {
  /** 当前浏览器会话是否已填入访问密钥。 */
  hasKey: boolean
  /** 校验并保存用户输入的访问密钥或完整自建中继链接，失败返回错误原因。 */
  onSubmitKey(raw: string): 'invalid' | 'other_relay' | null
  /** 清除当前会话保存的访问密钥。 */
  onClearKey(): void
  /** 使用当前会话密钥列出在线电脑并发起 6 位码发现配对。 */
  discovery: HostedAccountDiscovery
}

/**
 * The page an unpaired browser shows: on the hosted client it lists the signed-in account's online
 * computers for one-click pairing with six-digit code confirmation, with the pairing link field as
 * a secondary option; on a self-hosted relay supporting `hosts` it offers access-key discovery;
 * elsewhere it shows the link field directly. A code in the page's own address starts at once.
 */
export function PairingPage({
  initial,
  notice,
  deviceName,
  hosted,
  ownRelay,
  onBack = null,
  onPair,
}: {
  initial: PairingPayload | null
  notice: PairingNotice
  deviceName: string
  hosted?: HostedPairing
  ownRelay?: OwnRelayPairing
  /** On a relay's own page, back to the computer shown before, when there is one. */
  onBack?: (() => void) | null
  onPair(
    payload: PairingPayload,
    progress: (state: PairProgress) => void,
    signal?: AbortSignal,
  ): Promise<boolean>
}) {
  const [pairing, setPairing] = useState<PairingStateSnapshot>(() => initialPairingState(initial))
  const [initialLocationKey] = useState<string | undefined>(() =>
    typeof window !== 'undefined' ? pairingLocationKey(window.location) : undefined,
  )
  const [discovered, setDiscovered] = useState<HostedDiscoveredHosts | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [ownKeyDraft, setOwnKeyDraft] = useState('')
  const [ownKeyError, setOwnKeyError] = useState<'invalid' | 'other_relay' | null>(null)
  const [ownHasKey, setOwnHasKey] = useState(() => ownRelay?.hasKey === true)

  const mounted = useRef(true)
  const listRun = useRef(0)
  const listAbort = useRef<AbortController | null>(null)
  const controllerRef = useRef<PairingController | null>(null)

  const discovery = hosted?.discovery ?? (ownRelay && ownHasKey ? ownRelay.discovery : undefined)
  const { link, invalid, progress, added, linkOpen, discoveryPairing } = pairing
  const linkBusy = added || progress?.state === 'connecting' || progress?.state === 'waiting'
  const discoveryBusy = discoveryPairing !== null

  const loadHosts = useCallback(async (): Promise<void> => {
    if (!discovery) return
    listAbort.current?.abort()
    const controller = new AbortController()
    listAbort.current = controller
    const run = ++listRun.current
    try {
      const next = await discovery.list(controller.signal)
      if (!mounted.current || run !== listRun.current || controller.signal.aborted) return
      setDiscovered(next)
    } catch {
      if (!mounted.current || run !== listRun.current || controller.signal.aborted) return
      setDiscovered({ state: 'unavailable' })
    } finally {
      if (mounted.current && run === listRun.current) setRefreshing(false)
    }
  }, [discovery])

  const refreshHosts = useCallback((): void => {
    if (!discovery) return
    setRefreshing(true)
    void loadHosts()
  }, [discovery, loadHosts])

  const hostedAccountBase = hosted ? hosted.accountBase || DEFAULT_SHORT_PAIRING_BASE : null
  const callbacksRef = useRef({ onPair, discovery, refreshHosts })

  useEffect(() => {
    callbacksRef.current = { onPair, discovery, refreshHosts }
  })

  useEffect(() => {
    mounted.current = true
    const redeemShortCode = shortCodeRedeemerFor(hostedAccountBase)
    const controller = new PairingController({
      initial,
      initialKey: initialLocationKey,
      onPair: (payload, report, signal) => callbacksRef.current.onPair(payload, report, signal),
      ...(redeemShortCode ? { redeemShortCode } : {}),
      pairDiscovery: (host, report) => {
        const active = callbacksRef.current.discovery
        if (!active) {
          return { confirm: () => {}, cancel: () => {}, done: Promise.resolve(false) }
        }
        return active.pair(host, report)
      },
      onRefreshHosts: () => callbacksRef.current.refreshHosts(),
      onChange: (next) => {
        if (mounted.current) setPairing(next)
      },
    })
    controllerRef.current = controller
    controller.start()
    return () => {
      mounted.current = false
      listAbort.current?.abort()
      controller.dispose()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [initial, initialLocationKey, hostedAccountBase])

  useEffect(() => {
    if (!discovery || initial) return
    listAbort.current?.abort()
    const controller = new AbortController()
    listAbort.current = controller
    const run = ++listRun.current
    void discovery
      .list(controller.signal)
      .then(
        (next) => {
          if (mounted.current && run === listRun.current && !controller.signal.aborted) {
            setDiscovered(next)
          }
        },
        () => {
          if (mounted.current && run === listRun.current && !controller.signal.aborted) {
            setDiscovered({ state: 'unavailable' })
          }
        },
      )
      .finally(() => {
        if (mounted.current && run === listRun.current) setRefreshing(false)
      })
    return () => controller.abort()
  }, [discovery, initial])

  useEffect(() => {
    if (!discovery || linkBusy || discoveryBusy) return
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void loadHosts()
    }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [discovery, linkBusy, discoveryBusy, loadHosts])

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    controllerRef.current?.submitLink()
  }

  const submitOwnKey = (event: FormEvent): void => {
    event.preventDefault()
    if (!ownRelay) return
    const err = ownRelay.onSubmitKey(ownKeyDraft)
    if (err) {
      setOwnKeyError(err)
      return
    }
    setOwnKeyError(null)
    setOwnKeyDraft('')
    setDiscovered(null)
    setOwnHasKey(true)
  }

  const clearOwnKey = (): void => {
    ownRelay?.onClearKey()
    listAbort.current?.abort()
    setOwnHasKey(false)
    setOwnKeyError(null)
    setDiscovered(null)
  }

  return (
    <PairingView
      notice={notice}
      deviceName={deviceName}
      hosted={hosted}
      ownRelay={
        ownRelay
          ? {
              hasKey: ownHasKey,
              keyDraft: ownKeyDraft,
              keyError: ownKeyError,
              onKeyDraft: (next) => {
                setOwnKeyDraft(next)
                if (ownKeyError) setOwnKeyError(null)
              },
              onSubmitKey: submitOwnKey,
              onClearKey: clearOwnKey,
            }
          : undefined
      }
      onBack={onBack}
      progress={progress}
      added={added}
      link={link}
      invalid={invalid}
      linkOpen={linkOpen || progress?.state === 'failed' || invalid}
      discovered={discovered}
      refreshing={refreshing || (discovery !== undefined && discovered === null)}
      discoveryPairing={discoveryPairing}
      onLink={(next) => controllerRef.current?.setLink(next)}
      onToggleLink={() => controllerRef.current?.toggleLink()}
      onRefresh={refreshHosts}
      onSelectHost={(host) => controllerRef.current?.startDiscovery(host)}
      onConfirmDiscovery={() => controllerRef.current?.confirmDiscovery()}
      onCancelDiscovery={() => controllerRef.current?.cancelDiscovery()}
      onRetryDiscovery={() => controllerRef.current?.retryDiscovery()}
      onSubmit={submit}
    />
  )
}

export interface OwnRelayPairingViewProps {
  hasKey: boolean
  keyDraft: string
  keyError: 'invalid' | 'other_relay' | null
  onKeyDraft(value: string): void
  onSubmitKey(event: FormEvent): void
  onClearKey(): void
}

/** The pairing page in one of its states. */
export function PairingView({
  notice,
  deviceName,
  hosted,
  ownRelay,
  onBack = null,
  progress,
  added,
  link,
  invalid,
  linkOpen = false,
  discovered = null,
  refreshing = false,
  discoveryPairing = null,
  onLink,
  onToggleLink,
  onRefresh,
  onSelectHost,
  onConfirmDiscovery,
  onCancelDiscovery,
  onRetryDiscovery,
  onRefreshCache,
  onSubmit,
}: {
  notice: PairingNotice
  deviceName: string
  hosted?: HostedPairing
  ownRelay?: OwnRelayPairingViewProps
  onBack?: (() => void) | null
  progress: PairProgress | null
  added: boolean
  link: string
  invalid: boolean
  linkOpen?: boolean
  discovered?: HostedDiscoveredHosts | null
  refreshing?: boolean
  discoveryPairing?: ActiveDiscoveryPairing | null
  onLink(link: string): void
  onToggleLink?(): void
  onRefresh?(): void
  onSelectHost?(host: HostedDiscoveredHost): void
  onConfirmDiscovery?(): void
  onCancelDiscovery?(): void
  onRetryDiscovery?(): void
  onRefreshCache?: () => Promise<void> | void
  onSubmit(event: FormEvent): void
}) {
  const { t } = useTranslation('web')
  const copy = linkPairingCopyKeys(Boolean(hosted))
  const hasDiscovery = hosted?.discovery !== undefined || ownRelay !== undefined
  const linkBusy = added || progress?.state === 'connecting' || progress?.state === 'waiting'
  const backAction = hosted?.onBack ?? onBack

  return (
    <main className="flex min-h-dvh items-center justify-center bg-app px-5 py-10 text-primary">
      <div className="flex w-full max-w-[calc(24rem*var(--ui-scale))] flex-col gap-6">
        <div className="flex flex-col items-start gap-4">
          <BrandIcon size={48} />
          <h1 className="text-xl font-semibold">
            {discoveryPairing
              ? t('pair.account.pair.title', { name: discoveryPairing.host.name })
              : t('pair.title')}
          </h1>
          {!discoveryPairing && (
            <p className="text-sm text-secondary">
              {t(hosted ? 'pair.introHosted' : ownRelay ? 'pair.introOwnRelay' : 'pair.intro')}
            </p>
          )}
        </div>

        {notice === 'removed' && !progress && !discoveryPairing && (
          <Alert variant="warning">
            <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.9} aria-hidden />
            <AlertDescription>{t('pair.removed')}</AlertDescription>
          </Alert>
        )}

        {discoveryPairing ? (
          <DiscoveryPairPanel
            pairing={discoveryPairing}
            deviceName={deviceName}
            onConfirm={onConfirmDiscovery}
            onCancel={onCancelDiscovery}
            onRetry={onRetryDiscovery}
            onRefreshCache={onRefreshCache}
          />
        ) : linkBusy ? (
          !added && progress?.state === 'waiting' && progress.code ? (
            <div className="flex flex-col gap-4 rounded-xl bg-card p-4 shadow-card">
              <div
                role="img"
                aria-label={t('pair.account.codeLabel', {
                  code: [...progress.code].join(' '),
                })}
                className="flex min-h-18 items-center justify-center gap-3 rounded-xl bg-subtle px-4 py-3 font-mono text-3xl font-medium tracking-[0.08em] text-primary tabular-nums select-none"
              >
                <span aria-hidden>{progress.code.slice(0, 3)}</span>
                <span aria-hidden>{progress.code.slice(3)}</span>
              </div>
              <div className="flex items-start gap-3">
                <Spinner className="mt-0.5" />
                <div className="flex flex-col gap-1 text-sm" aria-live="polite">
                  <span className="font-medium">{t('pair.waiting')}</span>
                  <span className="text-secondary">
                    {t('pair.waitingCodeHint', { name: deviceName })}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-3 rounded-xl bg-card px-4 py-3.5 shadow-card">
              <Spinner className="mt-0.5" />
              <div className="flex flex-col gap-1 text-sm" aria-live="polite">
                {added ? (
                  <span>{t('pair.added')}</span>
                ) : progress?.state === 'waiting' ? (
                  <>
                    <span className="font-medium">{t('pair.waiting')}</span>
                    <span className="text-secondary">
                      {t('pair.waitingHint', { name: deviceName })}
                    </span>
                  </>
                ) : (
                  <span>{t('pair.connecting')}</span>
                )}
              </div>
            </div>
          )
        ) : hasDiscovery ? (
          <div className="flex flex-col gap-5">
            {ownRelay && !ownRelay.hasKey ? (
              <OwnRelayKeyCard
                draft={ownRelay.keyDraft}
                error={ownRelay.keyError}
                onDraft={ownRelay.onKeyDraft}
                onSubmit={ownRelay.onSubmitKey}
              />
            ) : (
              <AccountHostsSection
                discovered={discovered}
                refreshing={refreshing}
                ownRelayMode={Boolean(ownRelay)}
                onRefresh={onRefresh}
                onSelect={onSelectHost}
                onSwitchAccount={hosted?.onSwitchAccount}
                onClearOwnKey={ownRelay?.onClearKey}
              />
            )}

            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  aria-expanded={linkOpen}
                  onClick={onToggleLink}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-secondary transition-colors hover:text-primary"
                >
                  <span>{t(copy.toggle)}</span>
                  <HugeiconsIcon
                    icon={linkOpen ? ArrowUp01Icon : ArrowDown01Icon}
                    size={14}
                    strokeWidth={1.9}
                    aria-hidden
                  />
                </button>
                {backAction && (
                  <Button type="button" variant="ghost" size="sm" onClick={backAction}>
                    {t('pair.back')}
                  </Button>
                )}
              </div>

              {linkOpen && (
                <LinkPairingForm
                  hosted={Boolean(hosted)}
                  progress={progress}
                  link={link}
                  invalid={invalid}
                  onRefreshCache={onRefreshCache}
                  onLink={onLink}
                  onSubmit={onSubmit}
                />
              )}
            </div>
          </div>
        ) : (
          <LinkPairingForm
            hosted={Boolean(hosted)}
            progress={progress}
            link={link}
            invalid={invalid}
            onBack={backAction ?? undefined}
            onRefreshCache={onRefreshCache}
            onLink={onLink}
            onSubmit={onSubmit}
          />
        )}

        {linkBusy && !added && !discoveryPairing && onBack && (
          <Button type="button" variant="ghost" size="sm" className="self-start" onClick={onBack}>
            {t('pair.back')}
          </Button>
        )}

        {hosted && (
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-secondary">
            <span>{t('hosted.account', { email: hosted.email })}</span>
            <Button
              variant="link"
              size="xs"
              className="h-auto p-0"
              onClick={hosted.onSwitchAccount}
            >
              {t('hosted.switchAccount')}
            </Button>
          </p>
        )}

        <RefreshCacheFooter onRefresh={onRefreshCache} />

        <InsecureNote />
      </div>
    </main>
  )
}

function PlatformIcon({ platform }: { platform: string }) {
  const logo = platformLogoName(platform)
  return (
    <span
      aria-hidden
      className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-subtle text-secondary"
    >
      {logo ? (
        <SystemLogo name={logo} className="size-4" />
      ) : (
        <HugeiconsIcon icon={ComputerIcon} size={16} strokeWidth={1.9} />
      )}
    </span>
  )
}

function OwnRelayKeyCard({
  draft,
  error,
  onDraft,
  onSubmit,
}: {
  draft: string
  error: 'invalid' | 'other_relay' | null
  onDraft(value: string): void
  onSubmit(event: FormEvent): void
}) {
  const { t } = useTranslation('web')
  return (
    <ProtectedSurface surface="secret-entry" elevated>
      <form className="flex flex-col gap-3 rounded-xl bg-card p-4 shadow-card" onSubmit={onSubmit}>
        <Field data-invalid={error !== null || undefined}>
          <FieldLabel htmlFor="own-relay-key">{t('pair.ownRelay.keyLabel')}</FieldLabel>
          <Input
            id="own-relay-key"
            type="password"
            value={draft}
            onChange={(event) => onDraft(event.target.value)}
            placeholder={t('pair.ownRelay.keyPlaceholder')}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={error !== null || undefined}
          />
          {error && <FieldError>{t(`pair.ownRelay.error.${error}`)}</FieldError>}
        </Field>
        <p className="text-xs text-secondary">{t('pair.ownRelay.keyHint')}</p>
        <div>
          <Button type="submit" size="sm" disabled={draft.trim() === ''}>
            {t('pair.ownRelay.find')}
          </Button>
        </div>
      </form>
    </ProtectedSurface>
  )
}

function AccountHostsSection({
  discovered,
  refreshing,
  ownRelayMode = false,
  onRefresh,
  onSelect,
  onSwitchAccount,
  onClearOwnKey,
}: {
  discovered: HostedDiscoveredHosts | null
  refreshing: boolean
  ownRelayMode?: boolean
  onRefresh?(): void
  onSelect?(host: HostedDiscoveredHost): void
  onSwitchAccount?(): void
  onClearOwnKey?(): void
}) {
  const { t } = useTranslation('web')

  return (
    <section aria-labelledby="account-hosts-heading" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id="account-hosts-heading" className="text-xs font-medium text-secondary">
          {t(ownRelayMode ? 'pair.ownRelay.heading' : 'pair.account.heading')}
        </h2>
        <div className="flex items-center gap-1">
          {ownRelayMode && onClearOwnKey && (
            <Button type="button" variant="ghost" size="xs" onClick={onClearOwnKey}>
              {t('pair.ownRelay.changeKey')}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('pair.account.refresh')}
            disabled={refreshing}
            onClick={onRefresh}
          >
            <HugeiconsIcon
              icon={RefreshIcon}
              size={14}
              strokeWidth={1.9}
              aria-hidden
              className={cn(refreshing && 'animate-spin')}
            />
          </Button>
        </div>
      </div>

      <div className="rounded-xl bg-card shadow-card">
        {discovered === null ? (
          <div className="divide-y divide-border-subtle" aria-busy="true">
            {[0, 1].map((row) => (
              <div key={row} className="flex items-center gap-3 px-4 py-3">
                <Skeleton className="size-8 shrink-0 rounded-lg" />
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-28" />
                  <Skeleton className="h-3 w-16" />
                </div>
                <Skeleton className="h-7 w-16 rounded-lg" />
              </div>
            ))}
          </div>
        ) : discovered.state === 'ok' && discovered.hosts.length > 0 ? (
          <ul className="divide-y divide-border-subtle">
            {discovered.hosts.map((host) => (
              <li key={host.relayId} className="flex items-center gap-3 px-4 py-3">
                <PlatformIcon platform={host.platform} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-primary">{host.name}</div>
                  <div className="truncate text-xs text-secondary">
                    {platformDisplayName(host.platform)}
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  aria-label={t('pair.account.connectTo', { name: host.name })}
                  onClick={() => onSelect?.(host)}
                >
                  {t('pair.account.connect')}
                </Button>
              </li>
            ))}
          </ul>
        ) : discovered.state === 'unavailable' ? (
          <div className="flex flex-col items-start gap-3 px-4 py-4">
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium text-primary">
                {t(
                  ownRelayMode
                    ? 'pair.ownRelay.unavailable.title'
                    : 'pair.account.unavailable.title',
                )}
              </p>
              <p className="text-xs text-secondary">
                {t(
                  ownRelayMode ? 'pair.ownRelay.unavailable.body' : 'pair.account.unavailable.body',
                )}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={refreshing}
              onClick={onRefresh}
            >
              {t('pair.again')}
            </Button>
          </div>
        ) : discovered.state === 'signed_out' ? (
          <div className="flex flex-col items-start gap-3 px-4 py-4">
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium text-primary">
                {t(
                  ownRelayMode ? 'pair.ownRelay.keyRefused.title' : 'pair.account.signedOut.title',
                )}
              </p>
              <p className="text-xs text-secondary">
                {t(ownRelayMode ? 'pair.ownRelay.keyRefused.body' : 'pair.account.signedOut.body')}
              </p>
            </div>
            {ownRelayMode && onClearOwnKey ? (
              <Button type="button" size="sm" variant="secondary" onClick={onClearOwnKey}>
                {t('pair.ownRelay.changeKey')}
              </Button>
            ) : (
              onSwitchAccount && (
                <Button type="button" size="sm" variant="secondary" onClick={onSwitchAccount}>
                  {t('hosted.signIn.button')}
                </Button>
              )
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-1 px-4 py-4">
            <p className="text-sm font-medium text-primary">
              {t(ownRelayMode ? 'pair.ownRelay.empty.title' : 'pair.account.empty.title')}
            </p>
            <p className="text-xs text-secondary">
              {t(ownRelayMode ? 'pair.ownRelay.empty.body' : 'pair.account.empty.body')}
            </p>
          </div>
        )}
      </div>
    </section>
  )
}

function DiscoveryPairPanel({
  pairing,
  deviceName,
  onConfirm,
  onCancel,
  onRetry,
  onRefreshCache,
}: {
  pairing: ActiveDiscoveryPairing
  deviceName: string
  onConfirm?(): void
  onCancel?(): void
  onRetry?(): void
  onRefreshCache?: () => Promise<void> | void
}) {
  const { t } = useTranslation('web')
  const { host, progress, added } = pairing

  if (added) {
    return (
      <div className="flex items-start gap-3 rounded-xl bg-card px-4 py-3.5 shadow-card">
        <Spinner className="mt-0.5" />
        <span className="text-sm" aria-live="polite">
          {t('pair.added')}
        </span>
      </div>
    )
  }

  if (progress.state === 'failed') {
    return (
      <div className="flex flex-col gap-4">
        <Alert variant="error">
          <HugeiconsIcon icon={CancelCircleIcon} strokeWidth={1.9} aria-hidden />
          <AlertDescription>
            {t(`pair.account.failed.${progress.reason}`, { name: host.name })}
          </AlertDescription>
        </Alert>
        <div className="flex flex-wrap gap-2">
          {progress.reason === 'update_client' && (
            <RefreshCacheButton variant="default" size="default" onRefresh={onRefreshCache} />
          )}
          {canRetryDiscoveryFailure(progress.reason) && (
            <Button type="button" onClick={onRetry}>
              {t('pair.again')}
            </Button>
          )}
          <Button type="button" variant="ghost" onClick={onCancel}>
            {t('pair.back')}
          </Button>
        </div>
      </div>
    )
  }

  const code = progress.state === 'compare' ? progress.code : null
  const matched = progress.state === 'compare' && progress.matched

  return (
    <div className="flex flex-col gap-4 rounded-xl bg-card p-4 shadow-card">
      {code === null ? (
        <div className="flex min-h-18 items-center justify-center rounded-xl bg-subtle text-secondary">
          <Spinner />
        </div>
      ) : (
        <div
          role="img"
          aria-label={t('pair.account.codeLabel', { code: [...code].join(' ') })}
          className="flex min-h-18 items-center justify-center gap-3 rounded-xl bg-subtle px-4 py-3 font-mono text-3xl font-medium tracking-[0.08em] text-primary tabular-nums select-none"
        >
          <span aria-hidden>{code.slice(0, 3)}</span>
          <span aria-hidden>{code.slice(3)}</span>
        </div>
      )}

      <div className="flex flex-col gap-1.5 text-sm" aria-live="polite">
        {progress.state === 'connecting' ? (
          <>
            <span className="font-medium">
              {t('pair.account.pair.connecting', { name: host.name })}
            </span>
            <span className="text-secondary">
              {t('pair.account.pair.intro', { name: host.name })}
            </span>
          </>
        ) : matched ? (
          <>
            <span className="inline-flex items-center gap-2 font-medium">
              <Spinner />
              {t('pair.account.pair.waiting', { name: host.name })}
            </span>
            <span className="text-secondary">
              {t('pair.account.pair.matched', { name: host.name, device: deviceName })}
            </span>
          </>
        ) : (
          <>
            <span className="font-medium">{t('pair.account.pair.check', { name: host.name })}</span>
            <span className="text-secondary">{t('pair.account.pair.differs')}</span>
          </>
        )}
      </div>

      <div className="flex gap-2">
        {!matched && (
          <Button type="button" disabled={code === null} onClick={onConfirm}>
            {t('pair.account.pair.match')}
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('pair.cancel')}
        </Button>
      </div>
    </div>
  )
}

function LinkPairingForm({
  hosted,
  progress,
  link,
  invalid,
  onBack,
  onRefreshCache,
  onLink,
  onSubmit,
}: {
  hosted: boolean
  progress: PairProgress | null
  link: string
  invalid: boolean
  onBack?: () => void
  onRefreshCache?: () => Promise<void> | void
  onLink(link: string): void
  onSubmit(event: FormEvent): void
}) {
  const { t } = useTranslation('web')
  const copy = linkPairingCopyKeys(hosted)
  return (
    <form className="flex flex-col gap-3" onSubmit={onSubmit}>
      {progress?.state === 'failed' && (
        <Alert variant="error">
          <HugeiconsIcon icon={CancelCircleIcon} strokeWidth={1.9} aria-hidden />
          <AlertDescription>{t(`pair.failed.${progress.reason}`)}</AlertDescription>
        </Alert>
      )}
      <Field data-invalid={invalid || undefined}>
        <FieldLabel htmlFor="pairing-link">{t(copy.label)}</FieldLabel>
        <Input
          id="pairing-link"
          value={link}
          onChange={(event) => onLink(event.target.value)}
          placeholder={t(copy.placeholder)}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={invalid || undefined}
        />
        {invalid && <FieldError>{t(copy.invalid)}</FieldError>}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={link.trim() === ''}>
          {progress?.state === 'failed' ? t('pair.again') : t('pair.submit')}
        </Button>
        {progress?.state === 'failed' && progress.reason === 'update_client' && (
          <RefreshCacheButton variant="secondary" size="default" onRefresh={onRefreshCache} />
        )}
        {onBack && (
          <Button type="button" variant="ghost" onClick={onBack}>
            {t('pair.back')}
          </Button>
        )}
      </div>
    </form>
  )
}

/** On a page opened over plain http, what that leaves open; nothing on https or localhost. */
export function InsecureNote({ className }: { className?: string }) {
  const { t } = useTranslation('web')
  if (typeof window === 'undefined' || window.isSecureContext) return null
  return (
    <Alert variant="warning" className={className}>
      <HugeiconsIcon icon={Shield01Icon} strokeWidth={1.9} aria-hidden />
      <AlertTitle>{t('insecure.title')}</AlertTitle>
      <AlertDescription>{t('insecure.body')}</AlertDescription>
    </Alert>
  )
}
