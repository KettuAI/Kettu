import { useState, type ReactNode } from 'react'
import {
  ArrowRight01Icon,
  Clock01Icon,
  GithubIcon,
  InformationCircleIcon,
  NewTwitterIcon,
  RefreshIcon,
  Tick02Icon,
  WechatIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AppInfo } from '@shared/ipc'
import type { SettingsFile } from '@shared/settings'
import { deriveAboutUpdatesSummary, isSameReleaseVersion, type UpdateStatus } from '@shared/updates'
import { Icon } from '@renderer/components/affect/app-shell'
import { BrandIcon } from '@renderer/components/brand'
import { useRefresh } from '@renderer/components/refresh'
import { mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { isWeb, webMode, webVersion } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { useFleetCombinedView } from '@renderer/stores/fleet-updates'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  checkForUpdates,
  openReleaseNotes,
  restartToUpdate,
  useIsLocalBetaBuild,
  useUpdatesStore,
  type ReleaseNotesContext,
} from '@renderer/stores/updates'
import { openSettings } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { AboutStarButton } from '@renderer/features/github-star/star-prompts'
import {
  BetaChannelPill,
  BetaVerificationWell,
} from '@renderer/features/updates/beta-verification-well'
import { AboutCrossHostBanner } from '@renderer/features/updates/fleet-update-card'
import { toast } from '@renderer/components/ui/toast'
import { refreshWebCache } from '@renderer/web/cache-refresh'
import {
  ControlError,
  CopyAction,
  LinkButton,
  LoadingDots,
  Segmented,
  SetButton,
  SettingSelect,
  SettingSwitch,
  Skel,
} from './controls'
import { BlockLine, FlashMark, PageHeader, RowText } from './rows'
import { useApply } from './use-apply'
import { useCloudOffHere } from './use-cloud-off-here'
import { useGitHubOnly } from './use-github-only'

const SOURCE_URL = 'https://github.com/KettuAI/Kettu'
const NEW_ISSUE_URL = `${SOURCE_URL}/issues/new/choose`
const CONTACT_EMAIL = 'hello@kettu.sh'
const X_URL = 'https://x.com/KettuAI'
// The group's QR code expires weekly, so it lives on the website, replaced there without a release.
const WECHAT_URL = 'https://www.kettu.sh/community/'
const WECHAT_URL_ZH = 'https://www.kettu.sh/zh-CN/community/'

/**
 * The top of the About page: its title, then a card with Kettu's icon, name, line, version and
 * system, which a bug report asks for, and the way to the repository.
 */
export function AboutHero({ info }: { info: AppInfo | null }) {
  const { t } = useTranslation('settings')
  const hostName = useWebHostStore((s) => s.host?.name ?? '')
  return (
    <>
      <PageHeader id="settings-about" title={t('sections.about')}>
        {t('pages.about')}
      </PageHeader>
      <div className="k-about">
        <BrandIcon size={48} />
        <span className="ui-sg-label">
          <b>Kettu</b>
          <small>{t('about.version.description')}</small>
          {isWeb && webVersion && webMode && (
            <small data-selectable="" className="k-num">
              {t('about.version.webLine', {
                version: webVersion,
                mode: t(`about.version.modes.${webMode}`),
              })}
            </small>
          )}
          {info ? (
            <small data-selectable="" className="k-num">
              {isWeb
                ? hostName
                  ? t('about.version.hostLineNamed', {
                      host: hostName,
                      version: info.version,
                      system: info.system,
                    })
                  : t('about.version.hostLine', {
                      version: info.version,
                      system: info.system,
                    })
                : t('about.version.line', { version: info.version, system: info.system })}
            </small>
          ) : (
            <Skel width={176} className="mt-1" />
          )}
        </span>
        <span data-setting-row="github" className="k-row">
          <FlashMark id="github" />
          <LinkButton href={SOURCE_URL} icon={<Icon icon={GithubIcon} size={14} />}>
            {t('about.github.name')}
          </LinkButton>
          <AboutStarButton />
        </span>
      </div>
    </>
  )
}

/**
 * Web-only button in Settings > About that clears static web caches and reloads with a one-time
 * cache-bust query parameter while keeping pairing keys, sign-in, settings, and push intact.
 */
export function RefreshWebCache() {
  const { t } = useTranslation('settings')
  const [busy, setBusy] = useState(false)
  const run = (): void => {
    if (busy) return
    setBusy(true)
    void refreshWebCache().catch(() => setBusy(false))
  }
  return (
    <SetButton icon={<Icon icon={RefreshIcon} size={14} />} loading={busy} onClick={run}>
      {t(busy ? 'about.webCache.refreshing' : 'about.webCache.button')}
    </SetButton>
  )
}

