// Everything a publish under review holds, whether its page or the dialog of a new version shows it:
// the check of its files, the listing's text as the publisher changes it, what is left to do, and
// sending it. What was changed is kept with the folder's draft, so closing it loses nothing.

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { PublishPlan } from '@shared/agent-host'
import { CATEGORIES } from '@shared/market-categories'
import type { ListingOrigins } from '@shared/market-inspect'
import { pickLocalized, UNKNOWN_LANGUAGE } from '@shared/listing-locale'
import {
  followedListing,
  followedOrigins,
  hasText,
  listingTextOf,
  localesOf,
  publishLanguages,
  publishLeft,
  sameCode,
  restoreEmptyText,
  textTooLong,
  withDraftText,
  withUnsavedText,
  type ListingText,
} from '@shared/market-listing-text'
import {
  addUnsaved,
  clearUnsaved,
  compareVersions,
  DEFAULT_PUBLISH_VISIBILITY,
  HANDLE,
  isPublishableKind,
  LISTING_CATEGORIES_MAX,
  nextMinor,
  nextPatch,
  reviewVersions,
  savesListingText,
  type ListingChange,
  type MarketProblem,
  type MineListing,
  type PublishDraftEdits,
  type PublishListingText,
  type PublishVisibility,
  type UnsavedListing,
} from '@shared/market-publish'
import {
  publishFlowFixProjectPath,
  publishFlowSourceLabel,
  staleCheckStagingToDiscard,
} from '@shared/market-publish-flow'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useAccountStore } from '@renderer/stores/account'
import { useHostScope } from '@renderer/stores/host-scope'
import { githubNeedOf, type GithubNeed } from './github-need-model'
import { homeShort } from './model'
import { refreshPeople, usePeople } from './people-data'
import {
  adoptPublishFlow,
  applyConvertedPublishFlow,
  closePublishFlow,
  getPublishFlow,
  markPublishFlowDone,
  openPublishReview,
  opensInPreview,
  previewShown,
  problemsOf,
  reconcilePublishFlowOnUnmount,
  updatePublishFlowEdits,
  type PublishFlow,
  type PublishFlowCloseReason,
} from './publish-flow'
import type { PublishMode } from './publish-page'
import { checkRows, failedCount, problemLine } from './publish-review-model'
import { usePublishShots } from './publish-shots'
import { tellPublished } from './publish-told'
import { usePublishedStore } from './published-hooks'
import { publishItem } from './published-keys'
import { askAgent, harnessName } from './published-model'

function stamped(edits: PublishDraftEdits): PublishDraftEdits {
  return { ...edits, updatedAt: Date.now() }
}

export type Editing = 'name' | 'line' | 'readme' | null

/** The block of the page a field path of the service names, where a refusal shows its reason. */
export type Block =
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

