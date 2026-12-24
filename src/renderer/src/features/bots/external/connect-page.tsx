// Connecting an account at another service, in New Bot's place: which service, what the connection
// is, and the sign-in. The account's main conversation opens as soon as it worked.

import { useEffect, useState, type ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  BubbleChatIcon,
  InformationCircleIcon,
  Key01Icon,
  LoginSquare01Icon,
  PlugSocketIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { BOT_NAME_CHARS } from '@shared/bots'
import {
  CUE_KEY_PAGE,
  EXTERNAL_COLORS,
  EXTERNAL_KEY_CHARS,
  EXTERNAL_NAMES,
  EXTERNAL_PROVIDERS,
  externalAvatar,
  externalBotName,
  type ExternalColor,
  type ExternalConnectOptions,
  type ExternalConnectPhase,
  type ExternalConnectRequest,
  type ExternalProvider,
} from '@shared/external-bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Trans } from '@renderer/components/trans'
import { DropdownMenu, DropdownMenuTrigger } from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { useHostInfo } from '@renderer/features/session/composer/host-info'
import { HostMenuContent } from '@renderer/features/session/new-session/host-menu'
import { Pill, SetInput } from '@renderer/features/settings/controls'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { GroupNote, RowGroup } from '@renderer/features/settings/rows'
import { TopBar } from '@renderer/features/shell/top-bar'
import { fileNewBot } from '@renderer/features/sidebar/bot-group-actions'
import { errorCode, errorMessage, hostAt } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import {
  cancelExternalConnect,
  isUnderWay,
  reopenExternalPage,
  startExternalConnect,
  useExternalConnect,
} from '@renderer/stores/external-connects'
import { useOtherHosts } from '@renderer/stores/hosts'
import { openBot, openBotEditor } from '@renderer/stores/view'
import { BotAvatar } from '../bot-avatar'
import { BotSettingsStyles } from '../bot-settings-styles'
import { ExternalFace } from './mark'
import { ColorSwatches } from './swatches'
import '../bot-pages.css'
import './external.css'

/** The switch between the two kinds of Bot, over New Bot's form and over the services. */
export function NewBotKind({
  value,
  onChange,
}: {
  value: 'own' | 'external'
  onChange: (value: 'own' | 'external') => void
}) {
  const { t } = useTranslation('bots')
  return (
    <div className="kxb-kind">
      <SegmentedControl
        variant="tray"
        value={value}
        onChange={onChange}
        aria-label={t('create.eyebrow')}
        options={[
          { value: 'own', label: t('external.connect.own') },
          { value: 'external', label: t('external.connect.external') },
        ]}
      />
    </div>
  )
}

export function ExternalConnectPage({
  step,
  hostId,
  groupName,
}: {
  step: 'choose' | ExternalProvider
  hostId: string | null
  groupName: string | null
}) {
  const go = (connect?: 'choose' | ExternalProvider, replace = true, to = hostId): void =>
    openBotEditor(null, {
      replace,
      hostId: to,
      ...(groupName ? { groupName } : {}),
      ...(connect ? { connect } : {}),
    })
  return (
    <div data-kettu-region="bot" className="kbn-page">
      <BotSettingsStyles />
      <TopBar>{null}</TopBar>
      <div className="kbn-scroll">
        <div className="ui-as kettu-settings ui-sg ui-ss kbn">
          {step === 'choose' ? (
            <ChooseService hostId={hostId} onOwn={() => go()} onChoose={(one) => go(one, false)} />
          ) : (
            <ConnectService
              key={step}
              provider={step}
              hostId={hostId}
              groupName={groupName}
              onBack={() => go('choose')}
              onHost={(next) => go(step, true, next)}
            />
          )}
        </div>
      </div>
    </div>
  )
}

/** The names and colors of the Bots that already stand for an account of the service. */
function useConnected(hostId: string | null, provider: ExternalProvider) {
  return useBotsStore(
    useShallow((s) =>
      Object.values(s.byId).filter(
        (bot) => bot.external?.provider === provider && (s.homes[bot.id] ?? null) === hostId,
      ),
    ),
  )
}

function ChooseService({
  hostId,
  onOwn,
  onChoose,
}: {
  hostId: string | null
  onOwn: () => void
  onChoose: (provider: ExternalProvider) => void
}) {
  const { t } = useTranslation('bots')
  return (
    <>
      <div className="kbn__eyebrow">{t('create.eyebrow')}</div>
      <NewBotKind value="external" onChange={(kind) => kind === 'own' && onOwn()} />
      <section className="k-group" aria-label={t('external.connect.choose')}>
        <header className="ui-sg-head ui-ss-head">
          <span>
            <h2>{t('external.connect.choose')}</h2>
            <p>{t('external.connect.chooseNote')}</p>
          </span>
        </header>
        <RowGroup>
          {EXTERNAL_PROVIDERS.map((provider) => (
            <ServiceRow
              key={provider}
              provider={provider}
              hostId={hostId}
              onChoose={() => onChoose(provider)}
            />
          ))}
        </RowGroup>
        <GroupNote>{t('external.connect.kept')}</GroupNote>
      </section>
    </>
  )
}

function ServiceRow({
  provider,
  hostId,
  onChoose,
}: {
  provider: ExternalProvider
  hostId: string | null
  onChoose: () => void
}) {
  const { t } = useTranslation('bots')
  const count = useConnected(hostId, provider).length
  const name = EXTERNAL_NAMES[provider]
  return (
    <div className="k-row">
      <div className="ui-sg-row kbg-row">
        <span className="kbg-row__lead" aria-hidden>
          <span className="kxb-tile">
            <ExternalFace provider={provider} />
          </span>
        </span>
        <span className="ui-sg-label">
          <b>
            {name}
            <Pill tone={provider === 'cue' ? 'success' : 'neutral'}>
              {t(`external.kind.${provider}`)}
            </Pill>
          </b>
          <small>
            {count > 0
              ? t('external.connect.count', { count })
              : t(`external.connect.what.${provider}`)}
          </small>
        </span>
        <span className="ui-sg-control">
          <Button
            type="button"
            variant="secondary"
            aria-label={t(count > 0 ? 'external.connect.anotherOf' : 'external.connect.connectTo', {
              name,
            })}
            onClick={onChoose}
          >
            {t(count > 0 ? 'external.connect.another' : 'external.connect.connect')}
          </Button>
        </span>
      </div>
    </div>
  )
}

function ConnectService({
  provider,
  hostId,
  groupName,
  onBack,
  onHost,
}: {
  provider: ExternalProvider
  hostId: string | null
  groupName: string | null
  onBack: () => void
  onHost: (hostId: string | null) => void
}) {
  const { t } = useTranslation('bots')
  const service = EXTERNAL_NAMES[provider]
  const connected = useConnected(hostId, provider)
  const names = useBotsStore(useShallow((s) => Object.values(s.byId).map((bot) => bot.name)))
  const another = connected.length > 0
  const used = connected.map((bot) => bot.external?.color)
  const [ownName, setOwnName] = useState<string | null>(null)
  const [ownColor, setOwnColor] = useState<ExternalColor | null>(null)
  const name = ownName ?? externalBotName(provider, names)
  const color = another
    ? (ownColor ?? EXTERNAL_COLORS.find((one) => !used.includes(one)) ?? EXTERNAL_COLORS[0])
    : null
  const { options, error: optionsError } = useExternalOptions(hostId, provider)
  const signIn = useSignIn({
    hostId,
    provider,
    botId: null,
    options,
    details: another ? { name: name.trim() || externalBotName(provider, names), color } : {},
    otherAccount: another,
    onConnected: (botId) => {
      const bot = useBotsStore.getState().byId[botId]
      if (groupName && bot) fileNewBot(hostId, bot, groupName)
      openBot(botId, { replace: true })
    },
  })
  const { phase } = signIn
  const leave = (): void => {
    signIn.cancel()
    onBack()
  }
  const title = another && !phase ? t('external.connect.anotherOf', { name: service }) : name

  return (
    <>
      <button type="button" className="k-back" onClick={leave}>
        <Icon icon={ArrowLeft01Icon} size={14} />
        {t('external.connect.external')}
      </button>
      <div className="kbn-ident">
        <BotAvatar
          avatar={externalAvatar(provider, color ?? undefined)}
          external={{ provider, ...(color ? { color } : {}) }}
          name={name}
          size={56}
        />
        <div className="kbn-ident__names">
          <h1 className="kxb-name">{title}</h1>
          <div className="kbn-ident__meta">
            {!another && (
              <>
                <span>{t(`external.account.${provider}`)}</span>
                <span className="kbn-ident__dot" aria-hidden>
                  ·
                </span>
              </>
            )}
            <ConnectHost hostId={hostId} disabled={signIn.busy} onChoose={onHost} />
          </div>
        </div>
      </div>
      <div className="k-groups kxb-body">
        {phase && phase.phase !== 'failed' ? (
          <SignInCard provider={provider} phase={phase} signIn={signIn} />
        ) : (
          <>
            <RowGroup>
              {another && (
                <InfoRow
                  title={t('external.connect.identity')}
                  text={t('external.connect.identityNote')}
                >
                  <span className="kxb-ident">
                    <SetInput
                      value={ownName ?? name}
                      maxLength={BOT_NAME_CHARS}
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={t('create.nameLabel')}
                      onChange={(event) => setOwnName(event.target.value)}
                    />
                    <ColorSwatches
                      value={color}
                      label={t('external.connect.color')}
                      onChange={setOwnColor}
                    />
                  </span>
                </InfoRow>
              )}
              <ServiceFacts
                provider={provider}
                options={options}
                another={another}
                signIn={signIn}
              />
            </RowGroup>
            <SignInNotices provider={provider} phase={phase} error={signIn.error ?? optionsError} />
            <footer className="kbn__foot">
              <span className="kbn__note" />
              <Button type="button" variant="secondary" onClick={leave}>
                {t('create.cancel')}
              </Button>
              <SignInButton provider={provider} signIn={signIn} />
            </footer>
          </>
        )}
      </div>
    </>
  )
}

function ConnectHost({
  hostId,
  disabled,
  onChoose,
}: {
  hostId: string | null
  disabled: boolean
  onChoose: (hostId: string | null) => void
}) {
  const { t } = useTranslation('bots')
  const [open, setOpen] = useState(false)
  const others = useOtherHosts()
  const chosen = useHostInfo(hostId)
  const label = t('external.connect.on', { host: chosen.name || t('thisComputer') })
  if ((others.length === 0 && hostId === null) || disabled) return <span>{label}</span>
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger render={<button type="button" className="kbn-ident__home" />}>
        <HostIcon platform={chosen.platform} className="size-3.5" />
        {label}
        <Icon icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <HostMenuContent
        hostId={hostId}
        title={t('create.chooseHome')}
        side="bottom"
        align="start"
        sideOffset={6}
        onChoose={(next) => {
          setOpen(false)
          if (next !== hostId) onChoose(next)
        }}
      />
    </DropdownMenu>
  )
}