export function UpdateRow({
  status,
  hideCrossHost = false,
  hideCheck = false,
  showBeta = false,
}: {
  status: UpdateStatus | null
  hideCrossHost?: boolean
  hideCheck?: boolean
  showBeta?: boolean
}) {
  const { t } = useTranslation('settings')
  const justChecked = useUpdatesStore((s) => s.justChecked)
  const isLocalBeta = useIsLocalBetaBuild()
  const now = useNow()
  const refresh = useRefresh({ busy: status?.state.kind === 'checking' })
  const cloudOff = useCloudOffHere()
  const githubOnly = useGitHubOnly()
  const [error, setError] = useState<string | null>(null)
  const run = (action: () => Promise<unknown>) => {
    setError(null)
    action().catch((e: unknown) => setError(errorMessage(e)))
  }
  if (!status) {
    return (
      <div className="k-line">
        <RowText name={t('about.updates.name')} />
        <LoadingDots className="size-3.5" />
      </div>
    )
  }
  const { state } = status
  const whatsNew = (
    version: string,
    context: ReleaseNotesContext = 'about',
    fromVersion: string | null = null,
  ) => (
    <SetButton
      onClick={() =>
        openReleaseNotes({
          version,
          fromVersion,
          context,
          overDialog: true,
        })
      }
    >
      {t('about.updates.whatsNew')}
    </SetButton>
  )
  // While a check runs the button stays, busy, so the row does not change shape. It stays beside
  // an update already found or downloaded too, since a newer release replaces it.
  const check = hideCheck ? null : (
    <SetButton
      loading={refresh.phase === 'turning'}
      onClick={() => {
        setError(null)
        void refresh.run(checkForUpdates).catch((e: unknown) => setError(errorMessage(e)))
      }}
    >
      {t('about.updates.check')}
    </SetButton>
  )

  let title: ReactNode
  let detail: ReactNode = null
  let action: ReactNode = null
  switch (state.kind) {
    case 'idle':
      if (justChecked || state.checkedAt) {
        title = (
          <>
            {justChecked && (
              <span className="k-ok">
                <Icon icon={Tick02Icon} size={14} />
              </span>
            )}
            {t('about.updates.upToDate')}
          </>
        )
        if (state.checkedAt) {
          detail = t('about.updates.checkedAgo', { ago: mediumAgo(state.checkedAt, now) })
        }
      } else title = t('about.updates.notChecked')
      action = (
        <>
          {whatsNew(status.current, 'about', null)}
          {check}
        </>
      )
      break
    case 'checking':
      title = t('about.updates.checking')
      action = check
      break
    case 'downloading':
      title = t('about.updates.downloading', { version: state.version })
      detail = (
        <span className="k-meter">
          <span
            role="progressbar"
            aria-label={t('about.updates.downloadProgress')}
            aria-valuenow={Math.round(state.percent)}
            aria-valuemin={0}
            aria-valuemax={100}
            className="k-meter__bar k-meter__bar--long"
          >
            <span style={{ width: `${state.percent}%` }} />
          </span>
          <span className="k-num">{Math.round(state.percent)}%</span>
        </span>
      )
      break
    case 'ready': {
      const waiting = status.restartWhenIdle
        ? status.restartWhenIdle.sessions + (status.restartWhenIdle.terminals ?? 0)
        : null
      const hostConfirming = status.phase === 'awaiting_host_confirmation'
      const confirming = status.phase === 'awaiting_confirmation'
      const restarting = status.phase === 'restarting'
      title = t('about.updates.ready', { version: state.version })
      detail = hostConfirming
        ? t('about.updates.awaitingHostConfirmation')
        : restarting
          ? t('about.updates.restarting')
          : confirming
            ? t('about.updates.awaitingConfirmation')
            : waiting === null
              ? t('about.updates.readyDetail')
              : waiting > 0
                ? t('about.updates.readyWaiting', { count: waiting })
                : t('about.updates.readyWaitingSoon')
      action = (
        <>
          {check}
          {whatsNew(
            state.version,
            isSameReleaseVersion(status.current, state.version) ? 'about' : 'pending',
            isSameReleaseVersion(status.current, state.version) ? null : status.current,
          )}
          <SetButton
            variant="primary"
            disabled={hostConfirming || restarting}
            onClick={restartToUpdate}
          >
            {t('about.updates.restart')}
          </SetButton>
        </>
      )
      break
    }
    case 'available':
      title = t('about.updates.available', { version: state.version })
      if (state.mode === 'install' && status.readOnly) detail = t('about.updates.movesFirst')
      if (state.mode === 'link') detail = t('about.updates.downloadDetail')
      action = (
        <>
          {check}
          {whatsNew(
            state.version,
            isSameReleaseVersion(status.current, state.version) ? 'about' : 'available',
            isSameReleaseVersion(status.current, state.version) ? null : status.current,
          )}
          <SetButton variant="primary" onClick={() => run(window.kettu.updates.download)}>
            {state.mode === 'link' ? t('about.updates.download') : t('about.updates.update')}
          </SetButton>
        </>
      )
      break
    case 'moving':
      title = t('about.updates.moving')
      break
    case 'error': {
      // Only while updates still come from GitHub alone; changing the source checks again.
      const github = !!state.githubUnreachable && githubOnly
      title = state.move
        ? t('about.updates.moveFailed')
        : github
          ? t('about.updates.githubUnreachable')
          : t('about.updates.failed')
      // Local mode leaves no other source to suggest.
      detail = github ? (
        cloudOff ? (
          t('about.updates.githubUnreachableLocal')
        ) : (
          t('about.updates.githubUnreachableDetail')
        )
      ) : (
        <span data-selectable="">{state.message}</span>
      )
      action = (
        <SetButton onClick={() => run(checkForUpdates)}>{t('about.updates.tryAgain')}</SetButton>
      )
      break
    }
    case 'off':
      title =
        state.reason === 'development'
          ? t('about.updates.offDevelopment')
          : t('about.updates.offPackageManager')
      action = whatsNew(status.current, 'about', null)
      break
  }
  // What the updater is doing is the row's name, as it is the news; the group says it is updates.
  return (
    <>
      <div className="k-line">
        <span className="ui-sg-label">
          <b className="k-row-title">
            {title}
            {showBeta && isLocalBeta && <BetaChannelPill />}
          </b>
          {detail && <small>{detail}</small>}
        </span>
        <ControlError error={error} />
        {action && <span className="ui-sg-control">{action}</span>}
      </div>
      {showBeta && <BetaVerificationWell />}
      {!isWeb && !hideCrossHost && <AboutCrossHostBanner />}
    </>
  )
}

