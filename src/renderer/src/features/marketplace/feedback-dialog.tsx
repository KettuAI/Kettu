// Telling the publisher of a work that something goes wrong, or what one wishes for. What others
// said about the same thing shows while one writes, and what goes along is shown as it is sent.
// Services and skills whose makers are not on Kettu are told where they listen instead.

import { useId, useMemo, useState } from 'react'
import {
  File02Icon,
  GithubIcon,
  GlobeIcon,
  InformationCircleIcon,
  PlugSocketIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MARKET_PEOPLE_LIMITS, type MarketIssueSummary } from '@shared/market-people'
import { reportActivity } from '@shared/plugin-activity'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { errorMessage } from '@renderer/lib/host'
import { useAppInfo } from '@renderer/lib/use-app-info'
import { useHostScope } from '@renderer/stores/host-scope'
import { openReport } from '@renderer/stores/report'
import { alikeIssues } from './feedback-alike'
import { openIssue, useHitsWord, recordText, useMeToo } from './feedback-words'
import type { TalkAbout } from './item-social'
import { SignInButton } from './market-account'
import { useSignedOut } from './use-my-account'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton, Tray, TrayLine } from './market-ui'
import { askPeople, refreshPeople, usePeople } from './people-data'
import { usePluginActivity } from './plugin-activity-read'
import { usePluginOfListing } from './plugin-hooks'

interface FeedbackProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  about: TalkAbout
}

export function FeedbackDialog({ open, onOpenChange, about }: FeedbackProps) {
  const signedOut = useSignedOut()
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width={signedOut ? 'small' : 'ask'}>
      {signedOut ? (
        <FeedbackSignedOut about={about} />
      ) : (
        <FeedbackForm about={about} onDone={() => onOpenChange(false)} />
      )}
    </MarketDialog>
  )
}

function FeedbackSignedOut({ about }: { about: TalkAbout }) {
  const { t } = useTranslation(['marketplace', 'common'])
  return (
    <>
      <MarketDialogHead tile={about.tile} title={t('market.feedback.give')} line={about.name} />
      <MarketDialogBody>
        <p>{t('market.feedback.account')}</p>
      </MarketDialogBody>
      <MarketDialogFoot>
        <DialogClose render={<MarketButton />}>{t('common:actions.cancel')}</DialogClose>
        <SignInButton />
      </MarketDialogFoot>
    </>
  )
}