/** What the page can say about a service before the sign-in, null until the host answered. */
export function useExternalOptions(
  hostId: string | null,
  provider: ExternalProvider,
): { options: ExternalConnectOptions | null; error: string | null } {
  const { t } = useTranslation('bots')
  const [state, setState] = useState<{
    options: ExternalConnectOptions | null
    error: string | null
  }>({ options: null, error: null })
  useEffect(() => {
    let left = false
    hostAt(hostId, 'bots.externalOptions', { provider }).then(
      (options) => {
        if (!left) setState({ options, error: null })
      },
      (error: unknown) => {
        if (left) return
        setState({
          options: null,
          error:
            errorCode(error) === 'unknown_method'
              ? t('external.connect.olderHost')
              : errorMessage(error),
        })
      },
    )
    return () => {
      left = true
    }
  }, [hostId, provider, t])
  return state
}

export interface SignIn {
  phase: ExternalConnectPhase | null
  busy: boolean
  /** Why it could not be started; a sign-in that failed says so in its phase. */
  error: string | null
  apiKey: string
  setApiKey: (key: string) => void
  /** Whether the key or the computer's Codex sign-in it goes by is there. */
  ready: boolean
  /** dots signs in on a page of its own, for want of a Codex sign-in or for another account. */
  ownPage: boolean
  start: (again?: { ownPage: boolean }) => void
  cancel: () => void
}