/** Compact summary line in Settings › About linking cleanly to the dedicated Settings › Updates page. */
export function AboutUpdatesSummaryRow({ status }: { status?: UpdateStatus | null }) {
  const { t } = useTranslation('settings')
  const storeStatus = useUpdatesStore((s) => (status === undefined ? s.status : null))
  const justChecked = useUpdatesStore((s) => s.justChecked)
  const resolvedStatus = status === undefined ? storeStatus : status
  const current = resolvedStatus?.current ?? null
  const updatable = useHostHas('updates')
  const onHost = useHostContext()
  const githubOnly = useGitHubOnly()
  const now = useNow()
  const fleet = useFleetCombinedView()
  const summary = deriveAboutUpdatesSummary({
    isWeb,
    status: resolvedStatus,
    justChecked,
    updatable,
    githubOnly,
    fleetAttentionCount: !isWeb ? fleet.combined.totalAttention : 0,
    fleetAvailableCount: !isWeb ? fleet.combined.totalTriggerable : 0,
    fleetLastCheckedAt: !isWeb ? fleet.lastCheckedAt : null,
  })

  let title: string
  switch (summary.kind) {
    case 'attention':
      title = t('about.updates.summaryAttention', { count: summary.count })
      break
    case 'available':
      title = t('about.updates.summaryAvailable', { count: summary.count })
      break
    case 'none':
      title = t('about.updates.none', onHost)
      break
    case 'notChecked':
      title = t('about.updates.notChecked')
      break
    case 'checking':
      title = t('about.updates.checking')
      break
    case 'downloading':
      title = t('about.updates.downloading', { version: summary.version })
      break
    case 'moving':
      title = t('about.updates.moving')
      break
    case 'moveFailed':
      title = t('about.updates.moveFailed')
      break
    case 'githubUnreachable':
      title = t('about.updates.githubUnreachable')
      break
    case 'failed':
      title = t('about.updates.failed')
      break
    case 'offDevelopment':
      title = t('about.updates.offDevelopment')
      break
    case 'offPackageManager':
      title = t('about.updates.offPackageManager')
      break
    case 'upToDate':
      title = t('about.updates.upToDate')
      break
  }

  const detailParts = [
    current ? t('about.updates.summaryVersion', { version: current }) : null,
    summary.checkedAt !== null
      ? t('about.updates.checkedAgo', { ago: mediumAgo(summary.checkedAt, now) })
      : null,
  ].filter(Boolean)
  const detail = detailParts.length > 0 ? detailParts.join(' · ') : null

  return (
    <div className="k-line">
      <span className="ui-sg-label">
        <b className="k-row-title">
          {summary.showDot && <span className="k-dot" data-tone="warn" aria-hidden="true" />}
          {title}
        </b>
        {detail && <small className="k-num">{detail}</small>}
      </span>
      <span className="ui-sg-control">
        {current && (
          <SetButton
            onClick={() =>
              openReleaseNotes({
                version: current,
                fromVersion: null,
                context: 'about',
                overDialog: true,
              })
            }
          >
            {t('about.updates.whatsNew')}
          </SetButton>
        )}
        <SetButton
          variant={summary.highlight ? 'primary' : 'secondary'}
          iconRight={<Icon icon={ArrowRight01Icon} size={13} />}
          onClick={() => openSettings('updates')}
        >
          {t('about.updates.viewUpdates')}
        </SetButton>
      </span>
    </div>
  )
}