export function usePublishReview(
  flow: PublishFlow,
  {
    leave: goBack,
    published: onPublished,
    known = null,
  }: {
    /** Goes back to where the page or the dialog was opened from. */
    leave: () => void
    /** A version is out, or held for review; the page or the dialog closes. */
    published: () => void
    /** The listing it is a new version of, where that is known before the files are checked. */
    known?: MineListing | null
  },
) {
  const { t } = useTranslation(['marketplace', 'session'])
  const scope = useHostScope()
  const store = usePublishedStore()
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
  const [notes, setNotes] = useState(
    flow.edits?.notes ?? stored?.notes ?? flow.agentAsk?.notes ?? first?.notes ?? '',
  )
  const [visibility, setVisibility] = useState<PublishVisibility>(
    flow.edits?.visibility ??
      stored?.visibility ??
      (first?.visibility === 'private' || first?.visibility === 'link'
        ? first.visibility
        : DEFAULT_PUBLISH_VISIBILITY),
  )
  // The feedback the version settles and the number picked for it; null until the publisher says.
  const [ownFixes, setOwnFixes] = useState<string[] | null>(
    flow.edits?.fixes ?? stored?.fixes ?? first?.fixes ?? null,
  )
  const [ownVersion, setOwnVersion] = useState<string | null>(
    flow.edits?.version ?? stored?.version ?? null,
  )
  const [handle, setHandle] = useState(flow.edits?.handle ?? first?.publisher?.suggested ?? '')
  const [mode, setMode] = useState<PublishMode>(() =>
    opensInPreview(publishItem(id)) ? 'preview' : 'edit',
  )
  const [language, setLanguage] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing>(null)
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

  // What the publisher has changed stays when a check runs again; the rest follows the files.
  const edited = useRef({
    notes: flow.edits?.notes !== undefined || stored?.notes != null,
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

  useEffect(() => {
    if (stored?.notes == null || (getPublishFlow(id) ?? latest.current).edits?.notes !== undefined)
      return
    edited.current.notes = true
    setNotes(stored.notes)
  }, [id, stored?.notes])

  const discardStaged = (folder: string) => {
    void scope.request('market.discardPublishStaging', { path: folder }).catch(() => {})
  }

  // Navigating away (e.g. Fix with Agent or Open session) must keep an unfinished publish flow
  // and its staged directory alive so returning resumes review. Only completed flows are cleaned
  // up on unmount if the user leaves without clicking Done or View listing.
  useEffect(() => {
    alive.current = true
    previewShown(publishItem(id))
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
    if (!edited.current.notes) setNotes(flow.agentAsk?.notes ?? ask.notes ?? '')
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

  /** Checks what the publish works on now, such as one of several things in a repository. */
  const startOver = () => {
    setPlan(null)
    checkAgain()
  }

  const ask = plan?.ask ?? null
  const fresh = ask !== null && ask.listingId === null
  const newVersion = ask !== null && ask.listingId !== null
  // A listing of which nothing is out yet publishes as a first one does.
  const firstOut = ask !== null && ask.previous === null
  const stands: MineListing | null =
    ask?.listingId != null
      ? (published?.mine?.listings.find((item) => item.id === ask.listingId) ?? null)
      : null
  // A version of the listing's repository changes what is not pinned, so the page shows that.
  const follows = Boolean(stands?.pins && plan?.origins)
  const listing =
    stands && ask && plan && follows ? followedListing(stands, ask.item, plan) : stands
  // The feedback on the listing that is still open, of which this version may settle some: what the
  // publisher confirmed, until they say otherwise.
  const of = listing ?? known
  const { data: issues } = usePeople(of && !of.takenDown ? { do: 'issues', listing: of.id } : null)
  const open = (issues?.items ?? []).filter(
    (issue) => issue.state === 'new' || issue.state === 'seen',
  )
  const settles = open
    .filter((issue) => (ownFixes ? ownFixes.includes(issue.id) : issue.state === 'seen'))
    .map((issue) => issue.id)
  // The numbers to pick from where the files name none; an agent's card asks about the one it has.
  const taken = of?.versions.map((each) => each.version) ?? []
  const picks = [nextPatch(taken), nextMinor(taken)]
  const versions = ask?.version
    ? plan?.picksVersion && newVersion && !flow.agentAsk
      ? [...new Set([...picks, ask.version])].sort(compareVersions)
      : [ask.version]
    : known
      ? picks
      : []
  const version =
    ownVersion !== null && versions.includes(ownVersion)
      ? ownVersion
      : (ask?.version ?? versions[0] ?? null)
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
    fresh && ask !== null && !['theme', 'avatar-pack', 'card'].includes(ask.item.kind)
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
          notes: ofNotes ?? null,
          fixes: getPublishFlow(id)?.edits?.fixes ?? stored?.fixes ?? null,
          version: getPublishFlow(id)?.edits?.version ?? stored?.version ?? null,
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

  const waiting = flow.next ?? []
  const closeFlow = (reason: PublishFlowCloseReason) => {
    if (reason !== 'cancel') kept.current.done = true
    closePublishFlow(id, reason, discardStaged)
    if (reason === 'cancel') for (const other of waiting) discardStaged(other.folder)
  }

  const leave = () => {
    closeFlow('cancel')
    goBack()
  }

  const discardDraft = async () => {
    if (!draft) return
    setDiscarding(true)
    try {
      await scope.request('market.discardPublishDraft', { id: draft.id })
      toast(t('marketplace:published.toast.discarded', { name: draft.manifest.name }))
      await store.getState().load()
      closeFlow('discard')
      if (alive.current) goBack()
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
  // What the review pointed at still stands in the folder's file, so the same answer would come
  // back; the file is read again when the user comes back from changing it.
  const unchanged =
    !draft?.error &&
    (refusedVersion?.findings ?? []).some(
      ({ excerpt }) => !!excerpt?.trim() && (plan?.skillFile ?? '').includes(excerpt.trim()),
    )
  const waitsForChange = unchanged && !checking && !busy && !flow.staged
  useEffect(() => {
    if (!waitsForChange) return
    window.addEventListener('focus', checkAgain)
    return () => window.removeEventListener('focus', checkAgain)
  }, [waitsForChange])
  // The block the refusal is about, when the service names one; else the bar alone says it.
  const refusedBlock = draft?.error
    ? null
    : blockOf(listing?.refusal?.field ?? refusedVersion?.refusal?.field)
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

  // Others need to know what they may do with it; what only the user installs needs none.
  const licenseNeeded = fresh && textApi && visibility !== 'private'
  const left = text
    ? publishLeft({
        listing: text,
        interfaceLanguage: mine,
        categoryRequired,
        category,
        licenseRequired: licenseNeeded,
        license,
        failedChecks: failedRows,
        // A skill's own file says how it is used where nothing longer was written.
        readme: about || plan?.skillFile || (listing ? '' : (plan?.readmes?.[''] ?? '')),
        ownReadme: about ? (readmeIn(mine) ?? undefined) : undefined,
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
    ? flow.edits?.notes !== undefined ||
      flow.edits?.fixes !== undefined ||
      flow.edits?.version !== undefined ||
      flow.edits?.unsaved !== undefined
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
      notes: flow.edits?.notes ?? stored?.notes ?? null,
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
    if (!draftKey || kept.current.done) return
    const edits = JSON.parse(draftKey) as PublishDraftEdits
    const timer = setTimeout(() => {
      // With everything on the listing there is nothing to keep, only a draft to empty.
      const empty =
        writesLive &&
        edits.notes == null &&
        !edits.fixes?.length &&
        Object.keys(unsavedNow()).length === 0
      if (empty && !kept.current.wrote && !stored) return
      saveDraft(edits)
    }, 600)
    return () => clearTimeout(timer)
    // The key holds every edit; the rest only names where they go.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey])

  /** Closes the publish that went out, and goes on to the next item picked with it. */
  const finish = () => {
    if (alive.current) markPublishFlowDone(id)
    closeFlow('complete')
    if (!alive.current) return
    setPanel(false)
    const [next, ...rest] = waiting
    if (next) openPublishReview({ ...next, next: rest })
    else onPublished()
  }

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
            ...(newVersion ? { notes, fixes: settles } : {}),
            ...(ask.publisher ? { handle: handle.trim() } : {}),
          })
          toast(t('marketplace:publishPage.toast.sent', { name: firstText().name }), undefined, {
            tone: 'success',
          })
          void store.getState().load()
          finish()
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
        ...(newVersion ? { notes, fixes: settles } : {}),
        ...(newVersion && versions.length > 1 && version ? { version } : {}),
        ...(ask.publisher ? { handle: handle.trim() } : {}),
      })
      kept.current.done = true
      tellPublished(t, {
        sent,
        version: version ?? sent.current ?? '',
        first: fresh,
        // People hear of a fix once the version is live, not while it is held.
        told: open.filter((issue) => settles.includes(issue.id)).reduce((n, i) => n + i.hits, 0),
      })
      refreshPeople(scope, ['issues', 'my-issues', 'history'])
      void store.getState().load()
      finish()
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

  const pickFixes = (next: string[]) => {
    setOwnFixes(next)
    updatePublishFlowEdits(id, { fixes: next })
  }
  const pickVersion = (next: string) => {
    setOwnVersion(next)
    updatePublishFlowEdits(id, { version: next })
  }
  const writeNotes = (next: string) => {
    edited.current.notes = true
    kept.current.notes = next
    setNotes(next)
    updatePublishFlowEdits(id, { notes: next })
  }
  const pickVisibility = (next: PublishVisibility) => {
    edited.current.visibility = true
    setVisibility(next)
    updatePublishFlowEdits(id, { visibility: next })
  }
  const writeHandle = (next: string) => {
    setHandle(next)
    updatePublishFlowEdits(id, { handle: next })
  }

  return {
    id,
    draft,
    plan,
    ask,
    text,
    listing,
    fresh,
    newVersion,
    firstOut,
    // What the folder's check said, and running it again.
    checking,
    checkError,
    checkAgain,
    startOver,
    problems,
    refusedProblems,
    rows,
    failedRows,
    fixWithAgent,
    convert,
    converting,
    // The text of the listing, language by language, and what of it is edited now.
    mode,
    setMode,
    languages,
    mine,
    shownLanguage,
    isOriginal,
    setLanguage,
    editing,
    openBlock,
    leaveField,
    cancelField,
    fieldOpen: () => field.current !== null,
    setTextOf,
    writeLanguage,
    confirmLanguage,
    shownText,
    lineTouched,
    // The description.
    about: shownAbout,
    setAbout: setShownAbout,
    commitReadme,
    readmeLocked,
    readmeLanguage,
    otherReadme,
    repositoryReadme,
    readmeDraft,
    dropReadmeDraft,
    readmeTouched: isOriginal ? ownAbout !== null : shownLanguage in ownReadmes,
    writeReadme,
    writing,
    writingFor,
    writeError,
    clearWriteError: () => setWriteError(null),
    // The rest of what the listing says.
    textApi,
    follows,
    categories,
    maxCategories,
    categoryRequired,
    setCategories,
    categoryTouched: ownCategories !== undefined,
    examples,
    setExamples,
    homepage,
    license,
    licenseNeeded,
    setLink,
    shots,
    shotsChange,
    origins,
    textOrigins,
    extraOrigin,
    unpin,
    unpinning,
    // The version.
    versions,
    version,
    pickVersion,
    notes,
    writeNotes,
    open,
    settles,
    pickFixes,
    // Publishing it.
    visibility,
    pickVisibility,
    handle,
    writeHandle,
    handleIssue,
    left,
    ready,
    panel,
    setPanel,
    busy,
    failure,
    setFailure,
    publish,
    waiting,
    leave,
    // An agent's draft, and what the review said.
    agentId,
    agentLabel,
    asked,
    discardDraft,
    discarding,
    refusal,
    unchanged,
    refusedBlock,
    findings: refusedVersion?.findings ?? [],
    heldVersion,
  }
}

export type PublishReview = ReturnType<typeof usePublishReview>
