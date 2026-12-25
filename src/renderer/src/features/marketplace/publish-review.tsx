// The publish page: the item page itself, as everyone will see it, under a bar that holds its
// state, Edit and Preview, the language menu, what is left and Publish. In Edit, the blocks an
// author can change have dashed frames and say where their text came from; Preview drops both and
// adds the row Discover will show. A first publish, a refused one and a new version are all this
// page; problems stay on it with the way to fix them.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AiMagicIcon,
  Alert02Icon,
  File01Icon,
  GithubIcon,
  InformationCircleIcon,
  Message01Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { PublishPlan } from '@shared/agent-host'
import { CATEGORIES } from '@shared/market-categories'
import type {
  ListingOrigin,
  ListingOrigins,
  PublishCandidate,
  PublishThemeCheckSummary,
} from '@shared/market-inspect'
import { pickLocalized, UNKNOWN_LANGUAGE } from '@shared/listing-locale'
import {
  followedListing,
  followedOrigins,
  hasText,
  languageState,
  listingTextOf,
  localesOf,
  publishLanguages,
  publishLeft,
  sameCode,
  restoreEmptyText,
  textTooLong,
  withDraftText,
  withUnsavedText,
  type LeftItem,
  type ListingText,
} from '@shared/market-listing-text'
import {
  addUnsaved,
  clearUnsaved,
  DEFAULT_PUBLISH_VISIBILITY,
  HANDLE,
  isPublishableKind,
  LISTING_ABOUT_CHARS,
  LISTING_CATEGORIES_MAX,
  LISTING_LINE_CHARS,
  LISTING_NAME_CHARS,
  LISTING_NOTES_CHARS,
  reviewVersions,
  savesListingText,
  type ListingChange,
  type MarketProblem,
  type MineListing,
  type PublishDraftEdits,
  type PublishListingText,
  type PublishResult,
  type PublishVisibility,
  type UnsavedListing,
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
import { Markdown } from '@renderer/features/session/markdown'
import { PublishDetails } from '@renderer/features/session/entries/market-publish-entry'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { WorkflowChart } from '@renderer/features/tasks/workflow-chart'
import { bytes, monthDay } from '@renderer/lib/format'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { openMarketplace } from '@renderer/stores/view'
import { DiscoverRowPreview } from './discover-views'
import { useChoosableAgents } from './hooks'
import { ItemFactsStrip, type FactItem } from './item-page-parts'
import { GithubNeedAction } from './github-need'
import { githubNeedOf, type GithubNeed } from './github-need-model'
import { ListingFrame } from './parts'
import { homeShort } from './model'
import {
  adoptPublishFlow,
  applyConvertedPublishFlow,
  closePublishFlow,
  getPublishFlow,
  markPublishFlowDone,
  openPublishReview,
  pickPublishCandidate,
  problemsOf,
  reconcilePublishFlowOnUnmount,
  updatePublishFlowEdits,
  usePublishFlow,
  type PublishFlow,
  type PublishFlowCloseReason,
} from './publish-flow'
import { CategoryPicker, ExamplesBlock, LinksBlock, RefusedHere } from './publish-extras'
import { PublishLiveDialog } from './publish-live'
import {
  Editable,
  LanguageMenu,
  LeftMenu,
  LineEditor,
  OriginTag,
  PinnedTag,
  PublishBar,
  SourceTag,
  type BarState,
  type LeftRow,
  type PublishMode,
  type SourceKind,
} from './publish-page'
import { ScreenshotsBlock } from './publish-screenshots'
import { usePublishShots } from './publish-shots'
import { languageName } from './publish-language'
import { PublishPanel } from './publish-panel'
import { FlowError, PickCard, ProblemList } from './publish-parts'
import { checkRows, failedCount, problemLine } from './publish-review-model'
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
import './publish-page.css'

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
  const cells: { title: string; text: ReactNode; wide?: boolean }[] = [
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
    ...(theme.hints
      ? [
          {
            title: t('redesign.publish.themeCheck.hintsTitle'),
            text: theme.hints.map((hint, at) => <span key={at}>{problemLine(hint)}</span>),
            wide: true,
          },
        ]
      : []),
  ]
  return (
    <div className="pf-cells">
      {cells.map((cell) => (
        <div key={cell.title} data-wide={cell.wide || undefined}>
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

/** A section of the page as the item page draws it, with a tag or a word at its end. */
function Section({
  title,
  end,
  children,
}: {
  title: string
  end?: ReactNode
  children: ReactNode
}) {
  return (
    <section>
      <div className="mx-sec-head">
        <h2>{title}</h2>
        {end && <span className="mx-sec-head__end">{end}</span>}
      </div>
      {children}
    </section>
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

function stamped(edits: PublishDraftEdits): PublishDraftEdits {
  return { ...edits, updatedAt: Date.now() }
}

type Editing = 'name' | 'line' | 'readme' | null

/** The block of the page a field path of the service names, where a refusal shows its reason. */
type Block =
  | 'name'
  | 'line'
  | 'readme'
  | 'examples'
  | 'screenshots'
  | 'category'
  | 'links'
  | 'install'
  | 'notes'

function blockOf(field: string | null | undefined): Block | null {
  if (!field) return null
  const last = field.split('.').pop()
  switch (last) {
    case 'name':
      return 'name'
    case 'description':
      return 'line'
    case 'readme':
    case 'about':
      return 'readme'
    case 'examples':
      return 'examples'
    case 'screenshots':
    case 'icon':
      return 'screenshots'
    case 'category':
    case 'tags':
      return 'category'
    case 'license':
    case 'homepage':
    case 'source':
      return 'links'
    case 'permissions':
    case 'files':
      return 'install'
    case 'notes':
      return 'notes'
    default:
      return null
  }
}

/** The service said no to `link`, as one from before it took Anyone with the link does. */
function linkRefused(message: string): boolean {
  return /visibility must be/i.test(message) && !/\blink\b/.test(message)
}

/** How a skill is used once installed, per agent, as the item page says it. */
function SkillUse({ slug }: { slug: string }) {
  const { t } = useTranslation('marketplace')
  const agents = useChoosableAgents()
  return (
    <div className="pp-use">
      {agents.slice(0, 4).map((agent) => (
        <div key={agent.id} className="pp-use__r">
          <AgentMark agent={agent.id} size={16} dot={null} />
          <b>{agent.name}</b>
          {agent.id === 'claude-code' ? (
            <span>
              <code>/{slug}</code>
            </span>
          ) : (
            <span>{t('publishPage.use.describe')}</span>
          )}
          <small>{t('publishPage.use.auto')}</small>
        </div>
      ))}
    </div>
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
  // What the publisher left on this page before, kept on the host with the folder's draft.
  const folderDraft = published?.drafts.find((d) => d.path === flow.folder) ?? null
  const stored: PublishDraftEdits | null = folderDraft?.edits ?? null
  // What the Marketplace found in the folder, until a version of it passes.
  const refusedDraft = draft ?? folderDraft
  const refusedProblems = refusedDraft?.problems ?? []

  const [plan, setPlan] = useState<PublishPlan | null>(flow.plan)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checking, setChecking] = useState(flow.plan === null)
  const [attempt, setAttempt] = useState(0)
  const first = flow.plan?.ask ?? null
  const [ownText, setOwnText] = useState<ListingText | null>(flow.edits?.text ?? null)
  const [ownAbout, setOwnAbout] = useState<string | null>(flow.edits?.about ?? null)
  // An existing listing's README in another language than its original, as typed here.
  const [ownReadmes, setOwnReadmes] = useState<Record<string, string>>({})
  const [ownCategories, setOwnCategories] = useState<string[] | undefined>(flow.edits?.categories)
  const [ownExtras, setOwnExtras] = useState<
    Partial<Record<'homepage' | 'license', string | null>> & { examples?: string[] }
  >(() => ({
    ...(flow.edits?.examples ? { examples: flow.edits.examples } : {}),
    ...(flow.edits?.homepage !== undefined ? { homepage: flow.edits.homepage } : {}),
    ...(flow.edits?.license !== undefined ? { license: flow.edits.license } : {}),
  }))
  const [notes, setNotes] = useState(flow.edits?.notes ?? stored?.notes ?? first?.notes ?? '')
  const [visibility, setVisibility] = useState<PublishVisibility>(
    flow.edits?.visibility ??
      stored?.visibility ??
      (first?.visibility === 'private' || first?.visibility === 'link'
        ? first.visibility
        : DEFAULT_PUBLISH_VISIBILITY),
  )
  const [handle, setHandle] = useState(flow.edits?.handle ?? first?.publisher?.suggested ?? '')
  const [mode, setMode] = useState<PublishMode>('edit')
  const [language, setLanguage] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing>(null)
  const [categoryOpen, setCategoryOpen] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const [writing, setWriting] = useState<'category' | 'readme' | null>(null)
  // The language the README being written is for.
  const [writingFor, setWritingFor] = useState<string | null>(null)
  const [writeError, setWriteError] = useState<string | null>(null)
  // The READMEs an agent wrote that were not adopted yet, by the language each is written in.
  const [readmeDrafts, setReadmeDrafts] = useState<Record<string, string>>({})
  const [panel, setPanel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [converting, setConverting] = useState(false)
  const [discarding, setDiscarding] = useState(false)
  const [failure, setFailure] = useState<{
    message: string
    problems: MarketProblem[]
    need?: GithubNeed | null
  } | null>(null)
  // The field being set back to follow the repository.
  const [unpinning, setUnpinning] = useState<string | null>(null)
  const [result, setResult] = useState<PublishResult | null>(null)

  // What the publisher has changed stays when a check runs again; the rest follows the files.
  const edited = useRef({
    notes: flow.edits?.notes !== undefined || Boolean(stored?.notes),
    visibility: flow.edits?.visibility !== undefined || Boolean(stored?.visibility),
  })
  // What the folder's draft last held, for a save that ends after the page closed.
  const kept = useRef<{
    notes?: string
    unsaved?: UnsavedListing
    wrote?: boolean
    done?: boolean
  }>({})
  // The name or one line being edited, and how it was when it was opened.
  const field = useRef<{
    code: string
    part: 'name' | 'description'
    text: ListingText
    ownText: ListingText | null
    flowText: ListingText | undefined
    unsaved: UnsavedListing
  } | null>(null)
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

  /** Takes a check's answer: the plan, and the notes and visibility that were not changed. */
  const adopt = (next: PublishPlan) => {
    setPlan(next)
    setCheckError(null)
    adoptPublishFlow(id, next, discardStaged)
    const ask = next.ask
    if (!ask) return
    if (!edited.current.notes) setNotes(ask.notes ?? '')
    if (!edited.current.visibility)
      setVisibility(
        ask.visibility === 'private' || ask.visibility === 'link'
          ? ask.visibility
          : DEFAULT_PUBLISH_VISIBILITY,
      )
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
  const stands: MineListing | null =
    ask?.listingId != null
      ? (published?.mine?.listings.find((item) => item.id === ask.listingId) ?? null)
      : null
  // A version of the listing's repository changes what is not pinned, so the page shows that.
  const follows = Boolean(stands?.pins && plan?.origins)
  const listing =
    stands && ask && plan && follows ? followedListing(stands, ask.item, plan) : stands
  const problems = plan?.problems ?? []
  const rows = ask ? checkRows(ask, problems, t) : []
  const failedRows = failedCount(rows)

  // The page leaves out the blocks and the visibility that came with this only for a service that
  // says it does not keep a listing's text; one that says nothing gives its reason when it refuses.
  const textApi = savesListingText(published?.mine)
  // An existing listing's text is written to it as each block is done, where the service can.
  const writesLive = textApi && listing !== null
  // What was changed and is not on the listing yet. Where edits save at once, the rest of a kept
  // draft is on the listing or older than it, so the listing's own fields show.
  const unsaved: UnsavedListing = flow.edits?.unsaved ?? stored?.unsaved ?? {}
  const under = writesLive ? null : stored
  const planText = plan?.listing ?? null
  // The text starts from the listing a new version belongs to, else from the files; a kept
  // draft lies over either, and what is typed now over that.
  const fromSource: ListingText | null = !ask
    ? null
    : listing
      ? listingTextOf(listing.name, listing.description, listing.language, listing.locales)
      : listingTextOf(ask.item.name, ask.item.description, planText?.language, planText?.locales)
  const draftText = fromSource && under ? withDraftText(fromSource, under) : fromSource
  const baseText = draftText ? withUnsavedText(draftText, unsaved) : null
  const text = ownText ?? baseText
  const about =
    ownAbout ??
    unsaved.about ??
    under?.about ??
    (listing ? (listing.about ?? '') : (plan?.about ?? ''))
  const categories =
    ownCategories ??
    unsaved.categories ??
    under?.categories ??
    (listing
      ? (listing.categories ?? (listing.category ? [listing.category] : []))
      : planText?.category
        ? [planText.category]
        : [])
  const category = categories[0] ?? null
  const maxCategories = textApi ? LISTING_CATEGORIES_MAX : 1
  const examples =
    ownExtras.examples ??
    unsaved.examples ??
    under?.examples ??
    listing?.examples ??
    (text
      ? planText?.examples?.[text.original === UNKNOWN_LANGUAGE ? 'en' : text.original]
      : undefined) ??
    []
  const extra = (key: 'homepage' | 'license'): string | null =>
    key in ownExtras
      ? (ownExtras[key] ?? null)
      : unsaved[key] !== undefined
        ? unsaved[key]
        : (under?.[key] ?? (listing ? listing[key] : planText?.[key]) ?? null)
  const homepage = extra('homepage')
  const license = extra('license')
  const categoryRequired =
    fresh && ask !== null && ask.item.kind !== 'theme' && ask.item.kind !== 'avatar-pack'
  const languages = text ? publishLanguages(text.original) : []
  const mine = currentLocale()
  const shownLanguage =
    language ?? (text ? (languages.find((code) => sameCode(code, mine)) ?? text.original) : mine)
  const isOriginal = text ? sameCode(shownLanguage, text.original) : true
  const shownNow = useRef(shownLanguage)
  useEffect(() => {
    shownNow.current = shownLanguage
  }, [shownLanguage])
  // Where the repository gave each block, of what is still as it gave it. A listing keeps its own
  // text, so of a new version only its number and notes are the repository's.
  const origins: ListingOrigins = plan?.origins ?? {}
  const textOrigins: ListingOrigins =
    listing && follows
      ? followedOrigins(origins, listing.pins ?? [])
      : listing || under
        ? {}
        : origins
  const lineTouched = ownText !== null
  const extraOrigin = <K extends 'examples' | 'homepage' | 'license'>(key: K) =>
    key in ownExtras ? undefined : textOrigins[key]
  // Where the service keeps a README per language, another language than the original has its own;
  // else the page has the one README, which only its original language writes.
  const readmeIn = (code: string): string | null =>
    writesLive && listing && text && !sameCode(code, text.original)
      ? (ownReadmes[code] ?? unsaved.readmes?.[code] ?? listing.locales?.[code]?.readme ?? '')
      : null
  const ownOther = readmeIn(shownLanguage)
  // The repository's own, which a first publish sends as it is.
  const repositoryReadme = listing
    ? null
    : ((isOriginal
        ? ownAbout === null && about === ''
          ? plan?.readmes?.['']
          : undefined
        : plan?.readmes?.[shownLanguage]) ?? null)
  const otherReadme = ownOther ?? repositoryReadme
  const readmeLocked = repositoryReadme !== null || (!isOriginal && ownOther === null)
  const readmeLanguage = readmeLocked && !repositoryReadme && text ? text.original : shownLanguage
  const readmeDraft = readmeLocked ? null : (readmeDrafts[shownLanguage] ?? null)
  const dropReadmeDraft = () =>
    setReadmeDrafts((now) =>
      Object.fromEntries(Object.entries(now).filter(([code]) => code !== shownLanguage)),
    )

  /** The folder's draft as a new version keeps it: its notes, and what the listing lacks. */
  const versionEdits = (
    ofNotes: string | null | undefined,
    lacks: UnsavedListing,
  ): PublishDraftEdits | null =>
    listing && text
      ? {
          language: text.original,
          name: listing.name,
          description: listing.description,
          locales: {},
          about: null,
          categories: null,
          notes: ofNotes?.trim() ? ofNotes : null,
          visibility: null,
          examples: null,
          homepage: null,
          license: null,
          unsaved: lacks,
          updatedAt: 0,
        }
      : null
  const saveDraft = (edits: PublishDraftEdits) => {
    const kind = ask?.item.kind
    if (!ask || !isPublishableKind(kind) || kept.current.done) return
    kept.current.wrote = true
    scope
      .request('market.saveDraftEdits', {
        path: flow.folder,
        listingId: ask.listingId,
        manifest: {
          slug: ask.item.slug,
          name: ask.item.name,
          kind,
          description: ask.item.description,
          version: ask.version ?? '0.0.0',
        },
        edits: stamped(edits),
      })
      .catch(() => {})
  }
  // The flow holds the newest while it is open; a save can end after it closed.
  const unsavedNow = () =>
    getPublishFlow(id)?.edits?.unsaved ?? kept.current.unsaved ?? stored?.unsaved ?? {}
  const setUnsaved = (next: UnsavedListing) => {
    kept.current.unsaved = next
    updatePublishFlowEdits(id, { unsaved: next })
  }
  /** Notes a change the listing does not have, until a save says it does. */
  const changing = (change: UnsavedListing) => {
    if (newVersion) setUnsaved(addUnsaved(unsavedNow(), change))
  }
  /** Saves what the listing lacks to the folder's draft, when there is any or a draft to empty. */
  const keepDraft = () => {
    if (Object.keys(unsavedNow()).length === 0 && !kept.current.wrote && !stored) return
    const edits = versionEdits(
      getPublishFlow(id)?.edits?.notes ?? kept.current.notes ?? stored?.notes,
      unsavedNow(),
    )
    if (edits && !flow.staged) saveDraft(edits)
  }
  /** Follows a save of `change` to the listing; one that failed stays in the folder's draft. */
  const saving = (change: UnsavedListing, request: Promise<unknown>) => {
    request.then(
      () => {
        setUnsaved(clearUnsaved(unsavedNow(), change))
        // Cancelling a field open meanwhile must not bring back what is on the listing now.
        if (field.current) field.current.unsaved = clearUnsaved(field.current.unsaved, change)
        // Right away, as the page can close before it saves its draft by itself.
        if (kept.current.wrote || stored) keepDraft()
        void store.getState().load()
      },
      (error: unknown) => {
        keepDraft()
        toast(errorMessage(error), undefined, { tone: 'warning' })
      },
    )
  }

  const setText = (change: (now: ListingText) => ListingText) => {
    if (!text) return
    const next = change(text)
    setOwnText(next)
    updatePublishFlowEdits(id, { text: next })
  }
  /** The part of what the listing lacks that a language's name or one line is kept in. */
  const unsavedPart = (
    from: UnsavedListing,
    code: string,
    part: 'name' | 'description',
  ): UnsavedListing => {
    if (text && sameCode(code, text.original)) {
      return from[part] === undefined ? {} : { [part]: from[part] }
    }
    const own = from.locales?.[code]
    return own ? { locales: { [code]: own } } : {}
  }
  const setTextOf = (code: string, part: 'name' | 'description', value: string) => {
    if (!text) return
    const original = sameCode(code, text.original)
    const was = text.texts[code]
    const next: ListingText = {
      ...text,
      texts: {
        ...text.texts,
        [code]: {
          name: was?.name ?? text.texts[text.original]?.name ?? '',
          description: was?.description ?? '',
          [part]: value,
          origin: original ? 'original' : 'confirmed',
        },
      },
    }
    // The field shows what is typed; what is kept never has a listing's text emptied.
    const keeps = listing && fromSource ? restoreEmptyText(next, fromSource, code) : next
    setOwnText(next)
    updatePublishFlowEdits(id, { text: keeps })
    if (!newVersion) return
    const now = unsavedNow()
    const own = keeps.texts[code]
    if (keeps !== next && (original || !own || own === fromSource?.texts[code])) {
      setUnsaved(clearUnsaved(now, unsavedPart(now, code, part)))
    } else if (original) changing({ [part]: value })
    else if (own) {
      changing({ locales: { [code]: { name: own.name, description: own.description } } })
    }
  }
  /** Saves the folder's draft right away, as the page can close before it does by itself. */
  const keepText = (now: ListingText) => {
    if (writesLive) keepDraft()
    else if ((kept.current.wrote || stored) && !flow.staged) {
      saveDraft(textEdits(now, unsavedNow()))
    }
  }
  /** Leaves the open name or one line; the text when one was empty and is the listing's again. */
  const leaveField = (): ListingText | null => {
    const open = field.current
    field.current = null
    if (!open || !text || !listing || !fromSource || ownText === open.ownText) return null
    const restored = restoreEmptyText(text, fromSource, open.code)
    if (restored === text) return null
    setOwnText(restored)
    keepText(restored)
    return restored
  }
  /** Closes the open name or one line without what was typed since it was opened. */
  const cancelField = () => {
    const open = field.current
    field.current = null
    setEditing(null)
    if (!open || ownText === open.ownText) return
    setOwnText(open.ownText)
    updatePublishFlowEdits(id, { text: open.flowText })
    if (newVersion) {
      const now = unsavedNow()
      setUnsaved(
        addUnsaved(
          clearUnsaved(now, unsavedPart(now, open.code, open.part)),
          unsavedPart(open.unsaved, open.code, open.part),
        ),
      )
    }
    keepText(open.text)
  }
  /** Opens a block to edit, or none; a name or one line open until then is left. */
  const openBlock = (what: Editing, code = shownLanguage) => {
    const restored = leaveField()
    setEditing(what)
    if (!text || (what !== 'name' && what !== 'line')) return
    field.current = {
      code,
      part: what === 'name' ? 'name' : 'description',
      text: restored ?? text,
      ownText: restored ?? ownText,
      flowText: restored ?? flow.edits?.text,
      unsaved: unsavedNow(),
    }
  }
  const confirmLanguage = (code: string) => {
    const machine = text?.texts[code]
    if (machine?.origin !== 'machine') return
    changing({ locales: { [code]: { name: machine.name, description: machine.description } } })
    setText((now) => {
      const was = now.texts[code]
      if (!was || was.origin !== 'machine') return now
      return { ...now, texts: { ...now.texts, [code]: { ...was, origin: 'confirmed' } } }
    })
  }
  const setAbout = (value: string) => {
    setOwnAbout(value)
    changing({ about: value })
    updatePublishFlowEdits(id, { about: value })
  }
  /** Writes a change to the existing listing at once; it takes effect with no new version. */
  const writeBack = (change: Omit<ListingChange, 'locales'>) => {
    if (!writesLive || !listing) return
    saving(change, scope.request('market.updateListing', { id: listing.id, change }))
  }
  /** Writes one language's name and one line of the existing listing, or confirms its translation. */
  const writeLanguage = (code: string, confirm = false) => {
    // Nothing typed here yet leaves the listing as it is, unless a translation is confirmed.
    if (!writesLive || !listing || !text || (ownText === null && !confirm)) return
    const own = text.texts[code]
    if (!own) return
    if (sameCode(code, text.original) && !confirm) {
      if (textTooLong(own) || own.name.trim() === '' || own.description.trim() === '') return
      writeBack({ name: own.name.trim(), description: own.description.trim() })
      return
    }
    if (!confirm && (!hasText(own) || textTooLong(own))) return
    saving(
      { locales: { [code]: { name: own.name, description: own.description } } },
      scope.request('market.writeListingText', {
        id: listing.id,
        locale: code,
        text: confirm
          ? { confirm: true }
          : { name: own.name.trim(), description: own.description.trim() },
      }),
    )
  }
  const shownAbout = otherReadme ?? about
  const setShownAbout = (value: string) => {
    if (readmeLocked) return
    if (otherReadme === null) {
      setAbout(value)
      return
    }
    setOwnReadmes((now) => ({ ...now, [shownLanguage]: value }))
    changing({ readmes: { [shownLanguage]: value } })
  }
  const commitReadme = (value: string) => {
    if (!writesLive || !listing || readmeLocked) return
    if (otherReadme === null) {
      writeBack({ about: value.trim() })
      return
    }
    saving(
      { readmes: { [shownLanguage]: value } },
      scope.request('market.writeListingText', {
        id: listing.id,
        locale: shownLanguage,
        text: { readme: value.trim() || null },
      }),
    )
  }
  const setCategories = (next: string[]) => {
    setOwnCategories(next)
    updatePublishFlowEdits(id, { categories: next })
    changing({ categories: next })
    writeBack(
      textApi ? { categories: next, category: next[0] ?? null } : { category: next[0] ?? null },
    )
  }
  /** Has a field follow the repository again, and shows what the repository gives. */
  const unpin = async (path: string) => {
    if (!listing || unpinning) return
    setUnpinning(path)
    try {
      await scope.request('market.unpinField', { id: listing.id, path })
      await store.getState().load()
      const [first, code] = path.split('.')
      const last = path.split('.').pop()
      if (last === 'name' || last === 'description') {
        setOwnText(null)
        updatePublishFlowEdits(id, { text: undefined })
      } else if (path === 'readme') {
        setOwnAbout(null)
        updatePublishFlowEdits(id, { about: undefined })
      } else if (last === 'readme') {
        setOwnReadmes((now) =>
          Object.fromEntries(Object.entries(now).filter(([language]) => language !== code)),
        )
      } else if (first === 'category') {
        setOwnCategories(undefined)
        updatePublishFlowEdits(id, { categories: undefined })
      } else {
        setOwnExtras((now) =>
          Object.fromEntries(Object.entries(now).filter(([key]) => key !== first)),
        )
        updatePublishFlowEdits(id, { [first as 'examples']: undefined })
      }
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setUnpinning(null)
    }
  }
  const setExamples = (next: string[]) => {
    setOwnExtras((now) => ({ ...now, examples: next }))
    updatePublishFlowEdits(id, { examples: next })
    changing({ examples: next })
    writeBack({ examples: next })
  }
  const setLink = (key: 'homepage' | 'license', next: string | null) => {
    setOwnExtras((now) => ({ ...now, [key]: next }))
    updatePublishFlowEdits(id, { [key]: next })
    changing({ [key]: next })
    writeBack({ [key]: next })
  }
  const shots = usePublishShots({
    flowId: id,
    listing: writesLive ? listing : null,
    // Hosts before 0.1.105 publish the folder's own whatever the page says.
    own: fresh && plan?.takesScreenshots ? flow.edits?.screenshots : undefined,
    folder: planText?.screenshots ?? [],
    onSaved: () => void store.getState().load(),
  })
  const shotsChange = writesLive || (fresh && plan?.takesScreenshots === true)

  /** Has the lightweight model pick the category from the files; the publisher can change it. */
  const pickCategory = async () => {
    if (!ask || !text || writing || !categoryRequired || categories.length > 0) return
    const source = text.texts[text.original]
    if (!source || source.name.trim() === '') return
    setWriting('category')
    setWriteError(null)
    try {
      const written = await scope.request('market.writeListing', {
        task: 'category',
        path: flow.folder,
        name: source.name.trim(),
        description: source.description.trim(),
        categories: [...CATEGORIES],
      })
      if (!alive.current) return
      if (written.category && !getPublishFlow(id)?.edits?.categories?.length) {
        setCategories([written.category])
      }
    } catch (error) {
      if (alive.current) setWriteError(errorMessage(error))
    } finally {
      if (alive.current) setWriting(null)
    }
  }

  // A first publish has its category picked once, up front. Other languages are not written
  // here: the Marketplace machine-translates the ones the publisher leaves out.
  const readyToPick =
    fresh && categoryRequired && categories.length === 0 && problems.length === 0 && !checking
  useEffect(() => {
    if (!readyToPick || getPublishFlow(id)?.edits?.prepared) return
    // Started after this render commits, so the effect itself sets no state.
    const timer = setTimeout(() => {
      updatePublishFlowEdits(id, { prepared: true })
      void pickCategory()
    }, 0)
    return () => clearTimeout(timer)
    // pickCategory reads the page's state as it is when the check first lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyToPick, id])

  /** The text `code` shows: its own, else the fallback language's whole text. */
  const shownText = (code: string) =>
    text
      ? pickLocalized(text.texts, code, {
          original: text.texts[text.original] ?? null,
          originalLanguage: text.original,
          usable: (value) => value.name.trim() !== '' || value.description.trim() !== '',
        })
      : null

  const writeReadme = async (into = readmeLanguage) => {
    if (!ask || !text || writing) return
    const shown = shownText(into)?.value
    setWriting('readme')
    setWritingFor(into)
    setWriteError(null)
    try {
      const written = await scope.request('market.writeListing', {
        task: 'readme',
        path: flow.folder,
        name: (shown?.name ?? ask.item.name).trim() || ask.item.name,
        description: (shown?.description ?? ask.item.description).trim() || ask.item.name,
        language: into,
      })
      const { readme } = written
      if (alive.current && readme) {
        setReadmeDrafts((now) => ({ ...now, [into]: readme }))
        // The draft shows in place of the editor open in its language; another language's stays.
        if (shownNow.current === into) setEditing((now) => (now === 'readme' ? null : now))
      }
    } catch (error) {
      if (alive.current) setWriteError(errorMessage(error))
    } finally {
      if (alive.current) setWriting(null)
    }
  }

  const agentId = draft ? (draft.manifest.agent ?? draft.agentId?.split('~')[0]) : undefined
  const agentLabel = harnessName(agentId)
  const asked = draft !== null && draft.error === null && agentLabel !== null
  const icon = usePublishedIcon(ask?.listingId)

  const waiting = flow.next ?? []
  const closeFlow = (reason: PublishFlowCloseReason) => {
    if (reason !== 'cancel') kept.current.done = true
    closePublishFlow(id, reason, discardStaged)
    if (reason === 'cancel') for (const other of waiting) discardStaged(other.folder)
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

  const refusedVersion = listing
    ? (reviewVersions(listing).find((version) => version.status === 'refused') ?? null)
    : null
  const heldVersion = listing
    ? (reviewVersions(listing).find((version) => version.status === 'held') ?? null)
    : null
  const refusal = draft?.error
    ? { reason: draft.error, at: draft.createdAt }
    : refusedVersion?.refusal
      ? { reason: refusedVersion.refusal.reason, at: Date.parse(refusedVersion.refusal.at) }
      : null
  // The block the refusal is about, when the service names one; else the bar alone says it.
  const refusedBlock = draft?.error
    ? null
    : blockOf(listing?.refusal?.field ?? refusedVersion?.refusal?.field)
  const whyAt = (block: Block) =>
    refusal && refusedBlock === block ? <RefusedHere reason={refusal.reason} /> : null

  const fixWithAgent = () => {
    const now = getPublishFlow(id) ?? latest.current
    const lines = [...problems, ...refusedProblems].map(problemLine)
    if (refusal && refusedProblems.length === 0) lines.push(refusal.reason)
    const list = [...new Set(lines)].map((line) => `- ${line}`).join('\n')
    const source = publishFlowSourceLabel(now, t('marketplace:publishFlow.review.crumb'))
    const prompt = t('marketplace:redesign.publish.fixWithAgentPrompt', {
      source,
      problems: list || checkError || '',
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

  const left = text
    ? publishLeft({
        listing: text,
        interfaceLanguage: mine,
        categoryRequired,
        category,
        failedChecks: failedRows,
        readme: about || (listing ? '' : (plan?.readmes?.[''] ?? '')),
        ownReadme: readmeIn(mine) ?? undefined,
        // The folder's own check while its text is as the folder gave it.
        ...(fresh && ownText === null && !stored && planText ? { issues: planText.issues } : {}),
      })
    : { blocking: [], suggested: [] }
  const handleIssue = ask?.publisher ? !HANDLE.test(handle.trim()) : false
  const ready = ask !== null && left.blocking.length === 0 && !checking && writing === null

  /** What changed of an existing listing's text, which is saved before its new version. */
  const listingChange = (): ListingChange | null => {
    if (!listing || !text) return null
    const original = text.texts[text.original]
    const change: ListingChange = {}
    if (original && original.name.trim() !== listing.name) change.name = original.name.trim()
    if (original && original.description.trim() !== listing.description)
      change.description = original.description.trim()
    if (about.trim() !== (listing.about ?? '').trim()) change.about = about.trim()
    const keptCategories = listing.categories ?? (listing.category ? [listing.category] : [])
    if (textApi && JSON.stringify(categories) !== JSON.stringify(keptCategories)) {
      change.categories = categories
    } else if (!textApi && category !== (listing.category ?? null)) change.category = category
    if (textApi) {
      if (JSON.stringify(examples) !== JSON.stringify(listing.examples ?? [])) {
        change.examples = examples
      }
      if (homepage !== (listing.homepage ?? null)) change.homepage = homepage
      if (license !== (listing.license ?? null)) change.license = license
    }
    const locales = localesOf(text)
    const kept = listingTextOf(listing.name, listing.description, text.original, listing.locales)
    if (JSON.stringify(locales) !== JSON.stringify(localesOf(kept))) change.locales = locales
    return Object.keys(change).length > 0 ? change : null
  }

  /** A first publish's text, as the service takes it with the version. */
  const firstText = (): PublishListingText & { name: string } => {
    const original = text?.texts[text.original]
    const locales = text ? localesOf(text) : {}
    return {
      name: (original?.name ?? ask!.item.name).trim(),
      description: (original?.description ?? ask!.item.description).trim(),
      about: about.trim(),
      ...(category ? { category } : {}),
      ...(textApi && categories.length > 0 ? { categories } : {}),
      ...(text && text.original !== UNKNOWN_LANGUAGE ? { language: text.original } : {}),
      locales,
      ...(textApi && examples.length > 0 ? { examples } : {}),
      ...(textApi && homepage ? { homepage } : {}),
      ...(textApi && license ? { license } : {}),
      ...(textApi && shots.picked ? { screenshots: shots.picked } : {}),
    }
  }

  // What the publisher changed is kept on the host with the folder's draft as they go, so the
  // page reopens as they left it; a staged copy of a source is not kept, as it is thrown away.
  const changed = writesLive
    ? flow.edits?.notes !== undefined || flow.edits?.unsaved !== undefined
    : ownText !== null ||
      ownAbout !== null ||
      ownCategories !== undefined ||
      Object.keys(ownExtras).length > 0 ||
      flow.edits?.notes !== undefined ||
      flow.edits?.visibility !== undefined
  /** The folder's draft with all the page's text, as a first publish keeps it. */
  function textEdits(now: ListingText, lacks: UnsavedListing): PublishDraftEdits {
    return {
      language: now.original,
      name: now.texts[now.original]?.name ?? ask!.item.name,
      description: now.texts[now.original]?.description ?? ask!.item.description,
      locales: Object.fromEntries(
        Object.entries(localesOf(now)).map(([code, each]) => [
          code,
          { name: each.name ?? '', description: each.description ?? '' },
        ]),
      ),
      about: ownAbout ?? stored?.about ?? null,
      categories: ownCategories ?? stored?.categories ?? null,
      notes: notes.trim() ? notes : null,
      visibility: fresh ? visibility : null,
      examples: ownExtras.examples ?? stored?.examples ?? null,
      homepage: 'homepage' in ownExtras ? (ownExtras.homepage ?? null) : (stored?.homepage ?? null),
      license: 'license' in ownExtras ? (ownExtras.license ?? null) : (stored?.license ?? null),
      ...(newVersion ? { unsaved: lacks } : {}),
      updatedAt: 0,
    }
  }
  const draftEdits: PublishDraftEdits | null =
    !ask || !text || !changed || flow.staged
      ? null
      : writesLive
        ? versionEdits(flow.edits?.notes ?? stored?.notes, unsaved)
        : // The flow's text, which has no name or one line emptied while it is still typed.
          textEdits(flow.edits?.text ?? text, unsaved)
  const draftKey = draftEdits ? JSON.stringify(draftEdits) : null
  useEffect(() => {
    if (!draftKey || result) return
    const edits = JSON.parse(draftKey) as PublishDraftEdits
    const timer = setTimeout(() => {
      // With everything on the listing there is nothing to keep, only a draft to empty.
      const empty = writesLive && !edits.notes && Object.keys(unsavedNow()).length === 0
      if (empty && !kept.current.wrote && !stored) return
      saveDraft(edits)
    }, 600)
    return () => clearTimeout(timer)
    // The key holds every edit; the rest only names where they go.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey])

  const publish = async () => {
    if (!ask || !ready || busy) return
    setBusy(true)
    setFailure(null)
    try {
      const change = newVersion ? listingChange() : null
      if (change && listing) {
        await scope.request('market.updateListing', { id: listing.id, change })
      }
      if (writesLive && listing) {
        // A listing's change takes no README of another language, so each is saved by itself.
        const { readmes = {} } = unsavedNow()
        setUnsaved(Object.keys(readmes).length > 0 ? { readmes } : {})
        for (const [code, readme] of Object.entries(readmes)) {
          await scope.request('market.writeListingText', {
            id: listing.id,
            locale: code,
            text: { readme: readme.trim() || null },
          })
          setUnsaved(clearUnsaved(unsavedNow(), { readmes: { [code]: readme } }))
        }
      }
      const agentAsk = flow.agentAsk
      if (agentAsk) {
        try {
          await scope.request('market.answerPublish', {
            sessionId: agentAsk.sessionId,
            entryId: agentAsk.entryId,
            decision: 'confirm',
            ...(fresh ? { visibility, listing: firstText() } : {}),
            ...(newVersion ? { notes } : {}),
            ...(ask.publisher ? { handle: handle.trim() } : {}),
          })
          toast(t('marketplace:publishPage.toast.sent', { name: firstText().name }), undefined, {
            tone: 'success',
          })
          void store.getState().load()
          markPublishFlowDone(id)
          closeFlow('complete')
          if (alive.current) back()
          return
        } catch (error) {
          // The card stopped waiting, as after ten minutes: the folder is published itself.
          if (errorCode(error) !== 'not_found') throw error
        }
      }
      const sent = await scope.request('market.publishFolder', {
        path: flow.folder,
        ...(flow.draftId ? { draftId: flow.draftId } : {}),
        ...(fresh ? { visibility, listing: firstText() } : {}),
        ...(newVersion ? { notes } : {}),
        ...(ask.publisher ? { handle: handle.trim() } : {}),
      })
      kept.current.done = true
      if (alive.current) markPublishFlowDone(id)
      else closeFlow('complete')
      if (sent.held !== undefined) {
        toast(t('marketplace:published.toast.held', { name: sent.name, version: sent.held }))
      } else {
        toast(
          t('marketplace:published.toast.published', { name: sent.name, version: ask.version }),
          undefined,
          { tone: 'success' },
        )
      }
      if (sent.textError) {
        const said = { name: sent.name, reason: sent.textError }
        toast(t('marketplace:publishPage.toast.textKept', said), undefined, { tone: 'warning' })
      }
      if (sent.screenshotsError) {
        const said = { name: sent.name, reason: sent.screenshotsError }
        toast(t('marketplace:publishPage.toast.shotsKept', said), undefined, { tone: 'warning' })
      }
      void store.getState().load()
      setPanel(false)
      setResult(sent)
    } catch (error) {
      const message = errorMessage(error)
      setFailure({
        message:
          visibility === 'link' && linkRefused(message)
            ? t('marketplace:publishPage.panel.linkUnsupported')
            : message,
        problems: problemsOf(error),
        need: githubNeedOf(error),
      })
    } finally {
      setBusy(false)
    }
  }

  const source = publishFlowSourceLabel(flow, ask ? (flow.staged ? ask.item.name : ask.folder) : '')
  const crumb = ask ? (text?.texts[text.original]?.name ?? ask.item.name) : undefined

  // Nothing yet, or nothing that can be published: no page to review.
  if (!ask || !text) {
    return (
      <ListingFrame back={leave} label={t('marketplace:publishPage.back')} crumb={crumb} rise>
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

  const edit = mode === 'edit'
  const originalText = text.texts[text.original]!
  const ownLanguage = text.texts[shownLanguage]
  const shown = shownText(shownLanguage)
  const shownName = (ownLanguage?.name || shown?.value.name || originalText.name).trim()
  const shownLine = ownLanguage?.description ?? ''
  const fallbackLine = shown?.value.description ?? originalText.description
  const lineOrigin: SourceKind | null = isOriginal
    ? 'file'
    : ownLanguage?.origin === 'machine'
      ? 'machine'
      : hasText(ownLanguage)
        ? 'confirmed'
        : null
  const nameOrigin = isOriginal ? textOrigins.name : undefined
  const lineSource =
    lineTouched || shownLine.trim() === ''
      ? undefined
      : isOriginal
        ? textOrigins.description
        : textOrigins.locales?.[shownLanguage]
  const publisherHandle = published?.mine?.publisher?.handle ?? null
  const authorName =
    publishedAccount?.name?.trim() ||
    (publisherHandle ? `@${publisherHandle}` : null) ||
    (handle.trim() ? `@${handle.trim()}` : '')
  const tile = (size: 'big' | 'row') => (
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
      size={size}
    />
  )

  const barState: BarState = refusal
    ? 'refused'
    : heldVersion
      ? 'held'
      : listing?.current
        ? 'listed'
        : 'draft'
  const barTitle = !edit
    ? t('marketplace:publishPage.bar.previewTitle')
    : refusal
      ? t('marketplace:publishPage.bar.refusedOn', { date: monthDay(refusal.at) })
      : newVersion && ask.previous && ask.version
        ? t('marketplace:publishPage.bar.newVersion', { from: ask.previous, to: ask.version })
        : newVersion
          ? t('marketplace:publishPage.bar.version', { version: ask.version ?? '' })
          : t('marketplace:publishPage.bar.first')
  const barSub = !edit
    ? t('marketplace:publishPage.bar.previewSub')
    : refusal
      ? t('marketplace:publishPage.bar.reason', { reason: refusal.reason })
      : [
          t('marketplace:publishPage.bar.from', { source }),
          ...(waiting.length > 0
            ? [t('marketplace:publishPage.bar.waiting', { count: waiting.length })]
            : []),
        ].join(' · ')
  const primaryLabel = refusal
    ? t('marketplace:publishPage.resubmit')
    : newVersion && ask.version
      ? t('session:marketPublish.publishVersion', { version: ask.version })
      : t('session:marketPublish.publish')

  const list = (items: string[]) => new Intl.ListFormat(mine, { type: 'conjunction' }).format(items)
  // A plugin's permissions against the version people have now.
  const before = listing?.versions.find((each) => each.version === ask.previous)?.permissions
  const after = ask.plugin?.permissions
  const added = after?.filter((each) => !before?.includes(each)) ?? []
  const removed = before?.filter((each) => !after?.includes(each)) ?? []
  const permissionsChanged = added.length > 0 || removed.length > 0
  const permissionsLine =
    before && after
      ? permissionsChanged
        ? [
            added.length > 0
              ? t('marketplace:publishPage.version.permissionsAdded', { list: list(added) })
              : null,
            removed.length > 0
              ? t('marketplace:publishPage.version.permissionsRemoved', { list: list(removed) })
              : null,
          ]
            .filter(Boolean)
            .join(t('marketplace:publishPage.version.joiner'))
        : t('marketplace:publishPage.version.permissionsSame')
      : null

  const goEdit = (code: string | undefined, what: Editing) => {
    setMode('edit')
    if (code) setLanguage(code)
    openBlock(what, code)
  }
  const leftRow = (item: LeftItem, index: number): LeftRow => {
    const lang = item.language ? languageName(item.language) : ''
    const key = `${item.id}:${item.language ?? ''}:${index}`
    const original = item.language ? sameCode(item.language, text.original) : false
    switch (item.id) {
      case 'name':
        return {
          key,
          item,
          title: t('marketplace:publishPage.left.name', { language: lang }),
          why: t('marketplace:publishPage.left.nameWhy'),
          action: {
            label: t('marketplace:publishPage.left.write'),
            run: () => goEdit(item.language, 'name'),
          },
        }
      case 'line':
        return {
          key,
          item,
          title: t('marketplace:publishPage.left.line', { language: lang }),
          why: original
            ? t('marketplace:publishPage.left.lineWhy')
            : t('marketplace:publishPage.left.lineWhyEnglish'),
          action: {
            label: t('marketplace:publishPage.left.write'),
            run: () => goEdit(item.language, 'line'),
          },
        }
      case 'too-long':
        return {
          key,
          item,
          title: t('marketplace:publishPage.left.tooLong', { language: lang }),
          why: t('marketplace:publishPage.left.tooLongWhy', {
            line: LISTING_LINE_CHARS,
            name: LISTING_NAME_CHARS,
          }),
          action: {
            label: t('marketplace:publishPage.left.fix'),
            run: () => goEdit(item.language, 'line'),
          },
        }
      case 'category':
        return {
          key,
          item,
          title: t('marketplace:publishPage.left.category'),
          why: t('marketplace:publishPage.left.categoryWhy'),
          action: {
            label: t('marketplace:publishPage.left.pick'),
            run: () => {
              setMode('edit')
              setCategoryOpen(true)
            },
          },
        }
      case 'checks':
        return {
          key,
          item,
          title: t('marketplace:publishPage.left.checks', { count: failedRows }),
          why: rows
            .filter((row) => row.state === 'bad')
            .map((row) => row.title)
            .join(' · '),
          action: { label: t('marketplace:publishFlow.review.fixWithAgent'), run: fixWithAgent },
        }
      case 'readme':
        return {
          key,
          item,
          title: t('marketplace:publishPage.left.readme'),
          why: t('marketplace:publishPage.left.readmeWhy'),
          action: {
            label: t('marketplace:publishPage.letAgentWrite'),
            run: () => {
              setLanguage(readmeLanguage)
              void writeReadme()
            },
          },
        }
      case 'readme-original':
        return {
          key,
          item,
          title: t('marketplace:publishPage.left.readmeOriginal'),
          why: t('marketplace:publishPage.left.readmeOriginalWhy', { language: lang }),
          action: {
            label: t('marketplace:publishPage.letAgentWrite'),
            run: () => {
              setLanguage(mine)
              void writeReadme(mine)
            },
          },
        }
    }
  }
  const okRows = rows.filter((row) => row.state === 'ok')
  const checksLine = checking
    ? {
        ok: false,
        title: t('marketplace:publishFlow.review.checking'),
        line: source,
      }
    : failedRows > 0
      ? {
          ok: false,
          title: t('marketplace:publishPage.left.checks', { count: failedRows }),
          line: rows
            .filter((row) => row.state === 'bad')
            .map((row) => row.title)
            .join(' · '),
        }
      : {
          ok: true,
          title: t('marketplace:publishPage.left.checksOk'),
          line: okRows
            .slice(0, 2)
            .map((row) => row.title)
            .join(' · '),
        }

  const confirmedNames = languages
    .filter((code) => {
      const state = languageState(text, code)
      return state === 'original' || state === 'confirmed'
    })
    .map(languageName)
  const machineNames = languages
    .filter((code) => {
      const state = languageState(text, code)
      return state === 'machine' || state === 'later'
    })
    .map(languageName)

  const facts: FactItem[] = [
    {
      label: t('marketplace:publishPage.fact.version'),
      value: (
        <>
          {ask.version}
          {edit && (
            <span className="pp-sub">
              {newVersion && ask.previous
                ? t('marketplace:publishPage.fact.previous', { version: ask.previous })
                : !origins.version && t('marketplace:publishPage.fact.auto')}
            </span>
          )}
          {edit && origins.version && <OriginTag origin={origins.version} />}
        </>
      ),
    },
    {
      label: t('marketplace:publishPage.fact.updated'),
      value: listing?.updatedAt ? (
        monthDay(Date.parse(listing.updatedAt))
      ) : (
        <span className="pp-ph">{t('marketplace:publishPage.fact.afterPublish')}</span>
      ),
    },
    {
      label: t('marketplace:publishPage.fact.installs'),
      value: newVersion ? (
        t('marketplace:publishFlow.review.installs', { count: ask.installs })
      ) : (
        <span className="pp-ph">{t('marketplace:publishPage.fact.afterPublish')}</span>
      ),
    },
    {
      label: t('marketplace:publishPage.fact.size'),
      value: edit ? (
        <button
          type="button"
          className="pp-ed pp-factbtn"
          data-inline=""
          aria-expanded={filesOpen}
          onClick={() => setFilesOpen((open) => !open)}
        >
          {t('session:marketPublish.filesSize', {
            count: ask.files.length,
            size: bytes(ask.bytes),
          })}
        </button>
      ) : (
        t('session:marketPublish.filesSize', { count: ask.files.length, size: bytes(ask.bytes) })
      ),
    },
    {
      label: t('marketplace:publishPage.fact.languages'),
      value: edit ? (
        <>
          {t('marketplace:publishPage.fact.languageCount', { count: languages.length })}
          <span className="pp-sub">
            {t('marketplace:publishPage.fact.originalIs', {
              language: languageName(text.original),
            })}
          </span>
        </>
      ) : (
        <>
          {confirmedNames.join(' · ')}
          {machineNames.length > 0 && (
            <span className="pp-sub pp-sub--line">
              {t('marketplace:publishPage.fact.machineMore', { count: machineNames.length })}
            </span>
          )}
        </>
      ),
    },
  ]

  /** The tag of a field changed in Kettu, or where the repository gave it. */
  const pinned = (path: string) => edit && listing?.pins?.includes(path) === true
  const tagOf = (origin: ListingOrigin | undefined, path?: string) =>
    path !== undefined && pinned(path) ? (
      <PinnedTag busy={unpinning !== null} onUnpin={() => void unpin(path)} />
    ) : edit && origin ? (
      <OriginTag origin={origin} />
    ) : null
  /** Where a pin keeps `field` of the language shown. */
  const pathOf = (field: 'name' | 'description' | 'readme') =>
    isOriginal ? field : `locales.${shownLanguage}.${field}`
  const needAction = failure?.need ? (
    <GithubNeedAction
      need={failure.need}
      onLeave={() => setPanel(false)}
      {...(fresh
        ? {
            onOnlyYou: () => {
              edited.current.visibility = true
              setVisibility('private')
              setFailure(null)
              updatePublishFlowEdits(id, { visibility: 'private' })
            },
          }
        : {})}
    />
  ) : null

  const readmeEnd = (() => {
    if (!edit) return null
    if (readmeDraft !== null) return null
    if (pinned(pathOf('readme'))) return tagOf(undefined, pathOf('readme'))
    if (shownAbout.trim() === '')
      return <span className="pp-ph">{t('marketplace:publishPage.later')}</span>
    const origin = isOriginal ? textOrigins.readme : textOrigins.readmes?.[shownLanguage]
    if (
      origin &&
      (repositoryReadme !== null ||
        (isOriginal ? ownAbout === null : follows && !(shownLanguage in ownReadmes)))
    )
      return <OriginTag origin={origin} />
    return (
      <SourceTag kind="file">
        {t('marketplace:publishPage.lang.originalTag', { language: languageName(text.original) })}
      </SourceTag>
    )
  })()

  const readme = (() => {
    if (readmeDraft !== null) {
      return (
        <div className="pp-ed" data-focus="">
          <div className="pp-aiw">
            <SourceTag kind="agent">{t('marketplace:publishPage.agentWrote')}</SourceTag>
            <span>{t('marketplace:publishPage.readme.notAdopted')}</span>
            <span className="pp-sp" />
            <Button
              size="sm"
              variant="ghost"
              loading={writing === 'readme' && writingFor === shownLanguage}
              disabled={writing === 'readme' && writingFor !== shownLanguage}
              onClick={() => void writeReadme()}
            >
              {t('marketplace:publishPage.readme.again')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setShownAbout(readmeDraft)
                dropReadmeDraft()
                setEditing('readme')
              }}
            >
              {t('marketplace:publishPage.readme.edit')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setShownAbout(readmeDraft)
                commitReadme(readmeDraft)
                dropReadmeDraft()
              }}
            >
              {t('marketplace:publishPage.readme.adopt')}
            </Button>
          </div>
          <div className="pp-readme">
            <Markdown markdown={readmeDraft} className="markdown-compact" hardBreaks={false} />
          </div>
        </div>
      )
    }
    if (editing === 'readme' && edit && !readmeLocked) {
      return (
        <div className="pp-ie" data-tall="">
          <textarea
            autoFocus
            className="pp-ie__tx"
            rows={10}
            maxLength={LISTING_ABOUT_CHARS}
            value={shownAbout}
            aria-label={t('marketplace:publishPage.block.readme')}
            onChange={(event) => setShownAbout(event.target.value)}
          />
          <div className="pp-ie__f">
            <span>{t('marketplace:publishPage.readme.hint')}</span>
            <span className="pp-sp" />
            <span className="pp-ie__cnt">
              {shownAbout.length} / {LISTING_ABOUT_CHARS}
            </span>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                commitReadme(shownAbout)
                setEditing(null)
              }}
            >
              {t('marketplace:publishPage.confirm')}
            </Button>
          </div>
        </div>
      )
    }
    if (shownAbout.trim() === '') {
      if (!edit) return <p className="pp-quiet">{t('marketplace:publishPage.readme.none')}</p>
      return (
        <div className="pp-ed">
          <div className="pp-drop">
            <Icon icon={File01Icon} size={22} />
            <span>
              {t('marketplace:publishPage.readme.emptyTitle', {
                language: languageName(readmeLanguage),
              })}
              <small>{t('marketplace:publishPage.readme.emptyText')}</small>
            </span>
            <span className="pp-drop__acts">
              <Button
                size="sm"
                variant="secondary"
                loading={writing === 'readme' && writingFor === readmeLanguage}
                disabled={writing === 'readme' && writingFor !== readmeLanguage}
                icon={<Icon icon={AiMagicIcon} size={14} />}
                onClick={() => {
                  setLanguage(readmeLanguage)
                  void writeReadme()
                }}
              >
                {t('marketplace:publishPage.letAgentWrite')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setLanguage(readmeLanguage)
                  openBlock('readme')
                }}
              >
                {t('marketplace:publishPage.writeMyself')}
              </Button>
            </span>
          </div>
        </div>
      )
    }
    // The one README is shown under every language, and says so where it is not the original.
    const noteLanguage = edit ? shownLanguage : mine
    const body = (
      <div className="pp-readme">
        <Markdown markdown={shownAbout} className="markdown-compact" hardBreaks={false} />
      </div>
    )
    return (
      <>
        {otherReadme === null && !sameCode(noteLanguage, text.original) && (
          <div className="pp-langbar">
            <SourceTag kind="machine">
              {t('marketplace:publishPage.readme.originalIs', {
                language: languageName(text.original),
              })}
            </SourceTag>
            <span>
              {t('marketplace:publishPage.readme.noneIn', { language: languageName(noteLanguage) })}
            </span>
          </div>
        )}
        {readmeLocked ? (
          body
        ) : (
          <Editable
            mode={mode}
            label={t('marketplace:publishPage.block.readme')}
            onEdit={() => openBlock('readme')}
          >
            {body}
          </Editable>
        )}
      </>
    )
  })()

  return (
    <ListingFrame
      back={leave}
      label={t('marketplace:publishPage.back')}
      crumb={crumb}
      preserveLabel
      rise
    >
      <PublishBar
        state={barState}
        title={barTitle}
        sub={barSub}
        mode={mode}
        onMode={(next) => {
          setMode(next)
          openBlock(null)
          setCategoryOpen(false)
        }}
        language={
          <LanguageMenu
            listing={text}
            languages={languages}
            current={shownLanguage}
            manifest={ask.manifest}
            onPick={(code) => {
              setLanguage(code)
              openBlock(null)
            }}
          />
        }
        left={
          <LeftMenu
            blocking={left.blocking.map(leftRow)}
            suggested={left.suggested.map(leftRow)}
            checks={checksLine}
          />
        }
        primary={
          <Button size="md" variant="primary" disabled={!ready} onClick={() => setPanel(true)}>
            {primaryLabel}
          </Button>
        }
      />

      {asked && (
        <div className="pf-asked">
          {isHarness(agentId) && <AgentMark agent={agentId} size={20} dot={null} />}
          <div className="pf-asked__text">
            <b>{t('marketplace:publishFlow.review.asked', { agent: agentLabel })}</b>
            <span>
              {draft?.sessionTitle
                ? t('marketplace:publishFlow.review.askedIn', { session: draft.sessionTitle })
                : t('marketplace:publishFlow.review.askedAnywhere')}{' '}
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

      {problems.length > 0 && (
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishFlow.review.problemsTitle', { count: problems.length })}
          message={t('marketplace:publishFlow.review.problemsText', {
            where: list(rows.filter((row) => row.state === 'bad').map((row) => row.title)),
            count: failedRows,
          })}
          problems={problems}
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

      {refusedDraft && refusedProblems.length > 0 && !(failure?.problems.length && !panel) && (
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishFlow.review.refusedTitle', {
            count: refusedProblems.length,
          })}
          message={t('marketplace:publishFlow.review.refusedText')}
          problems={refusedProblems}
          action={
            problems.length === 0 && (
              <Button
                size="sm"
                variant="primary"
                icon={<Icon icon={Message01Icon} size={14} />}
                onClick={fixWithAgent}
              >
                {t('marketplace:publishFlow.review.fixWithAgent')}
              </Button>
            )
          }
        />
      )}

      {writeError && (
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishPage.writeFailed')}
          message={writeError}
          action={
            <Button size="sm" variant="secondary" onClick={() => setWriteError(null)}>
              {t('common:actions.close')}
            </Button>
          }
        />
      )}

      {failure && !panel && (
        <FlowError
          icon={<Icon icon={Alert02Icon} size={18} />}
          title={t('marketplace:publishFlow.review.publishFailed', { name: originalText.name })}
          message={failure.message}
          problems={failure.problems}
          action={
            <>
              {needAction}
              <Button
                size="sm"
                variant="secondary"
                icon={<Icon icon={RefreshIcon} size={14} />}
                onClick={checkAgain}
              >
                {t('marketplace:publishFlow.review.checkAgain')}
              </Button>
            </>
          }
        />
      )}

      {newVersion && (
        <div className="pp-ver">
          <div>
            <h3>{t('marketplace:publishPage.version.whatsNew')}</h3>
            <div className="pp-ie" data-tall="">
              <textarea
                className="pp-ie__tx"
                rows={3}
                maxLength={LISTING_NOTES_CHARS}
                aria-label={t('marketplace:publishPage.version.whatsNew')}
                placeholder={t('session:marketPublish.notesPlaceholder')}
                value={notes}
                readOnly={!edit}
                onChange={(event) => {
                  const next = event.target.value
                  edited.current.notes = true
                  kept.current.notes = next
                  setNotes(next)
                  updatePublishFlowEdits(id, { notes: next })
                }}
              />
              <div className="pp-ie__f">
                <span>{t('marketplace:publishPage.version.notesHint')}</span>
                {origins.notes && notes !== '' && notes === ask.notes && (
                  <OriginTag origin={origins.notes} />
                )}
                <span className="pp-sp" />
                <span className="pp-ie__cnt">
                  {notes.length} / {LISTING_NOTES_CHARS}
                </span>
              </div>
            </div>
            {whyAt('notes')}
          </div>
          <div>
            <h3>
              {ask.previous
                ? t('marketplace:publishPage.version.against', { version: ask.previous })
                : t('marketplace:publishPage.version.files')}
            </h3>
            <div className="pp-diff">
              {plan?.github?.commit && (
                <div>
                  <Icon icon={GithubIcon} size={15} />
                  <b>{t('marketplace:publishPage.version.sourceRow')}</b>
                  <span data-selectable="">
                    {plan.github.tag
                      ? t('marketplace:publishPage.version.sourceRelease', {
                          tag: plan.github.tag,
                          commit: plan.github.commit.slice(0, 7),
                        })
                      : t('marketplace:publishPage.version.sourceCommit', {
                          commit: plan.github.commit.slice(0, 7),
                        })}
                  </span>
                </div>
              )}
              <div data-k="chg">
                <Icon icon={File01Icon} size={15} />
                <b>{t('marketplace:publishPage.version.filesRow')}</b>
                <span>
                  {ask.changes === null
                    ? t('marketplace:publishPage.version.filesUnknown', {
                        count: ask.files.length,
                      })
                    : ask.changes.length === 0
                      ? t('marketplace:publishFlow.review.noChanges')
                      : ask.changes
                          .slice(0, 4)
                          .map((change) =>
                            t(`marketplace:publishPage.version.change.${change.status}`, {
                              path: change.path,
                              added: change.added ?? 0,
                              removed: change.removed ?? 0,
                            }),
                          )
                          .join(t('marketplace:publishPage.version.joiner'))}
                </span>
              </div>
              {permissionsLine && (
                <div data-k={permissionsChanged ? 'chg' : undefined}>
                  <Icon icon={File01Icon} size={15} />
                  <b>{t('marketplace:publishPage.version.permissionsRow')}</b>
                  <span>{permissionsLine}</span>
                </div>
              )}
              <div>
                <Icon icon={File01Icon} size={15} />
                <b>{t('marketplace:publishPage.version.textRow')}</b>
                <span>
                  {follows
                    ? t('marketplace:publishPage.version.textFollows')
                    : t('marketplace:publishPage.version.textKept')}
                </span>
              </div>
              <div>
                <Icon icon={File01Icon} size={15} />
                <b>{t('marketplace:publishPage.version.reviewRow')}</b>
                <span>
                  {ask.visibility === 'private'
                    ? t('marketplace:publishPage.version.reviewPrivate')
                    : t('marketplace:publishPage.version.reviewPublic')}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {!edit && (
        <div className="pp-pvrow">
          <small>{t('marketplace:publishPage.inDiscover')}</small>
          <DiscoverRowPreview
            kind={ask.item.kind}
            tile={tile('row')}
            name={shownName}
            publisher={authorName}
            kindLabel={kindName(ask.item.kind)}
            description={shownLine || fallbackLine}
          />
        </div>
      )}

      <header className="mx-hero pp-hero">
        {tile('big')}
        <div className="mx-hero__text">
          <h1>
            {editing === 'name' && edit ? (
              <input
                autoFocus
                className="pp-name-input"
                value={ownLanguage?.name ?? shownName}
                maxLength={LISTING_NAME_CHARS}
                aria-label={t('marketplace:publishPage.block.name')}
                onChange={(event) => setTextOf(shownLanguage, 'name', event.target.value)}
                onBlur={() => {
                  // Escape closed it already.
                  if (!field.current) return
                  if (!leaveField()) writeLanguage(shownLanguage)
                  setEditing(null)
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Enter') event.currentTarget.blur()
                  else if (event.key === 'Escape') cancelField()
                }}
              />
            ) : (
              <Editable
                mode={mode}
                inline
                label={t('marketplace:publishPage.block.name')}
                onEdit={() => openBlock('name')}
              >
                {shownName}
              </Editable>
            )}
            {editing !== 'name' && tagOf(lineTouched ? undefined : nameOrigin, pathOf('name'))}
          </h1>
          <div className="mx-hero__by">
            {authorName && <span className="mx-hero__pub">{authorName}</span>}
            <span>{kindName(ask.item.kind)}</span>
            {(categoryRequired || categories.length > 0) && (
              <span className="pp-cats">
                <CategoryPicker
                  mode={mode}
                  value={categories}
                  max={maxCategories}
                  open={categoryOpen}
                  onOpenChange={setCategoryOpen}
                  onChange={setCategories}
                />
                {tagOf(ownCategories === undefined ? textOrigins.category : undefined, 'category')}
              </span>
            )}
          </div>
          {whyAt('name')}
          {whyAt('category')}
          <div className="mx-hero__desc pp-desc">
            {editing === 'line' && edit ? (
              <LineEditor
                value={ownLanguage?.description ?? ''}
                original={isOriginal ? null : originalText.description}
                origin={lineOrigin ?? 'file'}
                max={LISTING_LINE_CHARS}
                invalid={textTooLong({
                  name: shownName,
                  description: ownLanguage?.description ?? '',
                  origin: 'original',
                })}
                hint={null}
                onChange={(value) => setTextOf(shownLanguage, 'description', value)}
                onDone={() => {
                  setEditing(null)
                  if (leaveField()) return
                  // Left as the Marketplace translated it, done confirms the translation.
                  writeLanguage(shownLanguage, text.texts[shownLanguage]?.origin === 'machine')
                  confirmLanguage(shownLanguage)
                }}
                onCancel={cancelField}
              />
            ) : (
              <>
                <Editable
                  mode={mode}
                  inline
                  label={t('marketplace:publishPage.block.line')}
                  onEdit={() => openBlock('line')}
                >
                  {shownLine.trim() || (edit ? '' : fallbackLine)}
                  {edit && shownLine.trim() === '' && (
                    <span className="pp-ph">
                      {isOriginal
                        ? t('marketplace:publishPage.line.empty')
                        : t('marketplace:publishPage.line.emptyIn', {
                            language: languageName(shownLanguage),
                          })}
                    </span>
                  )}
                </Editable>
                {tagOf(lineSource, pathOf('description'))}
                {edit && lineOrigin && !lineSource && !pinned(pathOf('description')) && (
                  <SourceTag kind={lineOrigin}>
                    {lineOrigin === 'file'
                      ? ask.manifest
                        ? t('marketplace:publishPage.tag.fromFile', { file: ask.manifest })
                        : t('marketplace:publishPage.tag.file')
                      : lineOrigin === 'machine'
                        ? t('marketplace:publishPage.tag.machine')
                        : t('marketplace:publishPage.tag.confirmed')}
                  </SourceTag>
                )}
              </>
            )}
          </div>
          {whyAt('line')}
        </div>
        <div className="mx-hero__act">
          <Button size="md" variant="primary" disabled>
            {t('marketplace:publishPage.install')}
          </Button>
        </div>
      </header>

      <ItemFactsStrip facts={facts} />

      {filesOpen && edit && (
        <div className="pp-files">
          <UploadsList ask={ask} />
        </div>
      )}

      <div className="pp-body">
        {textApi && (
          <Section
            title={t('marketplace:publishPage.block.screenshots')}
            end={tagOf(
              listing || shots.picked ? undefined : textOrigins.screenshots,
              'screenshots',
            )}
          >
            <ScreenshotsBlock
              mode={mode}
              shots={shots.shown}
              busy={shots.busy}
              undone={shots.undone}
              onAdd={shotsChange ? shots.add : null}
              onArrange={shotsChange ? shots.arrange : null}
            />
            {whyAt('screenshots')}
          </Section>
        )}

        {ask.workflow && (
          <Section title={t('marketplace:publishFlow.review.steps')}>
            <div className="pf-box pf-flowchart">
              <WorkflowChart workflow={ask.workflow} hostId={null} />
            </div>
          </Section>
        )}

        <Section
          title={t('marketplace:publishPage.block.afterInstall')}
          end={
            edit ? (
              <SourceTag kind="computed">
                {ask.manifest
                  ? t('marketplace:publishPage.tag.computedFrom', { file: ask.manifest })
                  : t('marketplace:publishPage.tag.computed')}
              </SourceTag>
            ) : null
          }
        >
          <div className="pf-box pf-details">
            <PublishDetails entry={ask} />
          </div>
          {ask.theme && (
            <div className="pf-box pp-theme">
              <ThemeCheckGrid theme={ask.theme} />
            </div>
          )}
          {refusal && (refusedBlock === null || refusedBlock === 'install') && (
            <div className="pp-why" role="note">
              <Icon icon={Alert02Icon} size={16} />
              <div>
                <b>{t('marketplace:publishPage.refused.title')}</b>
                <span data-selectable="">{refusal.reason}</span>
                <div className="pp-why__acts">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Icon icon={AiMagicIcon} size={14} />}
                    onClick={fixWithAgent}
                  >
                    {t('marketplace:publishPage.refused.fix')}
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
                </div>
              </div>
            </div>
          )}
        </Section>

        {ask.item.kind === 'skill' && (
          <Section
            title={t('marketplace:publishPage.block.howToUse')}
            end={
              edit ? (
                <SourceTag kind="computed">{t('marketplace:publishPage.tag.auto')}</SourceTag>
              ) : null
            }
          >
            <SkillUse slug={ask.item.slug} />
          </Section>
        )}

        {textApi && (
          <Section
            title={t('marketplace:publishPage.block.examples')}
            end={tagOf(examples.length > 0 ? extraOrigin('examples') : undefined, 'examples')}
          >
            <ExamplesBlock mode={mode} examples={examples} onChange={setExamples} />
            {whyAt('examples')}
          </Section>
        )}

        <Section title={t('marketplace:publishPage.block.readme')} end={readmeEnd}>
          {readme}
          {whyAt('readme')}
        </Section>

        {textApi && (
          <Section title={t('marketplace:publishPage.block.links')}>
            <LinksBlock
              mode={mode}
              license={license}
              homepage={homepage}
              onLicense={(next) => setLink('license', next)}
              onHomepage={(next) => setLink('homepage', next)}
              tags={{
                license: tagOf(extraOrigin('license'), 'license'),
                homepage: tagOf(extraOrigin('homepage'), 'homepage'),
              }}
            />
            {whyAt('links')}
          </Section>
        )}
      </div>

      {panel && (
        <PublishPanel
          tile={tile('row')}
          name={originalText.name}
          sub={[
            kindName(ask.item.kind),
            ask.version,
            fresh
              ? t('marketplace:publishPage.panel.first')
              : t('marketplace:publishPage.panel.newVersion'),
          ]
            .filter(Boolean)
            .join(' · ')}
          visibility={
            fresh
              ? visibility
              : ask.visibility === 'private' || ask.visibility === 'link'
                ? ask.visibility
                : 'public'
          }
          cards={
            fresh
              ? [
                  {
                    value: 'public',
                    title: t('marketplace:publishPage.panel.public'),
                    line: t('marketplace:publishPage.panel.publicLine'),
                  },
                  ...(textApi || visibility === 'link'
                    ? [
                        {
                          value: 'link' as const,
                          title: t('marketplace:publishPage.panel.link'),
                          line: t('marketplace:publishPage.panel.linkLine'),
                        },
                      ]
                    : []),
                  {
                    value: 'private',
                    title: t('marketplace:publishPage.panel.private'),
                    line: t('marketplace:publishPage.panel.privateLine'),
                  },
                ]
              : []
          }
          onVisibility={(next) => {
            edited.current.visibility = true
            setVisibility(next)
            updatePublishFlowEdits(id, { visibility: next })
          }}
          handle={ask.publisher ? handle : null}
          onHandle={(next) => {
            setHandle(next)
            updatePublishFlowEdits(id, { handle: next })
          }}
          handleInvalid={handleIssue}
          checks={rows}
          languages={{
            title: t('marketplace:publishPage.panel.langs', {
              list: list(confirmedNames),
            }),
            line:
              machineNames.length > 0
                ? t('marketplace:publishPage.panel.langsMachine', { list: list(machineNames) })
                : t('marketplace:publishPage.panel.langsAll'),
          }}
          busy={busy}
          failure={failure && { ...failure, action: needAction }}
          submitLabel={
            fresh && visibility !== 'private'
              ? t('marketplace:publishPage.panel.submitReview')
              : primaryLabel
          }
          onCancel={() => setPanel(false)}
          onSubmit={() => void publish()}
        />
      )}

      {result && (
        <PublishLiveDialog
          result={result}
          version={ask.version ?? result.current ?? ''}
          minKettuVersion={ask.minKettuVersion ?? null}
          more={waiting.length > 0}
          onDone={() => {
            closeFlow('complete')
            const [next, ...rest] = waiting
            if (next) openPublishReview({ ...next, next: rest })
            else back()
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

/** The files a version uploads, with their sizes. */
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