/** One sign-in to a service, for a new account or for the Bot that lost its own. */
export function useSignIn({
  hostId,
  provider,
  botId,
  options,
  details,
  otherAccount = false,
  onConnected,
}: {
  hostId: string | null
  provider: ExternalProvider
  /** The Bot to sign in again, by the id it has on its host. */
  botId: string | null
  options: ExternalConnectOptions | null
  details?: { name?: string; color?: ExternalColor | null }
  /** The computer's own sign-in already has its Bot, so another one is asked for. */
  otherAccount?: boolean
  onConnected: (botId: string) => void
}): SignIn {
  const [apiKey, setApiKey] = useState('')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const phase = useExternalConnect(hostId, provider, botId, onConnected)
  const { dots } = options ?? {}
  const ownPage = dots !== undefined && (otherAccount || dots.codex === 'signed_out')
  const start = (again?: { ownPage: boolean }): void => {
    if (starting) return
    setStarting(true)
    setError(null)
    const { name, color } = details ?? {}
    const request: ExternalConnectRequest = {
      provider,
      ...(botId ? { botId } : {}),
      ...(name ? { name } : {}),
      ...(color ? { color } : {}),
      ...(provider === 'cue' ? { apiKey: apiKey.trim() } : {}),
      ...(provider === 'dots' && (again?.ownPage ?? ownPage) ? { ownSignIn: true as const } : {}),
    }
    startExternalConnect(hostId, request, botId)
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setStarting(false))
  }
  return {
    phase,
    busy: starting || (phase !== null && isUnderWay(phase)),
    error,
    apiKey,
    setApiKey,
    ready:
      provider === 'cue'
        ? apiKey.trim() !== ''
        : options !== null &&
          options.muse?.available !== false &&
          options.dots?.codex !== 'missing',
    ownPage,
    start,
    cancel: () => cancelExternalConnect(hostId),
  }
}

