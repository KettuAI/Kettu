// The review page of a publish: what is going up, how it will look, the checks that ran on it, and
// the one button that publishes it. A first publish is a listing form; a new version, what is new,
// what changed and who gets it. Problems stay on the page, with the way to fix them.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Alert02Icon,
  Cancel01Icon,
  Clock01Icon,
  File02Icon,
  Globe02Icon,
  InformationCircleIcon,
  Message01Icon,
  RefreshIcon,
  Shield01Icon,
  SquareLock02Icon,
  Tick02Icon,
  UserMultiple02Icon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishPlan } from '@shared/agent-host'
import type { PublishCandidate, PublishThemeCheckSummary } from '@shared/market-inspect'
import {
  HANDLE,
  LISTING_ABOUT_CHARS,
  LISTING_LINE_CHARS,
  LISTING_NAME_CHARS,
  LISTING_NOTES_CHARS,
  lineLength,
  lineProblem,
  type ListingVisibility,
  type MarketProblem,
  type PublishResult,
  type PublishVisibility,
} from '@shared/market-publish'
import {
  publishFlowFixProjectPath,
  publishFlowSourceLabel,
  staleCheckStagingToDiscard,
} from '@shared/market-publish-flow'
import type { MarketPublishAsk as Ask } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { toast } from '@renderer/components/ui/toast'
import { PublishDetails } from '@renderer/features/session/entries/market-publish-entry'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { WorkflowChart } from '@renderer/features/tasks/workflow-chart'
import { bytes } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { DiscoverRowPreview } from './discover-views'
import { ListingFrame } from './parts'
import { homeShort } from './model'
import {
  adoptPublishFlow,
  applyConvertedPublishFlow,
  closePublishFlow,
  getPublishFlow,
  markPublishFlowDone,
  pickPublishCandidate,
  problemsOf,
  reconcilePublishFlowOnUnmount,
  updatePublishFlowEdits,
  usePublishFlow,
  type PublishFlow,
  type PublishFlowCloseReason,
} from './publish-flow'
import { FlowError, PickCard, ProblemList } from './publish-parts'
import { PublishLiveDialog } from './publish-live'
import { checkRows, failedCount, type CheckRow } from './publish-review-model'
import { useKindName } from './publish-sources'
import { usePublishedIcon, usePublishedStore } from './published-hooks'
import { publishedItem } from './published-keys'
import {
  askAgent,
  harnessName,
  isHarness,
  knownSession,
  listingSubject,
  openKnownSession,
} from './published-model'
import { ItemTile } from './tiles'
import './publish-flow.css'

const VISIBILITY_ICON = {
  public: Globe02Icon,
  private: SquareLock02Icon,
  unlisted: ViewOffSlashIcon,
} as const satisfies Record<ListingVisibility, unknown>

/** The theme checks the host ran, as small cells. */
function ThemeCheckGrid({ theme }: { theme: PublishThemeCheckSummary }) {
  const { t } = useTranslation('marketplace')
  const modeText =
    theme.modes.length === 2
      ? t('themes.modesBoth')
      : theme.modes[0]
        ? t(`themes.modeOnly.${theme.modes[0]}`)
        : ''
  const assetsBits = [
    t('redesign.publish.themeCheck.fontsCount', { count: theme.fontCount }),
    t('redesign.publish.themeCheck.imagesCount', { count: theme.imageCount }),
    theme.contrastIssues === 0
      ? t('redesign.publish.themeCheck.contrastOk')
      : t('redesign.publish.themeCheck.contrastWarn', { count: theme.contrastIssues }),
  ]
  const cells = [
    {
      title: t('redesign.publish.themeCheck.manifestTitle'),
      text: theme.hasCss
        ? t('redesign.publish.themeCheck.manifestWithCss')
        : t('redesign.publish.themeCheck.manifestSafe'),
    },
    {
      title: t('redesign.publish.themeCheck.assetsTitle'),
      text: [modeText, ...assetsBits].filter(Boolean).join(' · '),
    },
    {
      title: t('redesign.publish.themeCheck.optionsTitle'),
      text:
        theme.optionsCount > 0
          ? t('redesign.publish.themeCheck.optionsCount', { count: theme.optionsCount })
          : t('redesign.publish.themeCheck.optionsNone'),
    },
    {
      title: t('redesign.publish.themeCheck.channelTitle'),
      text: t('redesign.publish.themeCheck.channelDirect'),
    },
  ]
  return (
    <div className="pf-cells">
      {cells.map((cell) => (
        <div key={cell.title}>
          <b>{cell.title}</b>
          <small>{cell.text}</small>
        </div>
      ))}
    </div>
  )
}

