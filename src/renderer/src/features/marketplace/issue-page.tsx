// One piece of feedback: what was said, what its publisher answered, and how far it is. Whoever
// has the work can say "me too" or add what they know; its publisher answers and settles it.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  File02Icon,
  Flag01Icon,
  LockKeyIcon,
  MagicWand01Icon,
  Message01Icon,
  PlusSignIcon,
  Tick02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { MARKET_PEOPLE_LIMITS, type MarketIssue, type MarketIssuePost } from '@shared/market-people'
import { compareVersions } from '@shared/market-publish'
import { Icon } from '@renderer/components/affect/app-shell'
import { DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import type { MarketplaceTab } from '@renderer/stores/view'
import { useMeToo, isOpenIssue } from './feedback-words'
import { IssueState, PersonAvatar } from './feedback-parts'
import { ItemBones, ItemFrame, ItemGone, ItemUnread } from './item-frame'
import { useMyMaker } from './use-my-account'
import {
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { ItemButton, MoreMenu } from './market-item'
import { MakerAvatar } from './market-person'
import { Facts, MarketButton, MarketChoice, MarketPick } from './market-ui'
import { askPeople, keepPeople, refreshPeople, usePeople } from './people-data'
import { usePublishedStore } from './published-hooks'
import { askAgent, folderShown } from './published-model'
import { openNewVersion } from './publish-flow'
import { ReportSomeone } from './report-someone'
import { saidAt, usePersonWord } from './tip-words'
import { useStepBack } from './use-step-back'
import { WorkTile } from './work-here'
import { openWork, useUpdateWork, useWorkHere, useWorkName } from './use-work'

export function IssuePage({
  id,
  tab,
  back: leave,
}: {
  id: string
  tab: MarketplaceTab
  back: () => void
}) {
  const { t } = useTranslation('marketplace')
  const { data, absent, error, reload } = usePeople({ do: 'issue', issue: id })
  const back = useStepBack(tab, leave)
  useHeard(data)
  return (
    <ItemFrame back={back}>
      {data ? (
        <Issue issue={data} />
      ) : absent ? (
        <ItemGone
          icon={Message01Icon}
          title={t('market.feedback.gone')}
          line={t('market.feedback.goneLine')}
        />
      ) : error ? (
        <ItemUnread title={t('market.feedback.unread')} error={error} retry={reload} />
      ) : (
        <ItemBones />
      )}
    </ItemFrame>
  )
}

/** Reading an answer here takes it off what waits for the user in Installed. */
function useHeard(issue: MarketIssue | null): void {
  const scope = useHostScope()
  const { data } = usePeople(issue && (issue.yours || issue.hit) ? { do: 'heard' } : null)
  const waits = Boolean(issue && data?.items.some((item) => item.issue.id === issue.id))
  const id = issue?.id
  useEffect(() => {
    if (!waits || !id) return
    askPeople(scope, { do: 'heard-read', issue: id }).then(
      () => refreshPeople(scope, ['heard']),
      (error: unknown) => console.warn(`Could not mark ${id} as read: ${errorMessage(error)}`),
    )
  }, [scope, waits, id])
}

function Issue({ issue }: { issue: MarketIssue }) {
  const { t } = useTranslation('marketplace')
  const workName = useWorkName()
  const here = useWorkHere(issue.listing.id)
  const [reporting, setReporting] = useState(false)
  const person = usePersonWord()
  const name = workName(issue.listing)
  const idea = issue.kind === 'idea'
  const writes = issue.owner || issue.yours || here.version !== null
  return (
    <article className="mkt-item mkt-talk">
      <div className="mkt-item__top">
        <h1 data-selectable="">{issue.title}</h1>
        <div className="mkt-of">
          <button type="button" onClick={() => openWork(issue.listing.id)}>
            <WorkTile work={issue.listing} />
            <span>{name}</span>
          </button>
          <span>{t(idea ? 'market.feedback.idea' : 'market.feedback.bug')}</span>
        </div>
      </div>
      <aside className="mkt-side">
        <div className="mkt-side__a">
          <div className="mkt-side__go">
            <IssueAction issue={issue} here={here} name={name} />
            {!issue.yours && (
              <MoreMenu
                name={issue.title}
                actions={[
                  {
                    label: t('market.do.report'),
                    icon: Flag01Icon,
                    onSelect: () => setReporting(true),
                  },
                ]}
              />
            )}
          </div>
          <div className="mkt-state-row">
            <IssueState issue={issue} mine={issue.owner} />
            {issue.owner && isOpenIssue(issue) && <SetState issue={issue} />}
          </div>
          <Facts
            items={[
              {
                label: t(idea ? 'market.feedback.factWants' : 'market.feedback.factHits'),
                value: issue.hits.toLocaleString(currentLocale()),
              },
              { label: t('market.feedback.factVersion'), value: issue.version },
              issue.system && { label: t('market.feedback.factSystem'), value: issue.system },
              { label: t('market.feedback.factAt'), value: saidAt(issue.at) },
            ].map((fact) => fact || null)}
          />
        </div>
      </aside>
      <div className="mkt-main">
        <Posts issue={issue} />
        {writes ? (
          <ReplyBox issue={issue} />
        ) : (
          <p className="mkt-aside">{t('market.feedback.after')}</p>
        )}
      </div>
      <ReportSomeone
        open={reporting}
        onOpenChange={setReporting}
        about="issue"
        id={issue.id}
        name={issue.title}
        face={<PersonAvatar key={person(issue.by)} person={issue.by} size={40} />}
      />
    </article>
  )
}

/** The page's one step: for its publisher, having it done; for others, their part of it. */
function IssueAction({
  issue,
  here,
  name,
}: {
  issue: MarketIssue
  here: ReturnType<typeof useWorkHere>
  name: string
}) {
  const { t } = useTranslation('marketplace')
  const meToo = useMeToo()
  const update = useUpdateWork(issue.listing.id)
  const askToFix = useAgentFix(issue, name)
  const [busy, setBusy] = useState(false)
  const idea = issue.kind === 'idea'
  const run = (work: () => Promise<unknown>) => {
    setBusy(true)
    void work().finally(() => setBusy(false))
  }
  const nothing = <span className="flex-1" />
  if (issue.owner) {
    if (!isOpenIssue(issue)) return nothing
    return (
      <ItemButton deed="get" onClick={askToFix}>
        <Icon icon={MagicWand01Icon} size={16} />
        {t(idea ? 'market.feedback.agentBuild' : 'market.feedback.agentFix')}
      </ItemButton>
    )
  }
  if (issue.state === 'fixed') {
    const { update: next } = here
    if (!next || (issue.fixedIn && compareVersions(next, issue.fixedIn) < 0)) return nothing
    return (
      <ItemButton deed="new" busy={busy} onClick={() => run(update)}>
        {t('market.feedback.updateTo', { version: next })}
      </ItemButton>
    )
  }
  if (!isOpenIssue(issue) || issue.yours || here.version === null) return nothing
  const on = issue.hit
  return (
    <button
      type="button"
      className="mkt-b mkt-go mkt-hit"
      aria-pressed={on}
      disabled={busy}
      onClick={() => run(() => meToo(issue, !on))}
    >
      <Icon icon={on ? Tick02Icon : PlusSignIcon} size={15} />
      {t(
        idea
          ? on
            ? 'market.feedback.meIdeaDone'
            : 'market.feedback.meIdea'
          : on
            ? 'market.feedback.meDone'
            : 'market.feedback.me',
      )}
    </button>
  )
}

/** Hands it to an agent, in a new session of the folder the work was published from. */
function useAgentFix(issue: MarketIssue, name: string): () => void {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const store = usePublishedStore()
  const origin = store((s) => s.published?.origins[issue.listing.id])
  useEffect(() => {
    if (issue.owner && store.getState().published === null) void store.getState().load()
  }, [issue.owner, store])
  return () => {
    const said = issue.posts.flatMap((post) =>
      'event' in post ? [] : post.text.trim() ? [post.text.trim()] : [],
    )
    askAgent(
      t(
        issue.kind === 'idea'
          ? 'market.feedback.agentBuildPrompt'
          : 'market.feedback.agentFixPrompt',
        {
          name,
          title: issue.title,
          body: said.map((text) => `> ${text.replace(/\n/g, '\n> ')}`).join('\n\n'),
        },
      ).trim(),
      origin ? folderShown(hostId, origin.path).projectPath : null,
    )
    // Working on it says as much as confirming it; the session starts either way.
    if (issue.state === 'new') {
      askPeople(scope, { do: 'set-issue', issue: issue.id, state: 'seen' }).then(
        (now) => changed(scope, now),
        () => undefined,
      )
    }
  }
}

/** What its publisher makes of it. A fix is a new version, and declining it says why. */
function SetState({ issue }: { issue: MarketIssue }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const [declining, setDeclining] = useState(false)
  const set = async (state: 'new' | 'seen') => {
    if (issue.state === state) return
    try {
      changed(scope, await askPeople(scope, { do: 'set-issue', issue: issue.id, state }))
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }
  return (
    <>
      <MarketPick label={t('market.feedback.change')} menuLabel={t('market.feedback.change')}>
        {(close) => (
          <>
            <MarketChoice
              on={issue.state === 'new'}
              label={t('market.feedback.set.new')}
              onSelect={() => {
                close()
                void set('new')
              }}
            />
            <MarketChoice
              on={issue.state === 'seen'}
              label={t('market.feedback.set.seen')}
              line={t('market.feedback.set.seenLine')}
              onSelect={() => {
                close()
                void set('seen')
              }}
            />
            <div className="mx-menu__sep" role="separator" />
            <MarketChoice
              label={t('market.feedback.set.fixed')}
              line={t('market.feedback.set.fixedLine')}
              onSelect={() => {
                close()
                openNewVersion(issue.listing.id, [issue.id])
              }}
            />
            <MarketChoice
              label={t('market.feedback.set.declined')}
              line={t('market.feedback.set.declinedLine')}
              onSelect={() => {
                close()
                setDeclining(true)
              }}
            />
          </>
        )}
      </MarketPick>
      <DeclineDialog open={declining} onOpenChange={setDeclining} issue={issue} />
    </>
  )
}

/** Keeps what a change answered, and has the lists the issue is in read again. */
function changed(scope: ReturnType<typeof useHostScope>, issue: MarketIssue): void {
  keepPeople(scope, { do: 'issue', issue: issue.id }, issue)
  refreshPeople(scope, ['issues', 'my-issues'])
}

function DeclineDialog({
  open,
  onOpenChange,
  issue,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  issue: MarketIssue
}) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const me = useMyMaker()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const decline = async () => {
    setBusy(true)
    setError(null)
    try {
      const next = await askPeople(scope, {
        do: 'set-issue',
        issue: issue.id,
        state: 'declined',
        reason: reason.trim(),
      })
      onOpenChange(false)
      changed(scope, next)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="note">
      <MarketDialogHead
        tile={<MakerAvatar maker={me} size={40} />}
        title={t('market.feedback.declineTitle')}
        line={issue.title}
      />
      <MarketDialogBody>
        <label>
          <span className="mkt-box__label">{t('market.feedback.declineReason')}</span>
          <span className="mkt-in mkt-in--area">
            <textarea
              rows={3}
              autoFocus
              maxLength={MARKET_PEOPLE_LIMITS.body}
              placeholder={t('market.feedback.declinePlaceholder')}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </span>
        </label>
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <DialogClose render={<MarketButton />}>{t('common:actions.cancel')}</DialogClose>
        <MarketButton
          look="main"
          deed="get"
          busy={busy}
          disabled={!reason.trim()}
          onClick={() => void decline()}
        >
          {t('market.feedback.decline')}
        </MarketButton>
      </MarketDialogFoot>
    </MarketDialog>
  )
}

function Posts({ issue }: { issue: MarketIssue }) {
  const first = issue.posts.find((post) => !('event' in post))
  const maker = issue.posts.find((post) => 'maker' in post && post.maker)
  const who = maker && 'by' in maker ? maker.by : null
  return (
    <div className="mkt-posts">
      {/* A report without a description still has someone who made it, and what came with it. */}
      {(!first || first.id !== issue.id) && issue.log && (
        <Said post={{ id: issue.id, at: issue.at, by: issue.by, maker: false, text: '' }}>
          <LogFile issue={issue} />
        </Said>
      )}
      {issue.posts.map((post) =>
        'event' in post ? (
          <Happened
            key={post.id}
            post={post}
            mine={issue.owner}
            by={who ?? { handle: issue.listing.handle, name: '', avatar: null }}
          />
        ) : (
          <Said key={post.id} post={post}>
            {issue.log && post.id === issue.id && <LogFile issue={issue} />}
          </Said>
        ),
      )}
    </div>
  )
}

function Said({
  post,
  children,
}: {
  post: Extract<MarketIssuePost, { text: string }>
  children?: ReactNode
}) {
  const { t } = useTranslation('marketplace')
  const person = usePersonWord()
  return (
    <div className="mkt-post">
      <PersonAvatar person={post.by} size={32} />
      <div>
        <header>
          <b>{person(post.by)}</b>
          {post.maker && <span className="mkt-tag">{t('market.feedback.maker')}</span>}
          <time dateTime={post.at}>{saidAt(post.at)}</time>
        </header>
        {post.text && <p data-selectable="">{post.text}</p>}
        {children}
      </div>
    </div>
  )
}

const EVENT_ICONS = {
  seen: ViewIcon,
  new: Message01Icon,
  fixed: CheckmarkCircle02Icon,
  declined: Cancel01Icon,
} as const

function Happened({
  post,
  mine,
  by,
}: {
  post: Extract<MarketIssuePost, { event: string }>
  mine: boolean
  by: MarketIssue['by']
}) {
  const { t } = useTranslation('marketplace')
  const person = usePersonWord()
  const who = person(by)
  const said =
    post.event === 'fixed'
      ? post.version
        ? t('market.feedback.event.fixed', { version: post.version })
        : t('market.feedback.event.fixedNow')
      : mine
        ? t(`market.feedback.event.${post.event}You`)
        : t(`market.feedback.event.${post.event}`, { who })
  return (
    <div className="mkt-ev">
      <i>
        <Icon icon={EVENT_ICONS[post.event]} size={14} />
      </i>
      <span>{said}</span>
      <time dateTime={post.at}>{saidAt(post.at)}</time>
    </div>
  )
}

/** What came with a report: its publisher and its reporter can read it, others know it is there. */
function LogFile({ issue }: { issue: MarketIssue }) {
  const { t } = useTranslation('marketplace')
  const [open, setOpen] = useState(false)
  if (!issue.owner && !issue.yours) {
    return (
      <span className="mkt-file">
        <Icon icon={LockKeyIcon} size={15} />
        <span>{t('market.feedback.logPrivate')}</span>
      </span>
    )
  }
  return (
    <>
      <button type="button" className="mkt-file" onClick={() => setOpen(true)}>
        <Icon icon={File02Icon} size={15} />
        <span>{t('market.feedback.log')}</span>
        <em>{t('market.do.view')}</em>
      </button>
      <MarketDialog open={open} onOpenChange={setOpen} width="wide">
        <MarketDialogHead
          tile={<GlyphTile icon={File02Icon} />}
          title={t('market.feedback.log')}
          line={t('market.feedback.logLine')}
        />
        <LogText id={issue.id} />
      </MarketDialog>
    </>
  )
}

function LogText({ id }: { id: string }) {
  const { t } = useTranslation('common')
  const { data, error } = usePeople({ do: 'issue-log', issue: id })
  return (
    <>
      <MarketDialogBody>
        <pre className="mkt-code mkt-logs" tabIndex={0} data-selectable="">
          {data?.text ?? '\u00a0'}
        </pre>
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <DialogClose render={<MarketButton />}>{t('actions.close')}</DialogClose>
      </MarketDialogFoot>
    </>
  )
}

function ReplyBox({ issue }: { issue: MarketIssue }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const me = useMyMaker()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const send = async () => {
    if (busy) return
    if (!text.trim()) return field.current?.focus()
    setBusy(true)
    try {
      const next = await askPeople(scope, { do: 'reply', issue: issue.id, text: text.trim() })
      setText('')
      changed(scope, next)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusy(false)
    }
  }
  const placeholder = t(
    issue.owner ? 'market.feedback.placeholderMine' : 'market.feedback.placeholder',
  )
  return (
    <div className="mkt-reply">
      <MakerAvatar maker={me} size={32} />
      <div>
        <label className="mkt-in mkt-in--area">
          <textarea
            ref={field}
            rows={2}
            maxLength={MARKET_PEOPLE_LIMITS.body}
            aria-label={placeholder}
            placeholder={placeholder}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
              event.preventDefault()
              void send()
            }}
          />
        </label>
        <MarketButton busy={busy} onClick={() => void send()}>
          {t('market.feedback.reply')}
        </MarketButton>
      </div>
    </div>
  )
}