export function SignInButton({ provider, signIn }: { provider: ExternalProvider; signIn: SignIn }) {
  const { t } = useTranslation('bots')
  const page = provider === 'muse' || signIn.ownPage
  return (
    <Button
      type="button"
      disabled={!signIn.ready}
      loading={signIn.busy}
      iconRight={page ? <Icon icon={ArrowUpRight01Icon} size={14} /> : undefined}
      onClick={() => signIn.start()}
    >
      {t(page ? 'external.connect.browser' : 'external.connect.connect')}
    </Button>
  )
}

function InfoRow({
  icon,
  title,
  text,
  children,
}: {
  icon?: IconSvgElement
  title: ReactNode
  text: ReactNode
  children?: ReactNode
}) {
  return (
    <div className="k-row">
      <div className="ui-sg-row kbg-row">
        {icon && (
          <span className="kbg-row__lead" aria-hidden>
            <Icon icon={icon} size={16} />
          </span>
        )}
        <span className="ui-sg-label">
          <b>{title}</b>
          <small>{text}</small>
        </span>
        {children !== undefined && <span className="ui-sg-control">{children}</span>}
      </div>
    </div>
  )
}

/** The rows on what a connection runs on, where its sign-in stays and what it can do. */
function ServiceFacts({
  provider,
  options,
  another,
  signIn,
}: {
  provider: ExternalProvider
  options: ExternalConnectOptions | null
  another: boolean
  signIn: SignIn
}) {
  const { t } = useTranslation('bots')
  if (provider === 'cue') return <KeyRow signIn={signIn} plain={another} />
  if (provider === 'muse') {
    const { muse } = options ?? {}
    return (
      <>
        <InfoRow
          icon={another ? undefined : PlugSocketIcon}
          title={t('external.connect.program')}
          text={t('external.connect.programNote', { version: muse?.version ?? '' })}
        >
          <span className="k-fact">
            {muse
              ? t(
                  !muse.available
                    ? 'external.connect.programNone'
                    : muse.installed
                      ? 'external.connect.programReady'
                      : 'external.connect.programLater',
                )
              : ''}
          </span>
        </InfoRow>
        <InfoRow
          icon={another ? undefined : Key01Icon}
          title={t('external.connect.signIn')}
          text={t(another ? 'external.connect.signInApart' : 'external.connect.signInNote')}
        />
        {!another && (
          <InfoRow
            icon={BubbleChatIcon}
            title={t('external.connect.can')}
            text={t('external.connect.canMuse')}
          />
        )}
      </>
    )
  }
  const { dots } = options ?? {}
  return (
    <>
      <InfoRow
        icon={another ? undefined : LoginSquare01Icon}
        title={t('external.connect.dotsSignIn')}
        text={t(
          dots?.codex === 'missing'
            ? 'external.connect.dotsNoCodex'
            : another
              ? 'external.connect.dotsOther'
              : dots?.codex === 'signed_out'
                ? 'external.connect.dotsSignedOut'
                : 'external.connect.dotsSignInNote',
        )}
      >
        {another && dots?.codex !== 'missing' ? null : dots?.codex === 'signed_in' ? (
          <Pill tone="success" title={dots.email ?? undefined}>
            {t('external.connect.signedIn')}
          </Pill>
        ) : dots ? (
          <Pill>{t(`external.connect.codex.${dots.codex}`)}</Pill>
        ) : null}
      </InfoRow>
      <InfoRow
        icon={another ? undefined : BubbleChatIcon}
        title={t('external.connect.dotsChats')}
        text={t('external.connect.dotsChatsNote')}
      />
      <InfoRow
        icon={another ? undefined : InformationCircleIcon}
        title={t('external.connect.dotsSend')}
        text={t('external.connect.dotsSendNote')}
      />
    </>
  )
}