/** The updates row on a host whose Kettu is not updated from Settings, as the daemon's. */
export function NoUpdates() {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  return (
    <div className="k-line">
      <RowText
        name={t('about.updates.none', onHost)}
        description={t('about.updates.noneDetail', onHost)}
      />
    </div>
  )
}

type ChannelChoice = SettingsFile['updates']['channel']

/**
 * Machine-local release channel switcher (`Stable` / `Beta`) at the top of Update preferences.
 * Includes a quiet deferred-settlement contribution callout outside Local mode, and a non-downgrade
 * note when returning from an active Beta build to Stable.
 */
export function ReleaseChannelRow() {
  const { t } = useTranslation('settings')
  const channel: ChannelChoice = useSettingsStore((s) =>
    s.settings.updates.channel === 'beta' ? 'beta' : 'stable',
  )
  const updateStatus = useUpdatesStore((s) => s.status)
  const beta = useUpdatesStore((s) => s.beta)
  const cloudOff = useCloudOffHere()
  const [apply, error] = useApply()
  const [switchedBackVersion, setSwitchedBackVersion] = useState<string | null>(null)

  const runningActiveBeta = beta?.status?.isActiveBeta === true
  const currentVersion = beta?.status?.version || updateStatus?.current || beta?.version || ''
  const minMinutes = beta?.status?.minActiveMinutes ?? 10
  const approvePoints = beta?.status?.rewards.approveAccuratePoints ?? 2
  const blockPoints = beta?.status?.rewards.blockAccuratePoints ?? 3
  const minPoints = Math.min(approvePoints, blockPoints)
  const maxPoints = Math.max(approvePoints, blockPoints)
  const pointsRange = minPoints === maxPoints ? `+${maxPoints}` : `+${minPoints} ~ +${maxPoints}`

  const showNonDowngradeNote =
    channel === 'stable' && (runningActiveBeta || switchedBackVersion !== null) && currentVersion

  const handleChange = (next: ChannelChoice): void => {
    const leavingBeta = channel === 'beta' && next === 'stable' && runningActiveBeta
    if (leavingBeta && currentVersion) {
      setSwitchedBackVersion(currentVersion)
    } else if (next === 'beta') {
      setSwitchedBackVersion(null)
    }
    apply({ updates: { channel: next } })
    if (next === 'beta' && !runningActiveBeta) {
      toast(t('about.channel.switchedToBetaToast'), undefined, { tone: 'info' })
    } else if (leavingBeta && currentVersion) {
      toast(t('about.channel.switchedToStableToast', { version: currentVersion }), undefined, {
        tone: 'info',
      })
    }
  }

  return (
    <>
      <BlockLine
        text={
          <span className="ui-sg-label">
            <b className="k-row-title">
              <span>{t('about.channel.name')}</span>
              {!cloudOff && (
                <span className="ui-ss-badge k-beta-points-pill">
                  {t('about.channel.pointsTag')}
                </span>
              )}
            </b>
            <small>{t('about.channel.description')}</small>
          </span>
        }
      >
        <ControlError error={error} />
        <Segmented<ChannelChoice>
          label={t('about.channel.name')}
          size="md"
          value={channel}
          options={[
            { value: 'stable', label: t('about.channel.stable') },
            { value: 'beta', label: t('about.channel.beta') },
          ]}
          onChange={handleChange}
        />
      </BlockLine>

      {!cloudOff && (
        <div className="k-beta-callout">
          <span className="k-beta-callout__icon" aria-hidden="true">
            <Icon icon={Clock01Icon} size={15} />
          </span>
          <div>
            <strong>{t('about.channel.calloutLead')}</strong>{' '}
            {t('about.channel.calloutBody', {
              minutes: minMinutes,
              points: pointsRange,
            })}
          </div>
        </div>
      )}

      {showNonDowngradeNote && (
        <div className="k-beta-inline-note">
          <Icon icon={InformationCircleIcon} size={13} />
          <span>{t('about.channel.nonDowngradeNote', { version: currentVersion })}</span>
        </div>
      )}
    </>
  )
}