function FeedbackForm({ about, onDone }: { about: TalkAbout; onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const id = useId()
  const info = useAppInfo()
  const { listing, name, version } = about
  const who = about.maker?.name ?? ''
  const { data } = usePeople(listing ? { do: 'issues', listing } : null)
  const { entries } = usePluginActivity(usePluginOfListing(listing), false)
  const record = useMemo(() => recordText(reportActivity(entries ?? [])), [entries])
  const [idea, setIdea] = useState(false)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [along, setAlong] = useState(true)
  const [shown, setShown] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const near = useMemo(() => alikeIssues(data?.items ?? [], title), [data, title])
  // The architecture says nothing about most problems, and everyone can read this.
  const system = info?.system.split(/[,(]/, 1)[0]?.trim() ?? ''

  const send = async () => {
    if (!listing || !title.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const issue = await askPeople(scope, {
        do: 'report-issue',
        listing,
        kind: idea ? 'idea' : 'bug',
        title: title.trim(),
        body: body.trim(),
        version: version ?? '',
        ...(info?.version ? { app: info.version.slice(0, 30) } : {}),
        ...(!idea && system ? { system: system.slice(0, 60) } : {}),
        ...(!idea && along && record ? { log: record } : {}),
      })
      onDone()
      refreshPeople(scope, ['issues'])
      toast(
        t('market.feedback.sent', { name: who }),
        { label: t('market.do.view'), onClick: () => openIssue(issue.id) },
        { tone: 'success', description: t('market.feedback.sentLine') },
      )
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }

  return (
    <>
      <MarketDialogHead
        tile={about.tile}
        title={t('market.feedback.give')}
        line={t('market.feedback.to', { name: who })}
      />
      <MarketDialogBody>
        <span className="mkt-box__kinds">
          <SegmentedControl
            variant="tray"
            aria-label={t('market.feedback.give')}
            value={idea ? 'idea' : 'bug'}
            onChange={(next) => setIdea(next === 'idea')}
            options={[
              { value: 'bug', label: t('market.feedback.bugTab') },
              { value: 'idea', label: t('market.feedback.ideaTab') },
            ]}
          />
        </span>
        <div>
          <label className="mkt-box__label" htmlFor={`${id}-title`}>
            {t(idea ? 'market.feedback.whatIdea' : 'market.feedback.what')}
          </label>
          <div className="mkt-in">
            <input
              id={`${id}-title`}
              autoFocus
              maxLength={MARKET_PEOPLE_LIMITS.title}
              placeholder={t(
                idea ? 'market.feedback.whatIdeaPlaceholder' : 'market.feedback.whatPlaceholder',
              )}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          {near.length > 0 && <Alike issues={near} onDone={onDone} />}
        </div>
        <div>
          <label className="mkt-box__label" htmlFor={`${id}-body`}>
            {t(idea ? 'market.feedback.why' : 'market.feedback.how')}
            <i>{t('market.add.optional')}</i>
          </label>
          <div className="mkt-in mkt-in--area">
            <textarea
              id={`${id}-body`}
              rows={3}
              maxLength={MARKET_PEOPLE_LIMITS.body}
              placeholder={t(
                idea ? 'market.feedback.whyPlaceholder' : 'market.feedback.howPlaceholder',
              )}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
          </div>
        </div>
        {!idea && (
          <DialogPart label={t('market.feedback.along')}>
            <Tray>
              <TrayLine
                icon={InformationCircleIcon}
                title={[`${name} ${version ?? ''}`.trim(), info && `Kettu ${info.version}`, system]
                  .filter(Boolean)
                  .join(' · ')}
                line={t('market.feedback.always')}
              />
              {record && (
                <TrayLine
                  icon={File02Icon}
                  title={t('market.feedback.log')}
                  line={t('market.feedback.logLine')}
                >
                  <MarketButton look="quiet" onClick={() => setShown(!shown)}>
                    {t(shown ? 'market.feedback.hide' : 'market.do.view')}
                  </MarketButton>
                  <SettingSwitch
                    label={t('market.feedback.log')}
                    checked={along}
                    onChange={setAlong}
                  />
                </TrayLine>
              )}
              {record && shown && (
                <pre className="mkt-pre" tabIndex={0} data-selectable="">
                  {record}
                </pre>
              )}
            </Tray>
          </DialogPart>
        )}
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot start={<em>{t('market.feedback.public')}</em>}>
        <DialogClose render={<MarketButton />}>{t('common:actions.cancel')}</DialogClose>
        <MarketButton
          look="main"
          deed="get"
          busy={busy}
          disabled={!title.trim()}
          onClick={() => void send()}
        >
          {t('market.feedback.send')}
        </MarketButton>
      </MarketDialogFoot>
    </>
  )
}

const DOTS = { new: undefined, seen: 'seen', fixed: 'fix', declined: undefined } as const

/** What others said that sounds the same: saying "me too" there helps more than a second one. */
function Alike({ issues, onDone }: { issues: MarketIssueSummary[]; onDone: () => void }) {
  const { t } = useTranslation('marketplace')
  const hits = useHitsWord()
  const sayMeToo = useMeToo()
  return (
    <div className="mkt-like">
      <div className="mkt-box__label">{t('market.feedback.alike')}</div>
      <Tray>
        {issues.map((issue) => {
          const done = issue.hit || issue.yours
          return (
            <TrayLine
              key={issue.id}
              icon={<span className="mkt-state" data-st={DOTS[issue.state]} />}
              title={issue.title}
              line={
                issue.state === 'fixed' && issue.fixedIn
                  ? t('market.feedback.state.fixed', { version: issue.fixedIn })
                  : hits(issue)
              }
            >
              {issue.state === 'fixed' ? (
                <MarketButton
                  onClick={() => {
                    onDone()
                    openIssue(issue.id)
                  }}
                >
                  {t('market.do.view')}
                </MarketButton>
              ) : (
                <MarketButton
                  deed={done ? undefined : 'get'}
                  disabled={done}
                  onClick={() => void sayMeToo(issue, true).then((ok) => ok && onDone())}
                >
                  {t(
                    issue.kind === 'idea'
                      ? done
                        ? 'market.feedback.meIdeaDone'
                        : 'market.feedback.meIdea'
                      : done
                        ? 'market.feedback.meDone'
                        : 'market.feedback.me',
                  )}
                </MarketButton>
              )}
            </TrayLine>
          )
        })}
      </Tray>
    </div>
  )
}

/** For a service, or a skill kept on GitHub: its maker listens there, Kettu for the connection. */
export function ElsewhereDialog({ open, onOpenChange, about }: FeedbackProps) {
  const { t } = useTranslation(['marketplace', 'common'])
  const service = about.kind === 'mcp'
  const who = about.maker?.name ?? about.name
  const site = service ? (about.website ?? null) : null
  const repository = about.repository
  const address = site ?? (repository ? issueAddress(repository, about) : null)
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="form">
      <MarketDialogHead
        tile={about.tile}
        title={t('market.elsewhere.title', { name: about.name })}
        line={t(service && site ? 'market.elsewhere.runs' : 'market.elsewhere.keeps', {
          name: who,
        })}
      />
      <MarketDialogBody>
        <Tray>
          {address && (
            <TrayLine
              icon={site ? GlobeIcon : GithubIcon}
              title={t(service ? 'market.elsewhere.results' : 'market.elsewhere.skill')}
              line={
                site
                  ? t('market.elsewhere.resultsLine', { name: who })
                  : t('market.elsewhere.skillLine')
              }
            >
              <a className="mkt-b" {...sessionLinkProps(address, null)}>
                {site
                  ? t('market.elsewhere.goSite', { site: hostOf(site) })
                  : t('market.elsewhere.goGithub')}
              </a>
            </TrayLine>
          )}
          <TrayLine
            icon={PlugSocketIcon}
            title={t(service ? 'market.elsewhere.connection' : 'market.elsewhere.installing')}
            line={t('market.elsewhere.connectionLine')}
          >
            <DialogClose render={<MarketButton onClick={() => void openReport({})} />}>
              {t('market.elsewhere.tellKettu')}
            </DialogClose>
          </TrayLine>
        </Tray>
      </MarketDialogBody>
      <MarketDialogFoot>
        <DialogClose render={<MarketButton />}>{t('common:actions.close')}</DialogClose>
      </MarketDialogFoot>
    </MarketDialog>
  )
}

function hostOf(address: string): string {
  return address
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/', 1)[0]!
}

/** A new issue of a repository, with the version already in it. */
function issueAddress(repository: string, about: TalkAbout): string {
  const base = repository.replace(/\/+$/, '')
  if (!about.version) return `${base}/issues/new`
  const body = `\n\n---\n${about.name} ${about.version}`
  return `${base}/issues/new?body=${encodeURIComponent(body)}`
}