/** The key cue signs in with. */
export function KeyRow({ signIn, plain }: { signIn: SignIn; plain?: boolean }) {
  const { t } = useTranslation('bots')
  return (
    <InfoRow
      icon={plain ? undefined : Key01Icon}
      title="Manus API key"
      text={
        <Trans
          t={t}
          i18nKey="external.keyNote"
          components={{
            page: <a href={CUE_KEY_PAGE} target="_blank" rel="noreferrer" className="k-link" />,
          }}
        />
      }
    >
      <SetInput
        type="password"
        className="kxb-key"
        value={signIn.apiKey}
        maxLength={EXTERNAL_KEY_CHARS}
        autoComplete="off"
        spellCheck={false}
        disabled={signIn.busy}
        aria-label="Manus API key"
        onChange={(event) => signIn.setApiKey(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          if (signIn.ready && !signIn.busy) signIn.start()
        }}
      />
    </InfoRow>
  )
}

/** What the user takes on with the service, and why the last sign-in did not work. */
export function SignInNotices({
  provider,
  phase,
  error,
}: {
  provider: ExternalProvider
  phase: ExternalConnectPhase | null
  error: string | null
}) {
  const { t } = useTranslation('bots')
  const failed =
    phase?.phase === 'failed'
      ? phase.reason === 'failed'
        ? t('external.failed.failed', { message: phase.message })
        : phase.reason === 'other_account'
          ? t(
              phase.message
                ? 'external.failed.other_account_named'
                : 'external.failed.other_account',
              {
                name: phase.message,
              },
            )
          : t(`external.failed.${phase.reason}`, { name: EXTERNAL_NAMES[provider] })
      : error
  return (
    <>
      {provider !== 'cue' && (
        <div className="kbb-banner" data-tone="warn">
          <Icon icon={AlertCircleIcon} size={16} />
          <span className="kbb-banner__text">
            <Trans
              t={t}
              i18nKey={provider === 'muse' ? 'external.riskMuse' : 'external.riskDots'}
              components={{ b: <b /> }}
            />
          </span>
        </div>
      )}
      {failed && (
        <div role="alert" className="kbb-banner kxb-failed" data-tone="danger">
          <Icon icon={AlertCircleIcon} size={16} />
          <span className="kbb-banner__text">{failed}</span>
        </div>
      )}
    </>
  )
}