type AutomaticChoice = SettingsFile['updates']['automatic']

export function AutomaticUpdates() {
  const { t } = useTranslation('settings')
  const mode = useUpdatesStore((s) => s.status?.mode ?? 'install')
  const stored = useSettingsStore((s) => s.settings.updates.automatic)
  // Link mode cannot install, so a stored choice to download counts as notify there.
  const value: AutomaticChoice =
    mode === 'link' && (stored === 'download' || stored === 'restart') ? 'notify' : stored
  const [apply, error] = useApply()
  const options: { value: AutomaticChoice; label: string }[] =
    mode === 'link'
      ? [
          { value: 'notify', label: t('about.automatic.linkNotify') },
          { value: 'off', label: t('about.automatic.linkOff') },
        ]
      : [
          { value: 'download', label: t('about.automatic.download') },
          { value: 'restart', label: t('about.automatic.restart') },
          { value: 'notify', label: t('about.automatic.notify') },
          { value: 'off', label: t('about.automatic.off') },
        ]
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('about.automatic.name')}
        value={value}
        options={options}
        onChange={(v) => apply({ updates: { automatic: v } })}
        className="k-select--wide"
      />
    </>
  )
}

type SourceChoice = SettingsFile['updates']['source']

/**
 * Where updates come from. A list rather than a switch, so more sources can join it; Local mode
 * holds it on GitHub only, since Kettu's services are off.
 */
export function DownloadSource() {
  const { t } = useTranslation('settings')
  const githubOnly = useGitHubOnly()
  const cloudOff = useCloudOffHere()
  const [apply, error] = useApply()
  const options: { value: SourceChoice; label: string }[] = [
    { value: 'auto', label: t('about.source.auto') },
    { value: 'github', label: t('about.source.github') },
  ]
  return (
    <>
      <ControlError error={error} />
      <SettingSelect
        label={t('about.source.name')}
        value={githubOnly ? 'github' : 'auto'}
        options={options}
        disabled={cloudOff}
        onChange={(v) => apply({ updates: { source: v } })}
        className="k-select--wide"
      />
    </>
  )
}

/**
 * Governs background auto-updates for low-risk Marketplace extensions (content plugins,
 * unchanged-permission sandbox plugins, skills, and themes) with rollback preserved.
 * Desktop native plugins and permission expansions always wait for explicit confirmation.
 */
export function AutoUpdateSafeExtensions() {
  const { t } = useTranslation('settings')
  const checked = useSettingsStore((s) => s.settings.updates.autoUpdateSafeExtensions !== false)
  const [apply, error] = useApply()
  return (
    <>
      <ControlError error={error} />
      <SettingSwitch
        label={t('about.autoUpdateSafeExtensions.name')}
        checked={checked}
        onChange={(next) => apply({ updates: { autoUpdateSafeExtensions: next } })}
      />
    </>
  )
}

export function NewIssue() {
  const { t } = useTranslation('settings')
  return (
    <LinkButton href={NEW_ISSUE_URL} icon={<Icon icon={GithubIcon} size={14} />}>
      {t('about.issues.open')}
    </LinkButton>
  )
}

/** The address, selectable, since the app opens no mail links. */
export function ContactEmailText() {
  return <span data-selectable="">{CONTACT_EMAIL}</span>
}

export function CopyContactEmail() {
  const { t } = useTranslation('settings')
  return <CopyAction text={CONTACT_EMAIL} label={t('about.email.copy')} />
}

export function FollowOnX() {
  const { t } = useTranslation('settings')
  return (
    <LinkButton href={X_URL} icon={<Icon icon={NewTwitterIcon} size={14} />}>
      {t('about.x.open')}
    </LinkButton>
  )
}

export function JoinWeChat() {
  const { t, i18n } = useTranslation('settings')
  return (
    <LinkButton
      href={i18n.language.startsWith('zh') ? WECHAT_URL_ZH : WECHAT_URL}
      icon={<Icon icon={WechatIcon} size={14} />}
    >
      {t('about.wechat.open')}
    </LinkButton>
  )
}