/** A heading of the page's columns, with what it counts or says at its end. */
function Heading({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div className="pf-h">
      <h2>{children}</h2>
      {end && <small>{end}</small>}
    </div>
  )
}

function CheckIcon({ state }: { state: CheckRow['state'] }) {
  return (
    <span className="pf-chk__ic" data-state={state} aria-hidden="true">
      <Icon
        icon={
          state === 'ok'
            ? Tick02Icon
            : state === 'bad'
              ? Cancel01Icon
              : state === 'info'
                ? Alert02Icon
                : Clock01Icon
        }
        size={13}
      />
    </span>
  )
}

function ChecksCard({ rows, checking }: { rows: CheckRow[]; checking: boolean }) {
  const { t } = useTranslation('marketplace')
  const failed = failedCount(rows)
  return (
    <section className="pf-rail__sec">
      <Heading
        end={
          checking
            ? t('publishFlow.review.checking')
            : failed > 0
              ? t('publishFlow.review.toFix', { count: failed })
              : t('publishFlow.review.allPassed')
        }
      >
        {t('publishFlow.review.checks')}
      </Heading>
      <ul className="pf-box pf-chk">
        {rows.map((row) => (
          <li key={row.id} data-state={row.state}>
            <CheckIcon state={row.state} />
            <span className="pf-chk__text">
              <b>{row.title}</b>
              {row.lines.map((line) => (
                <small key={line} data-mono={row.mono || undefined} data-selectable="">
                  {line}
                </small>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function UploadsCard({ ask, bytesLabel }: { ask: Ask; bytesLabel: string }) {
  const { t } = useTranslation(['marketplace', 'session'])
  const [open, setOpen] = useState(false)
  const names = ask.files.map((file) => file.path)
  return (
    <section className="pf-rail__sec">
      <Heading>{t('publishFlow.review.uploads')}</Heading>
      <div className="pf-box pf-up">
        <span className="pf-up__ic" aria-hidden="true">
          <Icon icon={File02Icon} size={16} />
        </span>
        <div className="pf-up__text">
          <b>
            {t('session:marketPublish.filesSize', { count: ask.files.length, size: bytesLabel })}
          </b>
          {!open && names.length <= 6 && <small data-selectable="">{names.join(', ')}</small>}
        </div>
        <button
          type="button"
          className="pf-link"
          aria-expanded={open}
          onClick={() => setOpen((now) => !now)}
        >
          {open ? t('publishFlow.review.hideFiles') : t('publishFlow.review.viewFiles')}
        </button>
        {open && (
          <ul className="pf-up__files" data-selectable="">
            {ask.files.map((file) => (
              <li key={file.path}>
                <code>{file.path}</code>
                <small>{bytes(file.size)}</small>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

/** Who a new version reaches, and who sees the listing. */
function WhoGetsCard({ ask }: { ask: Ask }) {
  const { t } = useTranslation('marketplace')
  return (
    <section className="pf-rail__sec">
      <Heading>{t('publishFlow.review.whoGets')}</Heading>
      <ul className="pf-box pf-chk pf-who">
        <li>
          <span className="pf-who__ic" aria-hidden="true">
            <Icon icon={UserMultiple02Icon} size={16} />
          </span>
          <span className="pf-chk__text">
            <b>
              {ask.installs > 0
                ? t('publishFlow.review.peopleHave', { count: ask.installs })
                : t('publishFlow.review.nobodyYet')}
            </b>
            <small>
              {ask.installs > 0
                ? t('publishFlow.review.nextUpdate', { version: ask.version ?? '' })
                : t('publishFlow.review.whoInstalls', { version: ask.version ?? '' })}
            </small>
          </span>
        </li>
        <li>
          <span className="pf-who__ic" aria-hidden="true">
            <Icon icon={VISIBILITY_ICON[ask.visibility]} size={16} />
          </span>
          <span className="pf-chk__text">
            <b>{t(`publishFlow.review.visible.${ask.visibility}`)}</b>
            <small>{t('publishFlow.review.asBefore')}</small>
          </span>
        </li>
      </ul>
    </section>
  )
}

/** The files a new version changes against the one that is current. */
function ChangesCard({ ask }: { ask: Ask }) {
  const { t } = useTranslation(['marketplace', 'session'])
  const changes = ask.changes ?? []
  return (
    <section className="pf-sec">
      <Heading end={t('publishFlow.review.changedFiles', { count: changes.length })}>
        {t('publishFlow.review.changes')}
      </Heading>
      {changes.length === 0 ? (
        <p className="pf-quiet">{t('publishFlow.review.noChanges')}</p>
      ) : (
        <ul className="pf-box pf-diff">
          {changes.map((change) => (
            <li key={change.path} data-status={change.status}>
              <span className="pf-diff__sign" aria-hidden="true">
                {change.status === 'added' ? '+' : change.status === 'removed' ? '−' : '~'}
              </span>
              <code>{change.path}</code>
              <small>
                {change.status === 'added'
                  ? t('session:marketPublish.change.added')
                  : change.status === 'removed'
                    ? t('session:marketPublish.change.removed')
                    : change.added !== null && change.removed !== null
                      ? t('publishFlow.review.lines', {
                          added: change.added,
                          removed: change.removed,
                        })
                      : t('publishFlow.review.changed')}
              </small>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** A text field with its label, the count at the label's end and the line under it. */
function Field({
  label,
  htmlFor,
  end,
  hint,
  invalid,
  children,
}: {
  label: ReactNode
  htmlFor: string
  end?: ReactNode
  hint?: ReactNode
  invalid?: boolean
  children: ReactNode
}) {
  return (
    <div className="pf-field">
      <div className="pf-field__label">
        <label htmlFor={htmlFor}>{label}</label>
        {end && <small data-invalid={invalid || undefined}>{end}</small>}
      </div>
      {children}
      {hint && (
        <small className="pf-field__hint" data-invalid={invalid || undefined}>
          {hint}
        </small>
      )}
    </div>
  )
}

export function PublishReviewPage({ id, back }: { id: string; back: () => void }) {
  const flow = usePublishFlow(id)
  if (!flow) return <ClosedFlow back={back} />
  return <ReviewBody key={flow.id} flow={flow} back={back} />
}

/** The publish this page names is gone, as after the window reloaded. */
function ClosedFlow({ back }: { back: () => void }) {
  const { t } = useTranslation('marketplace')
  return (
    <ListingFrame back={back} label={t('publishFlow.review.back')} preserveLabel rise>
      <div className="pf-closed">
        <b>{t('publishFlow.review.closedTitle')}</b>
        <span>{t('publishFlow.review.closedText')}</span>
        <Button size="md" variant="secondary" onClick={back}>
          {t('publishFlow.review.back')}
        </Button>
      </div>
    </ListingFrame>
  )
}

function ReviewBody({ flow, back }: { flow: PublishFlow; back: () => void }) {
  const { t } = useTranslation(['marketplace', 'session', 'common'])
  const scope = useHostScope()
  const store = usePublishedStore()
  const kindName = useKindName()
  const published = store((s) => s.published)
  const publishedAccount = store((s) => s.account)
  const account = useAccountStore((s) => s.status)
  const id = flow.id
  const draft = flow.draftId ? (published?.drafts.find((d) => d.id === flow.draftId) ?? null) : null

  const [plan, setPlan] = useState<PublishPlan | null>(flow.plan)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checking, setChecking] = useState(flow.plan === null)
  const [attempt, setAttempt] = useState(0)
  const first = flow.plan?.ask ?? null
  const [name, setName] = useState(flow.edits?.name ?? first?.item.name ?? '')
  const [line, setLine] = useState(flow.edits?.line ?? first?.item.description ?? '')
  const [about, setAbout] = useState(flow.edits?.about ?? flow.plan?.about ?? '')
  const [notes, setNotes] = useState(flow.edits?.notes ?? first?.notes ?? '')
  const [visibility, setVisibility] = useState<PublishVisibility>(
    flow.edits?.visibility ?? (first?.visibility === 'private' ? 'private' : 'public'),
  )
  const [handle, setHandle] = useState(flow.edits?.handle ?? first?.publisher?.suggested ?? '')
  const [busy, setBusy] = useState(false)
  const [converting, setConverting] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [failure, setFailure] = useState<{ message: string; problems: MarketProblem[] } | null>(
    null,
  )
  const [result, setResult] = useState<PublishResult | null>(null)

  // What the publisher has changed stays when a check runs again; the rest follows the files.
  const edited = useRef({
    name: flow.edits?.name !== undefined,
    line: flow.edits?.line !== undefined,
    about: flow.edits?.about !== undefined,
    notes: flow.edits?.notes !== undefined,
    visibility: flow.edits?.visibility !== undefined,
  })
  const latest = useRef(flow)
  const alive = useRef(false)

  useEffect(() => {
    latest.current = flow
  })

  const discardStaged = (folder: string) => {
    void scope.request('market.discardPublishStaging', { path: folder }).catch(() => {})
  }

  // Navigating away (e.g. Fix with Agent or Open session) must keep an unfinished publish flow
  // and its staged directory alive so returning resumes review. Only completed flows are cleaned
  // up on unmount if the user leaves without clicking Done or View listing.
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      window.setTimeout(() => {
        if (alive.current) return
        reconcilePublishFlowOnUnmount(id)
      }, 0)
    }
  }, [id])

  const derivedHandle = (() => {
    const raw =
      publishedAccount?.name?.trim() ||
      (account?.state === 'signed-in' ? account.account.name?.trim() : '') ||
      publishedAccount?.email?.split('@')[0] ||
      (account?.state === 'signed-in' ? account.account.email?.split('@')[0] : '') ||
      ''
    const clean = raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
    return HANDLE.test(clean) ? clean : ''
  })()

  /** Takes a check's answer: the plan, and the text of a first publish that was not changed. */
  const adopt = (next: PublishPlan) => {
    setPlan(next)
    setCheckError(null)
    adoptPublishFlow(id, next, discardStaged)
    const ask = next.ask
    if (!ask) return
    if (!edited.current.name) setName(ask.item.name)
    if (!edited.current.line) setLine(ask.item.description)
    if (!edited.current.about) setAbout(next.about ?? '')
    if (!edited.current.notes) setNotes(ask.notes ?? '')
    if (!edited.current.visibility)
      setVisibility(ask.visibility === 'private' ? 'private' : 'public')
    setHandle((kept) => kept || ask.publisher?.suggested || derivedHandle)
  }

  // Each check answers only while it is the latest; Check again starts another.
  useEffect(() => {
    const now = getPublishFlow(id) ?? latest.current
    if (attempt === 0 && now.plan !== null) return
    let live = true
    scope
      .request('market.checkFolder', {
        path: now.folder,
        ...(now.draftId ? { draftId: now.draftId } : {}),
      })
      .then(
        (next) => {
          if (live) {
            adopt(next)
          } else {
            const stale = staleCheckStagingToDiscard(next.stagedPath, getPublishFlow(id))
            if (stale) discardStaged(stale)
          }
        },
        (error: unknown) => {
          if (live) setCheckError(errorMessage(error))
        },
      )
      .finally(() => {
        if (live) setChecking(false)
      })
    return () => {
      live = false
    }
    // adopt and discardStaged only read what the page holds in refs and the scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, scope])

  const checkAgain = () => {
    setChecking(true)
    setCheckError(null)
    setFailure(null)
    setAttempt((n) => n + 1)
  }

  const ask = plan?.ask ?? null
  const fresh = ask !== null && ask.listingId === null
  const newVersion = ask !== null && ask.listingId !== null
  const problems = plan?.problems ?? []
  const rows = ask ? checkRows(ask, problems, t) : []
  const failedRows = failedCount(rows)

  const nameIssue = fresh && (name.trim() === '' || lineLength(name) > LISTING_NAME_CHARS)
  const lineIssue = fresh ? lineProblem(line) : null
  const lineHintText =
    lineIssue === 'long'
      ? t('marketplace:publishFlow.review.lineLong', { count: LISTING_LINE_CHARS })
      : lineIssue === 'empty'
        ? t('marketplace:publishFlow.review.lineEmpty')
        : lineIssue === 'multiline'
          ? t('marketplace:publishFlow.review.lineMulti')
          : t('marketplace:publishFlow.review.lineHint')
  const handleIssue = ask?.publisher ? !HANDLE.test(handle.trim()) : false
  const ready =
    ask !== null &&
    problems.length === 0 &&
    !checking &&
    !nameIssue &&
    lineIssue === null &&
    !handleIssue

  const agentId = draft ? (draft.manifest.agent ?? draft.agentId?.split('~')[0]) : undefined
  const agentLabel = harnessName(agentId)
  const asked = draft !== null && draft.error === null && agentLabel !== null
  const icon = usePublishedIcon(ask?.listingId)

  const closeFlow = (reason: PublishFlowCloseReason) => {
    closePublishFlow(id, reason, discardStaged)
  }

  const leave = () => {
    closeFlow('cancel')
    back()
  }

  const discardDraft = async () => {
    if (!draft) return
    setDiscarding(true)
    try {
      await scope.request('market.discardPublishDraft', { id: draft.id })
      toast(t('marketplace:published.toast.discarded', { name: draft.manifest.name }))
      await store.getState().load()
      closeFlow('discard')
      if (alive.current) back()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDiscarding(false)
    }
  }

  const fixWithAgent = () => {
    const now = getPublishFlow(id) ?? latest.current
    const list = problems
      .map((item) => `- ${item.path ? `${item.path}: ` : ''}${item.text ?? item.message}`)
      .join('\n')
    const reason = draft?.error ? `\n- ${draft.error}` : ''
    const source = publishFlowSourceLabel(now, t('marketplace:publishFlow.review.crumb'))
    const prompt = t('marketplace:redesign.publish.fixWithAgentPrompt', {
      source,
      problems: `${list}${reason}` || checkError || '',
    })
    askAgent(prompt, publishFlowFixProjectPath(now))
  }

  const convert = async () => {
    if (converting) return
    const target = (getPublishFlow(id) ?? latest.current).folder
    setConverting(true)
    setFailure(null)
    try {
      const converted = await scope.request('market.convertFolder', { path: target })
      applyConvertedPublishFlow(
        id,
        converted.path,
        homeShort(converted.path),
        discardStaged,
        converted.staged === true,
      )
      if (!alive.current) return
      setPlan(null)
      setChecking(true)
      setAttempt((n) => n + 1)
    } catch (error) {
      if (alive.current) setFailure({ message: errorMessage(error), problems: [] })
    } finally {
      if (alive.current) setConverting(false)
    }
  }

  const publish = async () => {
    if (!ask || !ready || busy) return
    setBusy(true)
    setFailure(null)
    try {
      const sent = await scope.request('market.publishFolder', {
        path: flow.folder,
        ...(flow.draftId ? { draftId: flow.draftId } : {}),
        ...(fresh
          ? {
              visibility,
              listing: { name: name.trim(), description: line.trim(), about: about.trim() },
            }
          : {}),
        ...(newVersion ? { notes } : {}),
        ...(ask.publisher ? { handle: handle.trim() } : {}),
      })
      if (alive.current) markPublishFlowDone(id)
      else closeFlow('complete')
      if (sent.held !== undefined) {
        toast(t('marketplace:published.toast.held', { name: ask.item.name, version: sent.held }))
      } else {
        toast(
          t('marketplace:published.toast.published', { name: ask.item.name, version: ask.version }),
          undefined,
          { tone: 'success' },
        )
      }
      void store.getState().load()
      setResult(sent)
    } catch (error) {
      setFailure({ message: errorMessage(error), problems: problemsOf(error) })
    } finally {
      setBusy(false)
    }
  }

  const source = publishFlowSourceLabel(flow, ask ? (flow.staged ? ask.item.name : ask.folder) : '')
  const crumb = ask && newVersion ? ask.item.name : t('marketplace:publishFlow.review.crumb')
  const shownHandle =
    published?.mine?.publisher?.handle ?? (handle.trim() || ask?.publisher?.suggested || '')
  const title = fresh ? name.trim() || ask!.item.name : (ask?.item.name ?? '')

  // Nothing yet, or nothing that can be published: no page to review.
  if (!ask) {
    return (
      <ListingFrame
        back={leave}
        label={t('marketplace:publishFlow.review.back')}
        crumb={crumb}
        rise
      >
        <NoReview
          plan={plan}
          checking={checking}
          checkError={checkError}
          source={source}
          converting={converting}
          failure={failure}
          onConvert={() => void convert()}
          onAgain={checkAgain}
          onFix={fixWithAgent}
          onPick={(candidate) => {
            if (!candidate.path) return
            pickPublishCandidate(id, {
              path: candidate.path,
              subpath: candidate.subpath,
              localLabel: homeShort(candidate.path),
            })
            setPlan(null)
            checkAgain()
          }}
          onLeave={leave}
        />
      </ListingFrame>
    )
  }

  const primaryLabel =
    newVersion && ask.version
      ? t('session:marketPublish.publishVersion', { version: ask.version })
      : t('session:marketPublish.publish')
  const visibilityNote =
    visibility === 'private'
      ? t('session:marketPublish.reviewNoticePrivate')
      : t('marketplace:publishFlow.review.scanPublic')

  return (
    <ListingFrame
      back={leave}
      label={t('marketplace:publishFlow.review.back')}
      crumb={crumb}
      preserveLabel
      rise
    >
      <header className="mx-hero pf-hero">
        <ItemTile
          subject={listingSubject(
            {
              id: ask.listingId,
              kind: ask.item.kind,
              harness: ask.item.harness,
              slug: ask.item.slug,
            },
            icon,
          )}
          size="big"
        />
        <div className="mx-hero__text">
          <h1>
            {title}
            {newVersion && ask.previous && ask.version && (
              <span className="pf-chip">
                {ask.previous} → {ask.version}
              </span>
            )}
          </h1>
          <div className="mx-hero__by pf-hero__by">
            {shownHandle && <b>@{shownHandle}</b>}
            <span>{kindName(ask.item.kind)}</span>
            {newVersion ? (
              <>
                <span>{t(`session:marketPublish.visibility.${ask.visibility}`)}</span>
                <span>{t('marketplace:publishFlow.review.installs', { count: ask.installs })}</span>
              </>
            ) : (
              <span className="mx-mono">{source}</span>
            )}
          </div>
        </div>
        <div className="mx-hero__act">
          <Button size="md" variant="secondary" onClick={leave}>
            {newVersion ? t('session:marketPublish.notNow') : t('common:actions.cancel')}
          </Button>
          <Button
            size="md"
            variant="primary"
            loading={busy}
            disabled={!ready}
            onClick={() => void publish()}
          >
            {primaryLabel}
          </Button>
        </div>
      </header>

      {asked && (
        <div className="pf-asked">
          {isHarness(agentId) && <AgentMark agent={agentId} size={20} dot={null} />}
          <div className="pf-asked__text">
            <b>{t('marketplace:publishFlow.review.asked', { agent: agentLabel })}</b>
            <span>
              {draft?.sessionTitle
                ? t('marketplace:publishFlow.review.askedIn', { session: draft.sessionTitle })
                : t('marketplace:publishFlow.review.askedAnywhere')}{' '}
              {t('marketplace:publishFlow.review.waits')}{' '}
              {knownSession(draft?.sessionId) && (
                <button
                  type="button"
                  className="pf-link"
                  onClick={() => openKnownSession(draft?.sessionId)}
                >
                  {t('marketplace:published.listing.openSession')}
                </button>
              )}
            </span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            loading={discarding}
            onClick={() => void discardDraft()}
          >
            {t('marketplace:published.needs.discard')}
          </Button>
        </div>
      )}

      {checkError && (
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishFlow.review.checkFailed', { source })}
          message={checkError}
          action={
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={checkAgain}
            >
              {t('marketplace:publishFlow.review.checkAgain')}
            </Button>
          }
        />
      )}

      {draft?.error && (
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishFlow.review.refused', {
            version: draft.manifest.version,
          })}
          message={draft.error}
          problems={draft.problems}
        />
      )}

      {problems.length > 0 && (
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishFlow.review.problemsTitle', { count: problems.length })}
          message={t('marketplace:publishFlow.review.problemsText', {
            where: new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(
              rows.filter((row) => row.state === 'bad').map((row) => row.title),
            ),
            count: failedRows,
          })}
          action={
            <>
              <Button
                size="sm"
                variant="primary"
                icon={<Icon icon={Message01Icon} size={14} />}
                onClick={fixWithAgent}
              >
                {t('marketplace:publishFlow.review.fixWithAgent')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                loading={checking}
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={checkAgain}
              >
                {t('marketplace:publishFlow.review.checkAgain')}
              </Button>
            </>
          }
        />
      )}

      {failure && (
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishFlow.review.publishFailed', { name: ask.item.name })}
          message={failure.message}
          problems={failure.problems}
          action={
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={checkAgain}
            >
              {t('marketplace:publishFlow.review.checkAgain')}
            </Button>
          }
        />
      )}

      <div className="pf-cols">
        <div className="pf-main">
          {fresh ? (
            <>
              <section className="pf-sec">
                <Heading end={t('marketplace:publishFlow.review.lookWhere')}>
                  {t('marketplace:publishFlow.review.look')}
                </Heading>
                <div className="pf-box pf-look">
                  <DiscoverRowPreview
                    tile={
                      <ItemTile
                        subject={listingSubject(
                          { kind: ask.item.kind, harness: ask.item.harness, slug: ask.item.slug },
                          icon,
                        )}
                      />
                    }
                    name={title}
                    publisher={shownHandle ? `@${shownHandle}` : ''}
                    kindLabel={kindName(ask.item.kind)}
                    description={line}
                  />
                </div>
              </section>

              <section className="pf-sec">
                <Heading>{t('marketplace:publishFlow.review.listing')}</Heading>
                <div className="pf-box pf-form">
                  {ask.publisher && (
                    <Field
                      label={t('session:marketPublish.publisherName')}
                      htmlFor={`${id}-handle`}
                      hint={t('session:marketPublish.publisherHint')}
                      invalid={handleIssue}
                    >
                      <span
                        className="pf-input pf-input--handle"
                        data-invalid={handleIssue || undefined}
                      >
                        <span aria-hidden="true">@</span>
                        <input
                          id={`${id}-handle`}
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          maxLength={32}
                          value={handle}
                          aria-invalid={handleIssue}
                          onChange={(event) => {
                            const next = event.target.value.toLowerCase()
                            setHandle(next)
                            updatePublishFlowEdits(id, { handle: next })
                          }}
                        />
                      </span>
                    </Field>
                  )}
                  <Field label={t('marketplace:publishFlow.review.name')} htmlFor={`${id}-name`}>
                    <input
                      id={`${id}-name`}
                      className="pf-input"
                      type="text"
                      maxLength={LISTING_NAME_CHARS}
                      value={name}
                      aria-invalid={nameIssue}
                      onChange={(event) => {
                        const next = event.target.value
                        edited.current.name = true
                        setName(next)
                        updatePublishFlowEdits(id, { name: next })
                      }}
                    />
                  </Field>
                  <Field
                    label={t('marketplace:publishFlow.review.line')}
                    htmlFor={`${id}-line`}
                    end={`${lineLength(line)} / ${LISTING_LINE_CHARS}`}
                    hint={lineHintText}
                    invalid={lineIssue !== null}
                  >
                    <input
                      id={`${id}-line`}
                      className="pf-input"
                      type="text"
                      value={line}
                      aria-invalid={lineIssue !== null}
                      onChange={(event) => {
                        const next = event.target.value.replace(/[\r\n]+/g, ' ')
                        edited.current.line = true
                        setLine(next)
                        updatePublishFlowEdits(id, { line: next })
                      }}
                    />
                  </Field>
                  <Field
                    label={
                      <>
                        {t('marketplace:publishFlow.review.about')}{' '}
                        <span className="pf-field__opt">
                          · {t('marketplace:publishFlow.review.optional')}
                        </span>
                      </>
                    }
                    htmlFor={`${id}-about`}
                  >
                    <textarea
                      id={`${id}-about`}
                      className="pf-input"
                      rows={4}
                      maxLength={LISTING_ABOUT_CHARS}
                      value={about}
                      onChange={(event) => {
                        const next = event.target.value
                        edited.current.about = true
                        setAbout(next)
                        updatePublishFlowEdits(id, { about: next })
                      }}
                    />
                  </Field>
                </div>
              </section>

              <section className="pf-sec">
                <Heading>{t('marketplace:publishFlow.review.who')}</Heading>
                <div
                  className="pf-vis"
                  role="radiogroup"
                  aria-label={t('marketplace:publishFlow.review.who')}
                >
                  {(['public', 'private'] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={visibility === option}
                      className="pf-vis__card"
                      data-on={visibility === option || undefined}
                      onClick={() => {
                        edited.current.visibility = true
                        setVisibility(option)
                        updatePublishFlowEdits(id, { visibility: option })
                      }}
                    >
                      <Icon icon={VISIBILITY_ICON[option]} size={17} />
                      <span>
                        <b>{t(`session:marketPublish.visibility.${option}`)}</b>
                        <small>
                          {t(`marketplace:publishFlow.review.visibilityLine.${option}`)}
                        </small>
                      </span>
                    </button>
                  ))}
                </div>
                <p className="pf-note">
                  <Icon icon={Shield01Icon} size={14} />
                  <span>{visibilityNote}</span>
                </p>
              </section>
            </>
          ) : (
            <>
              <section className="pf-sec">
                <Heading
                  end={
                    asked && isHarness(agentId) ? (
                      <span className="pf-by">
                        <AgentMark agent={agentId} size={13} dot={null} />
                        {t('marketplace:publishFlow.review.writtenBy', { agent: agentLabel })}
                      </span>
                    ) : null
                  }
                >
                  {t('marketplace:publishFlow.review.whatsNew')}
                </Heading>
                <textarea
                  id={`${id}-notes`}
                  className="pf-input pf-notes"
                  rows={4}
                  maxLength={LISTING_NOTES_CHARS}
                  aria-label={t('marketplace:publishFlow.review.whatsNew')}
                  placeholder={t('session:marketPublish.notesPlaceholder')}
                  value={notes}
                  onChange={(event) => {
                    const next = event.target.value
                    edited.current.notes = true
                    setNotes(next)
                    updatePublishFlowEdits(id, { notes: next })
                  }}
                />
              </section>
              {ask.changes ? (
                <ChangesCard ask={ask} />
              ) : (
                <section className="pf-sec">
                  <Heading>{t('marketplace:publishFlow.review.uploads')}</Heading>
                  <UploadsList ask={ask} />
                </section>
              )}
            </>
          )}

          {ask.workflow && (
            <section className="pf-sec">
              <Heading>{t('marketplace:publishFlow.review.steps')}</Heading>
              <div className="pf-box pf-flowchart">
                <WorkflowChart workflow={ask.workflow} hostId={null} />
              </div>
            </section>
          )}

          {hasDetails(ask) && (
            <section className="pf-sec">
              <Heading>{t('marketplace:publishFlow.review.details')}</Heading>
              <div className="pf-box pf-details">
                <PublishDetails entry={ask} />
              </div>
            </section>
          )}

          {ask.theme && (
            <section className="pf-sec">
              <Heading>{t('marketplace:publishFlow.review.themeChecks')}</Heading>
              <div className="pf-box">
                <ThemeCheckGrid theme={ask.theme} />
              </div>
            </section>
          )}
        </div>

        <aside className="pf-rail">
          {newVersion && <WhoGetsCard ask={ask} />}
          <ChecksCard rows={rows} checking={checking} />
          {fresh && <UploadsCard ask={ask} bytesLabel={bytes(ask.bytes)} />}
        </aside>
      </div>

      {result && (
        <PublishLiveDialog
          result={result}
          version={ask.version ?? result.current ?? ''}
          onDone={() => {
            closeFlow('complete')
            back()
          }}
          onView={() => {
            closeFlow('complete')
            back()
            openMarketplace({ item: publishedItem(result.id), tab: 'published' })
          }}
        />
      )}
    </ListingFrame>
  )
}

/** The files of a version, when they cannot be compared with the current one. */
function UploadsList({ ask }: { ask: Ask }) {
  return (
    <ul className="pf-box pf-diff" data-selectable="">
      {ask.files.map((file) => (
        <li key={file.path}>
          <span className="pf-diff__sign" aria-hidden="true" />
          <code>{file.path}</code>
          <small>{bytes(file.size)}</small>
        </li>
      ))}
    </ul>
  )
}

/** Whether the version has more to show than a skill's own files: what it adds, runs or came from. */
function hasDetails(ask: Ask): boolean {
  return Boolean(
    ask.converted ||
    ask.fromTask ||
    ask.plugin ||
    ask.runs.length > 0 ||
    (ask.item.kind !== 'skill' && ask.adds.some((group) => group.label !== 'steps')),
  )
}

/** What the page says while there is nothing to review: checking, a failure, or a way on. */
function NoReview({
  plan,
  checking,
  checkError,
  source,
  converting,
  failure,
  onConvert,
  onAgain,
  onFix,
  onPick,
  onLeave,
}: {
  plan: PublishPlan | null
  checking: boolean
  checkError: string | null
  source: string
  converting: boolean
  failure: { message: string; problems: MarketProblem[] } | null
  onConvert: () => void
  onAgain: () => void
  onFix: () => void
  onPick: (candidate: PublishCandidate) => void
  onLeave: () => void
}) {
  const { t } = useTranslation(['marketplace', 'session', 'common'])
  const kindName = useKindName()
  if (checkError) {
    return (
      <div className="pf-nothing">
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishFlow.review.checkFailed', { source })}
          message={checkError}
          action={
            <>
              <Button
                size="sm"
                variant="secondary"
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={onAgain}
              >
                {t('marketplace:publishFlow.review.checkAgain')}
              </Button>
              <Button size="sm" variant="ghost" onClick={onLeave}>
                {t('marketplace:publishFlow.review.back')}
              </Button>
            </>
          }
        />
      </div>
    )
  }
  if (checking || !plan) {
    return (
      <p className="pf-checking" role="status">
        <TurnDots phase="working" />
        {t('marketplace:published.dialogs.folder.checking', { folder: source })}
      </p>
    )
  }
  if (plan.candidates && plan.candidates.length > 0) {
    return (
      <div className="pf-nothing">
        <Heading end={t('marketplace:publishFlow.sheet.pickOne')}>
          {t('marketplace:publishFlow.sheet.foundIn', {
            count: plan.candidates.length,
            source,
          })}
        </Heading>
        <div className="pf-cards" data-cols="3">
          {plan.candidates.map((candidate) => (
            <PickCard
              key={`${candidate.kind}:${candidate.subpath}`}
              tile={
                <ItemTile
                  subject={listingSubject({
                    kind: candidate.kind,
                    slug: candidate.slug ?? candidate.subpath,
                  })}
                  size="compact"
                />
              }
              name={candidate.name}
              line={[kindName(candidate.kind), candidate.version].filter(Boolean).join(' · ')}
              disabled={!candidate.path}
              onClick={() => candidate.path && onPick(candidate)}
            />
          ))}
        </div>
      </div>
    )
  }
  if (plan.convertible) {
    return (
      <div className="pf-nothing">
        <FlowError
          icon={<Icon icon={InformationCircleIcon} size={18} />}
          title={t('marketplace:published.dialogs.folder.convertTitle', {
            harness: t(`session:marketPublish.harness.${plan.convertible}`),
          })}
          message={t('marketplace:published.dialogs.folder.convertText')}
          problems={failure ? [{ message: failure.message }] : undefined}
          action={
            <Button size="sm" variant="secondary" loading={converting} onClick={onConvert}>
              {t('marketplace:published.dialogs.folder.convert')}
            </Button>
          }
        />
      </div>
    )
  }
  return (
    <div className="pf-nothing">
      <FlowError
        icon={<Icon icon={Alert02Icon} size={18} />}
        title={t('marketplace:published.dialogs.folder.nothing')}
        message={t('marketplace:published.dialogs.folder.nothingText')}
        action={
          <>
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={Message01Icon} size={14} />}
              onClick={onFix}
            >
              {t('marketplace:publishFlow.review.fixWithAgent')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={RefreshIcon} size={14} />}
              onClick={onAgain}
            >
              {t('marketplace:publishFlow.review.checkAgain')}
            </Button>
          </>
        }
      />
      <ProblemList problems={plan.problems} />
    </div>
  )
}