/** The sign-in under way, or the Bot its account already has. */
export function SignInCard({
  provider,
  phase,
  signIn,
}: {
  provider: ExternalProvider
  phase: ExternalConnectPhase
  signIn: SignIn
}) {
  const { t } = useTranslation('bots')
  const service = EXTERNAL_NAMES[provider]
  const known = useBotsStore((s) =>
    phase.phase === 'duplicate' ? (s.byId[phase.botId]?.name ?? service) : '',
  )
  if (phase.phase === 'duplicate') {
    const { botId } = phase
    return (
      <div className="ui-sg-card kxb-wait" role="status">
        <span className="kxb-wait__icon" data-tone="warn">
          <Icon icon={AlertCircleIcon} size={26} />
        </span>
        <b>{t('external.connect.duplicate')}</b>
        <p>{t('external.connect.duplicateNote', { name: known })}</p>
        <div className="kxb-wait__actions">
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              signIn.cancel()
              openBot(botId, { replace: true })
            }}
          >
            {t('external.connect.open', { name: known })}
          </Button>
          <Button
            type="button"
            iconRight={
              provider === 'cue' ? undefined : <Icon icon={ArrowUpRight01Icon} size={14} />
            }
            onClick={() => {
              if (provider === 'cue') {
                signIn.setApiKey('')
                signIn.cancel()
              } else signIn.start({ ownPage: true })
            }}
          >
            {t('external.connect.otherAccount')}
          </Button>
        </div>
      </div>
    )
  }
  const waiting = phase.phase === 'waiting'
  return (
    <div className="ui-sg-card kxb-wait" role="status">
      <span className="kxb-wait__icon">
        <Spinner className="size-6" />
      </span>
      <b>
        {waiting
          ? t('external.connect.waiting', { name: provider === 'dots' ? 'ChatGPT' : service })
          : t(
              phase.phase === 'checking'
                ? 'external.connect.checking'
                : 'external.connect.preparing',
            )}
      </b>
      <p>
        {waiting
          ? t('external.connect.waitingNote')
          : phase.phase === 'preparing' && phase.percent !== null
            ? t('external.connect.percent', { percent: phase.percent })
            : t('external.connect.moment')}
      </p>
      <div className="kxb-wait__actions">
        <Button type="button" variant="secondary" onClick={signIn.cancel}>
          {t('create.cancel')}
        </Button>
        {waiting && (
          <Button
            type="button"
            variant="secondary"
            iconRight={<Icon icon={ArrowUpRight01Icon} size={14} />}
            onClick={() => {
              if (!reopenExternalPage(phase)) signIn.start({ ownPage: provider === 'dots' })
            }}
          >
            {t('external.connect.reopen')}
          </Button>
        )}
      </div>
    </div>
  )
}
